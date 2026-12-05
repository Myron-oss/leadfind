import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { all, one, openDb, run, setDb } from '../src/lib/db';
import { addSource, getTgSettings, ingestFeed, listLeads, listSources, meta, saveTgSettings, syncSourceStatus, updateSource } from '../src/lib/tg-leads/repo';
import { DEFAULT_TG_SETTINGS, tgSettingsSchema, type TgSettings } from '../src/lib/tg-leads/settings';
import { evaluateSources, finishSourceScan, refreshSelectionContext, selectionUsernames, sourceMetrics } from '../src/lib/tg-leads/quality';
import type { MonitorFeed, MonitorMessage, MonitorStatus } from '../src/lib/tg-leads/types';
import { startTgMonitor } from '../src/lib/tg-leads/worker';

let db:ReturnType<typeof openDb>;
const ACCOUNT=1000;
const settings:TgSettings={...DEFAULT_TG_SETTINGS,enabled:true,autoSelectSources:true};
beforeEach(()=>{db=openDb(':memory:');setDb(db);saveTgSettings(settings);addSource({username:'orders_test',engine:'search'});});
afterEach(()=>{setDb(null);db.close();vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();});
const source=()=>listSources()[0];
function status(patch:Partial<MonitorStatus>={}):MonitorStatus {
  return {accountId:ACCOUNT,streamId:'stream',sourceStatsVersion:1,windowHours:168,enabled:true,online:true,retryAt:0,
    sources:[{username:'orders_test',enabled:true,chatId:-100012,title:'Заказы',mode:'member',reason:null,checkedAt:Date.now()/1000,participantsCount:1000,historyReady:true,historySyncedAt:Date.now()/1000}],...patch};
}
function start(remote=status()) {
  selectionUsernames(getTgSettings());syncSourceStatus(remote);refreshSelectionContext(remote,getTgSettings());return remote;
}
function message(id:number,text=`Нужен сайт для проекта ${id}`):MonitorMessage {
  return {seq:id,chatId:'-100012',messageId:id,sourceUsername:'orders_test',text,publishedAt:new Date().toISOString(),editedAt:null,authorId:'42',authorUsername:'author_test'};
}
function feed(items:MonitorMessage[]):MonitorFeed {return {accountId:ACCOUNT,streamId:'stream',items,nextCursor:Math.max(0,...items.map(m=>m.seq))};}
function samples(orders=3,ads=0,other=7) {
  const items:MonitorMessage[]=[];
  for(let i=0;i<orders;i++)items.push(message(items.length+1));
  for(let i=0;i<ads;i++)items.push(message(items.length+1,`Делаю лендинги под ключ, предложение ${i}`));
  for(let i=0;i<other;i++)items.push(message(items.length+1,`Обсуждение погоды ${i}`));
  const packet=feed(items);ingestFeed(packet,getTgSettings());
  run('UPDATE tg_sources SET sample_ready=1,sample_cursor=?',packet.nextCursor);
  return packet;
}
function elapsed(hours=24,at=Date.now()) {
  run('UPDATE tg_sources SET observed_seconds=?,observation_tick_at=?,evaluated_at=0',hours*3600,at);
}

