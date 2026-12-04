"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, ExternalLink, MapPin, Phone, Star, ThumbsUp, Ban, X, History } from "lucide-react";
import { api, ApiError, fmtDate, fmtNum, type BusinessDetail, type BusinessItem } from "@/lib/client";
import { selectSummaryProfile, socialSummary } from "@/lib/social-summary";
import { allSocialLinks } from "@/lib/social-links";
import { LEAD_STATUS_LABEL, VERDICT_LABEL, type LeadStatus } from "@/lib/types";
import { ErrorBox, OutcomeBadge, VerdictText } from "./ui";

const EASE_DRAWER = [0.32, 0.72, 0, 1] as const;

export function BusinessDrawer({ id, onClose, onChanged }: { id: number | null; onClose: () => void; onChanged?: () => void }) {
  const reduce = useReducedMotion();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const dirtyRef = useRef(false);
  const restoreRef = useRef<HTMLElement | null>(null);
  // onClose приходит новой функцией при каждой перерисовке родителя (например,
  // при опросе статуса раз в 2,5 с). Храним его в ref, чтобы эффект ниже
  // срабатывал только при открытии/закрытии карточки и не уводил фокус из полей.
  const requestClose = useCallback(() => {
    if (dirtyRef.current && !window.confirm("Есть несохранённая заметка. Закрыть карточку без сохранения?")) return;
    onClose();
  }, [onClose]);
  const onCloseRef = useRef(requestClose);
  useEffect(() => {
    onCloseRef.current = requestClose;
  }, [requestClose]);
  const onDirtyChange = useCallback((dirty: boolean) => { dirtyRef.current = dirty; }, []);
  const isOpen = id != null;

  useEffect(() => {
    if (!isOpen) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    const appRoot = document.querySelector<HTMLElement>(".app-root");
    const wasInert = appRoot?.inert ?? false;
    if (appRoot) appRoot.inert = true;
    const focusables = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(
      'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])',
    )].filter((el) => !el.hidden && el.getClientRects().length > 0);
    const scope = () => {
      const confirmation = dialogRef.current?.querySelector<HTMLElement>('[role="alertdialog"]');
      // Во время сохранения обе кнопки подтверждения отключены: доступной
      // точкой фокуса остается закрытие самой карточки.
      return confirmation && focusables(confirmation).length ? confirmation : dialogRef.current;
    };
    const focusInside = () => {
      const container = scope();
      if (container) (focusables(container)[0] ?? closeRef.current)?.focus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onCloseRef.current(); return; }
      if (e.key !== "Tab") return;
      const container = scope();
      if (!container) return;
      const elements = focusables(container);
      const first = elements[0]; const last = elements[elements.length - 1];
      if (!first) { e.preventDefault(); closeRef.current?.focus(); return; }
      if (!container.contains(document.activeElement) || (e.shiftKey && document.activeElement === first)) {
        e.preventDefault(); (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    const onFocus = (e: FocusEvent) => {
      const container = scope();
      if (container && e.target instanceof Node && !container.contains(e.target)) focusInside();
    };
    const onUnload = (e: BeforeUnloadEvent) => { if (dirtyRef.current) e.preventDefault(); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus, true);
    window.addEventListener("beforeunload", onUnload);
    const prev = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    const t = setTimeout(() => closeRef.current?.focus(), 30);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus, true);
      window.removeEventListener("beforeunload", onUnload);
      if (appRoot) appRoot.inert = wasInert;
      document.documentElement.style.overflow = prev;
      clearTimeout(t);
      if (restoreRef.current?.isConnected) restoreRef.current.focus();
    };
  }, [isOpen]);

  // Портал в body: анимированный контейнер страницы (transform) иначе стал бы
  // точкой отсчета для position: fixed.
  if (typeof document === "undefined") return null;
  return createPortal(
    <AnimatePresence>
      {id != null ? (
        <div className="fixed inset-0 z-50" key="drawer">
          <motion.div
            className="absolute inset-0 bg-black/60"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.18 } }}
            transition={{ duration: 0.22 }}
            onClick={requestClose}
            aria-hidden
          />
          <motion.aside
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Карточка бизнеса"
            className="absolute right-0 top-0 h-dvh w-full sm:w-[min(600px,100vw)] bg-surface border-l border-line flex flex-col shadow-[0_0_60px_rgba(0,0,0,0.5)]"
            initial={reduce ? { opacity: 0 } : { transform: "translateX(100%)" }}
            animate={reduce ? { opacity: 1 } : { transform: "translateX(0%)" }}
            exit={reduce ? { opacity: 0, transition: { duration: 0.15 } } : { transform: "translateX(100%)", transition: { duration: 0.22, ease: EASE_DRAWER } }}
            transition={{ duration: 0.34, ease: EASE_DRAWER }}
            style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
          >
            <DrawerBody key={id} id={id} onClose={requestClose} closeRef={closeRef} onChanged={onChanged} onDirtyChange={onDirtyChange} />
          </motion.aside>
        </div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}

