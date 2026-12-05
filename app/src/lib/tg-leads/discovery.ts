import { z } from "zod";
import { one, run, now } from "../db";
import { createLocalAdapters } from "../browser/local";
import { getSession } from "../browser/session";
import { getSettings } from "../settings";
import { safeFetch } from "../safe-fetch";
import { ActionRequiredError, StopRequestedError, type RunContext, type WebSearchAdapter } from "../adapters/types";
import { getTgSettings, meta, setMeta, addSource, reserveSearch } from "./repo";
import { canonicalUsername, discoveryQueries, ogMetadata, scoreSource } from "./sources";

export function discoveryAdapter(): WebSearchAdapter {
  const api=process.env.LEADFIND_TG_SEARCH_API?.trim();
  if(!api) return createLocalAdapters(getSession(),getSettings().settings).webSearch;
  if(api!=='brave') throw new Error("LEADFIND_TG_SEARCH_API: поддерживается только brave");
  const key=process.env.LEADFIND_TG_SEARCH_API_KEY?.trim();
  if(!key) throw new Error("Для поиска Brave нужен LEADFIND_TG_SEARCH_API_KEY");
  return {
    id:'brave', label:'Brave Search API', requestPriceUsd:null,
    availability:()=>({ok:true,label:'Brave Search API'}),
    async search(query,ctx) {
      const url=new URL('https://api.search.brave.com/res/v1/web/search');
      url.searchParams.set('q',query);url.searchParams.set('count','20');url.searchParams.set('text_decorations','false');
      const res=await fetch(url,{headers:{'X-Subscription-Token':key,accept:'application/json'},signal:ctx.signal ?? AbortSignal.timeout(15000),redirect:'error'});
      if(!res.ok) throw new Error(`Поиск Brave: HTTP ${res.status}`);
      const payload=z.object({web:z.object({results:z.array(z.object({url:z.string().url(),title:z.string(),description:z.string().optional()})).max(20)}).optional()}).parse(await res.json());
      return (payload.web?.results??[]).map(r=>({url:r.url,title:r.title,snippet:r.description??''}));
    }
  };
}
export function requestDiscovery() {
  setMeta('tg_discovery_requested','1');
  setMeta('tg_discovery_waiting','0');
  setMeta('tg_discovery_due','0');
}
export function recoverDiscovery() {
  run("UPDATE tg_discovery_runs SET status='interrupted',error='Worker был остановлен',finished_at=? WHERE status='running'",now());
}
/** Один запрос за проход idle-цикла; Chrome никогда не используется параллельно с парсером. */
export async function discoverOnce(shouldStop:()=>boolean, adapterFactory=discoveryAdapter) {
  const s=getTgSettings(), requested=meta('tg_discovery_requested')==='1';
  if(Number(meta('tg_discovery_due')??0)>Date.now() || meta('tg_discovery_waiting')==='1' || (!requested && !s.discoveryEnabled)) return;
  if(shouldStop()) return;
  const count=one<{n:number}>("SELECT count(*) n FROM tg_sources WHERE state<>'excluded'")?.n??0;
  if(count>=s.targetSources) {setMeta('tg_discovery_requested','0');return;}
  const queries=discoveryQueries(s);
  if(!queries.length) {setMeta('tg_discovery_requested','0');return;}
  const cursor=Number(meta('tg_discovery_query_index')??0)%queries.length, query=queries[cursor];
  const started=now();
  const id=Number(run("INSERT INTO tg_discovery_runs(status,query,created_at) VALUES('running',?,?)",query,started).lastInsertRowid);
  const signal=AbortSignal.timeout(45000);
  const ctx:RunContext={signal,charge(){},shouldStop,async waitForUser(err){throw err;}};
  try {
    const adapter=adapterFactory();
    const available=adapter.availability();
    if(!available.ok) throw new Error(available.reason??available.label);
    if(!reserveSearch(query,adapter.id)) {
      run("UPDATE tg_discovery_runs SET status='limited',error='Суточный лимит запросов',finished_at=? WHERE id=?",now(),id);
      const tomorrow=new Date();tomorrow.setUTCHours(24,0,0,0);setMeta('tg_discovery_due',String(tomorrow.getTime()));
      setMeta('tg_discovery_requested','0');return;
    }
    const results=await adapter.search(query,ctx);
    let found=0;
    for(const result of results) {
      if(shouldStop() || !getTgSettings().discoveryEnabled && !requested) throw new StopRequestedError();
      const username=canonicalUsername(result.url);
      if(!username || one("SELECT id FROM tg_sources WHERE username=?",username)) continue;
      if((one<{n:number}>("SELECT count(*) n FROM tg_sources WHERE state<>'excluded'")?.n??0)>=getTgSettings().targetSources) break;
      let title=result.title,snippet=result.snippet;
      try {
        const page=await safeFetch(`https://t.me/${username}`,{signal,timeoutMs:5000,maxBytes:150000,maxRedirects:2});
        if(page.status===200 && canonicalUsername(page.finalUrl)===username) {
          const og=ogMetadata(page.body);title=og.title||title;snippet=og.description||snippet;
        }
      } catch { /* Метаданные необязательны; источник остаётся кандидатом для проверки. */ }
      if(addSource({username,title,snippet,query,url:result.url,engine:adapter.id,score:scoreSource(`${title} ${snippet}`,s)})) found++;
    }
    run("UPDATE tg_discovery_runs SET status='completed',found=?,finished_at=? WHERE id=?",found,now(),id);
    setMeta('tg_discovery_query_index',String((cursor+1)%queries.length));
    setMeta('tg_discovery_due',String(Date.now()+(cursor===queries.length-1?s.discoveryIntervalHours*3600_000:10000)));
    setMeta('tg_discovery_requested',requested && cursor!==queries.length-1?'1':'0');
  } catch(e) {
    const waiting=e instanceof ActionRequiredError;
    run("UPDATE tg_discovery_runs SET status=?,error=?,finished_at=? WHERE id=?",waiting?'waiting_user':e instanceof StopRequestedError?'interrupted':'failed',
      waiting?'Нужно действие в окне Chrome. Пройдите проверку и нажмите «Продолжить поиск».':e instanceof Error?e.message.slice(0,300):'Поиск не выполнен',now(),id);
    if(waiting) setMeta('tg_discovery_waiting','1');
    setMeta('tg_discovery_due',String(Date.now()+3600_000));
    setMeta('tg_discovery_requested','0');
  }
}