describe('параметры и автоматическое наблюдение',()=>{
  it('старые настройки получают совместимые пороги',()=>{
    expect(tgSettingsSchema.parse({})).toMatchObject({autoSelectSources:true,sourceMinMembers:500,sourceHistoryDays:7,sourceObservationHours:24,sourceMaxObservationHours:72});
    for(const patch of [{sourceMinMembers:-1},{sourceHistoryDays:31},{sourceObservationHours:0},{sourceObservationHours:73,sourceMaxObservationHours:72},{sourceMinOrders:0},{sourceMinMessages:0},{sourceMaxIdleHours:0},{sourceEvaluationMinutes:0},{sourceObservationSlots:11}])expect(tgSettingsSchema.safeParse({...settings,...patch}).success).toBe(false);
  });
  it('передаёт на наблюдение только свободное число кандидатов',()=>{
    addSource({username:'second_test'});saveTgSettings({...settings,sourceObservationSlots:1});
    expect(selectionUsernames(getTgSettings())).toEqual(['orders_test']);
    expect(listSources().find(s=>s.username==='second_test')?.selection_state).toBe('pending');
    saveTgSettings({...getTgSettings(),enabled:false});expect(selectionUsernames(getTgSettings())).toEqual(['orders_test']);
  });
  it('не включает кандидата до конца испытательного срока',()=>{
    const remote=start();samples();evaluateSources(remote,getTgSettings());
    expect(source()).toMatchObject({state:'candidate',selection_state:'observing'});expect(listLeads()).toHaveLength(0);
    expect(source().selection_reason).toContain('24 ч');
  });
  it('одобряет качественный чат и догружает свежие заказы без сдвига общего курсора',()=>{
    const remote=start();const packet=samples();elapsed();evaluateSources(remote,getTgSettings());
    expect(source()).toMatchObject({state:'enabled',selection_state:'approved',backfill_cursor:0});
    expect(JSON.parse(source().quality_metrics!).orders).toBe(3);
    const cursor=meta('tg_cursor_1000');
    const snapshot=source();ingestFeed(packet,getTgSettings(),{advanceCursor:false});finishSourceScan(snapshot,packet);
    expect(listLeads()).toHaveLength(3);expect(meta('tg_cursor_1000')).toBe(cursor);expect(source().backfill_cursor).toBeNull();
  });
  it('отключает маленький чат, сохраняет причину и не возвращает из поиска',()=>{
    const remote=status();remote.sources[0].participantsCount=499;start(remote);evaluateSources(remote,getTgSettings());
    expect(source()).toMatchObject({state:'excluded',selection_state:'rejected'});expect(source().selection_reason).toContain('499');
    expect(addSource({username:'https://t.me/ORDERS_TEST'})).toBe(false);
    saveTgSettings({...settings,sourceMinMembers:0});selectionUsernames(getTgSettings());
    expect(source().state).toBe('excluded');
  });
});

describe('качество, выборка и повторная оценка',()=>{
  it('одобряет шумный чат с достаточным числом свежих заказов',()=>{
    const remote=start();samples(3,100,0);elapsed();evaluateSources(remote,getTgSettings());
    expect(source()).toMatchObject({state:'enabled',selection_state:'approved'});
  });
  it('отключает чат без заказов после достаточной выборки',()=>{
    const remote=start();samples(0,0,10);elapsed();evaluateSources(remote,getTgSettings());
    expect(source().selection_reason).toContain('заказов 0');expect(source().state).toBe('excluded');
  });
  it('продлевает наблюдение при малой выборке, затем отклоняет по максимальному сроку',()=>{
    const remote=start();samples(2,0,0);elapsed();evaluateSources(remote,getTgSettings());
    expect(source().state).toBe('candidate');expect(source().selection_reason).toContain('продлено');
    elapsed(72);evaluateSources(remote,getTgSettings());expect(source().state).toBe('excluded');
  });
  it('не считает 100 одинаковых репостов сотней заказов',()=>{
    start();ingestFeed(feed(Array.from({length:100},(_,i)=>message(i+1,'Нужен сайт для кафе'))),getTgSettings());
    expect(sourceMetrics(source(),ACCOUNT,getTgSettings())).toMatchObject({messages:1,orders:1});
    expect(listLeads()).toHaveLength(0);
  });
  it('правка меняет статистику, старый снимок не отменяет правку',()=>{
    start();ingestFeed(feed([message(1)]),getTgSettings());
    ingestFeed(feed([{...message(1,'Делаю лендинги под ключ'),seq:2,editedAt:new Date().toISOString()}]),getTgSettings());
    ingestFeed(feed([{...message(1),seq:3}]),getTgSettings());
    expect(sourceMetrics(source(),ACCOUNT,getTgSettings())).toMatchObject({messages:1,orders:0,ads:1});
    expect(all('PRAGMA table_info(tg_source_samples)').some(r=>r.name==='text')).toBe(false);
  });
  it('сравнивает абсолютное число заказов с выбранным порогом',()=>{
    const remote=start();samples(3,6,1);elapsed();
    evaluateSources(remote,getTgSettings());expect(source().state).toBe('enabled');
    saveTgSettings({...getTgSettings(),sourceMinOrders:4});evaluateSources(remote,getTgSettings());
    expect(source()).toMatchObject({state:'excluded',selection_state:'rejected'});
    expect(source().selection_reason).toContain('заказов 3, минимум 4');
  });
  it('не требует лишних сообщений, когда свежих заказов уже достаточно',()=>{
    const remote=start();samples(3,0,0);elapsed();evaluateSources(remote,getTgSettings());
    expect(source()).toMatchObject({state:'enabled',selection_state:'approved'});
  });
  it('останавливает ранее одобренный источник, если перестали приходить свежие сообщения',()=>{
    const remote=start();samples();elapsed();evaluateSources(remote,getTgSettings());
    expect(source().state).toBe('enabled');
    run('UPDATE tg_source_samples SET published_at=?',new Date(Date.now()-80*3600_000).toISOString());
    run('UPDATE tg_sources SET evaluated_at=0');evaluateSources(remote,getTgSettings());
    expect(source().state).toBe('excluded');expect(source().selection_reason).toContain('Нет свежей активности');
  });
});

