import { handle } from "@/lib/api";
import { all, one } from "@/lib/db";
import { getTgSettings, listLeads, listSources, meta } from "@/lib/tg-leads/repo";
export const dynamic="force-dynamic";
export const GET=(req:Request)=>handle(()=>{
  const p=new URL(req.url).searchParams;
  const raw=Number(p.get('before'));
  return {settings:getTgSettings(),sources:listSources(),leads:listLeads({status:p.get('status')??'new',kind:p.get('kind')??'order',q:p.get('q')??'',before:Number.isSafeInteger(raw)&&raw>0?raw:undefined}),
    excludedUsers:all('SELECT user_id,name,username FROM tg_excluded_users ORDER BY created_at DESC'),
    monitor:JSON.parse(meta('tg_monitor_status')??'null'),monitorError:meta('tg_monitor_error')||null,
    discovery:one("SELECT * FROM tg_discovery_runs ORDER BY id DESC LIMIT 1")??null,
    counts:all("SELECT status,kind,count(*) count FROM tg_leads GROUP BY status,kind"),
    searchUsed:one<{n:number}>("SELECT count(*) n FROM tg_search_log WHERE day=?",new Date().toISOString().slice(0,10))?.n??0};
});
