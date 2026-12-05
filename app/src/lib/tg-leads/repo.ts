import { z } from "zod";
import { all, one, run, tx, now } from "../db";
import { HttpError } from "../errors";
import { classify, matchesTerm, type Classification } from "./classify";
import { DEFAULT_TG_SETTINGS, tgSettingsSchema, leadStatusSchema, sourceStateSchema, sourceReviewSchema, type TgSettings, type SourceState } from "./settings";
import { canonicalUsername } from "./sources";
import type { MonitorFeed, MonitorStatus, TgLead, TgSource } from "./types";
import { recordSourceSample } from "./quality";

export function meta(key: string) { return one<{ value: string }>("SELECT value FROM app_meta WHERE key=?", key)?.value ?? null; }
export function setMeta(key: string, value: string) { run("INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE app_meta.value IS NOT excluded.value", key, value); }
export function getTgSettings(): TgSettings {
  const raw = meta("tg_settings");
  return raw ? tgSettingsSchema.parse(JSON.parse(raw)) : { ...DEFAULT_TG_SETTINGS };
}
/** Сохранить постоянно включённый сбор без изменения критериев и состояния источников. */
export function ensureTgCollectionEnabled(): TgSettings {
  return tx(() => {
    const settings = getTgSettings();
    setMeta("tg_settings", JSON.stringify(settings));
    return settings;
  });
}
export function saveTgSettings(input: unknown) {
  const s = tgSettingsSchema.parse(input);
  tx(() => {
    const previous = getTgSettings();
    setMeta("tg_settings", JSON.stringify(s));
    const criteria = (value:TgSettings) => JSON.stringify([value.keywords,value.exclusions,value.regions,value.sourceHistoryDays,value.autoSelectSources]);
    if(criteria(previous)!==criteria(s)) {
      run("DELETE FROM tg_source_samples");
      run(`UPDATE tg_sources SET sample_cursor=0,sample_ready=0,observed_seconds=0,observation_tick_at=0,
        evaluated_at=0,quality_metrics=NULL,backfill_cursor=NULL WHERE selection_manual=0 AND state IN ('candidate','enabled')`);
      if(s.autoSelectSources) run(`UPDATE tg_sources SET state='candidate',selection_state='observing',selection_reason='Критерии изменились — требуется новое наблюдение'
        WHERE selection_manual=0 AND state='enabled' AND selection_state='approved'`);
    } else run("UPDATE tg_sources SET evaluated_at=0 WHERE selection_manual=0");
    for (const row of all<{id:number;text:string;review:string|null}>("SELECT id,text,review FROM tg_leads")) {
      const c = classify(row.text, s);
      if (row.review) c.kind = row.review === "lead" ? "order" : "ad";
      const muted=s.exclusions.some(word=>matchesTerm(row.text,word,true));
      run("UPDATE tg_leads SET kind=?,classification=?,status=CASE WHEN status='new' AND ?=1 THEN 'hidden' ELSE status END WHERE id=?", c.kind, JSON.stringify(c), Number(muted), row.id);
    }
  });
  return s;
}
export function listSources() { return all<TgSource>("SELECT * FROM tg_sources ORDER BY CASE state WHEN 'enabled' THEN 0 WHEN 'candidate' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,score DESC,username"); }
export function addSource(input: { username: string; title?: string; snippet?: string; query?: string; url?: string; engine?: string; score?: number }): boolean {
  const username = canonicalUsername(input.username);
  if (!username) throw new HttpError(400, "Укажите публичный @username или ссылку t.me");
  // Исключения и пользовательские решения не обновляются результатом нового поиска.
  if (one("SELECT id FROM tg_sources WHERE username=?", username)) return false;
  if ((one<{n:number}>("SELECT count(*) n FROM tg_sources WHERE state<>'excluded'")?.n ?? 0) >= getTgSettings().targetSources) return false;
  const at = now();
  return Number(run("INSERT OR IGNORE INTO tg_sources(username,title,snippet,found_query,found_url,engine,score,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    username, input.title?.slice(0,300) ?? "", input.snippet?.slice(0,2000) ?? "", input.query ?? null, input.url ?? null, input.engine ?? "manual", input.score ?? 0, at, at).changes) > 0;
}
const sourcePatch = z.object({ state: sourceStateSchema.optional(), review: sourceReviewSchema.optional(), autoSelect:z.boolean().optional() }).strict()
  .refine(p=>p.state===undefined || p.autoSelect===undefined,{message:'Передайте либо ручное состояние, либо режим автоотбора',path:['autoSelect']});
export function updateSource(id: number, input: unknown) {
  const patch = sourcePatch.parse(input);
  const source = one<TgSource>("SELECT * FROM tg_sources WHERE id=?", id);
  if (!source) throw new HttpError(404, "Источник не найден");
  if(patch.autoSelect===true) {
    if(source.chat_id) run(`UPDATE tg_sources SET state='paused',selection_manual=1,selection_state='manual',
      selection_reason='Исключение этого чата отменено пользователем',updated_at=? WHERE chat_id=? AND id<>? AND state='excluded'`,now(),source.chat_id,id);
    run(`UPDATE tg_sources SET state='candidate',selection_manual=0,selection_state='pending',selection_reason='Возвращён на автоотбор',
      observed_seconds=0,observation_tick_at=0,evaluated_at=0,sample_cursor=0,sample_ready=0,quality_metrics=NULL,backfill_cursor=NULL,updated_at=? WHERE id=?`,now(),id);
    return;
  }
  run("UPDATE tg_sources SET state=?,review=?,updated_at=? WHERE id=?", patch.state ?? source.state, patch.review ?? source.review, now(), id);
  if(patch.state || patch.autoSelect===false) run("UPDATE tg_sources SET selection_manual=1,selection_state='manual',selection_reason=?,observation_tick_at=0,backfill_cursor=NULL WHERE id=?",
    patch.state==='excluded'?'Исключён вручную':patch.state==='paused'?'Приостановлен вручную':'Ручной выбор источника',id);
  if(patch.state==='excluded') run("UPDATE tg_leads SET status='hidden' WHERE source_username=? AND status='new'", source.username);
}
export function syncSourceStatus(status: MonitorStatus) {
  tx(() => {
    for (const source of status.sources) {
      const chatId=source.chatId==null?null:String(source.chatId);
      run(`UPDATE tg_sources SET chat_id=?,title=CASE WHEN ?<>'' THEN ? ELSE title END,mode=?,reason=?,checked_at=?,evaluated_at=CASE WHEN participants_count IS NOT ? THEN 0 ELSE evaluated_at END,participants_count=?,history_ready=?,history_synced_at=?
        WHERE username=? AND (chat_id IS NOT ? OR (?<>'' AND title IS NOT ?) OR mode IS NOT ? OR reason IS NOT ? OR checked_at IS NOT ? OR participants_count IS NOT ? OR history_ready IS NOT ? OR history_synced_at IS NOT ?)`,
        chatId,source.title,source.title,source.mode,source.reason,source.checkedAt,
        source.participantsCount??null,source.participantsCount??null,Number(source.historyReady??false),source.historySyncedAt??0,source.username,
        chatId,source.title,source.title,source.mode,source.reason,source.checkedAt,source.participantsCount??null,Number(source.historyReady??false),source.historySyncedAt??0);
      if(chatId) {
        const excluded=one<{selection_reason:string|null}>("SELECT selection_reason FROM tg_sources WHERE chat_id=? AND username<>? AND state='excluded' ORDER BY updated_at DESC LIMIT 1",chatId,source.username);
        if(excluded) run(`UPDATE tg_sources SET state='excluded',selection_state='rejected',selection_reason=?,observation_tick_at=0,backfill_cursor=NULL
          WHERE username=? AND selection_manual=0 AND state IN ('candidate','enabled')`,
          `Этот чат уже был исключён: ${excluded.selection_reason??'ручное исключение'}`,source.username);
      }
    }
    setMeta("tg_monitor_status", JSON.stringify({ ...status, syncedAt: now() }));
  });
}
export function ingestFeed(feed: MonitorFeed, settings = getTgSettings(), options:{advanceCursor?:boolean} = {}): number {
  if (feed.accountId == null) return 0;
  let count = 0;
  tx(() => {
    // Состояние источника не меняется внутри пакета; кеш живёт только до COMMIT.
    const sourceStates=new Map<string, SourceState | undefined>();
    const excludedAuthors=new Map<string,boolean>();
    for (const m of feed.items) {
      if(!sourceStates.has(m.sourceUsername)) sourceStates.set(m.sourceUsername,
        one<{state:SourceState}>("SELECT state FROM tg_sources WHERE username=?",m.sourceUsername)?.state);
      const state=sourceStates.get(m.sourceUsername);
      const classification = classify(m.text, settings);
      if(settings.enabled && settings.autoSelectSources) recordSourceSample(feed.accountId!,m,classification,settings,state==='candidate'||state==='enabled');
      if (!settings.enabled || state!=='enabled') continue;
      if (Date.parse(m.publishedAt) < Date.now() - settings.freshnessHours*3600_000) continue;
      if (one("SELECT 1 FROM tg_lead_marks WHERE chat_id=? AND message_id=?", m.chatId, m.messageId)) continue;
      if(m.authorId) {
        if(!excludedAuthors.has(m.authorId)) excludedAuthors.set(m.authorId,!!one("SELECT 1 FROM tg_excluded_users WHERE user_id=?",m.authorId));
        if(excludedAuthors.get(m.authorId)) continue;
      }
      const previous = one<{edited_at:string|null;review:string|null;status:string}>("SELECT edited_at,review,status FROM tg_leads WHERE chat_id=? AND message_id=?", m.chatId, m.messageId);
      if (previous?.edited_at && (!m.editedAt || Date.parse(previous.edited_at) > Date.parse(m.editedAt))) continue;
      const c = classification, at = now();
      const manuallyKept = previous?.review === 'lead' || !!previous && ['saved','in_work'].includes(previous.status);
      if (c.kind !== 'order' && !manuallyKept) {
        // В базу заявок попадают только явные заказы. Неоднозначное сообщение
        // можно заново проверить при правке: постоянную отметку оставляет только реклама.
        if(c.kind === 'ad') run("INSERT OR IGNORE INTO tg_lead_marks(chat_id,message_id,marked_at) VALUES(?,?,?)",m.chatId,m.messageId,at);
        run("DELETE FROM tg_leads WHERE chat_id=? AND message_id=?",m.chatId,m.messageId);
        continue;
      }
      const muted = settings.exclusions.some(word => matchesTerm(m.text, word, true));
      if (previous?.review) c.kind = previous.review === 'lead' ? 'order' : 'ad';
      run(`INSERT INTO tg_leads(chat_id,message_id,source_username,text,published_at,edited_at,author_username,author_user_id,author_name,kind,classification,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,message_id) DO UPDATE SET source_username=excluded.source_username,text=excluded.text,
        published_at=excluded.published_at,edited_at=excluded.edited_at,author_username=excluded.author_username,author_user_id=excluded.author_user_id,author_name=excluded.author_name,kind=excluded.kind,classification=excluded.classification,updated_at=excluded.updated_at`,
        m.chatId,m.messageId,m.sourceUsername,m.text,new Date(m.publishedAt).toISOString(),m.editedAt?new Date(m.editedAt).toISOString():null,m.authorUsername,m.authorId??null,m.authorName??null,c.kind,JSON.stringify(c),muted?'hidden':'new',at,at);
      count++;
    }
    // Данные и курсор атомарны: после падения ни потери пакета, ни повторной карточки.
    if(options.advanceCursor!==false) {
      setMeta(`tg_cursor_${feed.accountId}`, String(feed.nextCursor));
      if(feed.streamId) setMeta(`tg_stream_${feed.accountId}`,feed.streamId);
    }
  });
  return count;
}
export function isStale(lead: Pick<TgLead,"status"|"published_at">, freshnessHours: number, at = Date.now()) {
  return lead.status === "new" && Date.parse(lead.published_at) + freshnessHours*3600_000 <= at;
}
export function listLeads(options: { status?: string; kind?: string; q?: string; before?: number; limit?: number } = {}) {
  const settings = getTgSettings();
  const clauses: string[] = [], args: (string|number)[] = [];
  if (options.status && options.status !== "all") {
    if (options.status === "stale") { clauses.push("status='new' AND published_at<=?"); args.push(new Date(Date.now()-settings.freshnessHours*3600_000).toISOString()); }
    else if (options.status === "new") { clauses.push("status='new' AND published_at>?"); args.push(new Date(Date.now()-settings.freshnessHours*3600_000).toISOString()); }
    else { clauses.push("status=?"); args.push(leadStatusSchema.parse(options.status)); }
  }
  if (options.kind && options.kind !== "all") {
    if (options.kind === "relevant") clauses.push("kind IN ('order','maybe')");
    else { clauses.push("kind=?"); args.push(z.enum(["order","maybe","ad","vacancy","offtopic"]).parse(options.kind)); }
  }
  if (options.q) { clauses.push("(instr(lower(text),lower(?))>0 OR instr(lower(source_username),lower(?))>0)"); args.push(options.q.slice(0,200), options.q.slice(0,200)); }
  if (options.before) { clauses.push("id<?"); args.push(options.before); }
  type Raw = Omit<TgLead,"classification"|"stale"> & {classification:string};
  return all<Raw>(`SELECT * FROM tg_leads ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`, ...args, Math.min(options.limit ?? 100,200))
    .map(r => ({...r, classification:JSON.parse(r.classification) as Classification, stale:isStale(r,settings.freshnessHours)}));
}
export function changeLead(id: number, input: unknown) {
  const patch = z.object({status:leadStatusSchema.optional(),note:z.string().max(5000).optional()}).strict().parse(input);
  const lead = one<TgLead>("SELECT * FROM tg_leads WHERE id=?",id);
  if (!lead) throw new HttpError(404,"Заявка не найдена");
  run("UPDATE tg_leads SET status=?,note=?,updated_at=? WHERE id=?",patch.status ?? lead.status,patch.note ?? lead.note,now(),id);
}
export function deleteLead(id: number) {
  tx(() => {
    const lead = one<TgLead>("SELECT * FROM tg_leads WHERE id=?",id);
    if (!lead) throw new HttpError(404,"Заявка не найдена");
    run("INSERT OR IGNORE INTO tg_lead_marks(chat_id,message_id,marked_at) VALUES(?,?,?)",lead.chat_id,lead.message_id,now());
    run("DELETE FROM tg_leads WHERE id=?",id);
  });
}

/** Очистить автоматически собранный мусор; ручные сохранения и работу с клиентами сохранить. */
export function removeTgNonOrders() {
  return tx(() => {
    const settings = getTgSettings();
    let deleted = 0;
    for (const row of all<{id:number;text:string;review:string|null;status:string}>("SELECT id,text,review,status FROM tg_leads")) {
      const classification = classify(row.text, settings);
      if ((classification.kind !== 'order' || row.review === 'spam') && row.review !== 'lead' && !['saved','in_work'].includes(row.status)) {
        deleteLead(row.id);
        deleted++;
      } else {
        if (row.review === 'lead') classification.kind = 'order';
        run("UPDATE tg_leads SET kind=?,classification=? WHERE id=?",classification.kind,JSON.stringify(classification),row.id);
      }
    }
    return {deleted};
  });
}
export function purgeTg(at = Date.now()) {
  const s=getTgSettings();
  tx(()=>{
    run("DELETE FROM tg_source_samples WHERE published_at<?",new Date(at-s.sourceHistoryDays*86400_000).toISOString());
    run("DELETE FROM tg_leads WHERE status IN ('new','hidden') AND published_at<?",new Date(at-s.retentionDays*86400_000).toISOString());
    run("DELETE FROM tg_search_log WHERE day<?",new Date(at-90*86400_000).toISOString().slice(0,10));
    run("DELETE FROM tg_discovery_runs WHERE finished_at<?",new Date(at-90*86400_000).toISOString());
  });
}
export function reserveSearch(query: string, engine: string, at = new Date()) {
  return tx(() => {
    const day=at.toISOString().slice(0,10), s=getTgSettings();
    const n=one<{n:number}>("SELECT count(*) n FROM tg_search_log WHERE day=?",day)?.n ?? 0;
    if(n>=s.dailySearchLimit) return false;
    run("INSERT INTO tg_search_log(day,query,engine,created_at) VALUES(?,?,?,?)",day,query,engine,at.toISOString());
    return true;
  });
}

export const feedbackSchema = z.object({
  action:z.enum(['lead','spam','exclude_source','exclude_author','exclude_word']),
  word:z.string().trim().min(1).max(120).optional(),
}).strict();
export function leadFeedback(id:number,input:unknown) {
  const feedback=feedbackSchema.parse(input);
  return tx(()=>{
    const lead=one<Omit<TgLead,'classification'> & {classification:string}>('SELECT * FROM tg_leads WHERE id=?',id);
    if(!lead) throw new HttpError(404,'Заявка не найдена');
    if(feedback.action==='lead'||feedback.action==='spam') {
      const classification=JSON.parse(lead.classification) as Classification;
      classification.kind=feedback.action==='lead'?'order':'ad';
      run('UPDATE tg_leads SET status=?,review=?,kind=?,classification=?,updated_at=? WHERE id=?',feedback.action==='lead'?'saved':'hidden',feedback.action,classification.kind,JSON.stringify(classification),now(),id);
    } else if(feedback.action==='exclude_source') {
      const source=one<{id:number}>('SELECT id FROM tg_sources WHERE username=?',lead.source_username);
      if(!source) throw new HttpError(404,'Источник не найден');
      updateSource(source.id,{state:'excluded'});
    } else if(feedback.action==='exclude_author') {
      if(!lead.author_user_id) throw new HttpError(400,'У сообщения нет отправителя-пользователя');
      run('INSERT OR IGNORE INTO tg_excluded_users(user_id,name,username,created_at) VALUES(?,?,?,?)',lead.author_user_id,lead.author_name,lead.author_username,now());
      run("UPDATE tg_leads SET status='hidden' WHERE author_user_id=? AND status='new'",lead.author_user_id);
    } else {
      if(!feedback.word) throw new HttpError(400,'Укажите минус-слово или фразу');
      const settings=getTgSettings();
      if(!settings.exclusions.some(w=>w.toLocaleLowerCase()===feedback.word!.toLocaleLowerCase())) {
        saveTgSettings({...settings,exclusions:[...settings.exclusions,feedback.word]});
      }
      for(const row of all<{id:number;text:string}>("SELECT id,text FROM tg_leads WHERE status='new'")) {
        if(matchesTerm(row.text,feedback.word,true)) run("UPDATE tg_leads SET status='hidden' WHERE id=?",row.id);
      }
    }
    return {ok:true};
  });
}