describe('неполные данные и ручные решения',()=>{
  it.each(['offline','flood','public_limit','history','window'])('не считает %s плохой активностью',kind=>{
    const remote=start();samples();elapsed(24);run('UPDATE tg_sources SET observation_tick_at=?',Date.now()-86400_000);
    if(kind==='offline')remote.online=false;
    if(kind==='flood')remote.retryAt=Date.now()/1000+100;
    if(kind==='public_limit')remote.sources[0].reason='public_limit';
    if(kind==='history')remote.sources[0].historyReady=false;
    if(kind==='window')remote.windowHours=24;
    evaluateSources(remote,getTgSettings());expect(source().state).toBe('candidate');expect(source().observed_seconds).toBe(24*3600);
  });
  it('долгое отсутствие worker не добавляется к времени наблюдения',()=>{
    const remote=start();samples();run('UPDATE tg_sources SET observation_tick_at=?',Date.now()-86400_000);
    evaluateSources(remote,getTgSettings());expect(source().observed_seconds).toBe(0);
  });
  it('не считает неизвестный размер нулём и допускает явное отключение порога',()=>{
    const remote=status();remote.sources[0].participantsCount=null;start(remote);samples();elapsed();evaluateSources(remote,getTgSettings());
    expect(source().state).toBe('candidate');expect(source().selection_reason).toContain('неизвестно');
    saveTgSettings({...getTgSettings(),sourceMinMembers:0});evaluateSources(remote,getTgSettings());expect(source().state).toBe('enabled');
  });
  it('недоступный источник помнит причину и не занимает место нового кандидата',()=>{
    const remote=start();remote.sources[0].mode='unavailable';remote.sources[0].reason='ChannelPrivateError';
    evaluateSources(remote,getTgSettings());expect(source()).toMatchObject({state:'excluded',selection_state:'blocked'});
    expect(source().selection_reason).toContain('недоступен');expect(selectionUsernames(getTgSettings())).toEqual([]);
  });
  it('соблюдает ручное включение и исключение, допускает явный возврат на автоотбор',()=>{
    updateSource(source().id,{state:'enabled'});const remote=status();remote.sources[0].participantsCount=1;
    syncSourceStatus(remote);refreshSelectionContext(remote,getTgSettings());evaluateSources(remote,getTgSettings());
    expect(source().state).toBe('enabled');
    updateSource(source().id,{state:'excluded'});expect(selectionUsernames(getTgSettings())).toEqual([]);
    updateSource(source().id,{autoSelect:true});expect(selectionUsernames(getTgSettings())).toEqual(['orders_test']);
    syncSourceStatus(remote);refreshSelectionContext(remote,getTgSettings());evaluateSources(remote,getTgSettings());expect(source().state).toBe('excluded');
  });
  it('сбрасывает наблюдение и статистику при смене аккаунта',()=>{
    const remote=start();samples();elapsed();evaluateSources(remote,getTgSettings());
    const next={...remote,accountId:2000};refreshSelectionContext(next,getTgSettings());
    expect(source()).toMatchObject({state:'candidate',observed_seconds:0,sample_ready:0,selection_account_id:2000});
    expect(sourceMetrics(source(),2000,getTgSettings()).messages).toBe(0);
  });
  it('изменение ключевых слов требует нового чтения истории',()=>{
    start();samples();elapsed();saveTgSettings({...getTgSettings(),keywords:['лендинг']});
    expect(source()).toMatchObject({sample_ready:0,sample_cursor:0,observed_seconds:0});expect(all('SELECT * FROM tg_source_samples')).toHaveLength(0);
  });
});

