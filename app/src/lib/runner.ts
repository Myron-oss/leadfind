import { one, run, now, tx } from "./db";
import type { Candidate, CheckRecord, Mode, Outcome, Reason, Settings } from "./types";
import { normalizeSettings } from "./settings";
import {
  newState,
  stageReputation,
  stageCardLink,
  stageCardSocial,
  stageWebSearch,
  finalizeWebsite,
  noteSocialLinks,
  scopeNote,
  decide,
  isExcluded,
  type CandidateState,
} from "./checks";
import { excludeBusiness, findExcludedBusiness, findExisting, findKnownBusiness, isConfirmedBusiness, isConfirmedSource, isExcludedMark, previousSkipReason, recordRunOutcome, recountRun, rememberBusinessAlias, rememberExcludedAlias, upsertBusiness } from "./repo";
import { classifyUrl } from "./classify";
import { SITE_KINDS } from "./types";
import { searchAreas, countryMatch, isExcludedSearchLocation } from "./search-geography";
import {
  ActionRequiredError,
  SourceUnavailableError,
  SpendLimitError,
  StopRequestedError,
  type AdapterSet,
  type CandidateRef,
  type RunContext,
} from "./adapters/types";

// Выполнение одного запуска. Вызывается worker-процессом (вне HTTP-запроса).
// Каждый кандидат проходит шаги по очереди: карточка → рейтинг и отзывы →
// сайт и соцсеть из карточки → веб-поиск → итог. Результат сохраняется сразу.

interface RunRow {
  id: number;
  mode: Mode;
  status: string;
  city: string;
  categories: string;
  candidate_limit: number;
  settings_snapshot: string;
  cost_estimate_usd: number;
  worker_id: string | null;
}

interface Work {
  state: CandidateState;
  businessId: number;
  isNew: boolean;
  done: boolean;
}

/** Итог по кандидату до сохранения. Нужен тестам: у исключенных причины не хранятся. */
export interface OutcomeEvent {
  name: string;
  sourceId: string;
  outcome: Outcome;
  reasons: Reason[];
  checks: CheckRecord[];
}

