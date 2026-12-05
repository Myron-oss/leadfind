import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, setDb, one, run } from '../src/lib/db';
import { classify } from '../src/lib/tg-leads/classify';
import { canonicalUsername, discoveryQueries, ogMetadata } from '../src/lib/tg-leads/sources';
import { tgSettingsSchema, DEFAULT_TG_SETTINGS } from '../src/lib/tg-leads/settings';
import { addSource, changeLead, deleteLead, getTgSettings, ingestFeed, isStale, leadFeedback, listLeads, listSources, meta, purgeTg, reserveSearch, saveTgSettings, updateSource, removeTgNonOrders } from '../src/lib/tg-leads/repo';
import type { MonitorFeed, MonitorMessage } from '../src/lib/tg-leads/types';
import { discoverOnce, requestDiscovery } from '../src/lib/tg-leads/discovery';
import { ActionRequiredError, type WebSearchAdapter } from '../src/lib/adapters/types';
import { startTgMonitor } from '../src/lib/tg-leads/worker';

let db:ReturnType<typeof openDb>;
beforeEach(()=>{db=openDb(':memory:');setDb(db);});
afterEach(()=>{setDb(null);db.close();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
const config={...DEFAULT_TG_SETTINGS,enabled:true,regions:['Киев','Kyiv']};
function enabledSource(name='orders_test') { addSource({username:name});const source=listSources().find(s=>s.username===name)!;updateSource(source.id,{state:'enabled'});return source; }
function message(overrides:Partial<MonitorMessage>={}):MonitorMessage {return {seq:1,chatId:'-1000000012',messageId:7,sourceUsername:'orders_test',text:'Ищу разработчика сайта. Киев. Бюджет $500',publishedAt:new Date().toISOString(),editedAt:null,authorUsername:'alice',authorId:'42',authorName:'Alice',...overrides};}
function ingest(m=message(),accountId=1000){return ingestFeed({accountId,items:[m],nextCursor:m.seq},getTgSettings());}

describe('классификатор ru/uk/en',()=>{
  it.each([
    ['Ищу разработчика сайта. Киев. Бюджет 1000 USD. Срок: 2 недели','order','Сайт'],
    ['Потрібен лендинг. Бюджет 20000 грн','order','Лендинг'],
    ['Looking for website design, please send your portfolio. Budget $1000','ad','Сайт'],
    ['Пропоную послуги: дизайн сайтів','ad','Сайт'],
    ['Делаю лендинги под ключ, пишите в личку','ad','Лендинг'],
    ['делаю лендингы','ad','Лендинг'],
    ['Нужен сайт? Я делаю красивые лендинги, от 500 долларов','ad','Лендинг'],
    ['Ищу новые заказы на разработку сайтов','ad','Сайт'],
    ['Шукаю клієнтів на дизайн сайтів','ad','Сайт'],
    ['Роблю лендинги під ключ','ad','Лендинг'],
    ['I build landing pages. Looking for new clients','ad','Лендинг'],
    ['Требуется разработчик. ТЗ: сделать лендинг','order','Лендинг'],
    ['ТЗ: сделать лендинг для автомойки','order','Лендинг'],
    ['Сделать лендинг для магазина, бюджет 500 USD','order','Лендинг'],
    ['Нужен лендинг для бесплатного курса по дизайну','order','Лендинг'],
    ['Нужен разработчик сайта. Опыт не требуется','order','Сайт'],
    ['Не нужен сайт. Обсуждаем дизайн','maybe','Сайт'],
    ['Лендинг для кафе. Ищу исполнителя','order','Лендинг'],
    ['Можу зробити простий сайт чи лендинг. Пишіть у приватні','ad','Лендинг'],
    ['Ищем видеомонтажера для роликов. Работа с графикой и дизайном','offtopic','Дизайн'],
    ['3D художник. Референс дизайна ZZZ. Сейчас нужны 2 прически','offtopic','Дизайн'],
    ['Ищем Nuke Artist. Требования: уметь строить скрипт','maybe','Скрипт'],
    ['We offer website development. Our services','ad','Сайт'],
    ['Вакансия: дизайнер в штат, зарплата 500 USD','vacancy','Дизайн'],
    ['Обсуждаем новый website','maybe','Сайт'],
    ['Завтра будет дождь','offtopic',null],
    ['Ищу технического специалиста по настройке воронок в Chaterfy! С опытом','order','Автоматизация и интеграции'],
  ])('%s',(text,kind,projectType)=>{expect(classify(text,config)).toMatchObject({kind,projectType});});
  it('извлекает факты только из текста',()=>{
    expect(classify('Ищу сайт',config)).toMatchObject({budget:null,deadline:null,region:null});
    expect(classify('Нужен сайт. Киев. 1000 USD. Срок: 2 недели',config)).toMatchObject({budget:'1000 USD',deadline:'Срок: 2 недели',region:'Киев'});
    expect(classify('Need website. City: London',config).region).toBe('London');
    expect(classify('Нужен сайт казино',{...config,exclusions:['казино']}).kind).toBe('offtopic');
    expect(classify('Нужна настройка воронок в Chaterfy',config).budget).toBeNull();
  });
  it('экранирует специальные символы ключевых слов',()=>{
    expect(classify('Need c++ developer',{...config,keywords:['c++']}).kind).toBe('order');
  });
});

describe('канонизация и настройки',()=>{
  it.each(['@Orders_Test','https://t.me/orders_test','https://telegram.me/Orders_Test/123','https://t.me/s/orders_test/123?before=124','t.me/orders_test'])('канонизирует %s',url=>expect(canonicalUsername(url)).toBe('orders_test'));
  it.each(['https://t.me/+invite','https://t.me/joinchat/hash','https://t.me/c/123/456','https://evil.test/orders_test','https://t.me.evil.test/orders_test','https://user:pass@t.me/orders_test','javascript:alert(1)','https://t.me/share/url?url=x','https://t.me/orders_test/evil'])('пропускает %s',url=>expect(canonicalUsername(url)).toBeNull());
  it('валидирует пределы и запрещает неизвестные поля',()=>{
    for(const patch of [{freshnessHours:0},{retentionDays:1,freshnessHours:72},{dailySearchLimit:101},{targetSources:0},{languages:[]},{notifications:true},{exclusions:['']},{services:['a'.repeat(121)]}]) expect(tgSettingsSchema.safeParse({...config,...patch}).success).toBe(false);
    expect(tgSettingsSchema.parse({}).enabled).toBe(true);
    const queries=discoveryQueries({...config,services:['сайт'],languages:['ru','en'],regions:['Киев','Львов']});
    expect(queries).toHaveLength(4);
  });
  it('читает OG как текст независимо от порядка атрибутов',()=>{
    expect(ogMetadata('<meta content="Заказы &amp; заявки" property="og:title"><meta property="og:description" content="&lt;script&gt;x&lt;/script&gt;">')).toEqual({title:'Заказы & заявки',description:'<script>x</script>'});
  });
});

describe('хранение, дедупликация и ручной разбор',()=>{
  beforeEach(()=>{saveTgSettings(config);enabledSource();});
  it('дедуплицирует источники, не возвращает исключённые и соблюдает предел',()=>{
    const source=listSources()[0];updateSource(source.id,{state:'excluded'});
    expect(addSource({username:'https://t.me/ORDERS_TEST'})).toBe(false);
    expect(listSources()[0].state).toBe('excluded');
    saveTgSettings({...config,targetSources:1});expect(addSource({username:'second_test'})).toBe(true);expect(addSource({username:'third_test'})).toBe(false);
  });
  it('повтор и правка обновляют одну карточку с сохранением статуса и заметки',()=>{
    ingest();ingest();let lead=listLeads()[0];
    changeLead(lead.id,{status:'in_work',note:'Связаться завтра'});
    ingest(message({seq:2,text:'Нужен лендинг за 500 USD',editedAt:new Date().toISOString()}));
    lead=listLeads()[0];
    expect(listLeads()).toHaveLength(1);expect(lead).toMatchObject({status:'in_work',note:'Связаться завтра',text:'Нужен лендинг за 500 USD'});
    ingest(message({seq:3,text:'Устаревший снимок'}));
    expect(listLeads()[0].text).toBe('Нужен лендинг за 500 USD');
    expect(meta('tg_cursor_1000')).toBe('3');
  });
  it('курсор и пакет откатываются вместе при ошибке БД',()=>{
    db.exec("CREATE TRIGGER tg_fail BEFORE INSERT ON tg_leads WHEN NEW.message_id=8 BEGIN SELECT RAISE(ABORT,'test'); END");
    const feed:MonitorFeed={accountId:1000,items:[message(),message({seq:2,messageId:8})],nextCursor:2};
    expect(()=>ingestFeed(feed,config)).toThrow();expect(listLeads()).toHaveLength(0);expect(meta('tg_cursor_1000')).toBeNull();
  });
  it('не возвращает удалённую заявку даже после правки',()=>{
    ingest();deleteLead(listLeads()[0].id);ingest(message({seq:2,text:'Ищу сайт срочно',editedAt:new Date().toISOString()}));
    expect(listLeads()).toHaveLength(0);
    expect(one('SELECT * FROM tg_lead_marks')).toBeTruthy();
  });
  it('вычисляет устаревание по публикации, сохраняет «В работе» и сохранённые',()=>{
    ingest();const lead=listLeads()[0],future=Date.now()+73*3600_000;
    expect(isStale(lead,72,future)).toBe(true);
    expect(isStale({...lead,status:'in_work'},72,future)).toBe(false);
    changeLead(lead.id,{status:'in_work'});purgeTg(Date.now()+40*86400_000);expect(listLeads()).toHaveLength(1);
    changeLead(lead.id,{status:'saved'});purgeTg(Date.now()+40*86400_000);expect(listLeads()).toHaveLength(1);
    changeLead(lead.id,{status:'new'});purgeTg(Date.now()+40*86400_000);expect(listLeads()).toHaveLength(0);
    ingest(message({publishedAt:new Date(Date.now()-73*3600_000).toISOString(),seq:2}));expect(listLeads()).toHaveLength(0);
  });
  it('не принимает сообщения выключенных источников и разделяет курсоры аккаунтов',()=>{
    updateSource(listSources()[0].id,{state:'paused'});expect(ingest()).toBe(0);
    expect(meta('tg_cursor_1000')).toBe('1');expect(meta('tg_cursor_2000')).toBeNull();
  });
  it('Лид и Спам сохраняют решение при повторной классификации и правках',()=>{
    ingest();let lead=listLeads()[0];leadFeedback(lead.id,{action:'lead'});
    expect(listLeads()[0]).toMatchObject({status:'saved',review:'lead',kind:'order'});
    leadFeedback(lead.id,{action:'spam'});ingest(message({seq:2,text:'Нужен сайт'}));saveTgSettings(config);
    lead=listLeads()[0];expect(lead).toMatchObject({status:'hidden',review:'spam',kind:'ad'});
  });
  it('Минус-пользователь действует по ID при смене username',()=>{
    ingest();leadFeedback(listLeads()[0].id,{action:'exclude_author'});
    expect(listLeads()[0].status).toBe('hidden');
    ingest(message({seq:2,messageId:8,authorUsername:'new_name'}));expect(listLeads()).toHaveLength(1);
    run("DELETE FROM tg_excluded_users WHERE user_id='42'");ingest(message({seq:3,messageId:8}));expect(listLeads()).toHaveLength(2);
  });
  it('не исключает целый канал через кнопку пользователя у анонимного поста',()=>{
    ingest(message({authorId:null,authorName:null,authorUsername:null}));
    expect(()=>leadFeedback(listLeads()[0].id,{action:'exclude_author'})).toThrow('отправителя');
    expect(listSources()[0].state).toBe('enabled');
  });
  it('Минус-чат скрывает новые, но сохраняет рабочие заявки',()=>{
    ingest();ingest(message({seq:2,messageId:8}));const leads=listLeads();changeLead(leads[0].id,{status:'in_work'});
    leadFeedback(leads[1].id,{action:'exclude_source'});
    expect(listLeads().map(l=>l.status)).toEqual(['in_work','hidden']);expect(listSources()[0].state).toBe('excluded');
    expect(ingest(message({seq:3,messageId:9}))).toBe(0);
  });
  it('Минус-слово обновляет настройки и фильтрует новые совпадения',()=>{
    ingest(message({text:'Нужен сайт для казино'}));leadFeedback(listLeads()[0].id,{action:'exclude_word',word:'казино'});
    expect(getTgSettings().exclusions).toContain('казино');expect(listLeads()[0].status).toBe('hidden');
    ingest(message({seq:2,messageId:8,text:'Ищу сайт казино'}));expect(listLeads()[0].kind).toBe('offtopic');
  });
  it('не продлевает дату публикации при редактировании',()=>{
    const publishedAt=new Date(Date.now()-71*3600_000).toISOString();ingest(message({publishedAt}));
    ingest(message({seq:2,publishedAt,text:'Нужен сайт, обновлённый текст',editedAt:new Date().toISOString()}));
    expect(isStale(listLeads()[0],72,Date.now()+2*3600_000)).toBe(true);
  });
});

describe('поиск и отдельный таймер',()=>{
  it('резервирует суточный лимит до внешнего вызова и обнуляет на следующий день',()=>{
    saveTgSettings({...config,dailySearchLimit:2});
    const at=new Date('2026-12-04T23:00:00Z');
    expect(reserveSearch('a','fake',at)).toBe(true);expect(reserveSearch('b','fake',at)).toBe(true);expect(reserveSearch('c','fake',at)).toBe(false);
    expect(reserveSearch('d','fake',new Date('2026-12-05T00:00:01Z'))).toBe(true);
  });
  it('не открывает поиск при работающем парсере',async()=>{
    saveTgSettings({...config,discoveryEnabled:true});const factory=vi.fn();await discoverOnce(()=>true,factory);expect(factory).not.toHaveBeenCalled();
  });
  it('CAPTCHA сохраняет ожидание и не повторяет запрос до явного продолжения',async()=>{
    saveTgSettings({...config,discoveryEnabled:true});
    const search=vi.fn(async()=>{throw new ActionRequiredError('captcha','captcha');});
    const adapter:WebSearchAdapter={id:'fake',label:'test',availability:()=>({ok:true,label:'test'}),requestPriceUsd:null,search};
    await discoverOnce(()=>false,()=>adapter);expect(meta('tg_discovery_waiting')).toBe('1');
    await discoverOnce(()=>false,()=>adapter);expect(search).toHaveBeenCalledTimes(1);
    requestDiscovery();await discoverOnce(()=>false,()=>adapter);expect(search).toHaveBeenCalledTimes(2);
  });
  it('таймер синхронизирует конфигурацию и сообщения независимо от очереди запусков',async()=>{
    saveTgSettings(config);enabledSource();vi.stubEnv('LEADFIND_BRIDGE_TOKEN','t'.repeat(48));
    const calls:string[]=[];
    vi.stubGlobal('fetch',async(url:string)=>{
      calls.push(String(url));
      return new Response(JSON.stringify(String(url).includes('/config')?{accountId:1000,enabled:true,online:true,retryAt:0,sources:[]}:{accountId:1000,items:[message()],nextCursor:1}));
    });
    const stop=startTgMonitor(()=>true);
    try {await vi.waitFor(()=>expect(listLeads()).toHaveLength(1));expect(calls).toHaveLength(2);expect(meta('tg_cursor_1000')).toBe('1');}
    finally{stop();}
  });
});

describe('восстановление потока после очистки моста',()=>{
  it('при новом streamId читает с начала и записывает курсор атомарно',async()=>{
    saveTgSettings(config);enabledSource();
    ingestFeed({accountId:1000,streamId:'old',items:[message({seq:100})],nextCursor:100},config);
    vi.stubEnv('LEADFIND_BRIDGE_TOKEN','t'.repeat(48));
    let feedUrl='';
    vi.stubGlobal('fetch',async(url:string)=>{
      if(String(url).includes('/config')) return new Response(JSON.stringify({accountId:1000,streamId:'new',enabled:true,online:true,retryAt:0,sources:[]}));
      feedUrl=String(url);
      return new Response(JSON.stringify({accountId:1000,streamId:'new',items:[message({seq:1,messageId:8})],nextCursor:1}));
    });
    const stop=startTgMonitor(()=>true);
    try {await vi.waitFor(()=>expect(listLeads()).toHaveLength(2));expect(feedUrl).toContain('after=0');expect(meta('tg_stream_1000')).toBe('new');expect(meta('tg_cursor_1000')).toBe('1');}
    finally{stop();}
  });
});

describe('контракты API и безопасный вывод текста',()=>{
  it('API возвращает заявку, а Лид переносит её из новых в сохранённые',async()=>{
    saveTgSettings(config);enabledSource();ingest();
    const {GET}=await import('../src/app/api/tg-leads/route');
    const {POST}=await import('../src/app/api/tg-leads/leads/[id]/feedback/route');
    let response=await GET(new Request('http://127.0.0.1:3000/api/tg-leads'));
    const initial=await response.json();expect(initial.leads).toHaveLength(1);
    response=await POST(new Request('http://127.0.0.1:3000/api/tg-leads/leads/1/feedback',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'lead'})}),{params:Promise.resolve({id:String(initial.leads[0].id)})});
    expect(response.status).toBe(200);
    expect((await (await GET(new Request('http://127.0.0.1:3000/api/tg-leads'))).json()).leads).toHaveLength(0);
    expect((await (await GET(new Request('http://127.0.0.1:3000/api/tg-leads?status=saved'))).json()).leads[0].review).toBe('lead');
  });
  it('не исполняет HTML сообщения и имени автора в карточке',async()=>{
    const React=await import('react');const {renderToStaticMarkup}=await import('react-dom/server');const {TgLeadCard}=await import('../src/components/tg-lead-card');
    saveTgSettings(config);enabledSource();ingest(message({text:'Нужен сайт <script>alert(1)</script>',authorName:'<img src=x onerror=alert(1)>'}));
    const html=renderToStaticMarkup(React.createElement(TgLeadCard,{lead:listLeads()[0],onOpen(){}}));
    expect(html).toContain('&lt;script&gt;');expect(html).not.toContain('<script>');expect(html).not.toContain('<img src=x');expect(html).toContain('Подробнее');
  });
});

