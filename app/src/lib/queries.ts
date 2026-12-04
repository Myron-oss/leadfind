import { z } from "zod";
import crypto from "node:crypto";
import { all, one, run, now, tx, type SqlParam } from "./db";
import { getSettings } from "./settings";
import { dismissExcluded, excludeBusiness, restoreExcluded, isConfirmedBusiness } from "./repo";
import type { BusinessGroup, LeadStatus, Mode, Reason, SocialProfile } from "./types";
import { allSocialLinks } from "./social-links";
import { detectBrowser, webSearchEngine, webSearchLabel } from "./sources";
import { UNKNOWN_CITY } from "./location";
import { isExcludedSearchLocation } from "./search-geography";
import { normName } from "./classify";
import { cardFields } from "./card-fields";

// Запросы для API. Вся статистика вычисляется из сохраненных данных.

import { HttpError } from "./errors";
export { HttpError };

const ACTIVE = "('queued','running','stopping','waiting_user')";

// ── Запуски ──────────────────────────────────────────────────────────────────

/**
 * Пороги репутации конкретного запуска. Необязательны: без них используется
 * сохранённая настройка. В любом случае они фиксируются в settings_snapshot.
 */
export const runCriteriaSchema = z.object({
  minRating: z.number().min(0, "Рейтинг — от 0 до 5").max(5, "Рейтинг — от 0 до 5"),
  minReviews: z.number().int("Число отзывов — целое").min(0, "Отзывов — от 0").max(100000, "Отзывов — не более 100000"),
}).strict();

export const createRunSchema = z.object({
  city: z.string().trim().min(2, "Укажите город или регион").max(80),
  categories: z
    .array(z.string().trim().min(2).max(60))
    .min(1, "Выберите хотя бы одну категорию")
    .max(10, "Не более 10 категорий"),
  limit: z.number().int().min(1).max(200),
  criteria: runCriteriaSchema.optional(),
}).strict();

