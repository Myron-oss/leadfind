"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Check, Copy, History, Phone, Search, UserCheck } from "lucide-react";
import { api, ApiError, fmtDate } from "@/lib/client";
import {
  BINDING_END_REASON,
  checkReasonText,
  connectionLabel,
  FIRST_DRAFT_LABEL,
  firstDraftReasonText,
  PHONE_STATUS_LABEL,
  phoneReasonText,
  type BindingHistoryItem,
  type ClientPhoneView,
  type LeadBinding,
  type LeadPhoneView,
  type TgCandidate,
} from "@/lib/telegram-view";
import { ErrorBox, Switch } from "./ui";
import { cn } from "@/lib/utils";

// Проверка телефона клиента в Telegram: номер → кеш → очередь моста → найденный
// аккаунт → подтверждение вами → (по желанию) первый черновик в поле ввода Telegram.
// Найденный аккаунт ничего не отправляет. Отправляете вы сами в Telegram.

const FAST_POLL_MS = 4000;
const SLOW_POLL_MS = 20000;

function time(iso: string | null | undefined) {
  if (!iso) return "";
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : fmtDate(iso);
}

function countryName(code: string | null) {
  if (!code) return null;
  try {
    return new Intl.DisplayNames(["ru"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function busyLead(lead: LeadPhoneView | null) {
  if (!lead) return false;
  return lead.status === "queued" || lead.status === "rate_limited" || ["queued", "generating", "pending"].includes(lead.firstDraft?.status ?? "");
}

export function TelegramPhonePanel({ businessId }: { businessId: number }) {
  const [view, setView] = useState<ClientPhoneView | null>(null);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const titleId = useId();

  const load = useCallback(async () => {
    try {
      const v = await api<ClientPhoneView>(`/api/clients/${businessId}/telegram/phone`);
      if (!alive.current) return;
      setView(v);
      setError(null);
    } catch (e) {
      if (alive.current) setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  }, [businessId]);

  const lead = view?.lead ?? null;
  const fast = busyLead(lead);

  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- первичная загрузка состояния проверки
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, fast ? FAST_POLL_MS : SLOW_POLL_MS);
    return () => clearInterval(t);
  }, [load, fast]);

  const mutate = useCallback(
    async (fn: () => Promise<{ lead?: LeadPhoneView } | unknown>) => {
      if (busy) return;
      setBusy(true);
      try {
        const r = (await fn()) as { lead?: LeadPhoneView } | undefined;
        if (r && typeof r === "object" && "lead" in r && r.lead && alive.current) {
          setView((v) => (v ? { ...v, lead: r.lead! } : v));
        }
        setError(null);
        await load();
      } catch (e) {
        if (alive.current) setError({ message: (e as ApiError).message, action: (e as ApiError).action });
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [busy, load],
  );

  const send = (path: string, method: string, payload?: unknown) => () =>
    api<{ lead?: LeadPhoneView }>(`/api/clients/${businessId}/telegram/${path}`, { method, body: payload === undefined ? undefined : JSON.stringify(payload) });

  const conn = connectionLabel(view?.status ?? null);
  const online = view?.status.bridge === "online";

  return (
    <section aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id={titleId} className="h2 text-[22px]">
          Telegram по номеру телефона
        </h3>
        {lead ? <StatusTag lead={lead} /> : null}
      </div>

      {error ? <ErrorBox message={error.message} action={error.action} onRetry={load} className="mt-3" /> : null}
      {!view && !error ? (
        <p className="mt-3 text-[14.5px] text-subtle" aria-busy="true">
          Загрузка…
        </p>
      ) : null}

      {view && !lead ? (
        <Note>
          <span className="font-semibold text-text">{online ? "Telegram-аккаунт не подключён" : conn.label}.</span> {online ? conn.hint ?? "Подключите аккаунт через bridge login." : conn.hint ?? ""}
          <span className="mt-1 block">
            Без подключённого аккаунта номер не проверяется.{" "}
            {online ? (
              <a href="/settings#integrations" className="link text-text">
                Подключить Telegram
              </a>
            ) : null}
          </span>
        </Note>
      ) : null}

      {lead ? (
        <div className="mt-4 flex flex-col gap-4">
          <PhoneLine lead={lead} />

          {lead.status === "invalid_phone" && lead.phone?.status !== "ok" ? (
            <ClarifyPhone lead={lead} busy={busy} onSave={(phoneOverride) => mutate(send("phone", "PATCH", { phoneOverride }))} />
          ) : null}

          {lead.status === "not_checked" && lead.phone?.status === "ok" ? (
            <div className="rounded-[20px] border border-white/12 bg-white/[0.03] p-5">
              <p className="text-[15px] leading-relaxed text-muted">
                Мост спросит Telegram, какой аккаунт привязан к этому номеру. Поиск идёт через ваш аккаунт: адресная книга не меняется, сообщения не отправляются. Найденный аккаунт вы подтвердите сами.
              </p>
              <button type="button" className="btn btn-primary mt-4" disabled={busy} onClick={() => mutate(send("phone/check", "POST", {}))}>
                <Phone size={17} aria-hidden /> Проверить номер
              </button>
            </div>
          ) : null}

          {lead.status === "queued" ? (
            <Note live>
              <span className="dot pulse-dot mr-2 align-middle" style={{ background: "#f4f4f5" }} aria-hidden />
              Проверка в очереди. Telegram опрашивается не чаще раза в 3 секунды — результат появится здесь сам.
            </Note>
          ) : null}

          {lead.status === "rate_limited" ? (
            <Note live>
              Telegram попросил подождать перед следующей проверкой.{lead.check?.retryAfter ? ` Продолжим автоматически после ${time(lead.check.retryAfter)}.` : ""} Это не значит, что аккаунта нет.
            </Note>
          ) : null}

          {lead.status === "unresolved" || lead.status === "error" || (lead.status === "invalid_phone" && lead.phone?.status === "ok") ? (
            <div className="rounded-[20px] border border-white/12 bg-white/[0.03] p-5">
              <p className="text-[15px] leading-relaxed text-muted">{checkReasonText(lead.check?.errorCode) ?? "Через ваш аккаунт определить не удалось."}</p>
              {lead.check?.checkedAt ? <p className="mt-1 text-[13px] text-subtle">Проверено {fmtDate(lead.check.checkedAt)}</p> : null}
              <RetryButton lead={lead} busy={busy} onRetry={() => mutate(send("phone/check", "POST", { force: true }))} />
              {online ? <CorrectBinding busy={busy} label="Указать диалог вручную" onPick={(peerId) => mutate(send("binding", "POST", { op: "correct", peerId }))} /> : null}
            </div>
          ) : null}

          {lead.binding ? (
            <BindingCard
              lead={lead}
              binding={lead.binding}
              busy={busy}
              online={online}
              onConfirm={() => mutate(send("binding", "POST", { op: "confirm", bindingId: lead.binding!.id }))}
              onCorrect={(peerId) => mutate(send("binding", "POST", { op: "correct", peerId }))}
              onRemove={() => {
                if (!window.confirm("Удалить привязку клиента к этому аккаунту Telegram? Диалог в Telegram не изменится.")) return;
                void mutate(send("binding", "DELETE"));
              }}
              onDrafts={(enabled) => mutate(send("phone", "PATCH", { draftsEnabled: enabled }))}
              onRetry={() => mutate(send("phone/check", "POST", { force: true }))}
            />
          ) : lead.status === "resolved" ? (
            <div className="rounded-[20px] border border-white/12 bg-white/[0.03] p-5">
              <p className="text-[15px] leading-relaxed text-muted">Привязки нет. Аккаунт, найденный по номеру, вы раньше удалили или заменили.</p>
              <RetryButton lead={lead} busy={busy} onRetry={() => mutate(send("phone/check", "POST", { force: true }))} />
            </div>
          ) : null}

          {lead.previousBinding && !lead.binding ? (
            <p className="text-[14px] text-subtle">
              Прежняя привязка ({lead.previousBinding.displayName || "без имени"}): {BINDING_END_REASON[lead.previousBinding.endReason ?? ""] ?? "завершена"}.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <BindingHistory businessId={businessId} />
            {lead.telegramEnabled ? (
              <button
                type="button"
                className="link text-[13.5px] text-subtle"
                disabled={busy}
                onClick={() => {
                  if (!window.confirm("Исключить клиента из Telegram-обработки? Проверки и черновики для него остановятся; найденная привязка сохранится в истории.")) return;
                  void mutate(send("phone", "PATCH", { telegramEnabled: false }));
                }}
              >
                Исключить из Telegram-обработки
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function Note({ children, live }: { children: React.ReactNode; live?: boolean }) {
  return (
    <div className="rounded-[20px] border border-dashed border-white/14 p-5 text-[15px] leading-relaxed text-muted" role={live ? "status" : undefined}>
      {children}
    </div>
  );
}

function StatusTag({ lead }: { lead: LeadPhoneView }) {
  const alert = lead.status === "invalid_phone" || lead.status === "error";
  const soft = lead.status === "not_checked" || lead.status === "unresolved";
  return (
    <span className={cn("tag", alert && "tag-alert", soft && "tag-soft")} role="status">
      {lead.status === "queued" ? <span className="dot pulse-dot" style={{ background: "#f4f4f5" }} aria-hidden /> : null}
      {PHONE_STATUS_LABEL[lead.status]}
    </span>
  );
}

function PhoneLine({ lead }: { lead: LeadPhoneView }) {
  const p = lead.phone;
  if (!p) return null;
  return (
    <dl className="grid gap-x-6 gap-y-1 text-[14.5px] sm:grid-cols-[auto_1fr]">
      <dt className="text-subtle">Телефон в карточке</dt>
      <dd className="tnum [overflow-wrap:anywhere]">{p.raw || "не указан"}</dd>
      {p.override ? (
        <>
          <dt className="text-subtle">Уточнён вами</dt>
          <dd className="tnum">{p.override}</dd>
        </>
      ) : null}
      {p.e164 ? (
        <>
          <dt className="text-subtle">Для проверки</dt>
          <dd className="tnum">
            {p.e164}
            {p.extension ? <span className="text-muted"> · доб. {p.extension} (в Telegram не передаётся)</span> : null}
          </dd>
        </>
      ) : null}
      <dt className="text-subtle">Страна</dt>
      <dd>{p.region ? `${countryName(p.region)} — из адреса карточки` : "в адресе не указана"}</dd>
    </dl>
  );
}

function ClarifyPhone({ lead, busy, onSave }: { lead: LeadPhoneView; busy: boolean; onSave: (value: string | null) => void }) {
  const [value, setValue] = useState(lead.phone?.override ?? "");
  const id = useId();
  const reason = phoneReasonText(lead.phone?.reason) ?? "Номер нельзя проверить без уточнения.";
  return (
    <form
      className="rounded-[20px] border border-[rgb(240_163_154/0.32)] bg-[rgb(240_163_154/0.04)] p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) onSave(value.trim());
      }}
    >
      <p className="text-[15px] leading-relaxed text-muted">{reason} Код страны мы сами не подставляем.</p>
      <label htmlFor={id} className="field-label mt-3 block text-[14px]">
        Номер в международном формате
      </label>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <input
          id={id}
          type="tel"
          inputMode="tel"
          autoComplete="off"
          className="input sm:max-w-[320px]"
          placeholder="+380 44 123 45 67"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-describedby={`${id}-hint`}
        />
        <button type="submit" className="btn btn-ghost" disabled={busy || !value.trim()}>
          Сохранить номер
        </button>
      </div>
      <p id={`${id}-hint`} className="mt-2 text-[13px] text-subtle">
        Телефон в карточке бизнеса не меняется — уточнённый номер используется только для проверки Telegram.
      </p>
      {lead.phone?.override ? (
        <button type="button" className="link mt-2 text-[13.5px] text-subtle" disabled={busy} onClick={() => onSave(null)}>
          Сбросить уточнение
        </button>
      ) : null}
    </form>
  );
}

/** true, пока не наступило время retryAllowedAt; перерисовывается само, когда срок прошёл. */
function useTooEarly(iso: string | null | undefined): boolean {
  const allowedMs = iso ? Date.parse(iso) : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (allowedMs == null || allowedMs <= now) return;
    const t = setTimeout(() => setNow(Date.now()), Math.min(allowedMs - now + 500, 60000));
    return () => clearTimeout(t);
  }, [allowedMs, now]);
  return allowedMs != null && allowedMs > now;
}

function RetryButton({ lead, busy, onRetry }: { lead: LeadPhoneView; busy: boolean; onRetry: () => void }) {
  const tooEarly = useTooEarly(lead.check?.retryAllowedAt);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy || tooEarly} onClick={onRetry}>
        Повторить проверку
      </button>
      {tooEarly ? <span className="text-[13px] text-subtle">Можно после {time(lead.check?.retryAllowedAt)}</span> : null}
    </div>
  );
}

function BindingCard({
  lead,
  binding,
  busy,
  online,
  onConfirm,
  onCorrect,
  onRemove,
  onDrafts,
  onRetry,
}: {
  lead: LeadPhoneView;
  binding: LeadBinding;
  busy: boolean;
  online: boolean;
  onConfirm: () => void;
  onCorrect: (peerId: number) => void;
  onRemove: () => void;
  onDrafts: (enabled: boolean) => void;
  onRetry: () => void;
}) {
  const confirmed = binding.status === "confirmed";
  const source =
    binding.matchSource === "phone_lookup"
      ? `Найден по номеру ${binding.phoneE164 ?? ""} · поиск Telegram по номеру${lead.check?.checkedAt ? ` · ${fmtDate(lead.check.checkedAt)}` : ""}`
      : "Диалог выбран вами вручную";
  return (
    <div className={cn("rounded-[20px] border p-5", confirmed ? "border-white/16 bg-white/[0.04]" : "border-white/12 bg-white/[0.03]")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-[17px] font-semibold" title={binding.displayName ?? undefined}>
            {binding.displayName || "Без имени"}
          </div>
          <div className="text-[14px] text-muted">{binding.username ? `@${binding.username}` : "без username — аккаунт при этом есть"}</div>
          <div className="mt-1 text-[13px] text-subtle">{source}</div>
        </div>
        <span className={cn("tag shrink-0", !confirmed && "tag-soft")}>
          {confirmed ? <UserCheck size={15} aria-hidden /> : null}
          {confirmed ? "Подтверждено вами" : "Ждёт подтверждения"}
        </span>
      </div>

      {!confirmed ? (
        <p className="mt-3 text-[14.5px] leading-relaxed text-muted">
          Совпадение номера показывает, кого Telegram нашёл по этому номеру. Это не доказывает, что аккаунт принадлежит владельцу бизнеса — проверьте профиль перед подтверждением.
        </p>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {!confirmed ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onConfirm}>
            <Check size={15} aria-hidden /> Подтвердить
          </button>
        ) : null}
        {binding.openUrl ? (
          <a href={binding.openUrl} target="_blank" rel="noopener noreferrer nofollow" className="btn btn-ghost btn-sm">
            {confirmed ? "Открыть Telegram" : "Посмотреть профиль"} <ArrowUpRight size={15} aria-hidden />
          </a>
        ) : null}
        {online ? <CorrectBinding busy={busy} label={confirmed ? "Исправить" : "Это не тот человек"} onPick={onCorrect} /> : null}
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onRemove}>
          Удалить привязку
        </button>
        {lead.check && !lead.check.queued && binding.matchSource === "phone_lookup" ? <RetryInline lead={lead} busy={busy} onRetry={onRetry} /> : null}
      </div>

      {confirmed ? <DraftsBlock lead={lead} busy={busy} onDrafts={onDrafts} /> : null}
    </div>
  );
}

function RetryInline({ lead, busy, onRetry }: { lead: LeadPhoneView; busy: boolean; onRetry: () => void }) {
  const tooEarly = useTooEarly(lead.check?.retryAllowedAt);
  if (tooEarly) return null;
  return (
    <button type="button" className="link text-[13.5px] text-subtle" disabled={busy} onClick={onRetry}>
      Проверить номер заново
    </button>
  );
}

function DraftsBlock({ lead, busy, onDrafts }: { lead: LeadPhoneView; busy: boolean; onDrafts: (enabled: boolean) => void }) {
  const id = useId();
  const [copied, setCopied] = useState(false);
  const fd = lead.firstDraft;
  const reason = firstDraftReasonText(fd?.reason);
  return (
    <div className="mt-5 border-t border-white/10 pt-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor={id} className="cursor-pointer font-semibold">
            Готовить первый черновик
          </label>
          <p className="mt-1 text-[14px] leading-relaxed text-muted">
            AI напишет первое сообщение по данным карточки и вашему предложению и положит его в поле ввода этого диалога в Telegram. Ничего не отправляется — отправляете вы сами.
          </p>
        </div>
        <Switch id={id} checked={lead.draftsEnabled} disabled={busy || !lead.canEnableDrafts} onChange={onDrafts} label="Готовить первый черновик" />
      </div>
      {lead.draftsEnabled && fd ? (
        <div className="mt-3" aria-live="polite">
          <div className="text-[14.5px] font-semibold">
            {fd.status === "generating" ? <span className="dot pulse-dot mr-2 align-middle" style={{ background: "#f4f4f5" }} aria-hidden /> : null}
            {FIRST_DRAFT_LABEL[fd.status]}
          </div>
          {reason ? <p className="mt-0.5 text-[13.5px] text-muted">{reason}</p> : null}
          {fd.text ? (
            <>
              <blockquote
                className={cn(
                  "scroll-contain mt-2 max-h-[min(260px,36dvh)] whitespace-pre-wrap rounded-[16px] border border-white/10 bg-black/30 px-4 py-3 text-[15px] leading-relaxed [overflow-wrap:anywhere]",
                  (fd.status === "stale" || fd.status === "superseded") && "opacity-60",
                )}
              >
                {fd.text}
              </blockquote>
              <button
                type="button"
                className="btn btn-ghost btn-sm mt-2"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(fd.text ?? "");
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1600);
                  } catch {
                    /* буфер недоступен — текст можно выделить вручную */
                  }
                }}
              >
                {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />} {copied ? "Скопировано" : "Копировать"}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function CorrectBinding({ busy, label, onPick }: { busy: boolean; label: string; onPick: (peerId: number) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [items, setItems] = useState<TgCandidate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  useEffect(() => {
    if (!open) return;
    const c = new AbortController();
    const t = setTimeout(async () => {
      try {
        const sp = new URLSearchParams();
        if (q.trim()) sp.set("q", q.trim());
        const r = await api<{ items: TgCandidate[] }>(`/api/telegram/dialogs?${sp}`, { signal: c.signal });
        setItems(r.items);
        setError(null);
      } catch (e) {
        if (!c.signal.aborted) setError((e as ApiError).message);
      }
    }, 300);
    return () => {
      clearTimeout(t);
      c.abort();
    };
  }, [open, q]);

  if (!open) {
    return (
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  }
  return (
    <div className="mt-2 w-full rounded-[18px] border border-white/12 bg-black/20 p-4">
      <label htmlFor={inputId} className="text-[14px] text-muted">
        Выберите правильный личный диалог (сообщения при поиске не читаются)
      </label>
      <div className="relative mt-2">
        <Search size={17} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted" aria-hidden />
        <input id={inputId} type="search" className="input !rounded-full !pl-11" placeholder="Имя или @username…" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} enterKeyHint="search" />
      </div>
      {error ? <p className="mt-3 text-[14px] text-danger">{error}</p> : null}
      {items == null && !error ? <p className="mt-3 text-[14px] text-subtle">Загрузка…</p> : null}
      {items && items.length === 0 ? <p className="mt-3 text-[14px] text-subtle">Ничего не найдено.</p> : null}
      {items && items.length ? (
        <ul className="scroll-contain mt-3 flex max-h-[260px] flex-col gap-1" aria-label="Диалоги Telegram">
          {items.map((c) => (
            <li key={c.peerId} className="flex items-center justify-between gap-3 rounded-[14px] px-3 py-2 hover:bg-white/[0.04]">
              <span className="min-w-0">
                <span className="block truncate text-[15px] font-semibold" title={c.title}>
                  {c.title}
                </span>
                <span className="block truncate text-[13px] text-subtle">{c.username ? `@${c.username}` : "без username"}</span>
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm shrink-0"
                disabled={busy}
                onClick={() => {
                  onPick(c.peerId);
                  setOpen(false);
                }}
                aria-label={`Выбрать диалог: ${c.title}`}
              >
                Выбрать
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="link mt-3 text-[14px] text-subtle" onClick={() => setOpen(false)}>
        Отмена
      </button>
    </div>
  );
}

const HISTORY_EVENT: Record<string, string> = {
  suggested: "Найден по номеру",
  confirmed: "Подтверждено вами",
  corrected: "Исправлено вами",
  removed: "Удалено вами",
  phone_changed: "Устарело: телефон изменился",
  lookup_changed: "Устарело: найден другой аккаунт",
  lookup_unresolved: "Устарело: аккаунт больше не находится",
};

function BindingHistory({ businessId }: { businessId: number }) {
  const [items, setItems] = useState<BindingHistoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <details
      className="group text-[14px]"
      onToggle={async (e) => {
        if (!(e.currentTarget as HTMLDetailsElement).open) return;
        try {
          const r = await api<{ items: BindingHistoryItem[] }>(`/api/clients/${businessId}/telegram/binding`);
          setItems(r.items);
          setError(null);
        } catch (err) {
          setError((err as ApiError).message);
        }
      }}
    >
      <summary className="link inline-flex cursor-pointer list-none items-center gap-1.5 text-[13.5px] text-subtle">
        <History size={14} aria-hidden /> История привязки
      </summary>
      {error ? <p className="mt-2 text-danger">{error}</p> : null}
      {items && items.length === 0 ? <p className="mt-2 text-subtle">Изменений пока нет.</p> : null}
      {items && items.length ? (
        <ol className="mt-2 flex flex-col gap-1.5">
          {items.map((h, i) => (
            <li key={`${h.bindingId}-${h.at}-${i}`} className="text-muted">
              <time dateTime={h.at} className="text-subtle">
                {fmtDate(h.at)}
              </time>{" "}
              · {HISTORY_EVENT[h.event] ?? h.event} · {h.displayName || "без имени"}
              {h.username ? ` (@${h.username})` : ""}
            </li>
          ))}
        </ol>
      ) : null}
    </details>
  );
}