describe('только запросы заказчиков, без рекламы обучения и услуг',()=>{
  const promotion = `Прокачай скетчинг со Smirnov School бесплатно
8–16 декабря — бесплатный интенсив «Хардкорный скетчинг: LEVEL UP»!
9 дней лекций, домашек и прямых эфиров с Иваном Смирновым.
Пройдёшь три квеста: перспектива, форма как часть дизайна, композиция и детализация.
Опыт не требуется!
За первую домашку получишь скидку на обучение, участие в розыгрыше iPad.
Регистрируйся и приходи рисовать!`;
  it('не принимает отрицание «опыт не требуется» за поиск исполнителя',()=>{
    expect(classify(promotion,config).kind).toBe('ad');
    expect(classify('Опыт не требуется. Обсуждаем дизайн',config).kind).toBe('offtopic');
  });
  it('не сохраняет рекламу и не возвращает её после правки',()=>{
    saveTgSettings(config);enabledSource();
    expect(ingest(message({text:promotion}))).toBe(0);
    expect(listLeads()).toHaveLength(0);
    expect(one('SELECT * FROM tg_lead_marks WHERE message_id=7')).toBeTruthy();
    ingest(message({seq:2,text:'Требуется разработчик. ТЗ: сделать лендинг',editedAt:new Date().toISOString()}));
    expect(listLeads()).toHaveLength(0);
  });
  it('удаляет старую рекламу с отметками и оставляет реальные заказы',()=>{
    saveTgSettings(config);enabledSource();
    ingest();ingest(message({seq:2,messageId:8}));
    // Ранее ошибочно сохранённая запись: имитируем данные до исправления правил.
    run('UPDATE tg_leads SET text=?,kind=? WHERE message_id=8',promotion,'order');
    expect(removeTgNonOrders()).toEqual({deleted:1});
    expect(listLeads()).toHaveLength(1);expect(listLeads()[0].message_id).toBe(7);
    expect(one('SELECT * FROM tg_lead_marks WHERE message_id=8')).toBeTruthy();
    expect(removeTgNonOrders()).toEqual({deleted:0});
  });
  it('API по умолчанию показывает только заказы, сомнительные сообщения не сохраняются',async()=>{
    saveTgSettings(config);enabledSource();ingest();ingest(message({seq:2,messageId:8,text:'Обсуждаем дизайн сайта'}));
    const {GET}=await import('../src/app/api/tg-leads/route');
    const response=await GET(new Request('http://127.0.0.1:3000/api/tg-leads'));
    const result=await response.json();expect(result.leads).toHaveLength(1);expect(result.leads[0].kind).toBe('order');
    const diagnostics=await GET(new Request('http://127.0.0.1:3000/api/tg-leads?kind=maybe'));
    expect((await diagnostics.json()).leads).toHaveLength(0);
  });
});

