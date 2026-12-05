"use client";
import { useState } from "react";
import { ArrowUpRight, ExternalLink, X } from "lucide-react";
import { api, fmtDate } from "@/lib/client";
import type { TgLead } from "@/lib/tg-leads/types";
import type { LeadStatus } from "@/lib/tg-leads/settings";
import { Dialog } from "./ui/dialog";
import { ErrorBox, Monogram } from "./ui";
const KIND={order:'Заказ',maybe:'Возможная заявка',ad:'Реклама',vacancy:'Вакансия',offtopic:'Не по теме'};
const STATUS:Record<LeadStatus,string>={new:'Новая',saved:'Сохранена',in_work:'В работе',hidden:'Скрыта'};
const EXT={target:'_blank',rel:'noopener noreferrer nofollow'} as const;
function explanation(lead:TgLead) {
  const prefix=lead.review==='lead'?'Вы отметили как лид':lead.review==='spam'?'Вы отметили как спам':lead.kind==='order'?'Есть признаки запроса на услугу':lead.kind==='maybe'?'Возможная заявка — нужна проверка':KIND[lead.kind];
  return `${prefix}${lead.classification.matchedKeywords.length?` · совпали: ${lead.classification.matchedKeywords.join(', ')}`:''}`;
}
function TgLeadActions({lead,onChanged,onDone}:{lead:TgLead;onChanged:()=>void;onDone?:()=>void}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null),[wordOpen,setWordOpen]=useState(false),[word,setWord]=useState('');
  const act=async(action:string)=>{
    setBusy(true);setError(null);
    try{await api(`/api/tg-leads/leads/${lead.id}/feedback`,{method:'POST',body:JSON.stringify({action,...(action==='exclude_word'?{word}:{})})});setWordOpen(false);setWord('');onChanged();onDone?.();}
    catch(e){setError((e as Error).message);}finally{setBusy(false);}
  };
  return <div className="mt-4">
    {error?<ErrorBox className="mb-3" message={error}/>:null}
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      <button className="btn btn-primary btn-sm" disabled={busy} onClick={()=>void act('lead')}>Лид</button>
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={()=>void act('spam')}>Спам</button>
      <button className="btn btn-ghost btn-sm" disabled={busy} aria-expanded={wordOpen} onClick={()=>setWordOpen(v=>!v)}>Минус-слово</button>
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={()=>void act('exclude_source')}>Минус-чат</button>
      <button className="btn btn-ghost btn-sm max-sm:col-span-2" disabled={busy||!lead.author_user_id} title={lead.author_user_id?'Исключить пользователя по Telegram ID':'У поста нет отправителя-пользователя'} onClick={()=>void act('exclude_author')}>Минус-пользователь</button>
    </div>
    {wordOpen?<form className="mt-3 flex flex-wrap gap-2" onSubmit={e=>{e.preventDefault();void act('exclude_word');}}><label className="min-w-0 flex-1"><span className="sr-only">Исключаемое слово или фраза</span><input className="input w-full" required minLength={1} maxLength={120} placeholder="Минус-слово или фраза" value={word} onChange={e=>setWord(e.target.value)}/></label><button className="btn btn-ghost btn-sm" disabled={busy}>Добавить исключение</button></form>:null}
  </div>;
}
export function TgLeadCard({ lead, sourceTitle, onOpen }: { lead: TgLead; sourceTitle?: string; onOpen: () => void }) {
  return (
    <article className="card-matte flex min-w-0 flex-col p-5 sm:p-6">
      <div className="flex items-start gap-4">
        <Monogram name={sourceTitle || lead.source_username} size={54} />
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 font-[family-name:var(--font-display)] text-[24px] font-bold leading-tight tracking-[-0.02em] [overflow-wrap:anywhere]">
            {lead.classification.projectType ?? 'Запрос в Telegram'}
          </h2>
          <p className="mt-1 truncate text-[14px] text-muted" title={sourceTitle || `@${lead.source_username}`}>
            {sourceTitle || `@${lead.source_username}`}
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2 text-xs text-muted">
        <span className="rounded-full border border-white/12 bg-white/[0.04] px-3 py-1">{KIND[lead.kind]}</span>
        {lead.stale || lead.status !== 'new' ? <span className="rounded-full border border-white/12 px-3 py-1">{lead.stale ? 'Устарела' : STATUS[lead.status]}</span> : null}
      </div>
      <p className="mt-4 line-clamp-4 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-muted">{lead.text || 'Сообщение без текста'}</p>
      <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-muted">
        {[lead.classification.budget, lead.classification.deadline, lead.classification.region].filter(Boolean).map((value, i) => <span key={i}>{value}</span>)}
      </div>
      <p className="mt-3 truncate text-[13px] text-subtle" title={lead.author_name ?? undefined}>
        {lead.author_name ?? (lead.author_username ? `@${lead.author_username}` : 'Контакт автора не указан')}
      </p>
      <div className="mt-auto pt-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/12 pt-4">
          <a className="link inline-flex items-center gap-1.5 text-[13px] text-muted" href={`https://t.me/${lead.source_username}/${lead.message_id}`} {...EXT} aria-label={`Исходное сообщение ${lead.id}`}>
            <ExternalLink size={14} aria-hidden /> {fmtDate(lead.published_at)}
          </a>
          <button className="btn btn-ghost btn-sm" aria-label={`Открыть заявку ${lead.id}`} onClick={onOpen}>Подробнее <ArrowUpRight size={15} aria-hidden /></button>
        </div>
      </div>
    </article>
  );
}
export function TgLeadDialog({lead,onClose,onChanged}:{lead:TgLead;onClose:()=>void;onChanged:()=>void}) {
  const [status,setStatus]=useState(lead.status),[note,setNote]=useState(lead.note),[error,setError]=useState<string|null>(null),[busy,setBusy]=useState(false),[saved,setSaved]=useState(false);
  const patch=async(body:unknown)=>{
    setBusy(true);setError(null);setSaved(false);
    try {await api(`/api/tg-leads/leads/${lead.id}`,{method:'PATCH',body:JSON.stringify(body)});onChanged();setSaved(true);return true;}
    catch(e){setError((e as Error).message);return false;}
    finally{setBusy(false);}
  };
  return <Dialog open onRequestClose={onClose} label="Заявка из Telegram" className="max-w-[1040px] p-5 sm:p-8">
    <div className="flex items-center justify-between gap-3"><h2 className="display text-3xl">{lead.classification.projectType??'Заявка из Telegram'}</h2><button className="btn btn-icon" aria-label="Закрыть заявку" onClick={onClose}><X size={20}/></button></div>
    <p className="mt-3 text-sm text-muted">@{lead.source_username} · {KIND[lead.kind]} · {fmtDate(lead.published_at)}{lead.edited_at?' · Сообщение изменено':''}</p>
    {error?<ErrorBox className="mt-4" message={error}/>:null}
    <p className="my-6 max-h-[45vh] overflow-y-auto whitespace-pre-wrap break-words text-[16px] leading-relaxed">{lead.text}</p>
    <dl className="mb-5 grid gap-2 text-sm">{([['Бюджет',lead.classification.budget],['Сроки',lead.classification.deadline],['Регион',lead.classification.region]] as const).map(([label,value])=><div key={label} className="flex gap-3"><dt className="w-20 shrink-0 text-subtle">{label}</dt><dd className="break-words">{value??'Не указан'}</dd></div>)}</dl>
    <div className="flex flex-wrap gap-3"><a className="btn btn-ghost" href={`https://t.me/${lead.source_username}/${lead.message_id}`} {...EXT}>Исходное сообщение <ExternalLink size={15}/></a>{lead.author_username?<a className="btn btn-ghost" href={`https://t.me/${lead.author_username}`} {...EXT}>Автор @{lead.author_username} <ExternalLink size={15}/></a>:<span className="self-center text-sm text-muted">Контакт автора не указан</span>}</div>
    <p className="mt-4 rounded-xl border-l-2 border-white/40 bg-white/[0.04] px-4 py-3 text-sm text-muted">{explanation(lead)}</p>
    <details className="mt-4 text-xs text-subtle"><summary className="cursor-pointer">Данные источника</summary><p className="mt-2">ID чата: {lead.chat_id}{lead.author_user_id?` · ID отправителя: ${lead.author_user_id}`:''}</p></details>
    <TgLeadActions lead={lead} onChanged={onChanged} onDone={onClose}/>
    <div className="mt-6 flex flex-wrap gap-2">{(Object.entries(STATUS) as [LeadStatus,string][]).map(([value,label])=><button key={value} className={`btn ${status===value?'btn-primary':'btn-ghost'} btn-sm`} aria-pressed={status===value} disabled={busy} onClick={async()=>{if(await patch({status:value}))setStatus(value);}}>{label}</button>)}</div>
    <form className="mt-5" onSubmit={async e=>{e.preventDefault();await patch({note});}}><label className="block text-sm">Заметка<textarea className="input mt-2 min-h-24 w-full" maxLength={5000} value={note} onChange={e=>{setNote(e.target.value);setSaved(false);}}/></label><div className="mt-3 flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-3"><button className="btn btn-primary btn-sm" disabled={busy}>Сохранить заметку</button>{saved?<span className="text-sm text-muted" role="status">Сохранено</span>:null}</div><button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={async()=>{setBusy(true);try{await api(`/api/tg-leads/leads/${lead.id}`,{method:'DELETE'});onChanged();onClose();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>Удалить заявку</button></div></form>
  </Dialog>;
}
