"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Search, Inbox, Trash2, Undo2 } from "lucide-react";
import { api, ApiError, fmtDate, fmtNum, type BusinessRow, type ExcludedRow, type RunView, type StatsView } from "@/lib/client";
import { LEAD_STATUS_LABEL, RUN_STATUS_LABEL, type BusinessGroup } from "@/lib/types";
import { Empty, ErrorBox, OutcomeBadge, StatCard, VerdictText } from "./ui";
import { BusinessModal } from "./business-modal";
import { useStatus } from "./shell";

type Tab = BusinessGroup;

export function AnalyticsPage() {
  const [period, setPeriod] = useState("0");
  const [city, setCity] = useState("");
  const [category, setCategory] = useState("");
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const [tab, setTab] = useState<Tab>("selected");
  const [rows, setRows] = useState<BusinessRow[] | null>(null);
  const [excludedRows, setExcludedRows] = useState<ExcludedRow[]>([]);
  const [stats, setStats] = useState<StatsView | null>(null);
  const [runs, setRuns] = useState<RunView[]>([]);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [page, setPage] = useState<{ cursor: string | null; previous: (string | null)[] }>({ cursor: null, previous: [] });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const reqId = useRef(0);
  const router = useRouter();
  const { status } = useStatus();
  const invalidateRequests = useCallback(() => { reqId.current++; controller.current?.abort(); }, []);
  const resetPage = useCallback(() => {
    invalidateRequests();
    setPage({ cursor: null, previous: [] });
    setNextCursor(null);
    setRows(null);
  }, [invalidateRequests]);

  useEffect(() => {
    if (q === qDebounced) return;
    const t = setTimeout(() => { resetPage(); setQDebounced(q); }, 250);
    return () => clearTimeout(t);
  }, [q, qDebounced, resetPage]);

  const load = useCallback(async () => {
    const id = ++reqId.current;
    controller.current?.abort();
    const next = new AbortController(); controller.current = next;
    loadingRef.current = true; setLoading(true);
    const sp = new URLSearchParams({ tab, limit: "100" });
    if (page.cursor) sp.set("cursor", page.cursor);
    if (period !== "0") sp.set("period", period);
    if (city) sp.set("city", city);
    if (category) sp.set("category", category);
    if (qDebounced) sp.set("q", qDebounced);
    try {
      const [b, r] = await Promise.all([
        api<{ items: BusinessRow[]; excluded: ExcludedRow[]; stats: StatsView; nextCursor: string | null }>(`/api/businesses?${sp}`, { signal: next.signal }),
        api<{ runs: RunView[] }>("/api/runs", { signal: next.signal }),
      ]);
      if (id !== reqId.current) return; // устаревший ответ
      setRows(b.items);
      setExcludedRows(b.excluded);
      setStats(b.stats);
      setRuns(r.runs);
      setNextCursor(b.nextCursor);
      setError(null);
    } catch (e) {
      if (id !== reqId.current || next.signal.aborted) return;
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    } finally {
      if (id === reqId.current) { loadingRef.current = false; setLoading(false); }
    }
  }, [tab, period, city, category, qDebounced, page.cursor]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка данных; состояние меняется после ответа API
    load();
    return invalidateRequests;
  }, [load, invalidateRequests]);

  const runRevision = status ? `${status.activeRun?.id ?? "idle"}:${status.activeRun?.status ?? ""}:${status.activeRun?.counters.checked ?? 0}:${status.activeRun?.counters.skipped ?? 0}` : "";
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible" && openId == null && !loadingRef.current) void load();
    };
    const timer = setInterval(refresh, 5000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [load, openId]);
  useEffect(() => {
    if (runRevision && document.visibilityState === "visible" && openId == null && !loadingRef.current) void load();
  }, [runRevision, load, openId]);

  const s = stats;
  const nothing = s && s.uniqueChecked === 0 && !city && !category && !qDebounced && period === "0";

  return (
    <div className="mx-auto flex w-full max-w-[1280px] flex-col gap-8 pt-[clamp(8px,4vh,56px)] md:gap-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="display text-[clamp(36px,4.6vw,60px)]">Аналитика</h1>
          <p className="mt-2 text-[16px] text-[#b4b4bb]">Все проверенные бизнесы: отобранные, подтверждённые, ручная проверка и исключённые.</p>
        </div>
        <Link href="/parser" className="btn btn-ghost">К парсеру</Link>
      </header>

      {error ? <ErrorBox message={error.message} action={error.action} onRetry={load} /> : null}

      {/* Статистика */}
      <section aria-label="Статистика" className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard value={s ? fmtNum(s.uniqueChecked) : "—"} label="Уникальных бизнесов проверено" />
        <StatCard value={s ? fmtNum(s.selected) : "—"} label="Отобрано лидов" />
        <StatCard value={s ? fmtNum(s.excluded) : "—"} label="Исключено" />
        <StatCard value={s ? fmtNum(s.manual) : "—"} label="Требуют ручной проверки" />
      </section>

      {nothing ? (
        <Empty title="Результатов пока нет" icon={<Inbox size={26} aria-hidden />} />
      ) : (
        <section className="flex flex-col gap-3">
          {/* Фильтры */}
          <div className="panel p-3 grid gap-2.5 grid-cols-2 md:grid-cols-[160px_180px_180px_minmax(0,1fr)]">
            <select className="input" value={period} onChange={(e) => { resetPage(); setPeriod(e.target.value); }} aria-label="Период">
              <option value="0">За все время</option>
              <option value="1">За сутки</option>
              <option value="7">За 7 дней</option>
              <option value="30">За 30 дней</option>
              <option value="90">За 90 дней</option>
            </select>
            <select className="input" value={city} onChange={(e) => { resetPage(); setCity(e.target.value); }} aria-label="Город">
              <option value="">Все города</option>
              {s?.meta.cities.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select className="input" value={category} onChange={(e) => { resetPage(); setCategory(e.target.value); }} aria-label="Категория">
              <option value="">Все категории</option>
              {s?.meta.categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <div className="relative col-span-2 md:col-span-1">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-subtle pointer-events-none" aria-hidden />
              <input className="input !pl-9" type="search" placeholder="Поиск по названию" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск по названию" enterKeyHint="search" />
            </div>
          </div>

          {/* Вкладки результатов */}
          <div className="flex items-center gap-1 border-b border-line overflow-x-auto" role="tablist" aria-label="Группы результатов">
            {(
              [
                ["selected", "Отобранные", s?.selected],
                ["confirmed", "Подтверждённые", s?.confirmed],
                ["manual", "Требуют проверки", s?.manual],
                ["excluded", "Исключенные", s?.excludedPending],
              ] as [Tab, string, number | undefined][]
            ).map(([k, l, n]) => (
              <button
                key={k}
                role="tab"
                aria-selected={tab === k}
                onClick={() => {
                  if (tab === k) return;
                  resetPage();
                  setTab(k);
                }}
                className="relative h-12 px-4 shrink-0 text-[14.5px] font-medium text-muted aria-selected:text-text transition-colors"
              >
                {l} <span className="tnum ml-1 text-subtle">{n ?? "—"}</span>
                <span className="absolute inset-x-3 -bottom-px h-[2px] rounded-full bg-white transition-transform duration-200" style={{ transform: tab === k ? "scaleX(1)" : "scaleX(0)" }} />
              </button>
            ))}
          </div>

          {rows == null ? (
            <div className="panel p-6 text-subtle text-center text-[13px]">Загрузка…</div>
          ) : tab === "excluded" ? (
            <div className="flex flex-col gap-3">
              <p className="text-[12.5px] text-muted">
                Проверьте причины исключения. «Удалить» убирает бизнес из этого списка — он остаётся в системе и больше не попадает в отбор.
                «Вернуть в поиск» разрешает повторную проверку. Общая статистика учитывает и удалённые из списка записи.
              </p>
              {excludedRows.length ? (
                <ExcludedTable rows={excludedRows} onChanged={(id) => {
                  setExcludedRows((prev) => prev.filter((r) => r.id !== id));
                  void load();
                }} />
              ) : (
                <div className="panel p-6 text-muted text-center text-[13px] fade-in">Исключённых бизнесов для просмотра по выбранным фильтрам нет.</div>
              )}
            </div>
          ) : rows.length === 0 ? (
            <div className="panel p-6 text-muted text-center text-[13px] fade-in">В этой группе нет бизнесов по выбранным фильтрам.</div>
          ) : (
            <LeadsTable rows={rows} onOpen={setOpenId} />
          )}
          {page.previous.length || nextCursor ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted">
              <span>Страница {page.previous.length + 1} · до 100 бизнесов</span>
              <div className="flex gap-2">
                <button className="btn btn-ghost btn-sm" disabled={loading || !page.previous.length} onClick={() => {
                  invalidateRequests(); setRows(null);
                  setPage({ cursor: page.previous[page.previous.length - 1] ?? null, previous: page.previous.slice(0, -1) });
                }}>Предыдущие</button>
                <button className="btn btn-ghost btn-sm" disabled={loading || !nextCursor} onClick={() => {
                  if (!nextCursor) return;
                  invalidateRequests(); setRows(null);
                  setPage({ cursor: nextCursor, previous: [...page.previous, page.cursor] });
                }}>Следующие</button>
              </div>
            </div>
          ) : null}
        </section>
      )}

      {/* История запусков */}
      <section className="flex flex-col gap-3">
        <h2 className="h2">История запусков</h2>
        {runs.length ? (
          <div className="panel overflow-hidden">
            <div className="overflow-x-auto">
              <table className="table min-w-[760px]">
                <thead>
                  <tr>
                    <th>Запуск</th>
                    <th>Дата</th>
                    <th>Регион поиска · категории</th>
                    <th>Статус</th>
                    <th className="text-right">Найдено</th>
                    <th className="text-right">Отобрано</th>
                    <th className="text-right">Исключено</th>
                    <th className="text-right">Проверка</th>
                    <th className="text-right">Ошибки</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((r) => (
                    <tr key={r.id} className="row-hover" onClick={() => router.push(`/parser?run=${r.id}`)}>
                      <td>
                        <Link href={`/parser?run=${r.id}`} className="font-semibold link inline-flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                          #{r.id}
                        </Link>
                      </td>
                      <td className="tnum text-muted whitespace-nowrap">{fmtDate(r.createdAt)}</td>
                      <td className="max-w-[260px]">
                        <div className="truncate">{r.city}</div>
                        <div className="text-[12px] text-subtle truncate">{r.categories.join(", ")}</div>
                      </td>
                      <td className="text-[12.5px] whitespace-nowrap">{RUN_STATUS_LABEL[r.status as keyof typeof RUN_STATUS_LABEL] ?? r.status}</td>
                      <td className="text-right tnum">{r.counters.found}</td>
                      <td className="text-right tnum text-accent font-semibold">{r.counters.selected}</td>
                      <td className="text-right tnum">{r.counters.excluded}</td>
                      <td className="text-right tnum">{r.counters.manual}</td>
                      <td className="text-right tnum">{r.counters.errors}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="panel p-6 text-muted text-center text-[13px]">Запусков в этом режиме еще не было.</div>
        )}
      </section>

      <BusinessModal id={openId} onClose={() => setOpenId(null)} onChanged={load} />
    </div>
  );
}

function Socials({ list }: { list: BusinessRow["social"] }) {
  if (!list.length) return <span className="text-subtle">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {list.map((s) => (
        <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer nofollow" onClick={(e) => e.stopPropagation()} className="badge badge-neutral link">
          {s.network} <ExternalLink size={10} aria-hidden />
        </a>
      ))}
    </span>
  );
}

function LeadsTable({ rows, onOpen }: { rows: BusinessRow[]; onOpen: (id: number) => void }) {
  return (
    <>
      <div className="panel overflow-hidden hidden md:block fade-in">
        <div className="overflow-x-auto max-h-[70vh] overflow-y-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Название</th>
                <th>Категория</th>
                <th>Город</th>
                <th className="text-right">Рейтинг · отзывы</th>
                <th>Соцсети</th>
                <th>Проверка сайта</th>
                <th>Статус лида</th>
                <th>Проверен</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.id}
                  className="row-hover"
                  tabIndex={0}
                  onClick={() => onOpen(r.id)}
                  onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen(r.id))}
                >
                  <td className="min-w-[200px]">
                    <div className="font-semibold">{r.name}</div>
                    <div className="flex items-center gap-2 mt-0.5">
                      {r.decision ? <span className="text-[11.5px] text-accent">ручное решение</span> : null}
                    </div>
                  </td>
                  <td className="text-muted">{r.category}</td>
                  <td className="text-muted">{r.city}</td>
                  <td className="text-right tnum whitespace-nowrap">
                    {r.rating != null ? fmtNum(r.rating, 1) : "—"} <span className="text-subtle">· {fmtNum(r.reviewsCount)}</span>
                  </td>
                  <td>
                    <Socials list={r.social} />
                  </td>
                  <td className="text-[12.5px] whitespace-nowrap">
                    <VerdictText verdict={r.websiteVerdict} />
                  </td>
                  <td className="text-[12.5px] whitespace-nowrap">{LEAD_STATUS_LABEL[r.leadStatus]}</td>
                  <td className="tnum text-muted text-[12.5px] whitespace-nowrap">{fmtDate(r.checkedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <ul className="md:hidden flex flex-col gap-2 fade-in">
        {rows.map((r) => (
          <li key={r.id}>
            <button className="panel w-full text-left p-3.5 flex flex-col gap-2 active:scale-[0.99] transition-transform duration-150" onClick={() => onOpen(r.id)}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold truncate">{r.name}</div>
                  <div className="text-[12px] text-subtle">
                    {r.category} · {r.city}
                  </div>
                </div>
                <OutcomeBadge outcome={r.effective} manualOverride={!!r.decision} />
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px]">
                <VerdictText verdict={r.websiteVerdict} />
                <span className="tnum text-muted">
                  {r.rating != null ? fmtNum(r.rating, 1) : "—"} ★ · {fmtNum(r.reviewsCount)}
                </span>
                <span className="text-muted">{LEAD_STATUS_LABEL[r.leadStatus]}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <Socials list={r.social} />
                <span className="text-[11.5px] text-subtle tnum">{fmtDate(r.checkedAt)}</span>
              </div>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function ExcludedReasons({ reasons }: { reasons: ExcludedRow["reasons"] }) {
  if (!reasons.length) return <span className="text-subtle">Причина не сохранена</span>;
  return (
    <ul className="flex flex-col gap-2 text-[12.5px] text-muted">
      {reasons.map((r, i) => (
        <li key={`${r.code}-${i}`} className="break-words">
          <div>{r.text}</div>
          {r.evidenceUrl && /^https?:\/\//i.test(r.evidenceUrl) ? (
            <a href={r.evidenceUrl} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-accent link mt-1">
              Открыть найденный сайт <ExternalLink size={11} aria-hidden />
            </a>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function ExcludedTable({ rows, onChanged }: { rows: ExcludedRow[]; onChanged: (id: number) => void }) {
  const [busy, setBusy] = useState<{ id: number; action: "dismiss" | "restore" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (id: number, action: "dismiss" | "restore") => {
    setBusy({ id, action });
    setError(null);
    try {
      await api(`/api/excluded/${id}/${action}`, { method: "POST" });
      onChanged(id);
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  };
  const buttons = (r: ExcludedRow) => (
    <div className="flex flex-wrap gap-2">
      <button className="btn btn-danger btn-sm" onClick={() => act(r.id, "dismiss")} disabled={busy !== null}
        aria-label={`Удалить из списка: ${r.name}`} title="Убрать из списка, сохранив запрет на повторный отбор">
        <Trash2 size={12} aria-hidden /> {busy?.id === r.id && busy.action === "dismiss" ? "Удаление…" : "Удалить"}
      </button>
      <button className="btn btn-ghost btn-sm" onClick={() => act(r.id, "restore")} disabled={busy !== null}
        aria-label={`Вернуть в поиск: ${r.name}`} title="Разрешить повторную проверку этого бизнеса в следующих поисках">
        <Undo2 size={12} aria-hidden /> {busy?.id === r.id && busy.action === "restore" ? "Возврат…" : "Вернуть в поиск"}
      </button>
    </div>
  );
  return (
    <div className="flex flex-col gap-2 fade-in">
      {error ? <ErrorBox message={error} /> : null}
      <div className="panel overflow-hidden hidden md:block">
        <div className="overflow-x-auto max-h-[70vh] overflow-y-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Название</th>
                <th>Категория</th>
                <th>Город</th>
                <th>Причины исключения</th>
                <th>Исключен</th>
                <th className="w-[1%]" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="!cursor-default">
                  <td className="min-w-[200px]">
                    <div className="font-semibold">{r.name}</div>
                  </td>
                  <td className="text-muted">{r.category}</td>
                  <td className="text-muted">{r.city}</td>
                  <td className="min-w-[260px] max-w-[440px]"><ExcludedReasons reasons={r.reasons} /></td>
                  <td className="tnum text-muted text-[12.5px] whitespace-nowrap">{fmtDate(r.excludedAt)}</td>
                  <td>{buttons(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <ul className="md:hidden flex flex-col gap-2">
        {rows.map((r) => (
          <li key={r.id} className="panel p-3.5 flex flex-col gap-3">
            <div className="min-w-0">
              <div className="font-semibold truncate">{r.name}</div>
              <div className="text-[12px] text-subtle">
                {r.category} · {r.city} · {fmtDate(r.excludedAt)}
              </div>
            </div>
            <ExcludedReasons reasons={r.reasons} />
            {buttons(r)}
          </li>
        ))}
      </ul>
    </div>
  );
}
