import { z } from "zod";
import { bridgeRequest } from "../telegram-bridge";
import { run, tx } from "../db";
import { getTgSettings, meta, setMeta, syncSourceStatus, ingestFeed, purgeTg } from "./repo";
import type { MonitorStatus } from "./types";
import { evaluateSources, finishSourceScan, refreshSelectionContext, selectionUsernames, sourceScanTarget } from "./quality";

const message=z.object({seq:z.number().int().nonnegative(),chatId:z.string().regex(/^-\d+$/),messageId:z.number().int().positive(),sourceUsername:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/),text:z.string().max(16384),publishedAt:z.iso.datetime({offset:true}),editedAt:z.iso.datetime({offset:true}).nullable(),authorUsername:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/).nullable(),authorId:z.string().regex(/^\d+$/).nullable().optional(),authorName:z.string().max(500).nullable().optional()});
const feedSchema=z.object({accountId:z.number().int().nullable(),streamId:z.string().nullable().optional(),items:z.array(message).max(500),nextCursor:z.number().int().nonnegative()});
/** Вызывается отдельным таймером даже во время долгого processRun. */
export function startTgMonitor(ownsLease:()=>boolean, request=bridgeRequest) {
  let busy=false;
  const tick=async()=>{
    if(busy || !ownsLease()) return;
    busy=true;
    try {
      purgeTg();
      const s=getTgSettings();
      // Сбор постоянно включён; состав источников и параметры синхронизируются отдельно.
      const status=await request<MonitorStatus>('PUT','/v1/monitor/config',{
        enabled:s.enabled,windowHours:s.autoSelectSources?Math.max(s.freshnessHours,s.sourceHistoryDays*24):s.freshnessHours,
        sources:selectionUsernames(s),
      });
      if(!ownsLease()) return;
      syncSourceStatus(status);
      if(status.sourceStatsVersion===1) refreshSelectionContext(status,s);
      if(s.enabled && status.accountId!=null) {
        const cursor=status.streamId && meta(`tg_stream_${status.accountId}`)!==status.streamId ? 0 : Number(meta(`tg_cursor_${status.accountId}`)??0);
        const feed=feedSchema.parse(await request('GET',`/v1/monitor/messages?after=${cursor}&limit=500`));
        if(!ownsLease() || feed.accountId!==status.accountId || feed.streamId!==status.streamId || feed.nextCursor<cursor || feed.items.some(m=>m.seq<=cursor||m.seq>feed.nextCursor)) return;
        ingestFeed(feed,getTgSettings());
      }
      const caughtUp=status.lastSeq==null || status.accountId!=null && Number(meta(`tg_cursor_${status.accountId}`)??0)>=status.lastSeq;
      if(status.sourceStatsVersion===1 && s.enabled && s.autoSelectSources && status.accountId!=null && caughtUp) {
        evaluateSources(status,getTgSettings());
        const scanSettings=getTgSettings();
        const source=status.online && status.retryAt*1000<=Date.now() && (status.windowHours??0)>=scanSettings.sourceHistoryDays*24?sourceScanTarget():undefined;
        if(source && status.sources.some(remote=>remote.username===source.username && remote.enabled && !remote.reason)) {
          const cursor=source.sample_ready?source.backfill_cursor!:source.sample_cursor;
          const feed=feedSchema.parse(await request('GET',`/v1/monitor/messages?source=${encodeURIComponent(source.username)}&after=${cursor}&limit=500`));
          if(JSON.stringify(scanSettings)!==JSON.stringify(getTgSettings())) return;
          if(!ownsLease() || feed.accountId!==status.accountId || feed.streamId!==status.streamId || feed.nextCursor<cursor
            || feed.items.some(m=>m.sourceUsername!==source.username || m.seq<=cursor || m.seq>feed.nextCursor)) return;
          tx(()=>{
            ingestFeed(feed,getTgSettings(),{advanceCursor:false});
            finishSourceScan(source,feed);
          });
          evaluateSources(status,getTgSettings());
        }
      }
      setMeta('tg_monitor_error',s.autoSelectSources && status.sourceStatsVersion!==1?'Для автоотбора перезапустите обновлённый Telegram-мост':'');
    } catch(e) {
      if(ownsLease()) {
        run("UPDATE tg_sources SET observation_tick_at=0 WHERE selection_manual=0");
        setMeta('tg_monitor_error',e instanceof Error?e.message:'Монитор недоступен');
      }
    } finally {busy=false;}
  };
  const timer=setInterval(()=>{void tick();},5000);
  void tick();
  return ()=>clearInterval(timer);
}