export function createRun(input: unknown, idempotencyKey: string | null) {
  const data = createRunSchema.parse(input);
  const { settings: saved } = getSettings();
  // Снимок неизменяем: дальнейшие изменения настроек не влияют на уже созданный запуск.
  const settings = data.criteria
    ? { ...saved, reputation: { minRating: Math.round(data.criteria.minRating * 10) / 10, minReviews: data.criteria.minReviews } }
    : saved;
  if (data.limit > settings.limits.maxCandidatesPerRun) {
    throw new HttpError(400, `Лимит кандидатов не может превышать ${settings.limits.maxCandidatesPerRun} (см. Настройки → Лимиты)`);
  }
  const b = detectBrowser();
  if (!b.available) throw new HttpError(409, `Браузер недоступен: ${b.label}`, "Установите Google Chrome");
  const mode = "real" as const;
  const categories = [...new Set(data.categories.map((c) => c.toLowerCase()))];
  const dedupeKey = crypto
    .createHash("sha1")
    .update(JSON.stringify([mode, data.city.toLowerCase(), [...categories].sort(), data.limit,
      ...(data.criteria ? [settings.reputation.minRating, settings.reputation.minReviews] : [])]))
    .digest("hex");

  return tx(() => {
    if (idempotencyKey) {
      const ex = one<{ id: number }>("SELECT id FROM runs WHERE idempotency_key = ?", idempotencyKey);
      if (ex) return { id: ex.id, reused: true };
    }
    const active = one<{ id: number; dedupe_key: string }>(`SELECT id, dedupe_key FROM runs WHERE status IN ${ACTIVE} ORDER BY id DESC LIMIT 1`);
    if (active) {
      throw new HttpError(
        409,
        active.dedupe_key === dedupeKey ? `Такой же поиск уже выполняется (запуск #${active.id})` : `Уже выполняется запуск #${active.id}`,
        "Дождитесь завершения или остановите текущий поиск",
      );
    }
    const r = run(
      `INSERT INTO runs (mode, status, city, categories, candidate_limit, settings_snapshot, dedupe_key, idempotency_key, created_at)
       VALUES (?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
      mode,
      data.city,
      JSON.stringify(categories),
      data.limit,
      JSON.stringify(settings),
      dedupeKey,
      idempotencyKey,
      now(),
    );
    return { id: Number(r.lastInsertRowid), reused: false };
  });
}

export function stopRun(id: number) {
  const r = run(`UPDATE runs SET status = 'stopping' WHERE id = ? AND status IN ('running','waiting_user')`, id);
  if (!r.changes) {
    // Задание еще в очереди — отменяем сразу.
    const q = run(
      `UPDATE runs SET status = 'stopped', finished_at = ?, error_message = 'Остановлен до начала выполнения' WHERE id = ? AND status = 'queued'`,
      now(),
      id,
    );
    if (!q.changes) throw new HttpError(409, "Запуск уже завершен или останавливается");
  }
}

/** «Продолжить» после действия пользователя в браузере. Worker сам проверит, устранено ли препятствие. */
export function resumeRun(id: number) {
  const r = run(`UPDATE runs SET resume_requested_at = ? WHERE id = ? AND status = 'waiting_user'`, now(), id);
  if (!r.changes) throw new HttpError(409, "Задание не ожидает действия в браузере");
}

interface RunRow {
  id: number;
  mode: Mode;
  status: string;
  city: string;
  categories: string;
  candidate_limit: number;
  settings_snapshot: string;
  stage: number;
  current_item: string | null;
  found: number;
  checked: number;
  selected: number;
  excluded: number;
  manual: number;
  errors: number;
  skipped: number;
  cost_estimate_usd: number;
  cost_note: string | null;
  error_message: string | null;
  notes: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  heartbeat_at: string | null;
  waiting_since: string | null;
  action_kind: string | null;
}

function shapeRun(r: RunRow) {
  return {
    id: r.id,
    mode: r.mode,
    status: r.status,
    city: r.city,
    categories: JSON.parse(r.categories) as string[],
    limit: r.candidate_limit,
    settings: JSON.parse(r.settings_snapshot),
    stage: r.stage,
    currentItem: r.current_item,
    counters: {
      found: r.found,
      checked: r.checked,
      selected: r.selected,
      excluded: r.excluded,
      manual: r.manual,
      errors: r.errors,
      skipped: r.skipped,
    },
    duplicatesInSearch: r.notes ? (JSON.parse(r.notes).duplicatesInSearch ?? 0) : 0,
    excludedBefore: r.notes ? (JSON.parse(r.notes).excludedBefore ?? 0) : 0,
    coverage: r.notes ? (JSON.parse(r.notes).coverage ?? null) : null,
    costEstimateUsd: r.cost_estimate_usd,
    costNote: r.cost_note,
    message: r.error_message,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    heartbeatAt: r.heartbeat_at,
    waitingSince: r.waiting_since,
    actionKind: r.action_kind,
  };
}

export function getRun(id: number, afterSeq = 0, options: { potentialOnly?: boolean } = {}) {
  const r = one<RunRow>("SELECT * FROM runs WHERE id = ? AND archived_at IS NULL", id);
  if (!r) throw new HttpError(404, "Запуск не найден");
  const rows = all<Record<string, unknown>>(
    `SELECT ri.id, ri.seq, ri.outcome, ri.website_verdict, ri.reasons, ri.is_new_business, ri.checked_at,
            b.id AS business_id, b.name, b.category, b.city, b.rating, b.reviews_count, NULL AS excluded_id, b.address AS location_address,
            b.maps_url, ri.social, ri.website_evidence
     FROM run_items ri JOIN businesses b ON b.id = ri.business_id
     WHERE ri.run_id = ? AND ri.seq > ?
     UNION ALL
     SELECT -h.id, h.seq, h.outcome, h.website_verdict, h.reasons, h.is_new_business, h.checked_at,
            NULL, h.name, h.category, h.city, h.rating, h.reviews_count, e.id, NULL, NULL, NULL, NULL
     FROM run_history h LEFT JOIN excluded_businesses e ON e.id=h.excluded_id
     WHERE h.run_id = ? AND h.seq > ? AND NOT EXISTS(SELECT 1 FROM run_items ri WHERE ri.run_id=h.run_id AND ri.seq=h.seq)
     ORDER BY 2`,
    id,
    afterSeq,
    id,
    afterSeq,
  );
  const nextSeq = Number(rows.at(-1)?.seq ?? afterSeq);
  const items = rows.filter((x) => !options.potentialOnly || (
    ["selected", "manual", "error"].includes(String(x.outcome)) && x.business_id != null && !isConfirmedBusiness(Number(x.business_id))
    && !isExcludedSearchLocation({ city: String(x.city ?? ""), address: typeof x.location_address === "string" ? x.location_address : null })
  )).map((x) => ({
    id: x.id,
    seq: x.seq,
    outcome: options.potentialOnly && x.outcome === "error" ? "manual" : x.outcome,
    websiteVerdict: x.website_verdict,
    reasons: JSON.parse(String(x.reasons)),
    isNewBusiness: !!x.is_new_business,
    checkedAt: x.checked_at,
    businessId: x.business_id,
    excludedId: x.excluded_id,
    name: x.name ?? "Название удалено по сроку хранения Google",
    category: x.category,
    city: x.city,
    rating: x.rating,
    reviewsCount: x.reviews_count,
    // Поля карточки — из той же сохранённой проверки; у свернутых исключений их нет.
    ...cardFields({ mapsUrl: x.maps_url, social: x.social, websiteEvidence: x.website_evidence, reasons: x.reasons }),
  }));
  return { run: shapeRun(r), items, nextSeq };
}

export function listRuns(mode: Mode | null, limit = 30) {
  const rows = mode
    ? all<RunRow>("SELECT * FROM runs WHERE mode = ? AND archived_at IS NULL ORDER BY id DESC LIMIT ?", mode, limit)
    : all<RunRow>("SELECT * FROM runs WHERE archived_at IS NULL ORDER BY id DESC LIMIT ?", limit);
  return rows.map(shapeRun);
}

export function activeRun() {
  const r = one<RunRow>(`SELECT * FROM runs WHERE status IN ${ACTIVE} ORDER BY id DESC LIMIT 1`);
  return r ? shapeRun(r) : null;
}

// ── Бизнесы и аналитика ──────────────────────────────────────────────────────

export interface Filters {
  mode: Mode;
  periodDays: number | null;
  city: string | null;
  category: string | null;
  q: string | null;
}

export const EFFECTIVE_CTE = `
WITH eff AS (
  SELECT b.*, li.id AS item_id, li.run_id, li.outcome AS auto_outcome, li.website_verdict, li.checked_at, li.social, li.reasons, li.website_evidence,
         ld.decision, ld.reason AS decision_reason, ld.created_at AS decision_at,
         CASE WHEN ld.decision = 'confirm' THEN 'confirmed'
              WHEN ld.decision = 'exclude' THEN 'excluded'
              WHEN li.outcome = 'error' THEN 'manual'
              ELSE li.outcome END AS effective
  FROM businesses b
  JOIN run_items li ON li.id = (
    SELECT x.id FROM run_items x WHERE x.business_id = b.id AND x.outcome <> 'skipped' ORDER BY x.id DESC LIMIT 1
  )
  LEFT JOIN manual_decisions ld ON ld.id = (
    SELECT d.id FROM manual_decisions d WHERE d.business_id = b.id ORDER BY d.id DESC LIMIT 1
  )
  WHERE leadfind_location_allowed(b.city,b.address)=1
)`;

export interface PageOptions {
  cursor?: string | null;
  limit?: number;
}

function pagination(options: PageOptions, defaultLimit: number) {
  const limit = z.number().int().min(1).max(1000).parse(options.limit ?? defaultLimit);
  let after: { at: string; id: number } | null = null;
  if (options.cursor) {
    try {
      if (options.cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(options.cursor)) throw new Error();
      const value = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
      if (typeof value.at !== "string" || value.at.length > 64 || !Number.isSafeInteger(value.id) || value.id <= 0) throw new Error();
      after = value;
    } catch {
      throw new HttpError(400, "Некорректный курсор страницы");
    }
  }
  return { limit, after };
}

function nextCursor(rows: Record<string, unknown>[], limit: number, dateColumn: string): string | null {
  if (rows.length <= limit) return null;
  const last = rows[limit - 1];
  return Buffer.from(JSON.stringify({ at: last[dateColumn], id: last.id })).toString("base64url");
}

export function nameFilter(q: string): { sql: string; params: SqlParam[] } {
  const escape = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;
  const normalized = normName(q);
  return normalized && !/[\\%_]/.test(q)
    ? { sql: "(search_name LIKE ? ESCAPE '\\' OR norm_name LIKE ? ESCAPE '\\')", params: [escape(q.toLocaleLowerCase()), escape(normalized)] }
    : { sql: "search_name LIKE ? ESCAPE '\\'", params: [escape(q.toLocaleLowerCase())] };
}

function where(f: Filters): { sql: string; params: SqlParam[] } {
  const parts = ["mode = ?"];
  const params: SqlParam[] = [f.mode];
  if (f.periodDays) {
    parts.push("checked_at >= ?");
    params.push(new Date(Date.now() - f.periodDays * 86400_000).toISOString());
  }
  if (f.city) {
    parts.push("city = ?");
    params.push(f.city);
  }
  if (f.category) {
    parts.push("category = ?");
    params.push(f.category);
  }
  if (f.q) {
    const name = nameFilter(f.q); parts.push(name.sql); params.push(...name.params);
  }
  return { sql: parts.join(" AND "), params };
}

function excludedWhere(f: Filters): { sql: string; params: SqlParam[] } {
  const parts = ["mode = ?", "archived_at IS NULL", "leadfind_location_allowed(city,CASE WHEN json_valid(details) THEN json_extract(details,'$.address') ELSE NULL END)=1"];
  const params: SqlParam[] = [f.mode];
  if (f.periodDays) {
    parts.push("excluded_at >= ?");
    params.push(new Date(Date.now() - f.periodDays * 86400_000).toISOString());
  }
  if (f.city) {
    parts.push("city = ?");
    params.push(f.city);
  }
  if (f.category) {
    parts.push("category = ?");
    params.push(f.category);
  }
  if (f.q) {
    const name = nameFilter(f.q); parts.push(name.sql); params.push(...name.params);
  }
  return { sql: parts.join(" AND "), params };
}

export function stats(f: Filters) {
  const w = where(f);
  const r = one<Record<string, number>>(
    `${EFFECTIVE_CTE}
     SELECT COUNT(*) AS checked,
            SUM(effective = 'selected') AS selected,
            SUM(effective = 'confirmed') AS confirmed,
            SUM(effective = 'excluded') AS excluded,
            SUM(effective = 'manual') AS manual
     FROM eff WHERE ${w.sql}`,
    ...w.params,
  );
  const ew = excludedWhere(f);
  const markCounts = one<{ n: number; pending: number | null }>(
    `SELECT COUNT(*) AS n, SUM(dismissed_at IS NULL) AS pending FROM excluded_businesses WHERE ${ew.sql}`,
    ...ew.params,
  );
  const marks = markCounts?.n ?? 0;
  const excluded = (r?.excluded ?? 0) + marks;
  const meta = {
    cities: all<{ city: string }>(
      `SELECT city FROM businesses WHERE mode = ? AND city <> ? AND leadfind_location_allowed(city,address)=1
       UNION SELECT city FROM excluded_businesses WHERE mode = ? AND archived_at IS NULL AND city <> ? AND leadfind_location_allowed(city,CASE WHEN json_valid(details) THEN json_extract(details,'$.address') ELSE NULL END)=1 ORDER BY city`,
      f.mode,
      UNKNOWN_CITY,
      f.mode,
      UNKNOWN_CITY,
    ).map((x) => x.city),
    categories: all<{ category: string }>(
      `SELECT category FROM businesses WHERE mode = ? AND leadfind_location_allowed(city,address)=1
       UNION SELECT category FROM excluded_businesses WHERE mode = ? AND archived_at IS NULL AND leadfind_location_allowed(city,CASE WHEN json_valid(details) THEN json_extract(details,'$.address') ELSE NULL END)=1 ORDER BY category`,
      f.mode,
      f.mode,
    ).map((x) => x.category),
  };
  return {
    // Исключенные тоже были проверены — считаем их по отметкам.
    uniqueChecked: (r?.checked ?? 0) + marks,
    selected: r?.selected ?? 0,
    confirmed: r?.confirmed ?? 0,
    excluded,
    excludedPending: markCounts?.pending ?? 0,
    manual: r?.manual ?? 0,
    meta,
  };
}

export function listExcluded(f: Filters) {
  return listExcludedPage(f).items;
}

export function listExcludedPage(f: Filters, options: PageOptions = {}) {
  const w = excludedWhere(f);
  const { limit, after } = pagination(options, 1000);
  const rows = all<{ id: number; name: string | null; category: string; city: string; excluded_at: string; reasons: string }>(
    `SELECT id, name, category, city, excluded_at, reasons FROM excluded_businesses
     WHERE ${w.sql} AND dismissed_at IS NULL ${after ? "AND (excluded_at, id) < (?, ?)" : ""}
     ORDER BY excluded_at DESC, id DESC LIMIT ?`,
    ...w.params,
    ...(after ? [after.at, after.id] : []), limit + 1,
  );
  return { nextCursor: nextCursor(rows, limit, "excluded_at"), items: rows.slice(0, limit).map((e) => ({
    id: e.id,
    name: e.name ?? "Название удалено по сроку хранения Google",
    category: e.category,
    city: e.city,
    excludedAt: e.excluded_at,
    reasons: JSON.parse(e.reasons) as Reason[],
  })) };
}

export function excludeManually(id: number) {
  if (!excludeBusiness(id, { reasons: [{ kind: "exclude", code: "manual_exclusion", text: "Исключён вручную" }] })) {
    throw new HttpError(404, "Бизнес не найден — возможно, он уже исключен");
  }
  return { ok: true };
}

export function dismissFromExcluded(id: number) {
  if (!dismissExcluded(id)) throw new HttpError(404, "Исключённый бизнес не найден — возможно, он уже возвращён в поиск");
  return { ok: true };
}

export function restoreFromExcluded(id: number) {
  if (!restoreExcluded(id)) throw new HttpError(404, "Отметка не найдена — возможно, бизнес уже возвращен");
  return { ok: true };
}

export function listBusinesses(f: Filters, tab: BusinessGroup) {
  return listBusinessesPage(f, tab).items;
}

export function listBusinessesPage(f: Filters, tab: BusinessGroup, options: PageOptions = {}) {
  const w = where(f);
  const { limit, after } = pagination(options, 500);
  const rows = all<Record<string, unknown>>(
    `${EFFECTIVE_CTE}
     SELECT id, name, category, city, rating, reviews_count, social, website_evidence, website_verdict, auto_outcome,
            effective, decision, lead_status, checked_at, source
     FROM eff WHERE ${w.sql} AND effective = ? ${after ? "AND (checked_at, id) < (?, ?)" : ""}
     ORDER BY checked_at DESC, id DESC LIMIT ?`,
    ...w.params,
    tab, ...(after ? [after.at, after.id] : []), limit + 1,
  );
  return { nextCursor: nextCursor(rows, limit, "checked_at"), items: rows.slice(0, limit).map((b) => {
    const profiles = JSON.parse(String(b.social ?? "[]")) as SocialProfile[];
    const evidence = JSON.parse(String(b.website_evidence ?? "{}")) as { socialLinks?: string[] } | null;
    const social = allSocialLinks(profiles, evidence?.socialLinks);
    return {
      id: b.id,
      name: b.name ?? "Данные Google удалены по сроку хранения",
      category: b.category,
      city: b.city,
      rating: b.rating,
      reviewsCount: b.reviews_count,
      social: social.map((p) => ({ network: p.network, url: p.url })),
      websiteVerdict: b.website_verdict,
      autoOutcome: b.auto_outcome,
      effective: b.effective,
      decision: b.decision,
      leadStatus: b.lead_status,
      checkedAt: b.checked_at,
      source: b.source,
    };
  }) };
}

export function getBusiness(id: number, options: { limit?: number; beforeItem?: number } = {}) {
  const limit = z.number().int().min(1).max(100).parse(options.limit ?? 50);
  const beforeItem = options.beforeItem == null ? null : z.number().int().positive().safe().parse(options.beforeItem);
  const b = one<Record<string, unknown>>("SELECT * FROM businesses WHERE id = ?", id);
  if (!b) throw new HttpError(404, "Бизнес не найден");
  const rows = all<Record<string, unknown>>(
    `SELECT ri.*, r.mode AS run_mode, r.city AS run_city, r.settings_snapshot, r.created_at AS run_created_at
     FROM run_items ri JOIN runs r ON r.id = ri.run_id WHERE ri.business_id = ? ${beforeItem == null ? "" : "AND ri.id < ?"} ORDER BY ri.id DESC LIMIT ?`,
    id, ...(beforeItem == null ? [] : [beforeItem]), limit + 1,
  );
  const shapeItem = (i: Record<string, unknown>) => ({
    id: i.id,
    runId: i.run_id,
    outcome: i.outcome,
    websiteVerdict: i.website_verdict,
    websiteEvidence: i.website_evidence ? JSON.parse(String(i.website_evidence)) : null,
    social: i.social ? JSON.parse(String(i.social)) : [],
    premises: i.premises ? JSON.parse(String(i.premises)) : null,
    reasons: JSON.parse(String(i.reasons)),
    checks: JSON.parse(String(i.checks)),
    checkedAt: i.checked_at,
    isNewBusiness: !!i.is_new_business,
    settingsSnapshot: JSON.parse(String(i.settings_snapshot)),
  });
  const items = rows.slice(0, limit).map(shapeItem);
  const latestRow = all<Record<string, unknown>>(`SELECT ri.*,r.settings_snapshot FROM run_items ri JOIN runs r ON r.id=ri.run_id
    WHERE ri.business_id=? AND ri.outcome <> 'skipped' ORDER BY ri.id DESC LIMIT 1`, id)[0];
  const decisions = all("SELECT id, decision, reason, created_at AS createdAt FROM manual_decisions WHERE business_id = ? ORDER BY id DESC LIMIT 100", id);
  const events = all(
    "SELECT id, type, from_value AS fromValue, to_value AS toValue, created_at AS createdAt FROM lead_events WHERE business_id = ? ORDER BY id DESC LIMIT 50",
    id,
  );
  return {
    id: b.id,
    mode: b.mode,
    source: b.source,
    sourceId: b.source_id,
    name: b.name,
    category: b.category,
    city: b.city,
    address: b.address,
    phone: b.phone,
    mapsUrl: b.maps_url,
    rating: b.rating,
    reviewsCount: b.reviews_count,
    businessStatus: b.business_status,
    leadStatus: b.lead_status,
    note: b.note,
    noteUpdatedAt: b.note_updated_at,
    firstSeenAt: b.first_seen_at,
    lastCheckedAt: b.last_checked_at,
    contentExpiresAt: b.content_expires_at,
    contentPurged: !!b.content_purged,
    detailsCompactedAt: b.details_compacted_at ?? null,
    items,
    latestItem: latestRow ? shapeItem(latestRow) : null,
    nextItemsCursor: rows.length > limit ? Number(rows[limit - 1].id) : null,
    decisions,
    events,
  };
}

export const leadPatchSchema = z
  .object({
    leadStatus: z.enum(["new", "manual_checked", "contacted", "discussion", "deal", "rejected"]).optional(),
    note: z.string().max(5000).optional(),
  })
  .refine((v) => v.leadStatus !== undefined || v.note !== undefined, "Нечего сохранять");

export function patchLead(id: number, input: unknown) {
  const data = leadPatchSchema.parse(input);
  const b = one<{ lead_status: LeadStatus; note: string }>("SELECT lead_status, note FROM businesses WHERE id = ?", id);
  if (!b) throw new HttpError(404, "Бизнес не найден");
  tx(() => {
    if (data.leadStatus && data.leadStatus !== b.lead_status) {
      run("UPDATE businesses SET lead_status = ? WHERE id = ?", data.leadStatus, id);
      run("INSERT INTO lead_events (business_id, type, from_value, to_value, created_at) VALUES (?, 'status', ?, ?, ?)", id, b.lead_status, data.leadStatus, now());
    }
    if (data.note !== undefined && data.note !== b.note) {
      run("UPDATE businesses SET note = ?, note_updated_at = ? WHERE id = ?", data.note, now(), id);
      run("INSERT INTO lead_events (business_id, type, from_value, to_value, created_at) VALUES (?, 'note', NULL, NULL, ?)", id, now());
    }
  });
  return getBusiness(id);
}

// Ручное решение — только подтверждение. Исключение выполняется через
// excludeManually и удаляет историю бизнеса.
export const decisionSchema = z.object({
  decision: z.literal("confirm"),
});

export function addDecision(id: number, input: unknown) {
  const data = decisionSchema.parse(input);
  return tx(() => {
    if (!one("SELECT 1 FROM businesses WHERE id = ?", id)) throw new HttpError(404, "Бизнес не найден");
    const latest = one<{ decision: string }>("SELECT decision FROM manual_decisions WHERE business_id = ? ORDER BY id DESC LIMIT 1", id);
    if (latest?.decision !== "confirm") run(
      "INSERT INTO manual_decisions (business_id, decision, reason, created_at) VALUES (?, ?, ?, ?)",
      id, data.decision, "Подтвержден вручную", now(),
    );
    return getBusiness(id);
  });
}

// ── Состояние ───────────────────────────────────────────────────────────────

export function systemStatus() {
  const w = one<{ worker_id: string; heartbeat_at: string; pid: number; browser_open: number; browser_note: string | null }>(
    "SELECT * FROM worker_state WHERE id = 1",
  );
  const workerOnline = !!w && Date.now() - Date.parse(w.heartbeat_at) < 8000;
  const b = detectBrowser();
  return {
    worker: { online: workerOnline, heartbeatAt: w?.heartbeat_at ?? null },
    browser: { available: b.available, label: b.label, open: workerOnline && !!w?.browser_open, note: w?.browser_note ?? null },
    webSearch: { engine: webSearchEngine(), label: webSearchLabel() },
    realReady: b.available,
    activeRun: activeRun(),
  };
}
