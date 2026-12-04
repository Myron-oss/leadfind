"use client";

import { useEffect, useMemo, useState } from "react";
import { api, ApiError, fmtDate } from "@/lib/client";
import type { Settings } from "@/lib/types";
import { useStatus } from "./shell";
import { ErrorBox, Segmented, Switch } from "./ui";

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

export function SettingsPage() {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);

  const load = async () => {
    try {
      const r = await api<{ settings: Settings; updatedAt: string | null }>("/api/settings");
      setSaved(r.settings);
      setDraft(clone(r.settings));
      setUpdatedAt(r.updatedAt);
      setError(null);
    } catch (e) {
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  };
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка настроек; состояние меняется после ответа API
    load();
  }, []);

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
      setTimeout(() => setFlash(null), 3000);
    } catch (e) {
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-8 md:gap-10">
      <header className="grid gap-4 md:grid-cols-[1fr_auto] md:items-end">
        <div>
          <div className="eyebrow mb-3">03 — Настройки</div>
          <h1 className="display text-[clamp(44px,8vw,96px)]">Настройки</h1>
        </div>
        {updatedAt ? <span className="text-subtle text-[12px] md:pb-2">Сохранено {fmtDate(updatedAt)}</span> : null}
      </header>

      {error ? <ErrorBox message={error.message} action={error.action} onRetry={draft ? undefined : load} /> : null}

      {draft ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Reputation s={draft} set={set} />
          <Exclusions s={draft} set={set} />
          <Limits s={draft} set={set} />
          <Connections />
        </div>
      ) : !error ? (
        <div className="text-subtle">Загрузка настроек…</div>
      ) : null}

      {/* Панель сохранения */}
      <div
        className="fixed inset-x-0 z-30 bottom-[calc(64px+env(safe-area-inset-bottom,0px))] md:bottom-0 transition-[transform,opacity] duration-200 ease-[var(--ease-out)] pointer-events-none"
        style={{ transform: dirty || flash ? "translateY(0)" : "translateY(110%)", opacity: dirty || flash ? 1 : 0 }}
        aria-hidden={!dirty && !flash}
      >
        <div className="mx-auto max-w-[1360px] px-4 md:px-6 pb-3 md:pb-5">
          <div className="pointer-events-auto panel !bg-surface-2 border-line-strong px-4 py-3 flex flex-wrap items-center gap-3 shadow-[0_10px_40px_rgba(0,0,0,0.5)]">
            <span className="text-[13px] flex-1 min-w-[180px]" aria-live="polite">
              {dirty ? "Есть несохраненные изменения" : <span className="text-accent">{flash}</span>}
            </span>
            {dirty ? (
              <>
                <button className="btn btn-ghost btn-sm" onClick={() => saved && setDraft(clone(saved))} disabled={saving} tabIndex={dirty ? 0 : -1}>
                  Отменить
                </button>
                <button className="btn btn-primary btn-sm" onClick={save} disabled={saving} tabIndex={dirty ? 0 : -1}>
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

function Card({ n, title, children, id, wide }: { n: string; title: string; children: React.ReactNode; id?: string; wide?: boolean }) {
  return (
    <section id={id} className={`panel p-4 md:p-6 flex flex-col gap-5 scroll-mt-20 ${wide ? "lg:col-span-2" : ""}`}>
      <div className="flex items-baseline gap-3 border-b border-line pb-3">
        <span className="font-[family-name:var(--font-display)] text-[11px] font-bold text-accent tnum">{n}</span>
        <h2 className="h2">{title}</h2>
      </div>
      {children}
    </section>
  );
}

function Row({ label, hint, children, htmlFor }: { label: string; hint?: React.ReactNode; children: React.ReactNode; htmlFor?: string }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={htmlFor} className="font-semibold text-[13.5px] block cursor-pointer">
          {label}
        </label>
        {hint ? <div className="text-[12px] text-subtle mt-0.5 leading-snug">{hint}</div> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function NumberInput({ id, value, onChange, min, max, step = 1, width = 90, suffix }: { id: string; value: number; onChange: (v: number) => void; min: number; max: number; step?: number; width?: number; suffix?: string }) {
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        type="number"
        className="input tnum text-right"
        style={{ width }}
        min={min}
        max={max}
        step={step}
        inputMode={step < 1 ? "decimal" : "numeric"}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => {
          const v = Number(e.target.value.replace(",", "."));
          if (Number.isFinite(v)) onChange(Math.min(max, Math.max(min, v)));
        }}
      />
      {suffix ? <span className="text-[12px] text-subtle">{suffix}</span> : null}
    </div>
  );
}

function Reputation({ s, set }: SP) {
  const r = s.reputation.minRating;
  return (
    <Card n="01" title="Репутация">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="minRatingNum" className="font-semibold text-[13.5px]">
            Минимальный рейтинг
          </label>
          <NumberInput id="minRatingNum" value={r} min={0} max={5} step={0.1} width={80} onChange={(v) => set((x) => (x.reputation.minRating = Math.round(v * 10) / 10))} />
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
        <div className="flex justify-between text-[11px] text-subtle tnum">
          <span>0</span>
          <span />
          <span>5</span>
        </div>
      </div>
      <Row label="Минимальное число отзывов" htmlFor="minReviews" >
        <NumberInput id="minReviews" value={s.reputation.minReviews} min={0} max={100000} onChange={(v) => set((x) => (x.reputation.minReviews = Math.round(v)))} />
      </Row>
    </Card>
  );
}

function Exclusions({ s, set }: SP) {
  const items: [keyof Settings["exclusions"], string][] = [
    ["duplicates", "Пропускать повторно найденные"],
    ["alreadyProcessed", "Пропускать уже обработанные"],
  ];
  return (
    <Card n="02" title="Повторы">
      {items.map(([k, l]) => (
        <Row key={k} label={l} htmlFor={`ex-${k}`}>
          <Switch id={`ex-${k}`} label={l} checked={s.exclusions[k]} onChange={(v) => set((x) => (x.exclusions[k] = v))} />
        </Row>
      ))}
    </Card>
  );
}

function Limits({ s, set }: SP) {
  return (
    <Card n="03" title="Браузер и лимиты">
      <Row label="Кандидатов за запуск, максимум" htmlFor="maxCand">
        <NumberInput id="maxCand" value={s.limits.maxCandidatesPerRun} min={1} max={200} onChange={(v) => set((x) => (x.limits.maxCandidatesPerRun = Math.round(v)))} />
      </Row>
      <Row label="Пауза между действиями" htmlFor="delay">
        <NumberInput id="delay" value={s.browser.actionDelaySec} min={1} max={15} step={0.5} width={80} suffix="с" onChange={(v) => set((x) => (x.browser.actionDelaySec = v))} />
      </Row>
      <div className="flex items-center justify-between gap-4">
        <div className="font-semibold text-[13.5px]">Язык Google Maps</div>
        <Segmented
          label="Язык Google Maps"
          value={s.browser.mapsLanguage}
          onChange={(v) => set((x) => (x.browser.mapsLanguage = v))}
          options={[
            { value: "ru", label: "RU" },
            { value: "uk", label: "UK" },
            { value: "en", label: "EN" },
          ]}
        />
      </div>
    </Card>
  );
}

function Connections() {
  const { status } = useStatus();
  return (
    <Card n="04" title="Состояние" id="connections">
      <Row label="Worker">
        <span className="inline-flex items-center gap-2 text-[13px]">
          <span className="dot" style={{ background: status?.worker.online ? "var(--color-ok)" : "var(--color-danger)" }} />
          {status ? (status.worker.online ? "Работает" : "Не запущен") : "…"}
        </span>
      </Row>
      <Row label="Браузер">
        <span className="inline-flex items-center gap-2 text-[13px]">
          <span className="dot" style={{ background: status?.browser.available ? "var(--color-ok)" : "var(--color-danger)" }} />
          {status ? (status.browser.available ? (status.browser.open ? "Окно открыто" : "Готов") : "Chrome не найден") : "…"}
        </span>
      </Row>
    </Card>
  );
}
