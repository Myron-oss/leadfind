"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Plus, Search, SlidersHorizontal, X } from "lucide-react";
import { api, fmtDate } from "@/lib/client";
import type { TgLead, TgSource, MonitorStatus } from "@/lib/tg-leads/types";
import type { TgSettings } from "@/lib/tg-leads/settings";
import { Empty, ErrorBox, Segmented } from "./ui";
import { Dialog } from "./ui/dialog";
import { TgLeadCard, TgLeadDialog } from "./tg-lead-card";
import { TgSettingsPanel } from "./tg-settings-panel";
import { useStatus } from "./shell";
import { usePanelDocked } from "./search-panel";
import { cn } from "@/lib/utils";

type Discovery={status:string;found:number;error:string|null;created_at:string;query:string|null};
type Data={settings:TgSettings;sources:TgSource[];leads:TgLead[];monitor:(MonitorStatus&{syncedAt:string})|null;monitorError:string|null;discovery:Discovery|null;searchUsed:number;excludedUsers:{user_id:string;name:string|null;username:string|null}[]};
const sourceStates={candidate:'Кандидат',enabled:'Включён',paused:'Приостановлен',excluded:'Исключён'};
const modeLabels:Record<string,string>={pending:'Ожидает проверки',member:'Участник · события',public_not_member:'Публичный · опрос',unavailable:'Источник недоступен'};
const reasons:Record<string,string>={public_limit:'Лимит 10 публичных источников без вступления',ChannelPrivateError:'Нет доступа: аккаунт не вступил в канал',UsernameInvalidError:'Некорректный username',UsernameNotOccupiedError:'Username не занят',ValueError:'Это не доступный канал или супергруппа'};
// Вкладки источников: из каких идёт сбор, какие найдены новым отбором и ждут решения, какие выключены.
type SourceTab='enabled'|'candidate'|'off';
const sourceTabOf=(s:TgSource):SourceTab=>s.state==='enabled'?'enabled':s.state==='candidate'?'candidate':'off';
const sourceTabEmpty:Record<SourceTab,string>={enabled:'Включённых источников нет. Включите источник во вкладке «Отобранные» или добавьте вручную.',candidate:'Новых отобранных источников нет. Нажмите «Найти источники», чтобы запустить отбор.',off:'Приостановленных и исключённых источников нет.'};
const selectionLabels:Record<string,string>={pending:'Ожидает автоотбора',observing:'На наблюдении',approved:'Прошёл автоотбор',rejected:'Отключён автоотбором',blocked:'Проверка недоступна',manual:'Ручной выбор'};
function qualityText(source:TgSource) {
  if(!source.quality_metrics) return null;
  try {
    const m=JSON.parse(source.quality_metrics);
    return `${m.orders} уникальных заказов · Последний заказ: ${m.lastOrderAt?fmtDate(m.lastOrderAt):'нет'} · Наблюдение ${Number(m.observedHours).toFixed(1)} ч`;
  } catch { return null; }
}
export function TgLeadsPage() {
  const {status:appStatus}=useStatus();
  const docked=usePanelDocked();
  const [data,setData]=useState<Data|null>(null),[error,setError]=useState<string|null>(null);
  const [filter,setFilter]=useState('new'),[kind,setKind]=useState('order'),[query,setQuery]=useState('');
  const [cursors,setCursors]=useState<number[]>([]),[version,setVersion]=useState(0);
  const [sourcesOpen,setSourcesOpen]=useState(false),[settingsOpen,setSettingsOpen]=useState(false),[selected,setSelected]=useState<TgLead|null>(null);
  const [busy,setBusy]=useState(false),[username,setUsername]=useState(''),[sourceTab,setSourceTab]=useState<SourceTab>('enabled');
  const changed=useCallback(()=>setVersion(v=>v+1),[]);
  const before=cursors.at(-1);
  useEffect(()=>{
    let alive=true,timer:ReturnType<typeof setTimeout>;
    const controller=new AbortController();
    async function load() {
      try {
        const p=new URLSearchParams({status:filter,kind,q:query,...(before?{before:String(before)}:{})});
        const result=await api<Data>(`/api/tg-leads?${p}`,{signal:controller.signal});
        if(alive){setData(result);setError(null);}
      } catch(e){if(alive&&!controller.signal.aborted)setError((e as Error).message);}
      if(alive)timer=setTimeout(load,5000);
    }
    const debounce=setTimeout(load,200);
    return()=>{alive=false;controller.abort();clearTimeout(timer);clearTimeout(debounce);};
  },[filter,kind,query,before,version]);
  const mutate=async(path:string,method='POST',body?:unknown)=>{
    setBusy(true);setError(null);
    try {await api(path,{method,...(body===undefined?{}:{body:JSON.stringify(body)})});changed();return true;}
    catch(e){setError((e as Error).message);return false;}
    finally{setBusy(false);}
  };
  const selectFilter=(v:string)=>{setFilter(v);setCursors([]);};
  return <div className={cn("mx-auto w-full max-w-[1180px]",settingsOpen&&docked&&"min-[1100px]:mr-[400px] min-[1100px]:w-auto min-[1100px]:max-w-none min-[1100px]:pr-2")}>
    <header className="flex flex-wrap items-start justify-between gap-4 pt-[clamp(8px,4vh,48px)]">
      <div><h1 className="display text-[clamp(36px,4.6vw,56px)]">Telegram-заявки</h1><p className="mt-2 max-w-xl text-[15px] text-muted">Запросы на ваши услуги из выбранных каналов и групп.</p></div>
      <div className="flex flex-wrap gap-2"><button className="btn btn-ghost" onClick={()=>setSourcesOpen(true)}><Search size={17} aria-hidden/> Источники {data?.sources.filter(s=>s.state==='enabled').length??0}</button><button className="btn btn-ghost" onClick={()=>setSettingsOpen(true)}><SlidersHorizontal size={17} aria-hidden/> Параметры</button></div>
    </header>
    {error?<ErrorBox className="mt-5" message={error}/>:null}
    {appStatus&&!appStatus.worker.online?<ErrorBox className="mt-5" message="Worker не запущен — сбор и поиск остановлены" action="Запустите npm run dev или npm run worker"/>:null}
    {data?<>
      <section className="mt-6 flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4" aria-label="Состояние сбора">
        <div><p className="font-semibold">{data.monitorError?'Сбор недоступен':data.monitor?.online?'Автоматический сбор включён':'Ожидаем Telegram-мост'}</p><p className="mt-1 text-[13px] text-muted">Актуальность: {data.settings.freshnessHours} ч · Хранение: {data.settings.retentionDays} дн{data.monitor?.syncedAt?` · Обновлено ${fmtDate(data.monitor.syncedAt)}`:''}</p>
          {data.monitorError?<p className="mt-2 text-sm text-muted">{data.monitorError} · <Link className="link" href="/settings">Подключить Telegram</Link></p>:null}
          {data.monitor?.retryAt&&data.monitor.retryAt*1000>Date.parse(data.monitor.syncedAt)?<p className="mt-2 text-sm text-muted">Telegram просит подождать до {fmtDate(new Date(data.monitor.retryAt*1000).toISOString())}</p>:null}
        </div>
      </section>
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <div className="max-w-full overflow-x-auto"><Segmented label="Статус заявки" value={filter} onChange={selectFilter} options={[{value:'new',label:'Новые'},{value:'saved',label:'Сохранённые'},{value:'in_work',label:'В работе'},{value:'stale',label:'Устаревшие'},{value:'hidden',label:'Скрытые'},{value:'all',label:'Все'}]}/></div>
        <label className="flex items-center gap-2 text-sm text-muted">Показывать<select className="input max-w-[220px]" value={kind} onChange={e=>{setKind(e.target.value);setCursors([]);}}><option value="order">Только заказы</option><option value="ad">Реклама</option><option value="vacancy">Вакансии</option><option value="offtopic">Не по теме</option><option value="all">Все сообщения</option></select></label>
      </div>
      <label className="mt-4 block"><span className="sr-only">Поиск по тексту и источнику</span><input className="input w-full" type="search" placeholder="Найти по тексту или источнику" maxLength={200} value={query} onChange={e=>{setQuery(e.target.value);setCursors([]);}}/></label>
      {data.leads.length?<div className="mt-5 grid gap-5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,360px),1fr))]">{data.leads.map(lead=><TgLeadCard key={lead.id} lead={lead} sourceTitle={data.sources.find(s=>s.username===lead.source_username)?.title} onOpen={()=>setSelected(lead)}/>)}</div>:<div className="mt-8"><Empty icon={<Search size={26} aria-hidden/>} title="Заявок пока нет" action={<button className="btn btn-primary" onClick={()=>setSourcesOpen(true)}>Выбрать источники</button>}>Сбор из включённых источников работает автоматически. Добавьте источники или измените фильтры. {data.settings.autoSelectSources?'Новые источники проходят автоотбор автоматически.':'Источники можно включить вручную или настроить автоотбор.'}</Empty></div>}
      <div className="my-6 flex gap-3">{cursors.length?<button className="btn btn-ghost" onClick={()=>setCursors(c=>c.slice(0,-1))}>Назад</button>:null}{data.leads.length===100?<button className="btn btn-ghost" onClick={()=>setCursors(c=>[...c,data.leads.at(-1)!.id])}>Следующие 100</button>:null}</div>
      <TgSettingsPanel key={settingsOpen?'open':'closed'} open={settingsOpen} settings={data.settings} excludedUsers={data.excludedUsers} onClose={()=>setSettingsOpen(false)} onSaved={changed}/>
      <Dialog open={sourcesOpen} onRequestClose={()=>setSourcesOpen(false)} label="Источники Telegram" scroll="inside" className="max-w-[950px] p-5 sm:p-7">
        <div className="flex shrink-0 items-start justify-between gap-4"><div><h2 className="display text-3xl">Источники</h2><p className="mt-2 text-sm text-muted">{data.settings.autoSelectSources?'Кандидаты проходят проверку и наблюдение. Подходящие включаются автоматически, слабые отключаются с причиной.':'Источники включаются вручную. Автоотбор можно включить в параметрах.'} В чаты приложение не вступает.</p></div><button className="btn btn-icon shrink-0" aria-label="Закрыть источники" onClick={()=>setSourcesOpen(false)}><X size={20}/></button></div>
        <div className="min-h-0 overflow-y-auto overscroll-contain" role="region" aria-label="Список и поиск источников" tabIndex={0}>
        {error?<ErrorBox className="mt-4" message={error}/>:null}
        <form className="my-5 flex gap-2" onSubmit={async e=>{e.preventDefault();if(await mutate('/api/tg-leads/sources','POST',{username}))setUsername('');}}><label className="min-w-0 flex-1"><span className="sr-only">Username источника</span><input className="input w-full" placeholder="@channel или https://t.me/channel" required maxLength={200} value={username} onChange={e=>setUsername(e.target.value)}/></label><button className="btn btn-primary" disabled={busy}><Plus size={16} aria-hidden/> Добавить</button></form>
        <div className="flex flex-wrap items-center justify-between gap-3"><button className="btn btn-ghost" disabled={busy} onClick={()=>{setSourceTab('candidate');void mutate('/api/tg-leads/discovery');}}>{data.discovery?.status==='waiting_user'?'Продолжить поиск':'Найти источники'}</button><span className="text-sm text-muted">Запросов сегодня: {data.searchUsed} / {data.settings.dailySearchLimit} · База: {data.sources.filter(s=>s.state!=='excluded').length} / {data.settings.targetSources}</span></div>
        {data.discovery?<p className="mt-3 text-sm text-muted" role="status">{data.discovery.status==='waiting_user'?data.discovery.error:data.discovery.status==='completed'?`Последний поиск: найдено ${data.discovery.found}`:data.discovery.error??'Поиск выполняется'}{data.discovery.query?` · ${data.discovery.query}`:''}</p>:null}
        <div className="my-4 max-w-full overflow-x-auto"><Segmented label="Вид источников" value={sourceTab} onChange={v=>setSourceTab(v as SourceTab)} options={[{value:'enabled',label:`Включённые ${data.sources.filter(s=>sourceTabOf(s)==='enabled').length}`},{value:'candidate',label:`Отобранные ${data.sources.filter(s=>sourceTabOf(s)==='candidate').length}`},{value:'off',label:`Не включённые ${data.sources.filter(s=>sourceTabOf(s)==='off').length}`}]}/></div>
        <div className="space-y-3">{data.sources.filter(s=>sourceTabOf(s)===sourceTab).map(s=><article key={s.id} className="card-matte min-w-0 p-4">
          <div className="flex flex-wrap justify-between gap-2"><a href={`https://t.me/${s.username}`} target="_blank" rel="noopener noreferrer nofollow" className="link break-all font-semibold">{s.title||`@${s.username}`} <ExternalLink className="inline" size={13}/></a><span className="text-sm text-muted">{sourceStates[s.state]} · {modeLabels[s.mode]??s.mode}</span></div>
          <p className="mt-1 text-xs text-subtle">@{s.username} · Совпадение с поиском {s.score}/100 · {s.review==='needs_review'?'Нужна проверка':s.review==='orders'?'Есть заказы':'Реклама'}</p>
          <p className="mt-2 text-sm text-muted">{selectionLabels[s.selection_state]??'Ожидает автоотбора'} · Участников: {s.participants_count??'неизвестно'}</p>
          {s.selection_reason?<p className="mt-1 text-sm text-muted">{s.selection_reason}</p>:null}
          {qualityText(s)?<p className="mt-2 text-xs text-subtle">{qualityText(s)}</p>:null}
          {s.snippet?<p className="mt-2 line-clamp-3 break-words text-sm text-muted">{s.snippet}</p>:null}
          {s.reason?<p className="mt-2 text-sm text-muted">{reasons[s.reason]??`Проверка отложена: ${s.reason}`}</p>:null}
          {s.found_query?<p className="mt-2 break-words text-xs text-subtle">Найден: {s.found_query} · {s.engine} {s.found_url?<a className="link" href={s.found_url} target="_blank" rel="noopener noreferrer nofollow">Выдача</a>:null}</p>:null}
          <div className="mt-3 flex flex-wrap items-center gap-2">{(['enabled','paused','excluded'] as const).filter(state=>state!==s.state).map(state=><button key={state} className="btn btn-ghost btn-sm" disabled={busy} onClick={()=>void mutate(`/api/tg-leads/sources/${s.id}`,'PATCH',{state})}>{state==='enabled'?'Включить':state==='paused'?'Приостановить':'Исключить'}</button>)}<button className="btn btn-ghost btn-sm" disabled={busy} onClick={()=>void mutate(`/api/tg-leads/sources/${s.id}/check`)}>Проверить доступ</button>{s.selection_manual||s.selection_state==='rejected'||s.selection_state==='blocked'?<button className="btn btn-ghost btn-sm" disabled={busy} onClick={()=>void mutate(`/api/tg-leads/sources/${s.id}`,'PATCH',{autoSelect:true})}>На автоотбор</button>:null}<label className="sr-only" htmlFor={`review-${s.id}`}>Оценка содержимого @{s.username}</label><select className="input max-w-[180px] text-sm" id={`review-${s.id}`} value={s.review} disabled={busy} onChange={e=>void mutate(`/api/tg-leads/sources/${s.id}`,'PATCH',{review:e.target.value})}><option value="needs_review">Нужна проверка</option><option value="orders">Есть заказы</option><option value="ads">Реклама</option></select></div>
        </article>)}{!data.sources.some(s=>sourceTabOf(s)===sourceTab)?<p className="p-5 text-sm text-muted">{sourceTabEmpty[sourceTab]}</p>:null}</div>
        </div>
      </Dialog>
    </>:!error?<p className="mt-8 text-muted" aria-busy="true">Загрузка…</p>:null}
    {selected?<TgLeadDialog key={selected.id} lead={selected} onClose={()=>setSelected(null)} onChanged={changed}/>:null}
  </div>;
}
