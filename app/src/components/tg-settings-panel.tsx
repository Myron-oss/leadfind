"use client";
import { useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { X } from "lucide-react";
import { api } from "@/lib/client";
import { TERMS_LIMIT, tgSettingsSchema, type TgSettings } from "@/lib/tg-leads/settings";
import { useModalBehavior } from "./ui/dialog";
import { usePanelDocked } from "./search-panel";
import { ErrorBox } from "./ui";
const labels={services:'Услуги',regions:'Регионы (только явные упоминания)',keywords:'Ключевые слова',exclusions:'Исключающие слова'};
const numeric={freshnessHours:['Актуальность, часов',1,720],retentionDays:['Хранение, дней',1,365],dailySearchLimit:['Запросов поиска в сутки',1,100],targetSources:['Предел базы источников',1,500],discoveryIntervalHours:['Поиск каждые, часов',1,168]} as const;
const sourceNumeric = {
  sourceMinMembers: ['Минимум участников', 0, 100000000],
  sourceHistoryDays: ['Анализировать историю, дней', 1, 30],
  sourceObservationHours: ['Испытательный срок, онлайн-часов', 1, 168],
  sourceMaxObservationHours: ['Максимум наблюдения, онлайн-часов', 1, 720],
  sourceMinMessages: ['Сообщений для полной выборки', 1, 100000],
  sourceMinOrders: ['Минимум уникальных заказов за период', 1, 10000],
  sourceMaxIdleHours: ['Без свежих сообщений не дольше, часов', 1, 720],
  sourceMaxOrderAgeHours: ['Заказы не старше, часов', 1, 720],
  sourceEvaluationMinutes: ['Переоценивать каждые, минут', 1, 1440],
  sourceObservationSlots: ['Новых кандидатов одновременно', 1, 10],
} as const;
export function TgSettingsPanel({open,settings,excludedUsers,onClose,onSaved}:{open:boolean;settings:TgSettings;excludedUsers:{user_id:string;name:string|null;username:string|null}[];onClose:()=>void;onSaved:()=>void}) {
  const [form,setForm]=useState(settings),[error,setError]=useState<string|null>(null),[busy,setBusy]=useState(false);
  const [terms,setTerms]=useState({services:settings.services.join('\n'),regions:settings.regions.join('\n'),keywords:settings.keywords.join('\n'),exclusions:settings.exclusions.join('\n')});
  const docked = usePanelDocked();
  const reduce = useReducedMotion();
  const panelRef = useRef<HTMLElement>(null);
  const mounted = useSyncExternalStore(() => () => {}, () => true, () => false);
  useModalBehavior(open && !docked, panelRef, onClose);
  if (!mounted) return null;
  return createPortal(
    <AnimatePresence>
      {open ? <div className={docked ? undefined : 'fixed inset-0 z-40'}>
        {!docked ? <motion.div className="fixed inset-0 bg-black/55" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} aria-hidden /> : null}
        <motion.aside
          ref={panelRef}
          role={docked ? 'complementary' : 'dialog'}
          aria-modal={docked ? undefined : true}
          aria-label="Параметры Telegram-заявок"
          className="search-panel scroll-contain fixed inset-y-0 right-0 z-40 w-[min(400px,100vw)] border-l border-white/8 bg-[#0f0f11]/96 px-6 pb-[max(24px,env(safe-area-inset-bottom))] pt-[max(24px,env(safe-area-inset-top))] shadow-[-30px_0_60px_-30px_rgb(0_0_0/0.9)] [backdrop-filter:blur(18px)]"
          initial={reduce ? { opacity: 0 } : { transform: 'translateX(100%)' }}
          animate={reduce ? { opacity: 1 } : { transform: 'translateX(0%)' }}
          exit={reduce ? { opacity: 0 } : { transform: 'translateX(100%)' }}
          transition={{ duration: reduce ? 0.12 : 0.26, ease: [0.32, 0.72, 0, 1] }}
          onKeyDown={e => { if (docked && e.key === 'Escape') { e.preventDefault(); onClose(); } }}
        >
    <div className="flex items-center justify-between gap-3"><h2 className="display text-3xl">Параметры</h2><button className="btn btn-icon" aria-label="Закрыть параметры" onClick={onClose}><X size={20}/></button></div>
    <form className="mt-5 space-y-5" onSubmit={async e=>{e.preventDefault();setError(null);setBusy(true);try{const lists=Object.fromEntries(Object.entries(terms).map(([k,v])=>[k,[...new Set(v.split(/\n|,/).map(s=>s.trim()).filter(Boolean))]]));const input=tgSettingsSchema.parse({...form,...lists});await api('/api/tg-leads/settings',{method:'PUT',body:JSON.stringify(input)});onSaved();onClose();}catch(e){const issues=(e as {issues?:{message:string}[]}).issues;setError(issues?.[0]?.message??(e as Error).message);}finally{setBusy(false);}}}>
      {error?<ErrorBox message={error}/>:null}
      <p className="text-sm text-muted">Telegram-заявки не передаются ИИ-менеджеру. Он работает только с локальными бизнесами. Ответы на заявки вы пишете сами в Telegram.</p>
      <label className="flex items-center gap-3"><input type="checkbox" checked={form.discoveryEnabled} onChange={e=>setForm({...form,discoveryEnabled:e.target.checked})}/>Искать новые источники по расписанию</label>
      <p className="text-xs text-subtle">Поиск работает при свободном парсере. При автоотборе подходящие источники включаются сами.</p>
      <label className="flex items-center gap-3"><input type="checkbox" checked={form.autoSelectSources} onChange={e=>setForm({...form,autoSelectSources:e.target.checked})}/>Автоматически отбирать источники</label>
      <details className="rounded-[18px] border border-white/10 p-4">
        <summary className="cursor-pointer text-sm font-semibold">Пороги автоотбора</summary>
        <p className="mt-3 text-xs text-muted">Отбор зависит от числа подходящих заказов и их свежести. Повторы не увеличивают счётчик. Если заказов пока мало и выборка небольшая, наблюдение продлевается. Достаточное число свежих заказов позволяет пройти проверку даже при небольшом общем числе сообщений.</p>
        <div className="mt-4 space-y-4">{(Object.entries(sourceNumeric) as [keyof typeof sourceNumeric,readonly[string,number,number]][]).map(([key,[label,min,max]])=><label key={key} className="flex items-center justify-between gap-3 text-sm">{label}<input className="input w-24 shrink-0" type="number" required min={min} max={max} step={1} value={Number.isNaN(form[key])?'':form[key]} onChange={e=>setForm({...form,[key]:e.target.valueAsNumber})}/></label>)}</div>
        <p className="mt-4 text-xs text-subtle">Минимум участников 0 отключает проверку размера. Причины отказа сохраняются: слабый источник не возвращается из поиска. Ручной выбор можно вернуть на автоотбор в списке источников.</p>
      </details>
      {(Object.keys(labels) as (keyof typeof labels)[]).map(key=>{const count=new Set(terms[key].split(/\n|,/).map(s=>s.trim()).filter(Boolean)).size;return <label key={key} className="block text-sm"><span className="flex justify-between gap-3">{labels[key]}<span className={count>TERMS_LIMIT?'text-red-300':'text-subtle'}>{count} / {TERMS_LIMIT}</span></span><textarea className="input mt-2 min-h-20 w-full" placeholder="По одному на строку" value={terms[key]} onChange={e=>setTerms({...terms,[key]:e.target.value})}/></label>;})}
      <fieldset><legend className="mb-2 text-sm">Языки поиска</legend><div className="flex flex-wrap gap-4">{(['ru','uk','en'] as const).map(lang=><label className="flex items-center gap-2 text-sm" key={lang}><input type="checkbox" checked={form.languages.includes(lang)} onChange={e=>setForm({...form,languages:e.target.checked?[...form.languages,lang]:form.languages.filter(l=>l!==lang)})}/>{{ru:'Русский',uk:'Українська',en:'English'}[lang]}</label>)}</div></fieldset>
      {(Object.entries(numeric) as [keyof typeof numeric,readonly[string,number,number]][]).map(([key,[label,min,max]])=><label key={key} className="flex items-center justify-between gap-3 text-sm">{label}<input className="input w-24" type="number" required min={min} max={max} value={Number.isNaN(form[key])?'':form[key]} onChange={e=>setForm({...form,[key]:e.target.valueAsNumber})}/></label>)}
      <p className="text-xs text-muted">Сохранённые заявки и «В работе» остаются при автоматической очистке. «Новые» становятся устаревшими по дате публикации, правка сообщения срок не продлевает.</p>
      {excludedUsers.length?<section aria-label="Исключённые пользователи"><h3 className="text-sm font-semibold">Минус-пользователи</h3><div className="mt-3 space-y-2">{excludedUsers.map(user=><div key={user.user_id} className="flex items-center justify-between gap-2 text-sm"><span className="min-w-0 break-words">{user.name??user.username??user.user_id} · ID {user.user_id}</span><button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={async()=>{setBusy(true);try{await api(`/api/tg-leads/excluded-users/${user.user_id}`,{method:'DELETE'});onSaved();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>Вернуть</button></div>)}</div></section>:null}
      <button className="btn btn-primary w-full" disabled={busy}>{busy?'Сохраняем…':'Сохранить параметры'}</button>
    </form>
        </motion.aside>
      </div> : null}
    </AnimatePresence>,
    document.body,
  );
}
