"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, fmtDate, type ProfileView } from "@/lib/client";
import type { Settings } from "@/lib/types";
import { useStatus } from "./shell";
import { connectionLabel, type TgStatus } from "@/lib/telegram-view";
import { ErrorBox, Switch } from "./ui";
import { TelegramConnect } from "./telegram-connect";
import { cn } from "@/lib/utils";

// Настройки: все действующие параметры парсера (PUT /api/settings, Zod на сервере),
// отдельно — локальный профиль владельца и фактическое состояние worker/Chrome.

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

export function SettingsPage() {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; action?: string; field?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ settings: Settings; updatedAt: string | null }>("/api/settings");
      setSaved(r.settings);
      setDraft(clone(r.settings));
      setUpdatedAt(r.updatedAt);
      setError(null);
    } catch (e) {
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка настроек; состояние меняется после ответа API
    load();
    return () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    };
  }, [load]);

  const dirty = useMemo(() => !!saved && !!draft && JSON.stringify(saved) !== JSON.stringify(draft), [saved, draft]);
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const set = (fn: (s: Settings) => void) =>
    setDraft((d) => {
      if (!d) return d;
      const n = clone(d);
      fn(n);
      return n;
    });

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      const r = await api<{ settings: Settings; updatedAt: string }>("/api/settings", { method: "PUT", body: JSON.stringify(draft) });
      setSaved(r.settings);
      setDraft(clone(r.settings));
      setUpdatedAt(r.updatedAt);
      setFlash("Настройки сохранены. Они применятся к следующим запускам");
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), 3000);
    } catch (e) {
      setError({ message: (e as ApiError).message, action: (e as ApiError).action, field: (e as ApiError).field });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-[1100px] pb-28 pt-[clamp(8px,4vh,56px)]">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="display text-[clamp(36px,4.6vw,60px)]">Настройки</h1>
        {updatedAt ? <span className="pb-2 text-[13px] text-subtle">Сохранено {fmtDate(updatedAt)}</span> : null}
      </header>

      {error ? <ErrorBox className="mt-6" message={error.field ? `${error.message} (поле: ${error.field})` : error.message} action={error.action} onRetry={draft ? undefined : load} /> : null}

      <div className="mt-8 grid gap-5 lg:grid-cols-2">
        <Profile />
        {draft ? (
          <>
            <Reputation s={draft} set={set} />
            <Retention s={draft} set={set} />
          </>
        ) : !error ? (
          <div className="text-subtle">Загрузка настроек…</div>
        ) : null}
        <Integrations />
      </div>

      <div
        className="pointer-events-none fixed inset-x-0 bottom-0 z-30 transition-[transform,opacity] duration-200 [transition-timing-function:var(--ease-out)]"
        style={{ transform: dirty || flash ? "translateY(0)" : "translateY(110%)", opacity: dirty || flash ? 1 : 0 }}
        aria-hidden={!dirty && !flash}
      >
        <div className="app-main pb-[max(16px,env(safe-area-inset-bottom))]">
          <div className="glass pointer-events-auto mx-auto flex max-w-[1100px] flex-wrap items-center gap-3 !rounded-[22px] px-5 py-3">
            <span className="min-w-[180px] flex-1 text-[14px]" aria-live="polite">
              {dirty ? "Есть несохранённые изменения" : flash}
            </span>
            {dirty ? (
              <>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => saved && setDraft(clone(saved))} disabled={saving}>
                  Отменить
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={saving}>
                  {saving ? "Сохранение…" : "Сохранить"}
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

type SP = { s: Settings; set: (fn: (s: Settings) => void) => void };

function Card({ title, children, id, className }: { title: string; children: React.ReactNode; id?: string; className?: string }) {
  return (
    <section id={id} className={cn("card-matte flex scroll-mt-8 flex-col gap-5 p-5 sm:p-7", className)} aria-labelledby={id ? `${id}-title` : undefined}>
      <h2 id={id ? `${id}-title` : undefined} className="h2 text-[20px]">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Row({ label, hint, children, htmlFor }: { label: string; hint?: React.ReactNode; children: React.ReactNode; htmlFor?: string }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={htmlFor} className="block text-[15px] font-medium">
          {label}
        </label>
        {hint ? <div className="mt-0.5 text-[13px] leading-snug text-subtle">{hint}</div> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function NumberInput({ id, value, onChange, min, max, step = 1, width = 96, suffix, allowEmpty }: { id: string; value: number | null; onChange: (v: number | null) => void; min: number; max: number; step?: number; width?: number; suffix?: string; allowEmpty?: boolean }) {
  const [text, setText] = useState(value == null ? "" : String(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- синхронизация после «Отменить»/сохранения
    setText(value == null ? "" : String(value));
    setInvalid(false);
  }, [value]);
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        type="number"
        className="input tnum !h-[42px] text-right"
        style={{ width }}
        min={min}
        max={max}
        step={step}
        inputMode={step < 1 ? "decimal" : "numeric"}
        value={text}
        aria-invalid={invalid}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value === "" && allowEmpty) {
            setInvalid(false);
            onChange(null);
            return;
          }
          const v = Number(e.target.value.replace(",", "."));
          const ok = e.target.value !== "" && Number.isFinite(v) && v >= min && v <= max && (step >= 1 ? Number.isInteger(v) : true);
          setInvalid(!ok);
          if (ok) onChange(v);
        }}
      />
      {suffix ? <span className="text-[13px] text-subtle">{suffix}</span> : null}
    </div>
  );
}

function Profile() {
  const [profile, setProfile] = useState<ProfileView | null>(null);
  const [name, setName] = useState("");
  const [state, setState] = useState<{ saving: boolean; message: string | null; error: string | null }>({ saving: false, message: null, error: null });
  useEffect(() => {
    api<ProfileView>("/api/profile")
      .then((p) => {
        setProfile(p);
        setName(p.displayName);
      })
      .catch((e: ApiError) => setState((s) => ({ ...s, error: e.message })));
  }, []);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setState({ saving: true, message: null, error: null });
    try {
      const p = await api<ProfileView>("/api/profile", { method: "PUT", body: JSON.stringify({ displayName: name }) });
      setProfile(p);
      setName(p.displayName);
      setState({ saving: false, message: "Имя сохранено", error: null });
    } catch (err) {
      setState({ saving: false, message: null, error: (err as ApiError).message });
    }
  };
  return (
    <Card title="Профиль" id="profile">
      <form onSubmit={save} className="flex flex-col gap-3">
        <label className="field-label !mb-0" htmlFor="display-name">
          Имя или ник для приветствия на Главной
        </label>
        <div className="flex gap-2">
          <input id="display-name" className="input flex-1" value={name} maxLength={40} placeholder="Например, Мирон" autoComplete="nickname" onChange={(e) => setName(e.target.value)} disabled={!profile} />
          <button type="submit" className="btn btn-ghost" disabled={!profile || state.saving || name.trim() === profile.displayName}>
            {state.saving ? "…" : "Сохранить"}
          </button>
        </div>
        <p className="text-[13px] text-subtle" aria-live="polite">
          {state.error ? <span className="text-danger">{state.error}</span> : state.message ?? "Хранится локально в базе приложения, отдельно от настроек парсера."}
        </p>
      </form>
    </Card>
  );
}

function Reputation({ s, set }: SP) {
  const r = s.reputation.minRating;
  return (
    <Card title="Критерии отбора">
      <p className="-mt-2 text-[13.5px] text-muted">Сайт не найден после полной проверки — обязательное условие, оно не отключается. Значения ниже подставляются в панель поиска по умолчанию.</p>
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="minRatingNum" className="text-[15px] font-medium">
            Минимальный рейтинг Google
          </label>
          <NumberInput id="minRatingNum" value={r} min={0} max={5} step={0.1} width={86} onChange={(v) => v != null && set((x) => (x.reputation.minRating = Math.round(v * 10) / 10))} />
        </div>
        <input
          type="range"
          className="range"
          min={0}
          max={5}
          step={0.1}
          value={r}
          aria-label="Минимальный рейтинг"
          style={{ ["--fill" as string]: `${(r / 5) * 100}%` }}
          onChange={(e) => set((x) => (x.reputation.minRating = Math.round(Number(e.target.value) * 10) / 10))}
        />
      </div>
      <Row label="Минимум отзывов" htmlFor="minReviews" hint="Целое число от 0 до 100 000">
        <NumberInput id="minReviews" value={s.reputation.minReviews} min={0} max={100000} onChange={(v) => v != null && set((x) => (x.reputation.minReviews = v))} />
      </Row>
    </Card>
  );
}

function Retention({ s, set }: SP) {
  const r = s.retention;
  return (
    <Card title="Хранение данных">
      <Row label="Автоматическая очистка контента Google" hint="По умолчанию выключена. Требует срока хранения" htmlFor="ret-auto">
        <Switch id="ret-auto" label="Автоматическая очистка" checked={r.automaticCleanup} onChange={(v) => set((x) => {
          x.retention.automaticCleanup = v;
          if (v && x.retention.googleContentDays == null) x.retention.googleContentDays = 30;
        })} />
      </Row>
      <Row label="Срок хранения контента Google" hint="Дней; пусто — без срока" htmlFor="ret-google">
        <NumberInput id="ret-google" value={r.googleContentDays} min={1} max={3650} allowEmpty suffix="дн." onChange={(v) => set((x) => (x.retention.googleContentDays = v))} />
      </Row>
      <Row label="Подробности подтверждённых" hint="Через сколько дней сокращать проверки. Контакты, заметки и решения сохраняются" htmlFor="ret-conf">
        <NumberInput id="ret-conf" value={r.confirmedContentDays} min={1} max={3650} allowEmpty suffix="дн." onChange={(v) => set((x) => (x.retention.confirmedContentDays = v))} />
      </Row>
    </Card>
  );
}

function Integrations() {
  const { status } = useStatus();
  return (
    <Card title="Интеграции" id="integrations">
      <Row label="AI-менеджер" hint="Подключим следующим этапом. Ключи сейчас не нужны">
        <span className="tag tag-soft">Не подключён</span>
      </Row>
      <TelegramRow />
      <Row label="Источники парсера" hint={`Google Maps, ${status?.webSearch?.label ?? "поиск Google"}, публичные страницы и соцсети — через выделенное окно Chrome`}>
        <span className="tag">Работают</span>
      </Row>
    </Card>
  );
}

function TelegramRow() {
  const [status, setStatus] = useState<TgStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setStatus(await api<TgStatus>("/api/telegram/status"));
    } catch (e) {
      setError((e as ApiError).message);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- статус моста
    void load();
  }, [load]);
  // После входа мост подключается за пару секунд — коротко опрашиваем статус.
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    let n = 0;
    const t = setInterval(async () => {
      n += 1;
      try {
        const s = await api<TgStatus>("/api/telegram/status");
        setStatus(s);
        if ((s.bridge === "online" && s.connection.state === "connected") || n > 20) setWaiting(false);
      } catch {
        if (n > 20) setWaiting(false);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [waiting]);
  const c = connectionLabel(status);
  const connected = status?.bridge === "online" && status.connection.state === "connected";
  const login = status?.bridge === "online" ? status.login : null;
  return (
    <>
      <Row
        label="Telegram-аккаунт"
        hint={
          <>
            {!connected && login?.available ? "Войдите по номеру телефона — форма ниже" : c.hint ?? "Только черновики: ответ появляется в поле ввода выбранного диалога, отправляете вы сами."}
            {error ? <span className="block text-danger">{error}</span> : null}
          </>
        }
      >
        <span className={cn("tag", !c.ok && "tag-soft")} role="status">
          {c.busy ? <span className="dot pulse-dot" style={{ background: "#a8a8b0" }} aria-hidden /> : null}
          {c.label}
        </span>
      </Row>
      {connected ? (
        <div className="-mt-2 flex justify-end">
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={busy}
            onClick={async () => {
              if (!window.confirm("Отключить Telegram-аккаунт? Сессия моста будет отозвана в Telegram, черновики больше не будут записываться. Подключить снова можно здесь же, в настройках.")) return;
              setBusy(true);
              try {
                await api("/api/telegram/disconnect", { method: "POST", body: JSON.stringify({ confirm: true }) });
                await load();
              } catch (e) {
                setError((e as ApiError).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            Отключить аккаунт
          </button>
        </div>
      ) : null}
      {!connected && login?.available ? (
        <TelegramConnect
          login={login}
          revoked={status?.bridge === "online" && status.connection.state === "session_revoked"}
          onConnected={() => setWaiting(true)}
        />
      ) : null}
      {waiting && !connected ? (
        <p className="text-[14px] text-muted" role="status">
          <span className="dot pulse-dot mr-2 align-middle" style={{ background: "#a8a8b0" }} aria-hidden />
          Вход выполнен, мост подключается…
        </p>
      ) : null}
    </>
  );
}