interface MutationControl { busy: boolean; acquire: () => boolean; release: () => void }

function DrawerBody({ id, onClose, closeRef, onChanged, onDirtyChange }: { id: number; onClose: () => void; closeRef: React.RefObject<HTMLButtonElement | null>; onChanged?: () => void; onDirtyChange: (dirty: boolean) => void }) {
  const [b, setB] = useState<BusinessDetail | null>(null);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const locked = useRef(false);
  const [mutating, setMutating] = useState(false);
  const acquire = useCallback(() => {
    if (locked.current) return false;
    locked.current = true; setMutating(true); return true;
  }, []);
  const release = useCallback(() => { locked.current = false; if (mounted.current) setMutating(false); }, []);
  const mutations = { busy: mutating, acquire, release };

  const load = useCallback(async () => {
    const current = ++request.current;
    controller.current?.abort();
    const next = new AbortController(); controller.current = next;
    try {
      const detail = await api<BusinessDetail>(`/api/businesses/${id}`, { signal: next.signal });
      if (!mounted.current || current !== request.current || detail.id !== id) return;
      setB(detail);
      setError(null);
    } catch (e) {
      if (!mounted.current || current !== request.current || next.signal.aborted) return;
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  }, [id]);

  useEffect(() => {
    mounted.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка карточки; состояние меняется после ответа API
    load();
    return () => { mounted.current = false; controller.current?.abort(); onDirtyChange(false); };
  }, [load, onDirtyChange]);
  const saved = (detail: BusinessDetail) => {
    if (!mounted.current || detail.id !== id) return;
    setB(detail); onChanged?.();
  };

  const latest = b?.latestItem ?? b?.items.find((i) => i.outcome !== "skipped") ?? b?.items[0];
  const decision = b?.decisions[0];
  const effective = decision ? "confirmed" : latest?.outcome === "error" ? "manual" : latest?.outcome;

  return (
    <>
      <div className="flex items-start gap-3 p-4 md:p-5 border-b border-line">
        <div className="flex-1 min-w-0">
          {b ? (
            <>
              <div className="flex flex-wrap items-center gap-2 mb-1.5">
                {effective ? <OutcomeBadge outcome={effective} manualOverride={!!decision} /> : null}
              </div>
              <h2 className="font-[family-name:var(--font-display)] font-extrabold text-[22px] leading-tight tracking-[-0.02em] break-words">
                {b.name ?? "Данные Google удалены по сроку хранения"}
              </h2>
              <div className="text-muted text-[13px] mt-1">
                {b.category} · {b.city}
              </div>
            </>
          ) : (
            <div className="h-14 flex items-center text-subtle">{error ? "" : "Загрузка…"}</div>
          )}
        </div>
        <button ref={closeRef} className="btn btn-ghost btn-icon shrink-0" onClick={onClose} aria-label="Закрыть карточку">
          <X size={16} aria-hidden />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto overscroll-contain">
        {error ? (
          <div className="p-5">
            <ErrorBox message={error.message} action={error.action} onRetry={load} />
          </div>
        ) : null}
        {b ? (
          <div className="p-4 md:p-5 flex flex-col gap-6">
            <Facts b={b} />
            {latest ? <Verdict item={latest} /> : null}
            <LeadWork key={b.id} b={b} onSaved={saved} onDirtyChange={onDirtyChange} mutations={mutations} />
            <ManualDecision
              b={b}
              onSaved={saved}
              mutations={mutations}
              onExcluded={() => { onDirtyChange(false); onChanged?.(); onClose(); }}
            />
            <HistoryBlock b={b} onItems={(items, nextItemsCursor) => {
              if (!mounted.current) return;
              setB((prev) => prev && prev.id === id ? { ...prev, items: [...prev.items, ...items.filter((item) => !prev.items.some((existing) => existing.id === item.id))], nextItemsCursor } : prev);
            }} />
          </div>
        ) : null}
      </div>
    </>
  );
}

function Section({ title, children, delay = 0 }: { title: string; children: React.ReactNode; delay?: number }) {
  return (
    <section className="row-enter" style={{ animationDelay: `${delay}ms` }}>
      <h3 className="font-[family-name:var(--font-display)] text-[10.5px] font-bold tracking-[0.12em] uppercase text-subtle mb-2.5">{title}</h3>
      {children}
    </section>
  );
}

function CopyButton({ text }: { text: string }) {
  const [result, setResult] = useState<"copied" | "error" | null>(null);
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; if (timer.current) clearTimeout(timer.current); }; }, []);
  return (
    <button
      className="btn btn-ghost btn-icon !w-7 !h-7"
      aria-label={result === "copied" ? "Скопировано" : result === "error" ? "Не удалось скопировать. Попробовать снова" : "Скопировать"}
      title={result === "error" ? "Буфер обмена недоступен" : undefined}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          if (alive.current) setResult("copied");
        } catch {
          if (alive.current) setResult("error");
        } finally {
          if (alive.current) {
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => setResult(null), 1600);
          }
        }
      }}
    >
      {result ? <span className={result === "copied" ? "text-[10px] text-accent" : "text-[10px] text-danger"}>{result === "copied" ? "✓" : "!"}</span> : <Copy size={12} aria-hidden />}
    </button>
  );
}