it('worker сам подключает кандидата для наблюдения и получает статистику, не создавая заявок',async()=>{
  vi.stubEnv('LEADFIND_BRIDGE_TOKEN','t'.repeat(48));
  const requests:{url:string;body:unknown}[]=[];
  const remote=status();const packet=feed([message(1),message(2,'Делаю лендинги под ключ')]);
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    requests.push({url:String(url),body:init.body?JSON.parse(String(init.body)):null});
    return new Response(JSON.stringify(String(url).includes('/config')?remote:packet));
  });
  const stop=startTgMonitor(()=>true);
  try {
    await vi.waitFor(()=>expect(source().sample_ready).toBe(1));
    expect(requests[0].body).toMatchObject({sources:['orders_test'],windowHours:168});
    expect(requests.some(r=>r.url.includes('source=orders_test'))).toBe(true);
    expect(listLeads()).toHaveLength(0);expect(sourceMetrics(source(),ACCOUNT,getTgSettings())).toMatchObject({messages:2,orders:1,ads:1});
  } finally {stop();}
});

it('не одобряет активный чат, в котором подходящие заказы давно закончились',()=>{
  const remote=start();samples();elapsed();
  run("UPDATE tg_source_samples SET published_at=? WHERE kind='order'",new Date(Date.now()-80*3600_000).toISOString());
  evaluateSources(remote,getTgSettings());
  expect(source().state).toBe('excluded');expect(source().selection_reason).toContain('нет заказов свежее 72 ч');
});

it('worker ждёт обработки пакетов статистики до полной оценки источников',async()=>{
  const remote=start();samples();elapsed();remote.lastSeq=1000;
  vi.stubEnv('LEADFIND_BRIDGE_TOKEN','t'.repeat(48));
  vi.stubGlobal('fetch',async(url:string)=>new Response(JSON.stringify(String(url).includes('/config')?remote:feed([message(11)]))));
  const stop=startTgMonitor(()=>true);
  try {
    await vi.waitFor(()=>expect(meta('tg_cursor_1000')).toBe('11'));
    expect(source().state).toBe('candidate');
  } finally {stop();}
});

it('настройки во время сканирования не позволяют записать курсор непроверенной статистики',async()=>{
  const remote=status();vi.stubEnv('LEADFIND_BRIDGE_TOKEN','t'.repeat(48));
  let scanned=false;
  vi.stubGlobal('fetch',async(url:string)=>{
    if(String(url).includes('/config')) return new Response(JSON.stringify(remote));
    if(String(url).includes('source=')) {
      scanned=true;saveTgSettings({...getTgSettings(),keywords:['лендинг']});
    }
    return new Response(JSON.stringify(feed([message(1)])));
  });
  const stop=startTgMonitor(()=>true);
  try {await vi.waitFor(()=>expect(scanned).toBe(true));expect(source().sample_ready).toBe(0);}
  finally {stop();}
});

it('сохраняет исключение по chat ID, даже если источник сменил username',()=>{
  const remote=status();remote.sources[0].participantsCount=19;start(remote);evaluateSources(remote,getTgSettings());
  expect(source().state).toBe('excluded');
  expect(addSource({username:'renamed_orders'})).toBe(true);
  syncSourceStatus({...remote,sources:[{...remote.sources[0],username:'renamed_orders',participantsCount:1000}]});
  const renamed=listSources().find(s=>s.username==='renamed_orders')!;
  expect(renamed.state).toBe('excluded');expect(renamed.selection_reason).toContain('уже был исключён');
  expect(selectionUsernames(getTgSettings())).toEqual([]);
  updateSource(renamed.id,{state:'enabled'});
  syncSourceStatus({...remote,sources:[{...remote.sources[0],username:'renamed_orders'}]});
  expect(listSources().find(s=>s.id===renamed.id)?.state).toBe('enabled');
  updateSource(renamed.id,{autoSelect:true});
  syncSourceStatus({...remote,sources:[{...remote.sources[0],username:'renamed_orders',participantsCount:1000}]});
  expect(listSources().find(s=>s.id===renamed.id)?.state).toBe('candidate');
});

it('новые метаданные размера немедленно снимают устаревшую причину ожидания',()=>{
  const remote=status();remote.sources[0].participantsCount=null;start(remote);samples();elapsed();evaluateSources(remote,getTgSettings());
  expect(source().selection_reason).toContain('неизвестно');
  remote.sources[0].participantsCount=1000;syncSourceStatus(remote);evaluateSources(remote,getTgSettings());
  expect(source().state).toBe('enabled');expect(source().selection_reason).toContain('Подходит');
});

