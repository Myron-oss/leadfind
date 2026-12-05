import { createHash } from "node:crypto";
import { all, one, run, tx } from "../db";
import type { Classification } from "./classify";
import type { TgSettings } from "./settings";
import type { MonitorFeed, MonitorMessage, MonitorStatus, TgSource } from "./types";

export type SourceMetrics = {
  messages: number; orders: number; ads: number;
  lastMessageAt: string | null; lastOrderAt: string | null; observedHours: number;
};

/** Вызывается внутри транзакции пакета. Текст рекламы здесь не сохраняется. */
export function recordSourceSample(accountId: number, m: MonitorMessage, classification: Classification, settings: TgSettings, sourceEligible?: boolean) {
  const published = Date.parse(m.publishedAt);
  if (published < Date.now() - settings.sourceHistoryDays * 86400_000 || published > Date.now() + 60_000) return;
  if (!(sourceEligible ?? !!one("SELECT 1 FROM tg_sources WHERE username=? AND state IN ('candidate','enabled')", m.sourceUsername))) return;
  const normalized = m.text.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
  const hash = createHash("sha256").update(normalized || `empty:${m.chatId}:${m.messageId}`).digest("hex");
  run(`INSERT INTO tg_source_samples(account_id,chat_id,message_id,source_username,text_hash,kind,published_at,edited_at)
       VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id,chat_id,message_id) DO UPDATE SET
       source_username=excluded.source_username,text_hash=excluded.text_hash,kind=excluded.kind,
       published_at=excluded.published_at,edited_at=excluded.edited_at
       WHERE (tg_source_samples.edited_at IS NULL OR excluded.edited_at>=tg_source_samples.edited_at)
         AND (tg_source_samples.source_username IS NOT excluded.source_username OR tg_source_samples.text_hash IS NOT excluded.text_hash
           OR tg_source_samples.kind IS NOT excluded.kind OR tg_source_samples.published_at IS NOT excluded.published_at OR tg_source_samples.edited_at IS NOT excluded.edited_at)`,
    accountId,m.chatId,m.messageId,m.sourceUsername,hash,classification.kind,new Date(m.publishedAt).toISOString(),m.editedAt?new Date(m.editedAt).toISOString():null);
}

export function sourceMetrics(source: TgSource, accountId: number, settings: TgSettings, at = Date.now()): SourceMetrics {
  const metrics = one<{messages:number;orders:number;ads:number;lastMessageAt:string|null;lastOrderAt:string|null}>(
    `SELECT count(*) messages,coalesce(sum(is_order),0) orders,coalesce(sum(is_ad),0) ads,
       max(latest) lastMessageAt,max(CASE WHEN is_order=1 THEN latest END) lastOrderAt FROM (
       SELECT max(published_at) latest,max(kind='order') is_order,max(kind='ad') is_ad
       FROM tg_source_samples WHERE account_id=? AND source_username=? AND published_at>=?
       GROUP BY text_hash)`, accountId,source.username,new Date(at-settings.sourceHistoryDays*86400_000).toISOString())!;
  return {...metrics,observedHours:source.observed_seconds/3600};
}

/** Ручные паузы/исключения никогда не превращаются в автоматическое включение. */
export function selectionUsernames(settings: TgSettings) {
  return tx(()=>{
    if(!settings.enabled || !settings.autoSelectSources) {
      run("UPDATE tg_sources SET observation_tick_at=0 WHERE observation_tick_at<>0");
      return all<{username:string}>("SELECT username FROM tg_sources WHERE state='enabled' ORDER BY id").map(s=>s.username);
    }
    const candidates=all<TgSource>(`SELECT * FROM tg_sources WHERE state='candidate' AND selection_manual=0
      ORDER BY CASE selection_state WHEN 'observing' THEN 0 ELSE 1 END,score DESC,id`);
    const selected=candidates.slice(0,settings.sourceObservationSlots);
    for(const source of candidates) {
      const active=selected.some(s=>s.id===source.id);
      const state=active?'observing':'pending';
      const reason=active?(source.selection_state==='observing'?source.selection_reason:'Ожидает проверки Telegram'):'Ожидает свободного места для наблюдения';
      if(source.selection_state!==state || source.selection_reason!==reason || !active && source.observation_tick_at!==0)
        run("UPDATE tg_sources SET selection_state=?,selection_reason=?,observation_tick_at=CASE WHEN ?=1 THEN observation_tick_at ELSE 0 END WHERE id=?",state,reason,Number(active),source.id);
    }
    return [...all<{username:string}>("SELECT username FROM tg_sources WHERE state='enabled' ORDER BY id").map(s=>s.username),...selected.map(s=>s.username)].slice(0,500);
  });
}