function Facts({ b }: { b: BusinessDetail }) {
  return (
    <Section title="Сведения">
      <div className="grid grid-cols-2 gap-px bg-line border border-line rounded-[4px] overflow-hidden">
        <div className="bg-surface p-3 col-span-2 flex items-start gap-2.5">
          <MapPin size={15} className="text-subtle shrink-0 mt-0.5" aria-hidden />
          <div className="flex-1 min-w-0">
            <div className="text-[11px] text-subtle">Адрес</div>
            <div className="break-words">{b.address ?? "—"}</div>
          </div>
        </div>
        <div className="bg-surface p-3 flex items-start gap-2.5">
          <Phone size={15} className="text-subtle shrink-0 mt-0.5" aria-hidden />
          <div className="flex-1 min-w-0">
            <div className="text-[11px] text-subtle">Деловой телефон</div>
            <div className="flex flex-wrap items-center gap-1.5 tnum">
              <span className="break-all">{b.phone ?? "не указан"}</span>
              {b.phone ? <CopyButton text={b.phone} /> : null}
            </div>
          </div>
        </div>
        <div className="bg-surface p-3 flex items-start gap-2.5">
          <Star size={15} className="text-subtle shrink-0 mt-0.5" aria-hidden />
          <div>
            <div className="text-[11px] text-subtle">Рейтинг · отзывы</div>
            <div className="tnum">
              <b className="text-accent">{b.rating != null ? fmtNum(b.rating, 1) : "—"}</b> · {fmtNum(b.reviewsCount)}
            </div>
          </div>
        </div>
        <div className="bg-surface p-3 col-span-2 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[13px]">
          {b.mapsUrl ? (
            <a href={b.mapsUrl} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1.5 text-accent link">
              Открыть в Google Maps <ExternalLink size={12} aria-hidden />
            </a>
          ) : (
            <span className="text-subtle">Ссылка на Google Maps недоступна</span>
          )}
          <span className="text-subtle">Впервые найден {fmtDate(b.firstSeenAt)}</span>
          {b.lastCheckedAt ? <span className="text-subtle">Проверен {fmtDate(b.lastCheckedAt)}</span> : null}
        </div>
      </div>
    </Section>
  );
}

