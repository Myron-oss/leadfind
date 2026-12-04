"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, Check, Play, Plus, Search, Square, X } from "lucide-react";
import { api, ApiError, fmtDate, fmtNum, storageGet, storageSet, type RunItemView, type RunView } from "@/lib/client";
import { RUN_STATUS_LABEL, STAGES, type Outcome, type Settings } from "@/lib/types";
import { useStatus } from "./shell";
import { Empty, ErrorBox, OutcomeBadge, VerdictText } from "./ui";
import { BusinessDrawer } from "./business-drawer";
import { FloatingPathsBackground } from "@/components/ui/floating-paths";

const SUGGESTED = ["кофейни", "салоны красоты", "барбершопы", "автомойки", "СТО", "детейлинг", "фитнес-студии"];
const ACTIVE = new Set(["queued", "running", "stopping", "waiting_user"]);

type Filter = "all" | Outcome;

export function ParserPage() {
  const { status, refresh } = useStatus();
  const router = useRouter();
  const params = useSearchParams();
  const rawRun = params.get("run");
  const parsedRun = Number(rawRun);
  const urlRun = Number.isSafeInteger(parsedRun) && parsedRun > 0 ? parsedRun : null;

  // ── Форма ──
  const [city, setCity] = useState("");
  const [cats, setCats] = useState<string[]>(["кофейни"]);
  const [custom, setCustom] = useState("");
  const [limit, setLimit] = useState(40);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [formError, setFormError] = useState<{ message: string; action?: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const skipSave = useRef(true);

  useEffect(() => {
    skipSave.current = true; // не перезаписывать сохраненное значениями по умолчанию
    const saved = storageGet<{ city?: string; cats?: string[]; limit?: number }>("lf-form", {});
    // eslint-disable-next-line react-hooks/set-state-in-effect -- восстановление формы из localStorage после гидрации
    if (saved.city) setCity(saved.city);
    if (saved.cats?.length) setCats(saved.cats);
    if (saved.limit) setLimit(saved.limit);
    api<{ settings: Settings }>("/api/settings")
      .then((r) => setSettings(r.settings))
      .catch(() => setSettings(null));
  }, []);

  useEffect(() => {
    if (skipSave.current) {
      skipSave.current = false;
      return;
    }
    storageSet("lf-form", { city, cats, limit });
  }, [city, cats, limit]);

  const maxLimit = settings?.limits.maxCandidatesPerRun ?? 60;

  // ── Текущий запуск ──
  const [runId, setRunId] = useState<number | null>(urlRun);
  const [run, setRun] = useState<RunView | null>(null);
  const [items, setItems] = useState<RunItemView[]>([]);
  const [resultsVersion, setResultsVersion] = useState(0);
  const [runError, setRunError] = useState<{ message: string; action?: string } | null>(null);
  const [initialised, setInitialised] = useState(false);
  const lastSeq = useRef(0);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    if (rawRun != null && !urlRun) {
      router.replace("/", { scroll: false });
      return;
    }
    if (urlRun) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- синхронизация с параметром ?run в адресе
      setRunId(urlRun);
      setInitialised(true);
      return;
    }
    // Без ?run показываем активный или последний запуск — прогресс переживает обновление страницы.
    api<{ runs: RunView[] }>("/api/runs", { signal: controller.signal })
      .then((r) => { if (alive) { setRunId(r.runs[0]?.id ?? null); setRunError(null); } })
      .catch((e: ApiError) => { if (alive && !controller.signal.aborted) setRunError({ message: e.message, action: e.action }); })
      .finally(() => { if (alive) setInitialised(true); });
    return () => { alive = false; controller.abort(); };
  }, [urlRun, rawRun, router]);

  useEffect(() => {
    if (!runId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    let failures = 0;
    lastSeq.current = 0;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс списка при переключении на другой запуск
    setItems([]);
    setRun(null);
    const tick = async () => {
      try {
        const r = await api<{ run: RunView; items: RunItemView[]; nextSeq: number }>(`/api/runs/${runId}?potentialOnly=1&after=${lastSeq.current}`, { signal: controller.signal });
        if (!alive) return;
        failures = 0;
        setRun(r.run);
        setRunError(null);
        if (r.items.length) {
          // Новые строки добавляются в конец: строки под курсором не сдвигаются.
          setItems((prev) => [...prev, ...r.items.filter((item) => !prev.some((old) => old.id === item.id))]);
        }
        lastSeq.current = r.nextSeq;
        if (ACTIVE.has(r.run.status)) timer = setTimeout(tick, 1000);
        else refresh();
      } catch (e) {
        if (!alive || controller.signal.aborted) return;
        const err = e as ApiError;
        if (err.status === 404 || err.status === 400) {
          setRunId(null); setRun(null); setItems([]); setRunError(null); lastSeq.current = 0;
          setInitialised(true);
          if (urlRun) router.replace("/", { scroll: false });
          return;
        }
        setRunError({ message: err.message, action: err.action ?? "Обновите страницу через несколько секунд" });
        if (err.status > 0 && err.status < 500 && err.status !== 429) return;
        failures++;
        timer = setTimeout(tick, Math.min(30000, 2000 * 2 ** Math.min(failures - 1, 4)));
      }
    };
    tick();
    return () => {
      alive = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [runId, refresh, router, urlRun, resultsVersion]);

  const isActive = !!run && ACTIVE.has(run.status);
  const otherActive = status?.activeRun && status.activeRun.id !== run?.id ? status.activeRun : null;

  // ── Действия ──
  const addCustom = () => {
    const v = custom.trim().toLowerCase();
    if (v.length < 2) return;
    if (!cats.includes(v)) setCats([...cats, v].slice(0, 10));
    setCustom("");
  };
  const toggleCat = (c: string) => setCats((prev) => (prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c].slice(0, 10)));

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (city.trim().length < 2) return setFormError({ message: "Укажите город или регион" });
    if (!cats.length) return setFormError({ message: "Выберите хотя бы одну категорию" });
    if (limit < 1 || limit > maxLimit) return setFormError({ message: `Лимит — от 1 до ${maxLimit}`, action: "Максимум задается в Настройках → Лимиты" });
    setSubmitting(true);
    try {
      const r = await api<{ id: number }>("/api/runs", {
        method: "POST",
        headers: { "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ city: city.trim(), categories: cats, limit }),
      });
      setRunId(r.id);
      setFilter("all");
      router.replace(`/?run=${r.id}`, { scroll: false });
      refresh();
    } catch (err) {
      const e2 = err as ApiError;
      setFormError({ message: e2.message, action: e2.action });
    } finally {
      setSubmitting(false);
    }
  };

  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    if (!run) return;
    setStopping(true);
    try {
      await api(`/api/runs/${run.id}/stop`, { method: "POST" });
      refresh();
    } catch (err) {
      setRunError({ message: (err as ApiError).message });
    } finally {
      setStopping(false);
    }
  };

  // ── Результаты ──
  const [filter, setFilter] = useState<Filter>("all");
  const [openId, setOpenId] = useState<number | null>(null);
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: items.length };
    for (const i of items) c[i.outcome] = (c[i.outcome] ?? 0) + 1;
    return c;
  }, [items]);
  const visible = filter === "all" ? items : items.filter((i) => i.outcome === filter);

  const realBlocked = !!status && !status.realReady;

  return (
    <div className="flex flex-col gap-8 md:gap-10">
      {/* Заголовок */}
      <FloatingPathsBackground position={-1} className="rounded-[24px] border border-white/10 bg-[#151618] p-6 text-[#f4f4f5] md:p-8">
        <header className="grid gap-4 md:grid-cols-[1fr_auto] md:items-end">
          <div>
            <div className="eyebrow mb-3">01 — Парсер</div>
            <h1 className="display text-[clamp(44px,8vw,96px)]">Найти бизнесы</h1>
          </div>
        </header>
      </FloatingPathsBackground>

      {/* Форма и фильтры */}
      <section id="search" className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px] scroll-mt-20">
        <form onSubmit={start} className="panel p-4 md:p-6 flex flex-col gap-5" noValidate>
          {realBlocked ? <ErrorBox message="Google Chrome не найден" action={status?.browser.label} /> : null}

          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_160px]">
            <div>
              <label className="field-label" htmlFor="city">
                Город / регион
              </label>
              <input
                id="city"
                className="input"
                placeholder="Например, Казань"
                value={city}
                onChange={(e) => setCity(e.target.value)}
                autoComplete="address-level2"
                enterKeyHint="search"
                maxLength={80}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="limit">
                Лимит кандидатов
              </label>
              <input
                id="limit"
                className="input tnum"
                type="number"
                inputMode="numeric"
                min={1}
                max={maxLimit}
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
              />
              <div className="text-[11.5px] text-subtle mt-1">Максимум {maxLimit}</div>
            </div>
          </div>

          <div>
            <div className="field-label" id="cats-label">
              Категории бизнеса <span className="text-subtle font-normal">· можно несколько</span>
            </div>
            <div className="flex flex-wrap gap-2" role="group" aria-labelledby="cats-label">
              {[...new Set([...SUGGESTED, ...cats])].map((c) => (
                <button key={c} type="button" className="chip" aria-pressed={cats.includes(c)} onClick={() => toggleCat(c)}>
                  {cats.includes(c) ? <Check size={13} aria-hidden /> : null}
                  {c}
                </button>
              ))}
              <div className="flex items-center gap-1.5">
                <input
                  className="input !h-[30px] !w-[150px] !rounded-full !text-[13px] max-sm:!text-[16px]"
                  placeholder="Своя категория"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addCustom();
                    }
                  }}
                  aria-label="Добавить свою категорию"
                  maxLength={60}
                />
                <button type="button" className="btn btn-ghost btn-icon !w-[30px] !h-[30px] !rounded-full" onClick={addCustom} aria-label="Добавить категорию">
                  <Plus size={14} aria-hidden />
                </button>
              </div>
            </div>
          </div>

          {formError ? <ErrorBox message={formError.message} action={formError.action} /> : null}

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button type="submit" className="btn btn-primary h-11 px-6" disabled={submitting || isActive || !!otherActive || !!realBlocked}>
              <Search size={15} aria-hidden />
              {submitting ? "Запуск…" : "Начать поиск"}
            </button>
            <button type="button" className="btn btn-danger h-11" disabled={!isActive || run?.status === "stopping" || stopping} onClick={stop}>
              <Square size={13} aria-hidden />
              {run?.status === "stopping" ? "Останавливается…" : "Остановить поиск"}
            </button>
            {status && !status.worker.online ? (
              <span className="text-[12.5px] text-danger">Worker не запущен — задания будут ждать в очереди. Запустите <code>npm run dev</code>.</span>
            ) : otherActive ? (
              <Link href={`/?run=${otherActive.id}`} className="text-[12.5px] text-accent link">
                Уже выполняется запуск #{otherActive.id} →
              </Link>
            ) : null}
          </div>
        </form>

        <FiltersSummary settings={settings} />
      </section>

      {/* Состояние запуска */}
      {runError && !run ? <ErrorBox message={runError.message} action={runError.action} /> : null}

      {run ? (
        <RunPanel run={run} onStop={stop} stopping={stopping} error={runError} />
      ) : initialised && !runId ? (
        <Empty title="Поиск еще не запускался" icon={<Search size={26} aria-hidden />} />
      ) : null}

      {/* Результаты */}
      {run ? (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 className="h2">Результаты запуска #{run.id}</h2>
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Фильтр результатов">
              {(
                [
                  ["all", "Все"],
                  ["selected", "Отобраны"],
                  ["manual", "Проверка"],
                  ["excluded", "Исключены"],
                  ["error", "Ошибки"],
                  ["skipped", "Пропущены"],
                ] as [Filter, string][]
              ).map(([k, l]) => (
                <button key={k} role="tab" aria-selected={filter === k} className="chip !h-7 !text-[12px]" onClick={() => setFilter(k)}>
                  {l} <span className="tnum opacity-70">{counts[k] ?? 0}</span>
                </button>
              ))}
            </div>
          </div>
          {visible.length ? (
            <ResultsTable items={visible} onOpen={setOpenId} />
          ) : (
            <div className="panel p-6 text-muted text-center text-[13px]">
              {isActive ? "Результаты появятся здесь по мере проверки кандидатов." : "В этой группе результатов нет."}
            </div>
          )}
        </section>
      ) : null}

      <BusinessDrawer id={openId} onClose={() => setOpenId(null)} onChanged={() => setResultsVersion((v) => v + 1)} />
    </div>
  );
}