it('просроченное измерение числа участников не является причиной отказа',()=>{
  const remote=status();remote.sources[0].participantsCount=19;remote.sources[0].checkedAt=Date.now()/1000-25*3600;
  start(remote);samples();elapsed();evaluateSources(remote,getTgSettings());
  expect(source().state).toBe('candidate');expect(source().selection_reason).toContain('неизвестно');
});

it('при смене критериев одобренный чат проходит новую проверку, отключение автоотбора не выключает сбор из него',()=>{
  const remote=start();samples();elapsed();evaluateSources(remote,getTgSettings());expect(source().state).toBe('enabled');
  saveTgSettings({...getTgSettings(),autoSelectSources:false});expect(source().state).toBe('enabled');
  saveTgSettings({...getTgSettings(),autoSelectSources:true,keywords:['лендинг']});
  expect(source()).toMatchObject({state:'candidate',selection_state:'observing',sample_ready:0,observed_seconds:0});
});

describe('отмена процентных ограничений',()=>{
  it('старые процентные настройки игнорируются и не возвращаются в параметры',()=>{
    const parsed=tgSettingsSchema.parse({...settings,sourceMinOrderPercent:100,sourceMaxAdPercent:0});
    expect(parsed).not.toHaveProperty('sourceMinOrderPercent');expect(parsed).not.toHaveProperty('sourceMaxAdPercent');
    saveTgSettings({...settings,sourceMinOrderPercent:100,sourceMaxAdPercent:0});
    const remote=start();samples(3,100,0);elapsed();evaluateSources(remote,getTgSettings());
    expect(source().state).toBe('enabled');
    expect(sourceMetrics(source(),ACCOUNT,getTgSettings())).not.toHaveProperty('orderPercent');
    expect(sourceMetrics(source(),ACCOUNT,getTgSettings())).not.toHaveProperty('adPercent');
  });
  it('миграция убирает старые поля и пересматривает только процентные причины отказа',async()=>{
    const {retireSourcePercentages}=await import('../src/lib/tg-leads/retire-percentages');
    const first=source();addSource({username:'bad_orders'});addSource({username:'manual_source'});
    run("UPDATE tg_sources SET state='excluded',selection_state='rejected',selection_reason=?,observed_seconds=86400,quality_metrics=? WHERE id=?",
      'Автоотбор за 7 дн: доля заказов 2.0%, минимум 5%; реклама 90.0%, максимум 60%',
      JSON.stringify({messages:100,orders:3,orderPercent:3,adPercent:90}),first.id);
    run("UPDATE tg_sources SET state='excluded',selection_state='rejected',selection_reason=? WHERE username='bad_orders'",
      'Автоотбор за 7 дн: заказов 0, минимум 3; реклама 100.0%, максимум 60%');
    updateSource(listSources().find(s=>s.username==='manual_source')!.id,{state:'excluded'});
    run("UPDATE app_meta SET value=? WHERE key='tg_settings'",JSON.stringify({...settings,keywords:['лендинг'],sourceMinOrderPercent:5,sourceMaxAdPercent:60}));
    run("DELETE FROM app_meta WHERE key='tg_source_count_policy_v1'");
    retireSourcePercentages(db);
    const revived=listSources().find(s=>s.id===first.id)!;
    expect(revived).toMatchObject({state:'candidate',selection_state:'pending',observed_seconds:86400});
    expect(JSON.parse(revived.quality_metrics!)).toEqual({messages:100,orders:3});
    const rejected=listSources().find(s=>s.username==='bad_orders')!;
    expect(rejected.state).toBe('excluded');expect(rejected.selection_reason).toBe('Автоотбор за 7 дн: заказов 0, минимум 3');
    expect(listSources().find(s=>s.username==='manual_source')?.state).toBe('excluded');
    const stored=JSON.parse(meta('tg_settings')!);
    expect(stored.keywords).toEqual(['лендинг']);expect(stored.enabled).toBe(true);
    expect(stored).not.toHaveProperty('sourceMinOrderPercent');expect(stored).not.toHaveProperty('sourceMaxAdPercent');
    updateSource(revived.id,{state:'excluded'});retireSourcePercentages(db);
    expect(listSources().find(s=>s.id===first.id)?.state).toBe('excluded');
  });
});
