import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {all,getDb,one,openDb,run,setDb} from '../src/lib/db';
import {addSource,getTgSettings,ingestFeed,listSources,meta,purgeTg,saveTgSettings,setMeta,syncSourceStatus,updateSource} from '../src/lib/tg-leads/repo';
import {selectionUsernames,sourceMetrics} from '../src/lib/tg-leads/quality';
import type {MonitorStatus} from '../src/lib/tg-leads/types';

const changes=()=>one<{n:number}>('SELECT total_changes() n')!.n;
const at=Date.parse('2026-12-04T12:00:00Z');
beforeEach(()=>{setDb(openDb(':memory:'));vi.useFakeTimers();vi.setSystemTime(at);saveTgSettings({});addSource({username:'orders_test'});});
afterEach(()=>{getDb().close();setDb(null);vi.useRealTimers();});

describe('БД Telegram: меньше записей без изменения данных',()=>{
  it('одинаковый курсор не пишет повторно, новый сохраняется сразу',()=>{
    setMeta('tg_cursor_1000','10');const before=changes();
    for(let i=0;i<20;i++)setMeta('tg_cursor_1000','10');
    expect(changes()).toBe(before);setMeta('tg_cursor_1000','11');
    expect(meta('tg_cursor_1000')).toBe('11');expect(changes()).toBe(before+1);
  });
  it('не переписывает одинаковый статус; изменение и очистка nullable-полей видны сразу',()=>{
    const status:MonitorStatus={accountId:1000,enabled:true,online:true,retryAt:0,sources:[{username:'orders_test',enabled:true,chatId:-100012,title:'Заказы',mode:'member',reason:null,checkedAt:10,participantsCount:600,historyReady:true,historySyncedAt:10}]};
    syncSourceStatus(status);const before=changes();
    for(let i=0;i<20;i++)syncSourceStatus(status);
    expect(changes()).toBe(before);
    status.sources[0]={...status.sources[0],title:'',participantsCount:null,reason:'offline',historyReady:false};syncSourceStatus(status);
    expect(listSources()[0]).toMatchObject({title:'Заказы',participants_count:null,reason:'offline',history_ready:0});
    status.sources[0].title='Новое название';syncSourceStatus(status);
    expect(listSources()[0].title).toBe('Новое название');
  });
  it('выбор тех же кандидатов не меняет записи; новые слоты применяются сразу',()=>{
    addSource({username:'second_test'});saveTgSettings({...getTgSettings(),sourceObservationSlots:1});
    const selected=selectionUsernames(getTgSettings()),before=changes();
    for(let i=0;i<20;i++)expect(selectionUsernames(getTgSettings())).toEqual(selected);
    expect(changes()).toBe(before);
    saveTgSettings({...getTgSettings(),sourceObservationSlots:2});
    expect(selectionUsernames(getTgSettings())).toHaveLength(2);
  });
  it('повтор пакета наблюдений не пишет в БД; новое состояние источника видно в следующем пакете',()=>{
    const m={seq:1,chatId:'-100012',messageId:1,sourceUsername:'orders_test',text:'Нужен сайт',publishedAt:new Date(at).toISOString(),editedAt:null,authorUsername:'alice',authorId:'42'};
    const feed={accountId:1000,streamId:'test',items:[m],nextCursor:1};
    ingestFeed(feed);const before=changes();
    for(let i=0;i<20;i++)ingestFeed(feed);
    expect(changes()).toBe(before);
    updateSource(listSources()[0].id,{state:'enabled'});
    expect(ingestFeed({...feed,items:[{...m,seq:2,messageId:2}],nextCursor:2})).toBe(1);
    updateSource(listSources()[0].id,{state:'paused'});
    expect(ingestFeed({...feed,items:[{...m,seq:3,messageId:3}],nextCursor:3})).toBe(0);
  });
  it('SQL-агрегация совпадает с прежним подсчётом, включая репосты разных категорий и аккаунты',()=>{
    const source=listSources()[0],settings=getTgSettings();
    expect(sourceMetrics(source,1000,settings,at)).toMatchObject({messages:0,orders:0,ads:0,lastMessageAt:null,lastOrderAt:null});
    for(let i=0;i<300;i++)run('INSERT INTO tg_source_samples VALUES(?,?,?,?,?,?,?,NULL)',i%5===0?2000:1000,'-100012',i,'orders_test',`hash:${i%19}`,i%3===0?'order':i%3===1?'ad':'offtopic',new Date(at-i*1000).toISOString());
    const rows=all<{latest:string;is_order:number;is_ad:number}>("SELECT max(published_at) latest,max(kind='order') is_order,max(kind='ad') is_ad FROM tg_source_samples WHERE account_id=1000 AND source_username='orders_test' AND published_at>=? GROUP BY text_hash",new Date(at-settings.sourceHistoryDays*86400_000).toISOString());
    const latest=(items:typeof rows)=>items.reduce<string|null>((v,r)=>!v||r.latest>v?r.latest:v,null);
    expect(sourceMetrics(source,1000,settings,at)).toEqual({messages:rows.length,orders:rows.filter(r=>r.is_order).length,ads:rows.filter(r=>r.is_ad).length,lastMessageAt:latest(rows),lastOrderAt:latest(rows.filter(r=>r.is_order)),observedHours:0});
  });
  it('очистка атомарна и не удаляет постоянные отметки исключения',()=>{
    run("INSERT INTO tg_source_samples VALUES(1000,'-100012',1,'orders_test','hash','ad','2020-01-01',NULL)");
    run("INSERT INTO tg_lead_marks VALUES('-100012',1,'2020-01-01')");
    run("INSERT INTO tg_search_log(day,query,engine,created_at) VALUES('2020-01-01','q','test','2020-01-01')");
    getDb().exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON tg_search_log BEGIN SELECT RAISE(ABORT,'cleanup failed'); END");
    expect(()=>purgeTg(at)).toThrow('cleanup failed');
    expect(one<{n:number}>('SELECT count(*) n FROM tg_source_samples')!.n).toBe(1);
    getDb().exec('DROP TRIGGER fail_cleanup');purgeTg(at);
    expect(one<{n:number}>('SELECT count(*) n FROM tg_source_samples')!.n).toBe(0);
    expect(one<{n:number}>('SELECT count(*) n FROM tg_lead_marks')!.n).toBe(1);
  });
  it('планы горячих запросов используют индексы без временной сортировки ленты',()=>{
    const plan=(sql:string,...args:(string|number)[])=>all<{detail:string}>('EXPLAIN QUERY PLAN '+sql,...args).map(r=>r.detail).join('\n');
    expect(plan("SELECT * FROM tg_leads WHERE status='saved' AND kind='order' ORDER BY id DESC LIMIT 100")).toContain('tg_leads_status_kind_id');
    expect(plan("SELECT * FROM tg_leads WHERE status='new' AND kind='order' ORDER BY id DESC LIMIT 100")).not.toContain('TEMP B-TREE');
    expect(plan('DELETE FROM tg_source_samples WHERE published_at<?','2026-01-01')).toContain('tg_samples_expiry');
    expect(plan('DELETE FROM tg_discovery_runs WHERE finished_at<?','2026-01-01')).toContain('tg_discovery_expiry');
    expect(plan("UPDATE tg_leads SET status='hidden' WHERE source_username=? AND status='new'",'orders_test')).toContain('tg_leads_source_new');
    expect(plan("UPDATE tg_leads SET status='hidden' WHERE author_user_id=? AND status='new'",'42')).toContain('tg_leads_author_new');
  });
});