describe('границы строгого отбора',()=>{
  it.each([
    ['Нужен разработчик многостраничного сайта по готовому дизайну','Сайт'],
    ['ТЗ: сверстать многостраничный сайт по макету Figma','Сайт'],
    ['Ищу разработчика Telegram-бота для приёма заказов','Бот'],
    ['Нужен Telegram Mini App с оплатой подписки','Мини-приложение'],
    ['Нужна разработка мини-приложения для Telegram','Мини-приложение'],
    ['Ищу исполнителя для мини-апки в Telegram','Мини-приложение'],
    ['Потрібна розробка мінізастосунку для Telegram','Мини-приложение'],
    ['Looking for a developer to build a web app','Мини-приложение'],
    ['Нужна автоматизация обработки заявок','Автоматизация и интеграции'],
    ['Требуется специалист по интеграции CRM с Telegram','Автоматизация и интеграции'],
    ['Нужно доработать карточки товара на сайте: загрузку данных и API','Сайт'],
    ['Нужен скрипт для выгрузки заказов из магазина','Скрипт'],
  ])('сохраняет разработку: %s',(text,projectType)=>{
    expect(classify(text,config)).toMatchObject({kind:'order',projectType});
  });
  it.each([
    'Ищу дизайнера карточек для мп. Продукт — косметика. Бот с кучей заказов',
    'Ищу мастера для горячего тиснения логотипа на крышках коробок',
    'Ищу специалистов по созданию фотореалистичных изображений для корпоративного сайта',
    'Ищу дизайнера каруселей в инсте. Нужен дизайн каруселей',
    'Нужен дизайнер, дооформить файл в фотошопе',
    'Ищем дизайнера для обложки музыкального релиза',
    'Ищу графического дизайнера для стикерпака и печати',
    'Нужен дизайн сайта в Figma, только макеты',
    'Нужен макет многостраничного сайта в Figma',
    'Нужно разработать дизайн сайта',
    'Нужно доработать макет сайта',
    'Ищу дизайнера интерфейса Telegram-бота',
    'Нужно создать баннеры для сайта',
    'Looking for images and illustrations for our website',
    'Looking for website design only',
    'Нужен скрипт продаж для менеджеров',
    'Нужен скрипт для After Effects',
  ])('отбрасывает отдельный дизайн и смежные задачи: %s',text=>{
    // Даже старая широкая настройка не должна превращать дизайн в разработку.
    const broad={...config,keywords:[...config.keywords,'дизайн','design','логотип']};
    expect(classify(text,broad).kind).not.toBe('order');
    saveTgSettings(config);enabledSource();
    expect(ingest(message({text}))).toBe(0);
    expect(listLeads()).toHaveLength(0);
  });
  it('повторно проверяет неоднозначное сообщение после содержательной правки',()=>{
    saveTgSettings(config);enabledSource();
    ingest(message({text:'Обсуждаем дизайн сайта'}));expect(listLeads()).toHaveLength(0);
    ingest(message({seq:2,text:'Нужен разработчик сайта, есть ТЗ',editedAt:new Date().toISOString()}));
    expect(listLeads()).toHaveLength(1);expect(listLeads()[0].kind).toBe('order');
  });
  it('очистка не удаляет вручную сохранённую заявку и заметку',()=>{
    saveTgSettings(config);enabledSource();ingest();
    const lead=listLeads()[0];changeLead(lead.id,{status:'in_work',note:'Обсудить с клиентом'});
    run('UPDATE tg_leads SET text=? WHERE id=?','Обсуждаем дизайн сайта',lead.id);
    expect(removeTgNonOrders()).toEqual({deleted:0});
    expect(listLeads()[0]).toMatchObject({status:'in_work',note:'Обсудить с клиентом'});
  });
});

