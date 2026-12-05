"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, BarChart3, Play, Search, SlidersHorizontal, Square } from "lucide-react";
import { api, ApiError, fmtDate, fmtNum, type RunItemView, type RunView } from "@/lib/client";
import { RUN_STATUS_LABEL, STAGES, type Settings } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStatus } from "./shell";
import { Empty, ErrorBox, Segmented } from "./ui";
import { BusinessCard } from "./business-card";
import { BusinessModal } from "./business-modal";
import { SearchPanel, usePanelDocked } from "./search-panel";
import { TgLeadsPage } from "./tg-leads-page";

const ACTIVE = new Set(["queued", "running", "stopping", "waiting_user"]);
type Filter = "all" | "selected" | "manual";

function positiveInt(raw: string | null) {
  const n = Number(raw);
  return raw != null && Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function ParserPage() {
  const params = useSearchParams();
  const telegram = params.get("tab") === "telegram";
  return <>
    <nav aria-label="Вид поиска" className="mx-auto flex w-full max-w-[1180px] gap-2 overflow-x-auto pt-4">
      <Link href="/parser?tab=local" className={cn("btn", !telegram ? "btn-primary" : "btn-ghost")} aria-current={!telegram ? "page" : undefined}>Локальные бизнесы</Link>
      <Link href="/parser?tab=telegram" className={cn("btn", telegram ? "btn-primary" : "btn-ghost")} aria-current={telegram ? "page" : undefined}>Telegram-заявки</Link>
    </nav>
    {telegram ? <TgLeadsPage /> : <LocalParserPage />}
  </>;
}

function LocalParserPage() {
  const { status, refresh } = useStatus();
  const router = useRouter();
  const params = useSearchParams();
  const rawRun = params.get("run");
  const urlRun = positiveInt(rawRun);
  const urlBusiness = positiveInt(params.get("business"));
  const docked = usePanelDocked();

  const setQuery = useCallback(
    (patch: Record<string, string | null>) => {
      const sp = new URLSearchParams(window.location.search);
      for (const [k, v] of Object.entries(patch)) {
        if (v == null) sp.delete(k);
        else sp.set(k, v);
      }
      const qs = sp.toString();
      router.replace(qs ? `/parser?${qs}` : "/parser", { scroll: false });
    },
    [router],
  );

  // ── Настройки (для формы и пределов) ──
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  useEffect(() => {
    api<{ settings: Settings }>("/api/settings")
      .then((r) => setSettings(r.settings))
      .catch((e: ApiError) => setSettingsError(e.message));
  }, []);

  // ── Панель параметров ──
  const [panelOpen, setPanelOpen] = useState(false);
  useEffect(() => {
    if (params.get("panel") === "open") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- открытие панели по ссылке «Новый поиск»
      setPanelOpen(true);
      setQuery({ panel: null });
    }
  }, [params, setQuery]);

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
      setQuery({ run: null });
      return;
    }
    if (urlRun) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- синхронизация с ?run в адресе
      setRunId(urlRun);
      setInitialised(true);
      return;
    }
    // Без ?run — активный или последний запуск: прогресс переживает reload и переходы.
    api<{ runs: RunView[] }>("/api/runs", { signal: controller.signal })
      .then((r) => {
        if (alive) {
          setRunId(r.runs[0]?.id ?? null);
          setRunError(null);
        }
      })
      .catch((e: ApiError) => {
        if (alive && !controller.signal.aborted) setRunError({ message: e.message, action: e.action });
      })
      .finally(() => {
        if (alive) setInitialised(true);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [urlRun, rawRun, setQuery]);

  useEffect(() => {
    if (!runId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    let failures = 0;
    lastSeq.current = 0;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс списка при переключении запуска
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
          // Новые карточки добавляются в конец: читаемые строки не сдвигаются.
          setItems((prev) => [...prev, ...r.items.filter((item) => !prev.some((old) => old.id === item.id))]);
        }
        lastSeq.current = r.nextSeq;
        if (ACTIVE.has(r.run.status)) timer = setTimeout(tick, 1000);
        else refresh();
      } catch (e) {
        if (!alive || controller.signal.aborted) return;
        const err = e as ApiError;
        if (err.status === 404 || err.status === 400) {
          setRunId(null);
          setRun(null);
          setItems([]);
          setRunError(null);
          lastSeq.current = 0;
          setInitialised(true);
          setQuery({ run: null });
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
  }, [runId, refresh, setQuery, resultsVersion]);

  const [stopping, setStopping] = useState(false);
  const stop = useCallback(async () => {
    if (!run) return;
    setStopping(true);
    try {
      await api(`/api/runs/${run.id}/stop`, { method: "POST" });
      refresh();
    } catch (err) {
      setRunError({ message: (err as ApiError).message, action: (err as ApiError).action });
    } finally {
      setStopping(false);
    }
  }, [run, refresh]);

  const onStarted = (id: number) => {
    setRunId(id);
    setFilter("all");
    setQuery({ run: String(id), business: null });
    refresh();
    if (!docked) setPanelOpen(false);
  };

  // ── Карточки и фильтр ──
  const [filter, setFilter] = useState<Filter>("all");
  const counts = useMemo(() => ({ all: items.length, selected: items.filter((i) => i.outcome === "selected").length, manual: items.filter((i) => i.outcome === "manual").length }), [items]);
  const visible = filter === "all" ? items : items.filter((i) => i.outcome === filter);
  const openBusiness = useCallback((id: number) => setQuery({ business: String(id) }), [setQuery]);
  const closeBusiness = useCallback(() => setQuery({ business: null }), [setQuery]);
  const onChanged = useCallback(() => setResultsVersion((v) => v + 1), []);

  const isActive = !!run && ACTIVE.has(run.status);
  const subtitle = run ? [run.city, run.categories.join(", "), "Сайт не найден"].join(" · ") : null;

  return (
    <div className={cn("mx-auto w-full max-w-[1180px] transition-none", panelOpen && docked && "min-[1100px]:mr-[400px] min-[1100px]:w-auto min-[1100px]:max-w-none min-[1100px]:pr-2")}>
      <header className="flex flex-wrap items-start justify-between gap-4 pt-[clamp(8px,4vh,48px)]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="display text-[clamp(36px,4.6vw,56px)]">Бизнесы</h1>
            {run ? (
              <span className="text-[17px] text-[#c4c4ca]">
                {fmtNum(items.length)} {items.length === 1 ? "найден" : "найдено"}
              </span>
            ) : null}
          </div>
          {subtitle ? <p className="mt-2 text-[16px] text-[#b4b4bb] [overflow-wrap:anywhere]">{subtitle}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/analytics" className="btn btn-ghost" aria-label="Аналитика: подтверждённые, проверка и исключённые">
            <BarChart3 size={17} aria-hidden /> <span className="max-sm:hidden">Аналитика</span>
          </Link>
          <button type="button" className="btn btn-ghost h-12 px-5 text-[15.5px]" aria-expanded={panelOpen} onClick={() => setPanelOpen((v) => !v)}>
            <SlidersHorizontal size={18} aria-hidden /> Параметры
          </button>
        </div>
      </header>

      {status && !status.worker.online ? (
        <ErrorBox className="mt-6" message="Worker не запущен — задания не выполняются" action="Запустите приложение командой npm run dev (web и worker вместе) или отдельно npm run worker" />
      ) : null}
      {runError && !run ? <ErrorBox className="mt-6" message={runError.message} action={runError.action} /> : null}

      {run ? <RunStrip run={run} onStop={stop} stopping={stopping} error={runError} found={items.length} /> : null}

      {run ? (
        <section aria-label="Потенциальные клиенты" className="mt-6">
          {items.length ? (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <Segmented<Filter>
                label="Фильтр карточек"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: "all", label: `Все ${counts.all}` },
                  { value: "selected", label: `Без сайта ${counts.selected}` },
                  { value: "manual", label: `Проверка ${counts.manual}` },
                ]}
              />
              <Link href="/analytics" className="link text-[13.5px] text-subtle">
                Исключённые, подтверждённые и история — в аналитике
              </Link>
            </div>
          ) : null}
          {visible.length ? (
            <div className="grid gap-5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,360px),1fr))]">
              {visible.map((item, i) => (
                <BusinessCard key={item.id} item={item} index={i} onOpen={openBusiness} />
              ))}
            </div>
          ) : (
            <div className="card-matte p-8 text-center text-[14.5px] text-muted">
              {isActive ? "Потенциальные клиенты появятся здесь по мере проверки." : items.length ? "В этой группе карточек нет." : "В этом запуске потенциальных клиентов нет. Отказы и повторы видны в аналитике."}
            </div>
          )}
        </section>
      ) : initialised && !runId ? (
        <div className="mt-10">
          <Empty
            title="Поиск ещё не запускался"
            icon={<Search size={26} aria-hidden />}
            action={
              <button type="button" className="btn btn-primary" onClick={() => setPanelOpen(true)}>
                Открыть параметры
              </button>
            }
          >
            Выберите регион и категории — парсер откроет отдельное окно Chrome, проверит Google Maps, соцсети и веб-поиск и покажет бизнесы без сайта.
          </Empty>
        </div>
      ) : !runError ? (
        <div className="mt-10 text-[14px] text-subtle" aria-busy="true">
          Загрузка…
        </div>
      ) : null}

      <SearchPanel open={panelOpen} onClose={() => setPanelOpen(false)} settings={settings} settingsError={settingsError} status={status} run={run} onStarted={onStarted} onStop={stop} stopping={stopping} />
      <BusinessModal id={urlBusiness} onClose={closeBusiness} onChanged={onChanged} />
    </div>
  );
}