function Verdict({ item }: { item: BusinessItem }) {
  const ev = item.websiteEvidence;
  const reasons = item.reasons.filter((r) => r.kind === "exclude" || r.kind === "manual");
  const socials = allSocialLinks(item.social, ev?.socialLinks);
  const summary = selectSummaryProfile(item.social);
  return (
    <Section title="Описание" delay={40}>
      <div className="flex flex-col gap-3 text-[13px] leading-relaxed">
        {summary ? (
          <div>
            <a href={summary.url} target="_blank" rel="noopener noreferrer nofollow" className="link text-subtle text-[11px]">По данным {summary.network}</a>
            <p className="whitespace-pre-line break-words">{socialSummary(summary)}</p>
          </div>
        ) : <p className="text-subtle">Описание соцсетей пока не получено.</p>}
        <VerdictText verdict={item.websiteVerdict} />
        {reasons.length ? <p className="text-muted break-words">{reasons.map((r) => r.text).join(". ")}</p> : null}
        {ev?.confirmed?.map((site) => (
          <a key={site.url} href={site.finalUrl ?? site.url} target="_blank" rel="noopener noreferrer nofollow" className="link text-accent break-all">
            {site.finalUrl ?? site.url}
          </a>
        ))}
        {ev?.ambiguous?.map((site) => (
          <a key={site.url} href={site.finalUrl ?? site.url} target="_blank" rel="noopener noreferrer nofollow" className="link text-muted break-all">
            Проверить сайт · {site.finalUrl ?? site.url}
          </a>
        ))}
        {socials.length ? (
          <nav aria-label="Все найденные соцсети" className="flex flex-wrap gap-x-4 gap-y-1">
            {socials.map(({ url, network }) => (
              <a key={url} href={url} target="_blank" rel="noopener noreferrer nofollow" className="link text-accent inline-flex items-center gap-1">
                {network} <ExternalLink size={12} aria-hidden />
              </a>
            ))}
          </nav>
        ) : null}
      </div>
    </Section>
  );
}