describe('постоянный сбор с сохранёнными параметрами',()=>{
  function request(payload:unknown) {
    return new Request('http://127.0.0.1:3000/api/tg-leads/settings',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
  }
  it('старое выключение через PATCH не отключает сбор и не изменяет параметры или источники',async()=>{
    const settings=saveTgSettings({...config,enabled:false,discoveryEnabled:true,services:['Лендинги'],languages:['uk'],regions:['Київ'],keywords:['лендинг'],exclusions:['курс'],freshnessHours:24,retentionDays:7,dailySearchLimit:3,targetSources:8,discoveryIntervalHours:12});
    enabledSource();
    const source=listSources()[0];
    const {PATCH}=await import('../src/app/api/tg-leads/settings/route');
    const start=await PATCH(request({enabled:true}));
    expect(start.status).toBe(200);
    expect((await start.json()).settings).toEqual(settings);
    expect(getTgSettings().enabled).toBe(true);
    expect(listSources()[0]).toEqual(source);
    const stop=await PATCH(request({enabled:false}));
    expect(stop.status).toBe(200);
    expect((await stop.json()).settings.enabled).toBe(true);
    expect(getTgSettings()).toEqual(settings);
    expect(listSources()[0]).toEqual(source);
  });
  it('нормализует старую запись false в БД и запрет выключения через полное сохранение',async()=>{
    const settings=saveTgSettings({...config,enabled:false,exclusions:['казино']});
    expect(settings.enabled).toBe(true);
    run("UPDATE app_meta SET value=? WHERE key='tg_settings'",JSON.stringify({...settings,enabled:false}));
    expect(getTgSettings()).toEqual(settings);
    const {PUT}=await import('../src/app/api/tg-leads/settings/route');
    const response=await PUT(new Request('http://127.0.0.1:3000/api/tg-leads/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({...settings,enabled:false})}));
    expect(response.status).toBe(200);
    expect((await response.json()).settings).toEqual(settings);
    expect(JSON.parse(meta('tg_settings')!).enabled).toBe(true);
  });
  it('собирает и сохраняет заявки отдельно от локальных бизнесов и ИИ-диалогов',async()=>{
    saveTgSettings(config);enabledSource();
    run("UPDATE app_meta SET value=? WHERE key='tg_settings'",JSON.stringify({...config,enabled:false}));
    vi.stubEnv('LEADFIND_BRIDGE_TOKEN','t'.repeat(48));
    const calls:string[]=[];
    vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
      const path=new URL(url).pathname;calls.push(path);
      if(path==='/v1/monitor/config') {
        expect(JSON.parse(String(init.body)).enabled).toBe(true);
        return new Response(JSON.stringify({accountId:1000,enabled:true,online:true,retryAt:0,sources:[]}));
      }
      if(path==='/v1/monitor/messages') return new Response(JSON.stringify({accountId:1000,items:[message()],nextCursor:1}));
      throw new Error(`Запрос вне сборщика: ${path}`);
    });
    const stop=startTgMonitor(()=>true);
    try {
      await vi.waitFor(()=>expect(listLeads()).toHaveLength(1));
      const id=listLeads()[0].id;
      leadFeedback(id,{action:'lead'});changeLead(id,{status:'in_work'});
      expect(one<{n:number}>('SELECT count(*) n FROM businesses')?.n).toBe(0);
      expect(calls).toEqual(['/v1/monitor/config','/v1/monitor/messages']);
      const {clientTelegram}=await import('../src/lib/telegram-bridge');
      await expect(clientTelegram(id)).rejects.toMatchObject({status:404});
      expect(calls).toHaveLength(2);
    } finally {stop();}
  });
  it('отклоняет неизвестные поля и неверные значения, не сбрасывая параметры',async()=>{
    const settings=saveTgSettings({...config,enabled:false,exclusions:['курс']});
    const {PATCH}=await import('../src/app/api/tg-leads/settings/route');
    for(const input of [{enabled:'true'},{enabled:true,keywords:[]},{},null]) {
      const response=await PATCH(request(input));
      expect(response.status).toBe(400);
      expect(getTgSettings()).toEqual(settings);
    }
  });
});