function RunStrip({ run, onStop, stopping, error, found }: { run: RunView; onStop: () => void; stopping: boolean; error: { message: string; action?: string } | null; found: number }) {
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
  const potential = c.selected + c.manual + c.errors;
  const notChecked = Math.max(0, c.found - c.checked - c.skipped);
  const label = RUN_STATUS_LABEL[run.status as keyof typeof RUN_STATUS_LABEL] ?? run.status;
  const bad = run.status === "failed" || run.status === "interrupted";

  return (
    <section className="card-matte mt-6 overflow-hidden" aria-live="polite" aria-label={`Запуск ${run.id}`}>
      {active ? <div className="scan" aria-hidden /> : null}
      <div className="flex flex-col gap-4 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-2 text-[15px] font-semibold">
              <span className={cn("dot", active && "pulse-dot")} style={{ background: bad ? "#f0a39a" : active ? "#f4f4f5" : "#8c8c94" }} />
              {label}
            </span>
            <span className="text-[14px] text-subtle">
              Запуск #{run.id} · {fmtDate(run.createdAt)}
            </span>
          </div>
          {active && !waiting ? (
            <button type="button" className="btn btn-danger btn-sm" onClick={onStop} disabled={stopping || run.status === "stopping"}>
              <Square size={13} aria-hidden /> {run.status === "stopping" ? "Останавливается…" : "Остановить"}
            </button>
          ) : null}
        </div>

        {waiting ? (
          <div role="alert" className="fade-in flex flex-col gap-3 rounded-[18px] border border-white/16 bg-white/[0.03] p-4">
            <div className="flex items-start gap-3">
              <AlertTriangle size={19} className="mt-0.5 shrink-0" aria-hidden />
              <div>
                <div className="font-semibold">Нужно действие в окне Chrome</div>
                <div className="mt-1 text-[14px] text-muted">{run.message ?? "Пройдите проверку, вход или согласие вручную в открытом окне Chrome, затем вернитесь сюда."}</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn btn-primary btn-sm" onClick={resume} disabled={resuming}>
                <Play size={13} aria-hidden /> {resuming ? "Проверяем…" : "Продолжить"}
              </button>
              <button type="button" className="btn btn-danger btn-sm" onClick={onStop} disabled={stopping}>
                <Square size={13} aria-hidden /> Остановить
              </button>
              {resumeError ? <span className="text-[13px] text-danger">{resumeError}</span> : null}
            </div>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          {(
            [
              ["Потенциальных", `${fmtNum(potential)} из ${run.limit}`],
              ["Проверено карточек", fmtNum(c.checked)],
              ["Исключено", fmtNum(c.excluded)],
              ["Пропущено повторов", fmtNum(c.skipped)],
            ] as [string, string][]
          ).map(([l, v]) => (
            <div key={l}>
              <div className="stat-value text-[24px]">{v}</div>
              <div className="mt-1 text-[13px] text-muted">{l}</div>
            </div>
          ))}
        </div>

        {active ? (
          <div className="flex min-h-5 items-center gap-2 text-[14px] text-muted">
            <span className="text-subtle">Сейчас:</span>
            <span className="truncate text-text">{run.status === "queued" ? "ожидание worker-процесса" : run.currentItem ?? STAGES[Math.max(0, run.stage - 1)] ?? "подготовка"}</span>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-subtle">
          {run.duplicatesInSearch ? <span>Дублей в выдаче отброшено: {run.duplicatesInSearch}</span> : null}
          {run.excludedBefore ? <span>Ранее исключены, не проверялись: {run.excludedBefore}</span> : null}
          {!active && notChecked ? <span>Не проверено из-за остановки: {notChecked}</span> : null}
          {c.errors ? <span>Технических ошибок (на ручную проверку): {c.errors}</span> : null}
          {found !== potential && !active ? <span>Показаны текущие потенциальные: подтверждённые вручную скрыты</span> : null}
        </div>

        {run.coverage?.limited ? (
          <p className="text-[13px] text-muted">
            Охват ограничен выдачей карт и лимитом.
            {run.coverage.unsearchedCategories.length ? ` Не обработаны категории: ${run.coverage.unsearchedCategories.join(", ")}.` : ""}
            {run.coverage.requestedAreas.length > 1 ? ` Проверено городов маршрута: ${run.coverage.searchedAreas.length} из ${run.coverage.requestedAreas.length}.` : ""}
          </p>
        ) : null}
        {run.message && !waiting ? <p className={cn("text-[14px]", bad ? "text-danger" : "text-muted")}>{run.message}</p> : null}
        {error ? <ErrorBox message={error.message} action={error.action} /> : null}
      </div>
    </section>
  );
}
