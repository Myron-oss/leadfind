import type { DatabaseSync } from "node:sqlite";

const MIGRATION = 'tg_source_count_policy_v1';
function objectJson(raw:string):Record<string,unknown>|null {
  try {const value=JSON.parse(raw);return value && typeof value==='object' && !Array.isArray(value)?value:null;}
  catch {return null;}
}

/** Выполняется в общей транзакции миграций. Меняет только отменённые процентные ограничения. */
export function retireSourcePercentages(db:DatabaseSync) {
  if(db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(MIGRATION)) return;
  const stored=db.prepare("SELECT value FROM app_meta WHERE key='tg_settings'").get() as {value:string}|undefined;
  if(stored) {
    const settings=objectJson(stored.value);
    if(settings) {
      delete settings.sourceMinOrderPercent;delete settings.sourceMaxAdPercent;
      db.prepare("UPDATE app_meta SET value=? WHERE key='tg_settings'").run(JSON.stringify(settings));
    }
  }
  const rows=db.prepare('SELECT id,state,selection_state,selection_manual,selection_reason,quality_metrics FROM tg_sources').all() as {
    id:number;state:string;selection_state:string;selection_manual:number;selection_reason:string|null;quality_metrics:string|null;
  }[];
  for(const source of rows) {
    if(source.quality_metrics) {
      const metrics=objectJson(source.quality_metrics);
      if(metrics) {
        delete metrics.orderPercent;delete metrics.adPercent;
        db.prepare('UPDATE tg_sources SET quality_metrics=? WHERE id=?').run(JSON.stringify(metrics),source.id);
      }
    }
    if(source.state!=='excluded' || source.selection_state!=='rejected' || source.selection_manual || !source.selection_reason) continue;
    const prefix=source.selection_reason.match(/^Автоотбор за \d+ дн:\s*/u)?.[0];
    if(!prefix) continue;
    const failures=source.selection_reason.slice(prefix.length).split('; ');
    const remaining=failures.filter(reason=>!/^(?:доля заказов|реклама)\s+\d+(?:\.\d+)?%/u.test(reason));
    if(remaining.length===failures.length) continue;
    if(remaining.length) db.prepare('UPDATE tg_sources SET selection_reason=? WHERE id=?').run(prefix+remaining.join('; '),source.id);
    else db.prepare(`UPDATE tg_sources SET state='candidate',selection_state='pending',selection_reason='Процентные ограничения отменены — ожидает проверки числа и свежести заказов',
      evaluated_at=0,observation_tick_at=0,backfill_cursor=NULL WHERE id=?`).run(source.id);
  }
  db.exec("UPDATE tg_sources SET evaluated_at=0 WHERE selection_manual=0 AND state IN ('candidate','enabled')");
  db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?)').run(MIGRATION,'1');
}