function LeadWork({ b, onSaved, onDirtyChange, mutations }: { b: BusinessDetail; onSaved: (b: BusinessDetail) => void; onDirtyChange: (dirty: boolean) => void; mutations: MutationControl }) {
  const [note, setNote] = useState(b.note);
  const noteRef = useRef(note);
  const [saving, setSaving] = useState<"status" | "note" | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; if (flashTimer.current) clearTimeout(flashTimer.current); };
  }, []);
  useEffect(() => { onDirtyChange(note !== b.note); }, [note, b.note, onDirtyChange]);

  const patch = async (data: { leadStatus?: LeadStatus; note?: string }, what: "status" | "note") => {
    if (!mutations.acquire()) return;
    setSaving(what);
    setError(null);
    try {
      const nb = await api<BusinessDetail>(`/api/businesses/${b.id}`, { method: "PATCH", body: JSON.stringify(data) });
      if (!alive.current || nb.id !== b.id) return;
      if (what === "note") onDirtyChange(noteRef.current !== nb.note);
      onSaved(nb);
      setSaved(what === "status" ? "Статус сохранен" : "Заметка сохранена");
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setSaved(null), 1800);
    } catch (e) {
      if (alive.current) setError((e as ApiError).message);
    } finally {
      if (alive.current) setSaving(null);
      mutations.release();
    }
  };

  return (
    <Section title="Работа с лидом" delay={80}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Статус лида">
          {(Object.keys(LEAD_STATUS_LABEL) as LeadStatus[]).map((s) => (
            <button
              key={s}
              role="radio"
              aria-checked={b.leadStatus === s}
              className="chip !h-8 !text-[12.5px]"
              disabled={mutations.busy}
              onClick={() => b.leadStatus !== s && patch({ leadStatus: s }, "status")}
            >
              {LEAD_STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        <div>
          <label className="field-label" htmlFor={`note-${b.id}`}>
            Заметка {b.noteUpdatedAt ? <span className="text-subtle font-normal">· изменена {fmtDate(b.noteUpdatedAt)}</span> : null}
          </label>
          <textarea
            id={`note-${b.id}`}
            className="input"
            value={note}
            maxLength={5000}
            placeholder="Например: владелец отвечает в Telegram после 12:00"
            onChange={(e) => { noteRef.current = e.target.value; setNote(e.target.value); onDirtyChange(e.target.value !== b.note); }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && note !== b.note && !mutations.busy) {
                e.preventDefault(); void patch({ note }, "note");
              }
            }}
          />
        </div>
        <div className="flex items-center gap-3">
          <button className="btn btn-ghost btn-sm" disabled={note === b.note || mutations.busy} onClick={() => patch({ note }, "note")}>
            {saving === "note" ? "Сохранение…" : "Сохранить заметку"}
          </button>
          <span className="text-[12px] text-accent min-h-4" aria-live="polite">
            {saved}
          </span>
          {error ? <span className="text-[12px] text-danger">{error}</span> : null}
        </div>
      </div>
    </Section>
  );
}

function ManualDecision({ b, onSaved, onExcluded, mutations }: { b: BusinessDetail; onSaved: (b: BusinessDetail) => void; onExcluded: () => void; mutations: MutationControl }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"confirm" | "exclude" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const confirmed = b.decisions[0]?.decision === "confirm";
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const confirmLead = async () => {
    if (!mutations.acquire()) return;
    setBusy("confirm");
    setError(null);
    try {
      const detail = await api<BusinessDetail>(`/api/businesses/${b.id}/decision`, { method: "POST", body: JSON.stringify({ decision: "confirm" }) });
      if (alive.current && detail.id === b.id) onSaved(detail);
    } catch (e) {
      if (alive.current) setError((e as ApiError).message);
    } finally {
      if (alive.current) setBusy(null);
      mutations.release();
    }
  };

  const exclude = async () => {
    if (!mutations.acquire()) return;
    setBusy("exclude");
    setError(null);
    try {
      await api(`/api/businesses/${b.id}/exclude`, { method: "POST" });
      if (alive.current) onExcluded();
    } catch (e) {
      if (alive.current) setError((e as ApiError).message);
    } finally {
      if (alive.current) setBusy(null);
      mutations.release();
    }
  };

  return (
    <Section title="Ручное решение" delay={100}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <button className="btn btn-primary btn-sm" onClick={confirmLead} disabled={mutations.busy || confirmed}>
            <ThumbsUp size={13} aria-hidden /> {confirmed ? "Подтвержден" : busy === "confirm" ? "Сохранение…" : "Подтвердить кандидата"}
          </button>
          <button className="btn btn-danger btn-sm" aria-expanded={confirming} onClick={() => setConfirming((v) => !v)} disabled={mutations.busy}>
            <Ban size={13} aria-hidden /> Исключить
          </button>
        </div>
        {confirming ? (
          <div role="alertdialog" aria-label="Подтверждение исключения" className="rounded-[4px] border border-[color-mix(in_oklab,var(--color-danger)_50%,transparent)] bg-bg p-3.5 flex flex-col gap-3 fade-in">
            <p className="text-[13px] leading-snug">
              <b>Исключить «{b.name ?? "бизнес"}»?</b>{" "}
              <span className="text-muted">История, статус и заметка будут удалены.</span>
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button className="btn btn-danger btn-sm" onClick={exclude} disabled={mutations.busy} autoFocus>
                {busy === "exclude" ? "Исключение…" : "Исключить и удалить историю"}
              </button>
              <button className="btn btn-ghost btn-sm" onClick={() => setConfirming(false)} disabled={mutations.busy}>
                Отмена
              </button>
            </div>
          </div>
        ) : null}
        {error ? <span className="text-[12px] text-danger">{error}</span> : null}
        {b.decisions.length ? (
          <ul className="flex flex-col gap-1.5 text-[12.5px] text-subtle">
            {b.decisions.map((d) => (
              <li key={d.id} className="flex gap-2">
                <span className="tnum shrink-0">{fmtDate(d.createdAt)}</span>
                <span>Подтвержден вручную</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Section>
  );
}

function HistoryBlock({ b, onItems }: { b: BusinessDetail; onItems: (items: BusinessItem[], cursor: number | null) => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; abort.current?.abort(); }; }, []);
  const more = async () => {
    if (!b.nextItemsCursor || loading) return;
    const controller = new AbortController(); abort.current = controller;
    setLoading(true); setError(null);
    try {
      const detail = await api<BusinessDetail>(`/api/businesses/${b.id}?beforeItem=${b.nextItemsCursor}&limit=50`, { signal: controller.signal });
      if (alive.current && detail.id === b.id) onItems(detail.items, detail.nextItemsCursor ?? null);
    } catch (e) {
      if (alive.current && !controller.signal.aborted) setError((e as Error).message);
    } finally { if (alive.current) setLoading(false); }
  };
  const latestId = b.latestItem?.id ?? b.items.find((item) => item.outcome !== "skipped")?.id ?? b.items[0]?.id;
  const older = b.items.filter((item) => item.id !== latestId);
  if (!older.length && !b.events.length && !b.nextItemsCursor) return null;
  return (
    <Section title="История" delay={140}>
      <ul className="flex flex-col gap-1.5 text-[12.5px] text-muted">
        {older.map((i) => (
          <li key={i.id} className="flex gap-2">
            <History size={13} className="shrink-0 mt-0.5 text-subtle" aria-hidden />
            <span>
              <span className="tnum text-subtle">{fmtDate(i.checkedAt)}</span> · запуск #{i.runId}: {i.outcome === "skipped" ? "пропущен (повтор)" : `${i.websiteVerdict ? VERDICT_LABEL[i.websiteVerdict] : ""}`}
            </span>
          </li>
        ))}
        {b.events.map((e) => (
          <li key={`e${e.id}`} className="flex gap-2">
            <History size={13} className="shrink-0 mt-0.5 text-subtle" aria-hidden />
            <span>
              <span className="tnum text-subtle">{fmtDate(e.createdAt)}</span> ·{" "}
              {e.type === "status"
                ? `статус: ${LEAD_STATUS_LABEL[e.fromValue as LeadStatus] ?? e.fromValue} → ${LEAD_STATUS_LABEL[e.toValue as LeadStatus] ?? e.toValue}`
                : "заметка изменена"}
            </span>
          </li>
        ))}
      </ul>
      {error ? <div className="text-[12px] text-danger mt-2">{error}</div> : null}
      {b.nextItemsCursor ? <button className="btn btn-ghost btn-sm mt-3" disabled={loading} onClick={more}>{loading ? "Загрузка…" : "Показать более ранние проверки"}</button> : null}
    </Section>
  );
}