function FiltersSummary({ settings }: { settings: Settings | null }) {
  const rows: [string, string][] = settings
    ? [
        ["Сайт", "не найден после проверки"],
        ["Рейтинг", `от ${fmtNum(settings.reputation.minRating, 1)}`],
        ["Отзывов", `от ${settings.reputation.minReviews}`],
        ["Повторы", settings.exclusions.duplicates || settings.exclusions.alreadyProcessed ? "пропускаются" : "проверяются заново"],
        ["Лимит кандидатов", `до ${settings.limits.maxCandidatesPerRun}`],
      ]
    : [];
  return (
    <aside className="panel p-4 md:p-5 flex flex-col gap-4" aria-label="Действующие фильтры">
      <div className="flex items-center justify-between">
        <div className="eyebrow !text-text">Действующие фильтры</div>
        <Link href="/settings" className="text-[12px] text-muted link inline-flex items-center gap-1">
          Изменить <ArrowRight size={12} aria-hidden />
        </Link>
      </div>
      {settings ? (
        <dl className="flex flex-col divide-y divide-line">
          {rows.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4 py-2 text-[13px]">
              <dt className="text-muted shrink-0">{k}</dt>
              <dd className="text-right">{v}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <div className="text-subtle text-[13px]">Загрузка настроек…</div>
      )}
    </aside>
  );
}

function RunPanel({ run, onStop, stopping, error }: { run: RunView; onStop: () => void; stopping: boolean; error: { message: string; action?: string } | null }) {
  const active = ACTIVE.has(run.status);
  const waiting = run.status === "waiting_user";
  const c = run.counters;
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const resume = async () => {
    setResuming(true);
    setResumeError(null);
    try {
      await api(`/api/runs/${run.id}/resume`, { method: "POST" });
    } catch (e) {
      setResumeError((e as ApiError).message);
    } finally {
      setTimeout(() => setResuming(false), 1500);
    }
  };
  const notChecked = Math.max(0, c.found - c.checked - c.skipped);
  const statusColor =
    run.status === "completed" ? "var(--color-accent)" : run.status === "failed" || run.status === "interrupted" || waiting ? "var(--color-danger)" : active ? "var(--color-accent)" : "var(--color-muted)";

  return (
    <section className="panel overflow-hidden" aria-live="polite" aria-label={`Запуск ${run.id}`}>
      {active ? <div className="scan" aria-hidden /> : <div className="h-[2px] bg-line" />}
      <div className="p-4 md:p-6 flex flex-col gap-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-[family-name:var(--font-display)] font-extrabold text-[20px] tracking-[-0.02em]">Запуск #{run.id}</span>
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold" style={{ color: statusColor }}>
                <span className={`dot ${active ? "pulse-dot" : ""}`} style={{ background: statusColor }} />
                {RUN_STATUS_LABEL[run.status as keyof typeof RUN_STATUS_LABEL] ?? run.status}
              </span>
            </div>
            <div className="text-muted text-[13px] truncate">
              {run.city} · {run.categories.join(", ")} · лимит {run.limit} · создан {fmtDate(run.createdAt)}
            </div>
          </div>
          {active ? (
            <button className="btn btn-danger btn-sm" onClick={onStop} disabled={stopping || run.status === "stopping"}>
              <Square size={12} aria-hidden /> {run.status === "stopping" ? "Останавливается…" : "Остановить"}
            </button>
          ) : null}
        </div>

        {waiting ? (
          <div role="alert" className="rounded-[4px] border border-[color-mix(in_oklab,var(--color-danger)_55%,transparent)] bg-bg p-4 flex flex-col gap-3 fade-in">
            <div className="flex gap-2.5 items-start">
              <AlertTriangle size={18} color="var(--color-danger)" className="shrink-0 mt-0.5" aria-hidden />
              <div>
                <div className="font-semibold">Требуется действие в браузере</div>
                <div className="text-[13px] text-muted mt-1">{run.message}</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button className="btn btn-primary btn-sm" onClick={resume} disabled={resuming}>
                <Play size={12} aria-hidden /> {resuming ? "Проверяем…" : "Продолжить"}
              </button>
              <button className="btn btn-danger btn-sm" onClick={onStop} disabled={stopping}>
                <Square size={12} aria-hidden /> Остановить
              </button>
              {resumeError ? <span className="text-[12px] text-danger">{resumeError}</span> : null}
            </div>
          </div>
        ) : null}

        {/* Этапы */}
        <ol className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-px bg-line border border-line rounded-[4px] overflow-hidden">
          {STAGES.map((label, i) => {
            const n = i + 1;
            const finished = run.status === "completed";
            const state = finished || n < run.stage ? "done" : n === run.stage ? (active ? "current" : "halted") : "pending";
            return (
              <li key={label} className="bg-surface p-3 flex flex-col gap-2 min-h-[78px]" aria-current={state === "current" ? "step" : undefined}>
                <div className="flex items-center justify-between">
                  <span
                    className="font-[family-name:var(--font-display)] text-[11px] font-bold tnum"
                    style={{ color: state === "pending" ? "var(--color-subtle)" : "var(--color-accent)" }}
                  >
                    0{n}
                  </span>
                  {state === "done" ? <Check size={14} color="var(--color-accent)" aria-label="выполнен" /> : null}
                  {state === "current" ? <span className="dot pulse-dot bg-accent" aria-label="выполняется" /> : null}
                  {state === "halted" ? <X size={14} color="var(--color-subtle)" aria-label="прерван" /> : null}
                </div>
                <span className={`text-[12.5px] leading-snug ${state === "current" ? "text-text font-semibold" : state === "done" ? "text-text" : "text-subtle"}`}>{label}</span>
              </li>
            );
          })}
        </ol>

        {active ? (
          <div className="text-[13px] text-muted flex items-center gap-2 min-h-5">
            <span className="text-subtle">Сейчас:</span>
            <span className="text-text truncate">{run.status === "queued" ? "ожидание worker-процесса" : run.currentItem ?? STAGES[Math.max(0, run.stage - 1)]}</span>
          </div>
        ) : null}

        {/* Счетчики */}
        {run.coverage?.limited ? (
          <div className="text-[12px] text-muted border border-line rounded-[4px] p-3">
            Охват поиска ограничен выдачей карт и общим лимитом кандидатов.
            {run.coverage.unsearchedCategories.length ? ` Не обработаны категории: ${run.coverage.unsearchedCategories.join(", ")}.` : ""}
            {run.coverage.requestedAreas.length > 1 ? ` Проверено городов/районов поиска: ${run.coverage.searchedAreas.length} из ${run.coverage.requestedAreas.length}.` : ""}
          </div>
        ) : null}
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-3">
          {(
            [
              ["Найдено уникальных", c.found],
              ["Проверено", c.checked],
              ["Отобрано", c.selected],
              ["Исключено", c.excluded],
              ["Требуют проверки", c.manual],
              ["Технические ошибки", c.errors],
            ] as [string, number][]
          ).map(([l, v]) => (
            <div key={l} className="stat !py-3">
              <div className="stat-value text-[30px]">{fmtNum(v)}</div>
              <div className="stat-label mt-2 !text-[9.5px]">{l}</div>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-subtle">
          {c.skipped ? <span>Пропущено повторов/обработанных: <b className="text-muted tnum">{c.skipped}</b></span> : null}
          {run.duplicatesInSearch ? <span>Дублей в выдаче отброшено: <b className="text-muted tnum">{run.duplicatesInSearch}</b></span> : null}
          {run.excludedBefore ? <span>Ранее исключены, не проверялись: <b className="text-muted tnum">{run.excludedBefore}</b></span> : null}
          {!active && notChecked ? <span>Не проверено (остановка): <b className="text-muted tnum">{notChecked}</b></span> : null}
          {run.costEstimateUsd > 0 ? (
            <span>
              Расходы: <b className="text-muted tnum">≈ ${fmtNum(run.costEstimateUsd, 3)}</b> — оценка по прайсу, поставщик не сообщает точную стоимость
            </span>
          ) : null}
        </div>

        {run.message && !waiting ? (
          <div className={`rounded-[4px] border p-3 text-[13px] ${run.status === "failed" || run.status === "interrupted" ? "border-[color-mix(in_oklab,var(--color-danger)_45%,transparent)]" : "border-line-strong"}`}>
            {run.message}
          </div>
        ) : null}
        {error ? <ErrorBox message={error.message} action={error.action} /> : null}
      </div>
    </section>
  );
}

function mainReason(i: RunItemView): string {
  if (i.excludedId != null) return "История удалена — осталась отметка, в новые поиски не попадет";
  const pick =
    i.reasons.find((r) => r.kind === "exclude") ??
    i.reasons.find((r) => r.kind === "manual") ??
    i.reasons.find((r) => r.code === "social_links_unchecked") ??
    i.reasons.find((r) => r.code === "no_site") ??
    i.reasons[0];
  return pick?.text ?? "—";
}

function ResultsTable({ items, onOpen }: { items: RunItemView[]; onOpen: (id: number) => void }) {
  // У исключенных бизнесов карточки нет — только отметка.
  const open = (i: RunItemView) => {
    if (i.businessId != null) onOpen(i.businessId);
  };
  return (
    <>
      {/* Десктоп */}
      <div className="panel overflow-hidden hidden md:block">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th className="w-10">#</th>
                <th>Бизнес</th>
                <th>Итог</th>
                <th>Сайт</th>
                <th className="text-right">Рейтинг</th>
                <th>Главная причина</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr
                  key={i.id}
                  className={`row-enter ${i.businessId != null ? "row-hover" : "!cursor-default"}`}
                  onClick={() => open(i)}
                  onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open(i))}
                  tabIndex={i.businessId != null ? 0 : -1}
                >
                  <td className="text-subtle tnum text-[12px]">{i.seq}</td>
                  <td>
                    <div className="font-semibold">{i.name}</div>
                    <div className="text-[12px] text-subtle">
                      {i.category}
                      {!i.isNewBusiness ? " · найден ранее" : ""}
                    </div>
                  </td>
                  <td>
                    <OutcomeBadge outcome={i.outcome} />
                  </td>
                  <td className="text-[12.5px]">
                    <VerdictText verdict={i.websiteVerdict} />
                  </td>
                  <td className="text-right tnum whitespace-nowrap">
                    {i.rating != null ? fmtNum(i.rating, 1) : "—"} <span className="text-subtle text-[12px]">· {fmtNum(i.reviewsCount)}</span>
                  </td>
                  <td className="text-[12.5px] text-muted max-w-[360px]">
                    <span className="line-clamp-2">{mainReason(i)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {/* Мобильный */}
      <ul className="md:hidden flex flex-col gap-2">
        {items.map((i) => (
          <li key={i.id} className="row-enter">
            <button
              className="panel w-full text-left p-3.5 flex flex-col gap-2 active:scale-[0.99] transition-transform duration-150 disabled:active:scale-100"
              onClick={() => open(i)}
              disabled={i.businessId == null}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold truncate">{i.name}</div>
                  <div className="text-[12px] text-subtle">
                    {i.category} · {i.rating != null ? fmtNum(i.rating, 1) : "—"} ★ · {fmtNum(i.reviewsCount)} отз.
                  </div>
                </div>
                <OutcomeBadge outcome={i.outcome} />
              </div>
              <div className="text-[12.5px]">
                <VerdictText verdict={i.websiteVerdict} />
              </div>
              <div className="text-[12.5px] text-muted line-clamp-2">{mainReason(i)}</div>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