/** Максимальное ожидание действия пользователя, после — остановка с сохранением. */
export const MAX_WAIT_MS = 60 * 60 * 1000;
let pollMs = 1000;
let candidateBudgetMs = 180_000;
export function setCandidateBudgetMs(ms: number) { candidateBudgetMs = Math.max(10, ms); }
export class RunOwnershipLostError extends Error {
  constructor() { super("Исполнитель больше не владеет заданием"); this.name = "RunOwnershipLostError"; }
}
/** Для тестов: ускорить опрос ожидания. */
export function setWaitPollMs(ms: number) {
  pollMs = ms;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function processRun(runId: number, adapters: AdapterSet, observe?: (e: OutcomeEvent) => void): Promise<void> {
  const r = one<RunRow>("SELECT * FROM runs WHERE id = ?", runId);
  if (!r || r.status !== "running") return;
  const settings: Settings = normalizeSettings(JSON.parse(r.settings_snapshot));
  const categories: string[] = JSON.parse(r.categories);
  const mode = r.mode;
  const requestedArea = r.city;

  let cost = r.cost_estimate_usd ?? 0;
  let stopReason: string | null = null;
  let lastStopCheck = 0;
  let stopFlag = false;
  let ownershipLost = false;
  const controller = new AbortController();
  const ownerId = r.worker_id;
  let seq = 0;
  const costNotes = new Set<string>();

  const readStatus = () =>
    one<{ status: string; resume_requested_at: string | null; worker_id: string | null }>("SELECT status, resume_requested_at,worker_id FROM runs WHERE id = ?", runId);
  const isOwned = (state = readStatus()) => !!state && state.worker_id === ownerId && ["running", "waiting_user", "stopping"].includes(state.status);
  const checkOwnership = () => {
    if (!isOwned()) { ownershipLost = true; stopFlag = true; controller.abort(new RunOwnershipLostError()); throw new RunOwnershipLostError(); }
  };
  const updateOwned = (set: string, ...values: (string | number | null)[]) =>
    run(`UPDATE runs SET ${set} WHERE id=? AND worker_id IS ? AND status IN ('running','waiting_user','stopping')`, ...values, runId, ownerId);
  const refreshStop = () => {
    const state = readStatus();
    if (!isOwned(state)) { ownershipLost = true; stopFlag = true; controller.abort(new RunOwnershipLostError()); }
    else if (state?.status === "stopping") { stopFlag = true; controller.abort(new StopRequestedError()); }
    return stopFlag;
  };

  const ctx: RunContext = {
    signal: controller.signal,
    charge(usd, label) {
      const limit = settings.limits.spendLimitUsd;
      if (limit != null && cost + usd > limit + 1e-9) {
        stopReason = `Достигнут лимит расходов $${limit.toFixed(2)} (оценка по прайсу)`;
        stopFlag = true;
        controller.abort(new SpendLimitError(stopReason));
        throw new SpendLimitError(stopReason);
      }
      cost += usd;
      costNotes.add(label);
      checkOwnership();
      updateOwned("cost_estimate_usd=?,cost_note=?", cost, [...costNotes].join(", "));
    },
    shouldStop() {
      if (stopFlag) return true;
      const t = Date.now();
      if (t - lastStopCheck > 250) {
        lastStopCheck = t;
        refreshStop();
      }
      return stopFlag;
    },
    async waitForUser(err: ActionRequiredError, isCleared: () => Promise<boolean>) {
      checkOwnership();
      if (refreshStop()) throw new StopRequestedError();
      // Автоматические действия остановлены; полученные результаты уже сохранены.
      const base = `${err.message}. Выполните действие в открытом окне браузера и нажмите «Продолжить»`;
      updateOwned("status='waiting_user',waiting_since=?,resume_requested_at=NULL,action_kind=?,error_message=?,heartbeat_at=?", now(), err.kind, base, now());
      const deadline = Date.now() + MAX_WAIT_MS;
      for (;;) {
        await sleep(pollMs);
        const st = readStatus();
        if (!isOwned(st)) { ownershipLost = true; controller.abort(new RunOwnershipLostError()); throw new RunOwnershipLostError(); }
        if (st?.status === "stopping") {
          stopFlag = true;
          controller.abort(new StopRequestedError());
          throw new StopRequestedError();
        }
        if (Date.now() > deadline) {
          stopFlag = true;
          stopReason = "Время ожидания действия в браузере истекло (60 мин). Полученные результаты сохранены";
          controller.abort(new StopRequestedError());
          throw new StopRequestedError();
        }
        updateOwned("heartbeat_at=?", now());
        if (!st?.resume_requested_at) continue;
        updateOwned("resume_requested_at=NULL");
        let cleared = false;
        try {
          cleared = await isCleared(); // только проверка текущей страницы, без новых запросов
        } catch {
          cleared = false;
        }
        if (cleared) {
          checkOwnership();
          if (refreshStop()) throw new StopRequestedError();
          updateOwned("status='running',waiting_since=NULL,action_kind=NULL,error_message=NULL");
          return;
        }
        updateOwned("error_message=?", `${base}. Препятствие еще не устранено — завершите действие в окне браузера и снова нажмите «Продолжить»`);
      }
    },
  };

  const monitor = setInterval(() => { try { refreshStop(); } catch { stopFlag = true; controller.abort(new StopRequestedError()); } }, 100);
  monitor.unref();
  const setStage = (stage: number) => { checkOwnership(); updateOwned("stage=?,heartbeat_at=?", stage, now()); };
  const setCurrent = (name: string) => { checkOwnership(); updateOwned("current_item=?,heartbeat_at=?", name, now()); };

  let duplicatesInSearch = 0;
  let excludedBefore = 0;
  let foundCount = 0;
  let outsideRegion = 0;
  let potentialCandidates = 0;
  const areas = searchAreas(r.city);
  const coverage = { requestedCategories: categories, searchedCategories: [] as string[], unsearchedCategories: [...categories], requestedAreas: areas, searchedAreas: [] as string[], limited: true };
  const saveNotes = () =>
    updateOwned("found=?,notes=?", foundCount, JSON.stringify({ duplicatesInSearch, excludedBefore, outsideRegion, potentialCandidates, coverage }));

  const writeItem = (w: Work, outcome: Outcome) => {
    if (w.done) return;
    const s = w.state;
    let persisted = false;
    tx(() => {
      checkOwnership();
      if (refreshStop()) throw new StopRequestedError();
      // Ручное подтверждение/исключение во время сетевой проверки имеет приоритет.
      if (!one("SELECT 1 FROM businesses WHERE id=?", w.businessId) || isConfirmedBusiness(w.businessId)) {
        foundCount = Math.max(0, foundCount - 1);
        if (isExcludedMark(mode, s.cand.source, s.cand.sourceId)) excludedBefore++;
        saveNotes();
        return;
      }
      persisted = true;
      if (outcome === "excluded") {
        // Подробная история сворачивается в отметку, причины остаются для просмотра.
        const reasons = s.reasons.filter((r) => r.kind === "exclude").map((r) => ({
          ...r,
          ...(r.code === "site_found" && s.confirmedSites[0]
            ? { evidenceUrl: s.confirmedSites[0].finalUrl ?? s.confirmedSites[0].url }
            : {}),
        }));
        const cardLinks = [s.cand.websiteUri, ...(s.cand.socialLinks ?? [])].filter((u): u is string => !!u);
        excludeBusiness(w.businessId, { runId, seq: ++seq, reasons, isNewBusiness: w.isNew, websiteVerdict: s.websiteVerdict, links: {
          websites: [...s.confirmedSites, ...s.ambiguousSites].map((e) => e.finalUrl ?? e.url)
            .concat(cardLinks.filter((u) => SITE_KINDS.includes(classifyUrl(u).kind))),
          socials: [...s.socialUrls, ...cardLinks.filter((u) => classifyUrl(u).kind === "social")],
        } });
        recordRunOutcome(runId, outcome);
        return;
      }
      run(
        `INSERT INTO run_items (run_id, business_id, seq, is_new_business, outcome, reasons, website_verdict, website_evidence, social, premises, checks, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        runId,
        w.businessId,
        ++seq,
        w.isNew ? 1 : 0,
        outcome,
        JSON.stringify(s.reasons),
        s.websiteVerdict,
        JSON.stringify({ confirmed: s.confirmedSites, ambiguous: s.ambiguousSites, gaps: s.siteCheckGaps, socialLinks: [...s.socialUrls], menus: s.menus }),
        JSON.stringify(s.socialProfiles),
        null,
        JSON.stringify(s.checks),
        now(),
      );
      run("UPDATE businesses SET last_checked_at = ? WHERE id = ?", now(), w.businessId);
      recordRunOutcome(runId, outcome);
      if (outcome === "selected" || outcome === "manual" || outcome === "error") potentialCandidates++;
      saveNotes();
    });
    w.done = true;
    if (persisted) observe?.({ name: s.cand.name, sourceId: s.cand.sourceId, outcome, reasons: s.reasons, checks: s.checks });
  };

  const failItem = (w: Work, e: unknown) => {
    w.state.checks.push({ key: "error", label: "Техническая ошибка", status: "error", detail: (e as Error).message ?? String(e), at: now() });
    w.state.reasons.push({ kind: "manual", code: "error", text: "Проверка прервана технической ошибкой — данные не прочитаны" });
    writeItem(w, "error");
  };

  const processedIds = new Set<number>();

  const candidateContext = () => {
    const local = new AbortController();
    let remaining = candidateBudgetMs;
    let armedAt = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Error("Превышен лимит времени сетевой проверки; результат не считается завершённым");
    const abort = () => local.abort(controller.signal.reason ?? new StopRequestedError());
    controller.signal.addEventListener("abort", abort, { once: true });
    if (controller.signal.aborted) abort();
    const arm = () => {
      armedAt = Date.now();
      if (!local.signal.aborted) { timer = setTimeout(() => local.abort(timeout), Math.max(0, remaining)); timer.unref(); }
    };
    arm();
    const scoped: RunContext = {
      ...ctx, signal: local.signal,
      shouldStop() { local.signal.throwIfAborted(); return ctx.shouldStop(); },
      async waitForUser(error, cleared) {
        clearTimeout(timer); remaining -= Date.now() - armedAt;
        try { await ctx.waitForUser(error, cleared); }
        finally { arm(); }
      },
    };
    return { ctx: scoped, close() { clearTimeout(timer); controller.signal.removeEventListener("abort", abort); } };
  };

  async function processOne(ref: CandidateRef) {
    checkOwnership();
    if (refreshStop()) return;
    updateOwned("stage=2,current_item=?,heartbeat_at=?", ref.name, now());
    const budget = candidateContext();
    const itemCtx = budget.ctx;
    let work: Work | null = null;
    try {
      if (isExcludedSearchLocation(ref)) { outsideRegion++; foundCount--; saveNotes(); return; }
      const knownExclusion = findExcludedBusiness(mode, { ...ref, phone: ref.phone ?? null, address: ref.address ?? null });
      if (knownExclusion) {
        rememberExcludedAlias(knownExclusion.id, mode, ref.source, ref.sourceId);
        excludedBefore++; foundCount--; saveNotes(); return;
      }
      const known = findKnownBusiness(mode, ref.source, ref.sourceId);
      if (known && isExcludedSearchLocation(known)) { outsideRegion++; foundCount--; saveNotes(); return; }
      const priorReason = known ? previousSkipReason(known.id, runId, settings) : null;
      if (priorReason?.code === "confirmed") {
        foundCount--;
        saveNotes();
        return;
      }
      if (known && priorReason) {
        if (ctx.shouldStop()) return;
        if (processedIds.has(known.id)) {
          duplicatesInSearch++;
          foundCount--;
          saveNotes();
          return;
        }
        processedIds.add(known.id);
        const stored: Candidate = {
          source: known.source, sourceId: known.source_id, name: known.name ?? ref.name,
          category: known.category, city: known.city, searchArea: known.search_area ?? ref.city, address: known.address, phone: known.phone,
          mapsUrl: known.maps_url, rating: known.rating, reviewsCount: known.reviews_count,
          businessStatus: known.business_status, websiteUri: null,
        };
        const state = newState(stored);
        state.reasons.push(priorReason);
        return writeItem({ state, businessId: known.id, isNew: false, done: false }, "skipped");
      }
      const cand: Candidate = adapters.businessSearch.details ? await adapters.businessSearch.details(ref, itemCtx) : (ref as Candidate);
      if (itemCtx.shouldStop()) return;
      checkOwnership();
      const geography = countryMatch(cand, requestedArea);
      if (geography === "outside") { outsideRegion++; foundCount--; saveNotes(); return; }
      const exclusion = findExcludedBusiness(mode, cand);
      if (exclusion) {
        rememberExcludedAlias(exclusion.id, mode, ref.source, ref.sourceId);
        rememberExcludedAlias(exclusion.id, mode, cand.source, cand.sourceId);
        excludedBefore++;
        foundCount--;
        saveNotes();
        return;
      }
      const { id, isNew } = upsertBusiness(mode, cand, settings);
      if (ref.sourceId !== cand.sourceId) rememberBusinessAlias(id, mode, ref.source, ref.sourceId);
      if (processedIds.has(id)) {
        duplicatesInSearch++; // тот же бизнес под другой ссылкой — не новый кандидат
        foundCount--;
        saveNotes();
        return;
      }
      processedIds.add(id);
      const w: Work = { state: newState(cand), businessId: id, isNew, done: false };
      work = w;

      if (!isNew) {
        const reason = previousSkipReason(id, runId, settings);
        if (reason) {
          if (reason.code === "confirmed") {
            foundCount--;
            saveNotes();
            return;
          }
          w.state.reasons.push(reason);
          return writeItem(w, "skipped");
        }
      }

      if (geography === "unknown") {
        w.state.websiteVerdict = "insufficient";
        w.state.reasons.push({ kind: "manual", code: "region_unverified", text: "По адресу карточки не удалось подтвердить, что бизнес находится в Украине" });
        w.state.checks.push({ key: "geography", label: "Регион бизнеса", status: "warning", detail: "Недостаточно данных адреса. Автоматический отбор остановлен до подтверждения региона", at: now() });
        return writeItem(w, "manual");
      }

      // Сначала рейтинг и отзывы — сайт для неподходящих не проверяется.
      stageReputation(w.state, settings);
      if (isExcluded(w.state)) return writeItem(w, "excluded");
      if (ctx.shouldStop()) return;

      const foundSite = () => {
        if (!w.state.confirmedSites.length) return false;
        finalizeWebsite(w.state);
        writeItem(w, "excluded");
        return true;
      };
      setStage(3);
      await stageCardLink(w.state, adapters, itemCtx);
      if (itemCtx.shouldStop() || foundSite()) return;
      await stageCardSocial(w.state, adapters, itemCtx);
      if (itemCtx.shouldStop() || foundSite()) return;
      setStage(4);
      await stageWebSearch(w.state, adapters, itemCtx);
      if (itemCtx.shouldStop() || foundSite()) return;

      noteSocialLinks(w.state);
      setStage(5);
      finalizeWebsite(w.state);
      scopeNote(w.state);
      writeItem(w, decide(w.state));
    } catch (e) {
      if (e instanceof SpendLimitError || e instanceof StopRequestedError || e instanceof RunOwnershipLostError) throw e;
      checkOwnership();
      if (refreshStop()) throw new StopRequestedError();
      if (work) return failItem(work, e);
      // Карточку не удалось прочитать: техническая ошибка, а не «рейтинг 0» или «нет сайта».
      const fallback: Candidate = {
        source: ref.source,
        sourceId: ref.sourceId,
        name: ref.name,
        category: ref.category,
        city: ref.city,
        address: ref.address ?? null,
        phone: ref.phone ?? null,
        mapsUrl: ref.mapsUrl ?? null,
        rating: null,
        reviewsCount: null,
        businessStatus: null,
        websiteUri: null,
      };
      if (isExcludedSearchLocation(fallback)) { outsideRegion++; foundCount--; saveNotes(); return; }
      const exclusion = findExcludedBusiness(mode, fallback);
      if (exclusion) {
        rememberExcludedAlias(exclusion.id, mode, ref.source, ref.sourceId);
        excludedBefore++; foundCount--; saveNotes(); return;
      }
      // Ошибка чтения не является обновлением данных: сохранённые контакты и ключи не стираем.
      const existing = findExisting(mode, fallback);
      const { id, isNew } = existing ? { id: existing.id, isNew: false } : upsertBusiness(mode, fallback, settings);
      if (existing) rememberBusinessAlias(id, mode, ref.source, ref.sourceId);
      if (processedIds.has(id)) return;
      processedIds.add(id);
      failItem({ state: newState(fallback), businessId: id, isNew, done: false }, e);
    } finally { budget.close(); }
  }

  try {
    // ── Этап 1: поиск кандидатов ──
    setStage(1);
    const seen = new Set<string>();
    const seenAt = new Map<string, number>();
    const countedDuplicates = new Set<string>();
    const searchSource = adapters.businessSearch.source;
    const queries = areas.flatMap((city) => categories.map((category) => ({ city, category, exhausted: false })));
    // Лимит относится к потенциальным клиентам. Отказы и повторы освобождают
    // места: следующая порция выдачи запрашивается с пропуском уже просмотренных ID.
    while (queries.some((q) => !q.exhausted) && potentialCandidates < r.candidate_limit && !ctx.shouldStop()) {
      for (const [queryIndex, query] of queries.entries()) {
        if (ctx.shouldStop() || potentialCandidates >= r.candidate_limit) break;
        if (query.exhausted) continue;
        const { city, category } = query;
        setCurrent(`Поиск: ${category}, ${city}`);
        setStage(1);
        const remainingQueries = queries.slice(queryIndex).filter((q) => !q.exhausted).length;
        const queryLimit = Math.ceil((r.candidate_limit - potentialCandidates) / remainingQueries);
        let list: CandidateRef[] = [];
        const searchBudget = candidateContext();
        try {
          const skipCounter = { n: 0 };
          list = await adapters.businessSearch.search(
            {
              city,
              category,
              limit: queryLimit,
              // Ранее исключенные и уже найденные в этом запуске не занимают место в лимите.
              skip: (sourceId) => {
                if (seen.has(sourceId)) {
                  const key = `${queryIndex}:${sourceId}`;
                  if (seenAt.get(sourceId) !== queryIndex && !countedDuplicates.has(key)) {
                    countedDuplicates.add(key); duplicatesInSearch++;
                  }
                  return true;
                }
                if (isExcludedMark(mode, searchSource, sourceId)) {
                  skipCounter.n++;
                  return true;
                }
                if (isConfirmedSource(mode, searchSource, sourceId)) return true;
                return false;
              },
            },
            searchBudget.ctx,
          );
          excludedBefore += skipCounter.n;
          if (!coverage.searchedCategories.includes(category)) coverage.searchedCategories.push(category);
          if (!coverage.searchedAreas.includes(city)) coverage.searchedAreas.push(city);
          coverage.unsearchedCategories = categories.filter((c) => !coverage.searchedCategories.includes(c));
        } catch (e) {
          if (e instanceof SpendLimitError || e instanceof StopRequestedError) break;
          throw e;
        } finally { searchBudget.close(); }
        const refs: CandidateRef[] = [];
        let accepted = 0;
        for (const c of list) {
          if (seen.has(c.sourceId)) {
            duplicatesInSearch++;
            continue;
          }
          seen.add(c.sourceId);
          seenAt.set(c.sourceId, queryIndex);
          if (isExcludedMark(mode, c.source, c.sourceId)) {
            excludedBefore++; // исключен ранее — не проверяем и не считаем новым
            continue;
          }
          if (isConfirmedSource(mode, c.source, c.sourceId)) continue;
          refs.push({ ...c, searchArea: r.city });
          accepted++;
          if (accepted >= queryLimit) break;
        }
        if (!refs.length || list.length < queryLimit) query.exhausted = true;
        foundCount += refs.length;
        saveNotes();

        // ── Этапы 2–5 по каждому кандидату ──
        const n = adapters.businessSearch.sequential ? 1 : Math.max(1, Math.min(settings.limits.concurrency, 8));
        let i = 0;
        await Promise.all(
          Array.from({ length: n }, async () => {
            while (i < refs.length && !ctx.shouldStop()) {
              const ref = refs[i++];
              try {
                await processOne(ref);
              } catch (e) {
                if (e instanceof SpendLimitError || e instanceof StopRequestedError) return;
                throw e;
              }
            }
          }),
        );
      }
    }

    tx(() => {
      if (ownershipLost || !isOwned()) return;
      saveNotes();
      recountRun(runId);
      if (readStatus()?.status === "stopping" || stopReason || stopFlag) {
        updateOwned("status='stopped',current_item=NULL,waiting_since=NULL,action_kind=NULL,finished_at=?,error_message=?", now(),
          stopReason ?? "Остановлен пользователем. Новые проверки не планировались, полученные результаты сохранены");
      } else updateOwned("status='completed',current_item=NULL,stage=5,finished_at=?,error_message=?", now(),
        potentialCandidates < r.candidate_limit ? `Доступная выдача исчерпана: потенциальных клиентов ${potentialCandidates} из ${r.candidate_limit}. Отказы и повторы не занимают лимит` : null);
    });
  } catch (e) {
    if (ownershipLost || e instanceof RunOwnershipLostError || !isOwned()) return;
    const stopped = refreshStop() || e instanceof StopRequestedError || e instanceof SpendLimitError;
    // При сбое записи останавливаем и соседние операции до следующего задания.
    controller.abort(e);
    const msg =
      e instanceof SourceUnavailableError
        ? `${e.message}. Полученные результаты сохранены`
        : `Сбой выполнения: ${(e as Error).message}. Полученные результаты сохранены`;
    tx(() => {
      if (!isOwned()) return;
      saveNotes(); recountRun(runId);
      updateOwned("status=?,current_item=NULL,waiting_since=NULL,action_kind=NULL,finished_at=?,error_message=?",
        stopped ? "stopped" : "failed", now(), stopped ? (stopReason ?? "Остановлен пользователем. Полученные результаты сохранены") : msg);
    });
  } finally { clearInterval(monitor); }
}

/** Атомарно взять задание из очереди. */
export function claimNextRun(workerId: string): number | null {
  const r = run(
    `UPDATE runs SET status = 'running', worker_id = ?, started_at = ?, heartbeat_at = ?
     WHERE id = (SELECT id FROM runs WHERE status = 'queued' ORDER BY id LIMIT 1) AND status = 'queued'
       AND NOT EXISTS(SELECT 1 FROM runs WHERE status IN ('running','waiting_user','stopping'))
       AND NOT EXISTS(SELECT 1 FROM worker_state WHERE id=1 AND worker_id IS NOT NULL AND worker_id<>?)`,
    workerId,
    now(),
    now(),
    workerId,
  );
  if (!r.changes) return null;
  const row = one<{ id: number }>("SELECT id FROM runs WHERE worker_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1", workerId);
  return row?.id ?? null;
}

/** Незавершенные задания получают понятный статус (при старте и при завершении worker). */
export function markInterruptedRuns(reason = "Выполнение прервано перезапуском приложения", workerId?: string): number {
  const r = run(
    `UPDATE runs SET status = 'interrupted', current_item = NULL, waiting_since = NULL, action_kind = NULL, finished_at = ?,
       error_message = ?
     WHERE status IN ('running','stopping','waiting_user')${workerId == null ? "" : " AND worker_id=?"}`,
    now(),
    `${reason}. Полученные до этого результаты сохранены. Запустите поиск заново, чтобы проверить остальных кандидатов`,
    ...(workerId == null ? [] : [workerId]),
  );
  return Number(r.changes);
}
