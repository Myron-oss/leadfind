// Только синтетические данные в памяти. Рабочая база и Telegram не используются.
// Запуск: node --import tsx scripts/benchmark-tg-db.ts
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {openDb} from '../src/lib/db';

const db=openDb(':memory:');
try {
  const names=['tg_leads_status_kind_id','tg_samples_expiry'];
  const indexes=names.map(name=>db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name)!.sql as string);
  db.exec('BEGIN');
  const lead=db.prepare(`INSERT INTO tg_leads(chat_id,message_id,source_username,text,published_at,kind,classification,status,created_at,updated_at)
    VALUES('-100012',?,'benchmark_test',?,?,'order','{}',?,'2026-12-04','2026-12-04')`);
  const sample=db.prepare("INSERT INTO tg_source_samples VALUES(1000,'-100012',?,?,?,'order',?,NULL)");
  for(let i=0;i<50_000;i++) {
    const date=i%100===0?'2020-01-01T00:00:00Z':'2026-12-04T00:00:00Z';
    lead.run(i,'Нужен сайт: синтетическая заявка '+i,date,i%2?'saved':'new');
    sample.run(i,`source_${i%100}`,`hash_${i}`,date);
  }
  db.exec('COMMIT');
  for(const name of names)db.exec(`DROP INDEX ${name}`);
  const queries=[
    {name:'saved feed',sql:"SELECT * FROM tg_leads WHERE status='saved' AND kind='order' ORDER BY id DESC LIMIT 100",args:[]},
    {name:'expiry lookup',sql:'SELECT count(*) count FROM tg_source_samples WHERE published_at<?',args:['2026-01-01']},
  ];
  function measure() {
    db.exec('ANALYZE');
    return queries.map(query=>{
      const statement=db.prepare(query.sql);
      for(let i=0;i<10;i++)statement.all(...query.args);
      const times=[];
      for(let i=0;i<30;i++){const t=performance.now();statement.all(...query.args);times.push(performance.now()-t);}
      times.sort((a,b)=>a-b);
      return {name:query.name,medianMs:Number(times[Math.floor(times.length/2)].toFixed(3)),rows:statement.all(...query.args),
        plan:db.prepare('EXPLAIN QUERY PLAN '+query.sql).all(...query.args).map(row=>row.detail)};
    });
  }
  const before=measure();
  indexes.forEach(sql=>db.exec(sql));
  const after=measure();
  for(let i=0;i<queries.length;i++) {
    assert.deepEqual(after[i].rows,before[i].rows);
    console.log(JSON.stringify({name:queries[i].name,syntheticRows:50_000,beforeMs:before[i].medianMs,afterMs:after[i].medianMs,
      beforePlan:before[i].plan,afterPlan:after[i].plan,resultsUnchanged:true}));
  }
} finally {db.close();}
