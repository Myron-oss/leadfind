"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, Copy, Link2, Search, Unlink } from "lucide-react";
import { api, ApiError, fmtDate } from "@/lib/client";
import { connectionLabel, DIALOG_STATE_LABEL, reasonText, type ClientTelegramView, type TgCandidate, type TgDialog, type TgDraft } from "@/lib/telegram-view";
import { ErrorBox } from "./ui";
import { cn } from "@/lib/utils";

// Переписка клиента из Telegram через локальный мост в режиме «только черновики».
// Отправки отсюда нет: мост кладёт текст в поле ввода Telegram, а отправляете вы сами.

const POLL_MS = 4000;

function opId() {
  return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function TelegramPanel({ businessId, onOpenUrl }: { businessId: number; onOpenUrl: (url: string | null) => void }) {
  const [view, setView] = useState<ClientTelegramView | null>(null);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const v = await api<ClientTelegramView>(`/api/clients/${businessId}/telegram`);
      if (!alive.current) return;
      setView(v);
      setError(null);
      onOpenUrl(v.dialog?.openUrl ?? null);
    } catch (e) {
      if (alive.current) setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  }, [businessId, onOpenUrl]);

  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- первичная загрузка переписки
    load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(t);
    };
  }, [load]);

  const mutate = useCallback(
    async (fn: () => Promise<unknown>) => {
      if (busy) return;
      setBusy(true);
      try {
        await fn();
        await load();
      } catch (e) {
        if (alive.current) setError({ message: (e as ApiError).message, action: (e as ApiError).action });
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [busy, load],
  );

  const conn = connectionLabel(view?.status ?? null);
  const connected = view?.status.bridge === "online" && view.status.connection.state === "connected";
  const dialog = view?.dialog ?? null;

  return (
    <section aria-labelledby={`tg-${businessId}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id={`tg-${businessId}`} className="h2 text-[22px]">
          Переписка в Telegram
        </h3>
        {dialog ? <DialogStateTag dialog={dialog} /> : view ? <span className={cn("tag", !conn.ok && "tag-soft")}>{conn.label}</span> : null}
      </div>

      {error ? <ErrorBox message={error.message} action={error.action} onRetry={load} className="mt-3" /> : null}

      {!view && !error ? (
        <p className="mt-3 text-[14.5px] text-subtle" aria-busy="true">
          Загрузка…
        </p>
      ) : null}

      {view && !dialog && !connected ? (
        <Note>
          <span className="font-semibold text-text">{conn.label}.</span> {conn.hint ?? ""}
          <span className="mt-1 block">Без подключения мост ничего не читает и ничего не пишет в Telegram.</span>
        </Note>
      ) : null}

      {view && !dialog && connected ? <BindDialog businessId={businessId} busy={busy} onBind={(peerId) => mutate(() => api(`/api/clients/${businessId}/telegram`, { method: "POST", body: JSON.stringify({ peerId }) }))} /> : null}

      {view && dialog ? (
        <div className="mt-4 flex flex-col gap-4">
          {!connected ? (
            <Note>
              <span className="font-semibold text-text">{conn.label}.</span> {conn.hint ?? ""} Показана сохранённая история.
            </Note>
          ) : null}
          <DialogHeader dialog={dialog} busy={busy} onUnbind={() => {
            if (!window.confirm(`Отвязать диалог «${dialog.title}»? Мост перестанет его читать и удалит сохранённую историю. Сам диалог в Telegram не изменится.`)) return;
            void mutate(() => api(`/api/clients/${businessId}/telegram`, { method: "DELETE" }));
          }} />
          <Messages items={view.messages} />
          {dialog.aiEnabled ? (
            <DraftCard
              dialog={dialog}
              draft={view.draft}
              aiConfigured={view.status.bridge === "online" ? view.status.ai.configured : false}
              busy={busy}
              onReplace={() =>
                mutate(async () => {
                  const live = await api<{ telegramDraft: { hash: string | null } | null }>(`/api/clients/${businessId}/telegram/live-draft`);
                  if (!window.confirm("Заменить текущий черновик в поле ввода Telegram предложением AI? Ваш текст в поле ввода будет заменён. Сообщение не отправится.")) return;
                  const r = await api<{ result: { status: string; reason?: string } }>(`/api/clients/${businessId}/telegram/draft`, {
                    method: "POST",
                    body: JSON.stringify({ opId: opId(), expectedDraftHash: live.telegramDraft?.hash ?? null }),
                  });
                  if (r.result.status === "conflict") throw new ApiError("Черновик в Telegram изменился, пока вы решали", 409, "Проверьте поле ввода в Telegram и повторите");
                })
              }
              onDisable={() => mutate(() => api(`/api/clients/${businessId}/telegram`, { method: "PATCH", body: JSON.stringify({ aiEnabled: false }) }))}
            />
          ) : (
            <EnableAi busy={busy} onEnable={() => mutate(() => api(`/api/clients/${businessId}/telegram`, { method: "PATCH", body: JSON.stringify({ aiEnabled: true, consentConfirmed: true }) }))} />
          )}
        </div>
      ) : null}
    </section>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <div className="mt-3 rounded-[20px] border border-dashed border-white/14 p-5 text-[15px] leading-relaxed text-muted">{children}</div>;
}

function DialogStateTag({ dialog }: { dialog: TgDialog }) {
  const working = dialog.state === "generating";
  const alert = dialog.state === "error" || dialog.state === "draft_conflict";
  return (
    <span className={cn("tag", alert && "tag-alert", dialog.state === "idle" && "tag-soft")} role="status">
      {working ? <span className="dot pulse-dot" style={{ background: "#f4f4f5" }} aria-hidden /> : null}
      {dialog.aiEnabled || dialog.state !== "idle" ? DIALOG_STATE_LABEL[dialog.state] : "AI выключен"}
    </span>
  );
}

function DialogHeader({ dialog, busy, onUnbind }: { dialog: TgDialog; busy: boolean; onUnbind: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="truncate text-[16px] font-semibold" title={dialog.title}>
          {dialog.title}
          {dialog.username ? <span className="font-normal text-muted"> · @{dialog.username}</span> : null}
        </div>
        <div className="text-[13.5px] text-subtle">Мост читает только этот диалог{dialog.lastActivityAt ? ` · последнее сообщение ${fmtDate(dialog.lastActivityAt)}` : ""}</div>
      </div>
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onUnbind}>
        <Unlink size={15} aria-hidden /> Отвязать диалог
      </button>
    </div>
  );
}

function Messages({ items }: { items: ClientTelegramView["messages"] }) {
  const box = useRef<HTMLDivElement>(null);
  const lastId = items.at(-1)?.id;
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastId]);
  if (!items.length) {
    return <div className="rounded-[20px] border border-dashed border-white/14 p-5 text-[14.5px] text-muted">Сообщений пока нет. Новые сообщения этого диалога появятся здесь.</div>;
  }
  return (
    <div ref={box} className="scroll-contain flex max-h-[min(380px,45dvh)] flex-col gap-2.5 pr-1" role="log" aria-label="Сообщения диалога" tabIndex={0}>
      {items.map((m) => (
        <div key={m.id} className={cn("max-w-[min(560px,88%)] rounded-[20px] border px-4 py-2.5", m.direction === "in" ? "self-start border-white/12 bg-white/[0.06]" : "self-end border-white/10 bg-white/[0.02]")}>
          <div className="flex items-baseline justify-between gap-3 text-[12.5px] text-subtle">
            <span className="font-semibold text-[#d4d4d8]">{m.direction === "in" ? "Клиент" : "Вы"}</span>
            <time dateTime={m.date}>
              {fmtDate(m.date)}
              {m.editedAt ? " · изменено" : ""}
            </time>
          </div>
          <p className="mt-0.5 whitespace-pre-wrap text-[15px] leading-relaxed [overflow-wrap:anywhere]">{m.text || (m.hasMedia ? "Вложение" : "—")}</p>
          {m.text && m.hasMedia ? <p className="text-[12.5px] text-subtle">+ вложение</p> : null}
        </div>
      ))}
    </div>
  );
}

function EnableAi({ busy, onEnable }: { busy: boolean; onEnable: () => void }) {
  const [agree, setAgree] = useState(false);
  const id = useId();
  return (
    <div className="rounded-[20px] border border-white/12 bg-white/[0.03] p-5">
      <div className="font-semibold">AI-черновики для этого диалога выключены</div>
      <p className="mt-1 text-[14.5px] leading-relaxed text-muted">
        Когда включите, AI-менеджер будет готовить ответ на новые сообщения клиента и класть его в поле ввода этого диалога в Telegram. Отправляете вы сами.
      </p>
      <label htmlFor={id} className="mt-3 flex cursor-pointer items-start gap-3 text-[14.5px] leading-relaxed">
        <input id={id} type="checkbox" className="mt-1 size-[18px] shrink-0 accent-white" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
        <span>Собеседник знает и согласен, что переписка обрабатывается AI для подготовки ответов (по условиям Telegram).</span>
      </label>
      <button type="button" className="btn btn-primary mt-4" disabled={!agree || busy} onClick={onEnable}>
        Включить AI-черновики
      </button>
    </div>
  );
}

function DraftCard({ dialog, draft, aiConfigured, busy, onReplace, onDisable }: { dialog: TgDialog; draft: TgDraft | null; aiConfigured: boolean; busy: boolean; onReplace: () => void; onDisable: () => void }) {
  const [copied, setCopied] = useState(false);
  const reason = reasonText(dialog.stateReason);
  const title = (() => {
    if (dialog.state === "generating") return "Ответ готовится…";
    if (!draft) return dialog.awaitingReply ? "Ответ ещё не готов" : "Ждём сообщения клиента";
    switch (draft.status) {
      case "ready":
        return "Черновик готов, в Telegram ещё не записан";
      case "written":
        return "Черновик в поле ввода Telegram — проверьте и отправьте сами";
      case "conflict":
        return "Предложение AI сохранено здесь";
      case "user_edited":
        return "Вы изменили черновик в Telegram";
      case "sent":
        return "Вы отправили черновик AI";
      case "superseded":
        return "Вы ответили своим текстом";
      default:
        return "Результат устарел";
    }
  })();
  const showText = draft && ["ready", "written", "conflict", "user_edited", "stale"].includes(draft.status);
  const canReplace = draft && (draft.status === "conflict" || draft.status === "user_edited") && draft.isCurrent;

  return (
    <div className={cn("rounded-[20px] border p-5", draft?.status === "conflict" ? "border-[rgb(240_163_154/0.32)] bg-[rgb(240_163_154/0.04)]" : "border-white/12 bg-white/[0.03]")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="font-semibold" aria-live="polite">
          {dialog.state === "generating" ? <span className="dot pulse-dot mr-2 align-middle" style={{ background: "#f4f4f5" }} aria-hidden /> : null}
          {title}
        </div>
        <button type="button" className="link text-[13.5px] text-subtle" disabled={busy} onClick={onDisable}>
          Выключить AI
        </button>
      </div>
      {!aiConfigured ? <p className="mt-1 text-[14px] text-muted">AI ещё не подключён к мосту — черновики не готовятся. История и статусы работают.</p> : null}
      {reason && dialog.state !== "draft_written" ? <p className="mt-1 text-[14px] text-muted">{reason}</p> : null}
      {showText ? (
        <blockquote className={cn("scroll-contain mt-3 max-h-[min(320px,40dvh)] whitespace-pre-wrap rounded-[16px] border border-white/10 bg-black/30 px-4 py-3 text-[15px] leading-relaxed [overflow-wrap:anywhere]", !draft.isCurrent && "opacity-60")}>{draft.text}</blockquote>
      ) : null}
      {showText ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(draft.text);
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              } catch {
                /* буфер недоступен — текст можно выделить вручную */
              }
            }}
          >
            {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />} {copied ? "Скопировано" : "Копировать"}
          </button>
          {canReplace ? (
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onReplace}>
              Заменить черновик в Telegram
            </button>
          ) : null}
        </div>
      ) : null}
      {draft?.status === "written" ? <p className="mt-3 text-[13px] text-subtle">Записан {fmtDate(draft.writtenAt)}. Клиент ничего не получит, пока вы не нажмёте «Отправить» в Telegram.</p> : null}
    </div>
  );
}

function BindDialog({ businessId, busy, onBind }: { businessId: number; busy: boolean; onBind: (peerId: number) => void }) {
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
      <div className="mt-3 rounded-[20px] border border-dashed border-white/14 p-5">
        <p className="text-[15px] leading-relaxed text-muted">Диалог с этим клиентом ещё не выбран. Мост работает только с диалогами, которые вы выбрали явно; остальные чаты, группы и каналы он не обрабатывает.</p>
        <button type="button" className="btn btn-ghost mt-4" onClick={() => setOpen(true)}>
          <Link2 size={17} aria-hidden /> Выбрать диалог в Telegram
        </button>
      </div>
    );
  }
  return (
    <div className="mt-3 rounded-[20px] border border-white/12 bg-white/[0.03] p-4 sm:p-5">
      <label htmlFor={inputId} className="text-[14px] text-muted">
        Личные чаты вашего аккаунта (сообщения при поиске не читаются)
      </label>
      <div className="relative mt-2">
        <Search size={17} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted" aria-hidden />
        <input id={inputId} type="search" className="input !rounded-full !pl-11" placeholder="Имя или @username…" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} enterKeyHint="search" />
      </div>
      {error ? <p className="mt-3 text-[14px] text-danger">{error}</p> : null}
      {items == null && !error ? <p className="mt-3 text-[14px] text-subtle">Загрузка…</p> : null}
      {items && items.length === 0 ? <p className="mt-3 text-[14px] text-subtle">Ничего не найдено.</p> : null}
      {items && items.length ? (
        <ul className="scroll-contain mt-3 flex max-h-[300px] flex-col gap-1" aria-label="Диалоги Telegram">
          {items.map((c) => {
            const other = c.boundBusinessId != null && c.boundBusinessId !== businessId;
            return (
              <li key={c.peerId} className="flex items-center justify-between gap-3 rounded-[14px] px-3 py-2 hover:bg-white/[0.04]">
                <span className="min-w-0">
                  <span className="block truncate text-[15px] font-semibold" title={c.title}>{c.title}</span>
                  <span className="block truncate text-[13px] text-subtle">
                    {c.username ? `@${c.username}` : "без username"}
                    {c.lastMessageAt ? ` · ${fmtDate(c.lastMessageAt, false)}` : ""}
                    {other ? " · привязан к другому клиенту" : ""}
                  </span>
                </span>
                <button type="button" className="btn btn-ghost btn-sm shrink-0" disabled={busy || other} onClick={() => onBind(c.peerId)} aria-label={`Привязать диалог: ${c.title}`}>
                  Привязать
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <button type="button" className="link mt-3 text-[14px] text-subtle" onClick={() => setOpen(false)}>
        Отмена
      </button>
    </div>
  );
}