export function refreshSelectionContext(status: MonitorStatus, settings: TgSettings) {
  if(status.accountId==null) return;
  const stream=status.streamId??'';
  tx(()=>{
    for(const source of all<TgSource>("SELECT * FROM tg_sources WHERE state IN ('candidate','enabled') AND selection_manual=0")) {
      if(source.selection_account_id===status.accountId && source.sample_stream_id===stream) continue;
      run("DELETE FROM tg_source_samples WHERE account_id=? AND source_username=?",status.accountId,source.username);
      run(`UPDATE tg_sources SET selection_account_id=?,sample_stream_id=?,sample_cursor=0,sample_ready=0,
        observed_seconds=0,observation_tick_at=0,evaluated_at=0,quality_metrics=NULL,backfill_cursor=NULL,
        state=CASE WHEN selection_state='approved' THEN 'candidate' ELSE state END,
        selection_state=CASE WHEN state='enabled' THEN 'observing' WHEN selection_state='pending' THEN 'pending' ELSE 'observing' END,
        selection_reason='Ожидает истории текущего аккаунта' WHERE id=?`,status.accountId,stream,source.id);
    }
  });
}

export function evaluateSources(status: MonitorStatus, settings: TgSettings, at = Date.now()) {
  return tx(()=>{
    const online=settings.enabled && settings.autoSelectSources && status.online && status.accountId!=null && status.retryAt*1000<=at
      && (status.windowHours??0)>=settings.sourceHistoryDays*24;
    const sources=all<TgSource>("SELECT * FROM tg_sources WHERE state IN ('candidate','enabled') AND selection_manual=0 AND selection_state<>'pending'");
    for(const source of sources) {
      const remote=status.sources.find(r=>r.username===source.username);
      if(!online || !remote?.enabled || remote.reason || !['member','public_not_member'].includes(remote.mode)) {
        run("UPDATE tg_sources SET observation_tick_at=0,evaluated_at=0 WHERE id=?",source.id);
        if(online && remote?.mode==='unavailable' && remote.checkedAt>0) {
          run("UPDATE tg_sources SET state='excluded',selection_state='blocked',selection_reason='Источник недоступен для проверки. Автоматически повторно не добавляется' WHERE id=?",source.id);
        }
        continue;
      }
      const reject=(reason:string)=>{
        run("UPDATE tg_sources SET state='excluded',selection_state='rejected',selection_reason=?,observation_tick_at=0,backfill_cursor=NULL,evaluated_at=?,updated_at=? WHERE id=?",reason,at,new Date(at).toISOString(),source.id);
        run("UPDATE tg_leads SET status='hidden' WHERE source_username=? AND status='new'",source.username);
      };
      const memberCount=remote.checkedAt>0 && at-remote.checkedAt*1000<=86400_000?source.participants_count:null;
      if(memberCount!=null && memberCount<settings.sourceMinMembers) {
        reject(`Мало участников: ${memberCount}, минимум ${settings.sourceMinMembers}`);continue;
      }
      // Неполная история, старый снимок и ожидание лимитов не считаются отсутствием активности.
      if(!remote.historyReady || !source.sample_ready || !remote.historySyncedAt || at-remote.historySyncedAt*1000>Math.max(600_000,settings.sourceEvaluationMinutes*120_000)) {
        run("UPDATE tg_sources SET observation_tick_at=0,evaluated_at=0,selection_reason=? WHERE id=?",remote.historyReady?'Загрузка статистики сообщений':'Ожидает полного чтения истории',source.id);continue;
      }
      const gap=source.observation_tick_at?(at-source.observation_tick_at)/1000:0;
      const seconds=gap>0 && gap<=60?gap:0;
      source.observed_seconds+=seconds;
      run("UPDATE tg_sources SET observed_seconds=?,observation_tick_at=? WHERE id=?",source.observed_seconds,at,source.id);
      if(source.evaluated_at && at-source.evaluated_at<settings.sourceEvaluationMinutes*60_000) continue;
      const metrics=sourceMetrics(source,status.accountId!,settings,at);
      run("UPDATE tg_sources SET evaluated_at=?,quality_metrics=? WHERE id=?",at,JSON.stringify(metrics),source.id);
      if(memberCount==null && settings.sourceMinMembers>0) {
        if(metrics.observedHours>=settings.sourceMaxObservationHours) run("UPDATE tg_sources SET state='excluded',selection_state='blocked',selection_reason='Не удалось определить число участников за срок наблюдения',observation_tick_at=0 WHERE id=?",source.id);
        else run("UPDATE tg_sources SET selection_reason='Число участников неизвестно — источник не может пройти порог размера' WHERE id=?",source.id);
        continue;
      }
      if(metrics.lastMessageAt && at-Date.parse(metrics.lastMessageAt)>settings.sourceMaxIdleHours*3600_000) {
        reject(`Нет свежей активности: последнее сообщение ${metrics.lastMessageAt.slice(0,10)}, предел ${settings.sourceMaxIdleHours} ч`);continue;
      }
      if(metrics.observedHours<settings.sourceObservationHours) {
        run("UPDATE tg_sources SET selection_reason=? WHERE id=?",`Наблюдение: ${metrics.observedHours.toFixed(1)} из ${settings.sourceObservationHours} ч`,source.id);continue;
      }
      if(metrics.orders<settings.sourceMinOrders && metrics.messages<settings.sourceMinMessages && metrics.observedHours<settings.sourceMaxObservationHours) {
        run("UPDATE tg_sources SET selection_reason=? WHERE id=?",`Мало данных: ${metrics.messages} уникальных сообщений. Наблюдение продлено до ${settings.sourceMaxObservationHours} ч`,source.id);continue;
      }
      const failures:string[]=[];
      if(metrics.orders<settings.sourceMinOrders) failures.push(`заказов ${metrics.orders}, минимум ${settings.sourceMinOrders}`);
      if(metrics.lastOrderAt && at-Date.parse(metrics.lastOrderAt)>settings.sourceMaxOrderAgeHours*3600_000) failures.push(`нет заказов свежее ${settings.sourceMaxOrderAgeHours} ч`);
      if(failures.length) {reject(`Автоотбор за ${settings.sourceHistoryDays} дн: ${failures.join('; ')}`);continue;}
      run(`UPDATE tg_sources SET state='enabled',review='orders',selection_state='approved',selection_reason=?,
        backfill_cursor=CASE WHEN selection_state='approved' THEN backfill_cursor ELSE 0 END WHERE id=?`,
        `Подходит: ${metrics.orders} уникальных заказов из ${metrics.messages} сообщений за ${settings.sourceHistoryDays} дн`,source.id);
    }
  });
}

export function sourceScanTarget() {
  return one<TgSource>(`SELECT * FROM tg_sources WHERE selection_manual=0 AND state IN ('candidate','enabled')
    AND selection_state IN ('observing','approved') AND history_ready=1 AND (sample_ready=0 OR backfill_cursor IS NOT NULL)
    ORDER BY CASE WHEN sample_ready=0 THEN 0 ELSE 1 END,id LIMIT 1`);
}

export function finishSourceScan(source: TgSource, feed: MonitorFeed) {
  const current=one<TgSource>("SELECT * FROM tg_sources WHERE id=?",source.id);
  if(!current || current.selection_manual || !['candidate','enabled'].includes(current.state) || current.sample_stream_id!==(feed.streamId??'')) return;
  if(!source.sample_ready) run("UPDATE tg_sources SET sample_cursor=?,sample_ready=? WHERE id=?",feed.nextCursor,Number(feed.items.length<500),source.id);
  else run("UPDATE tg_sources SET backfill_cursor=? WHERE id=?",feed.items.length<500?null:feed.nextCursor,source.id);
}
