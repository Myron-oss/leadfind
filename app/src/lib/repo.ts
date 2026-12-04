import { all, one, run, now, tx, type SqlParam } from "./db";
import { normAddress, normName, normPhone } from "./classify";
import type { Candidate, Mode, Outcome, Reason, Settings, SocialProfile, WebsiteEvidence, WebsiteVerdict } from "./types";
import { businessCity, isBroadSearchArea, UNKNOWN_CITY } from "./location";
import { addressComponents } from "./page-analysis";
import { getSettings } from "./settings";
import { socialProfileUrl } from "./social-links";

// Дедупликация: сначала идентификатор источника; затем телефон/название при
// совпадающем адресе. Разные адреса — разные филиалы, они не объединяются.

export interface BizRow {
  id: number;
  mode: Mode;
  source: string;
  source_id: string;
  name: string | null;
  norm_name: string;
  norm_phone: string;
  norm_address: string;
  category: string;
  city: string;
  search_area: string | null;
  address: string | null;
  phone: string | null;
  maps_url: string | null;
  rating: number | null;
  reviews_count: number | null;
  business_status: Candidate["businessStatus"];
}

export function findKnownBusiness(mode: Mode, source: string, sourceId: string): BizRow | undefined {
  return one<BizRow>("SELECT * FROM businesses WHERE mode = ? AND source = ? AND source_id = ?", mode, source, sourceId)
    ?? one<BizRow>(`SELECT b.* FROM business_aliases a JOIN businesses b ON b.id = a.business_id
      WHERE a.mode = ? AND a.source = ? AND a.source_id = ?`, mode, source, sourceId);
}

export function rememberBusinessAlias(businessId: number, mode: Mode, source: string, sourceId: string) {
  run(`INSERT INTO business_aliases (mode, source, source_id, business_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (mode, source, source_id) DO UPDATE SET business_id = excluded.business_id`, mode, source, sourceId, businessId);
}

/** Те же правила повторов, но проверка возможна до открытия карточки в браузере. */
export function isConfirmedBusiness(businessId: number): boolean {
  return one<{ decision: string }>("SELECT decision FROM manual_decisions WHERE business_id = ? ORDER BY id DESC LIMIT 1", businessId)?.decision === "confirm";
}

export function isConfirmedSource(mode: Mode, source: string, sourceId: string): boolean {
  const known = findKnownBusiness(mode, source, sourceId);
  return !!known && isConfirmedBusiness(known.id);
}

const TRANSIENT_REASONS = new Set(["site_check_gap", "no_rating", "no_reviews", "error", "region_unverified"]);
/** Только временные пробелы можно повторить автоматически; ручную неоднозначность не отменяем. */
export function needsRetry(businessId: number): boolean {
  const latest = one<{ outcome: string; reasons: string }>("SELECT outcome,reasons FROM run_items WHERE business_id=? AND outcome <> 'skipped' ORDER BY id DESC LIMIT 1", businessId);
  if (!latest || latest.outcome === "error") return true;
  if (latest.outcome !== "manual") return false;
  try {
    const reasons = JSON.parse(latest.reasons) as Reason[];
    const manual = reasons.filter((r) => r.kind === "manual");
    return manual.length > 0 && manual.every((r) => TRANSIENT_REASONS.has(r.code));
  } catch { return true; }
}

export function previousSkipReason(businessId: number, runId: number, settings: Settings): Reason | null {
  if (isConfirmedBusiness(businessId)) {
    return { kind: "info", code: "confirmed", text: "Подтверждён вами ранее — повторная проверка не требуется" };
  }
  if (settings.exclusions.alreadyProcessed && one(`SELECT 1 FROM businesses b WHERE b.id = ? AND
    (b.lead_status <> 'new' OR EXISTS (SELECT 1 FROM manual_decisions d WHERE d.business_id = b.id))`, businessId)) {
    return { kind: "info", code: "already_processed", text: "Уже обработан вами ранее (статус или ручное решение)" };
  }
  if (needsRetry(businessId)) return null;
  if (settings.exclusions.duplicates && wasProcessedBefore(businessId, runId)) {
    return { kind: "info", code: "duplicate", text: "Найден повторно — уже проверялся в прошлом запуске" };
  }
  return null;
}

export function findExisting(mode: Mode, c: Candidate): BizRow | undefined {
  const bySource = findKnownBusiness(mode, c.source, c.sourceId);
  if (bySource) return bySource;
  const nn = normName(c.name);
  const np = normPhone(c.phone);
  const na = normAddress(c.address);
  const city = businessCity(c.address, c.city);
  if (na) {
    const sameAddr = all<BizRow>("SELECT * FROM businesses WHERE mode = ? AND norm_address = ?", mode, na);
    const hit = sameAddr.find((b) => sameCity(city, b.city) && ((nn && b.norm_name === nn) || (np && b.norm_phone === np)));
    if (hit) return hit;
    if (nn || np) {
      const byContacts = identityMatches<BizRow>("businesses", mode, nn, np);
      const samePoint = byContacts.find((b) => sameLocation(c.address, city, b.address || b.norm_address, b.city));
      if (samePoint) return samePoint;
    }
    return undefined; // адрес известен и не совпал — другой филиал
  }
  // Адреса нет: объединяем только при совпадении и телефона, и названия.
  if (np && nn) {
    return all<BizRow>("SELECT * FROM businesses WHERE mode = ? AND norm_phone = ? AND norm_name = ? AND norm_address = ''", mode, np, nn)
      .find((b) => sameCity(city, b.city));
  }
  return undefined;
}

/** Один контакт или имя достаточны только вместе с той же улицей, домом и помещением. */
function identityMatches<T>(table: "businesses" | "excluded_businesses", mode: Mode, name: string, phone: string): T[] {
  return all<T>(`SELECT * FROM ${table} WHERE mode=? AND norm_name=? AND norm_name<>''
    UNION SELECT * FROM ${table} WHERE mode=? AND norm_phone=? AND norm_phone<>''`, mode, name, mode, phone);
}

/** Порядок города и улицы не важен, но разные дома/города остаются разными точками. */
function sameLocation(a: string | null, aCity: string, b: string | null, bCity: string): boolean {
  if (!sameCity(aCity, bCity)) return false;
  // У одной сети могут быть две точки в одном здании. Номер помещения/этажа
  // нельзя потерять, сравнивая только улицу и дом.
  if (subpremises(a) !== subpremises(b)) return false;
  const left = addressComponents(a, aCity), right = addressComponents(b, bCity);
  return !!left && !!right && left.house === right.house && normAddress(left.street) === normAddress(right.street);
}

function subpremises(address: string | null): string {
  const markers: string[] = [];
  const pattern = /(?:^|[^\p{L}\p{N}])(?:(офіс|офис|оф|office|suite|unit|квартира|кв|павільйон|павильон|пав|приміщення|помещение)|(поверх|этаж|етаж|floor))\.?\s*[:№#]?\s*([\p{L}\p{N}/-]+)/giu;
  for (const match of (address ?? "").matchAll(pattern)) markers.push(`${match[2] ? "floor" : "unit"}:${match[3].toLocaleLowerCase()}`);
  return markers.sort().join("|");
}

function sameCity(a: string, b: string): boolean {
  return a !== UNKNOWN_CITY && b !== UNKNOWN_CITY && !isBroadSearchArea(a) && !isBroadSearchArea(b)
    && !!normAddress(a) && normAddress(a) === normAddress(b);
}

export function upsertBusiness(mode: Mode, c: Candidate, settings: Settings): { id: number; isNew: boolean } {
  const ts = now();
  const retentionDays = settings.retention.googleContentDays;
  const expires = settings.retention.automaticCleanup && mode === "real" && /^(google_places|google_maps_browser)$/.test(c.source) && typeof retentionDays === "number" && retentionDays > 0
    ? new Date(Date.now() + retentionDays * 86400_000).toISOString() : null;
  const existing = findExisting(mode, c);
  const parsedCity = businessCity(c.address, c.city);
  const city = parsedCity === UNKNOWN_CITY && existing?.city && !isBroadSearchArea(existing.city) ? existing.city : parsedCity;
  const searchArea = c.searchArea ?? c.city;
  const params: SqlParam[] = [
    c.name,
    c.address,
    c.phone,
    c.mapsUrl,
    c.rating,
    c.reviewsCount,
    c.businessStatus,
    normName(c.name),
    normPhone(c.phone),
    normAddress(c.address),
    c.name.toLocaleLowerCase(),
    ts,
    expires,
  ];
  if (existing) {
    run(
      `UPDATE businesses SET name = ?, address = ?, phone = ?, maps_url = ?, rating = ?, reviews_count = ?, business_status = ?,
        norm_name = ?, norm_phone = ?, norm_address = ?, search_name = ?, content_fetched_at = ?, content_expires_at = ?, content_purged = 0, details_compacted_at = NULL,
        city = ?, search_area = COALESCE(search_area, ?)
       WHERE id = ?`,
      ...params,
      city,
      searchArea,
      existing.id,
    );
    if (existing.source_id !== c.sourceId) rememberBusinessAlias(existing.id, mode, c.source, c.sourceId);
    return { id: existing.id, isNew: false };
  }
  const r = run(
    `INSERT INTO businesses (name, address, phone, maps_url, rating, reviews_count, business_status, norm_name, norm_phone, norm_address,search_name,
       content_fetched_at, content_expires_at, mode, source, source_id, category, city, first_seen_at, search_area)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ...params,
    mode,
    c.source,
    c.sourceId,
    c.category,
    city,
    ts,
    searchArea,
  );
  return { id: Number(r.lastInsertRowid), isNew: true };
}

export function wasProcessedBefore(businessId: number, runId: number): boolean {
  return !!one(
    "SELECT 1 FROM run_items WHERE business_id = ? AND run_id <> ? AND outcome NOT IN ('skipped','error') LIMIT 1",
    businessId,
    runId,
  );
}

/** Подсчет точек с тем же названием по разным адресам (для признака сети). */
export function chainCountInDb(mode: Mode, name: string): number {
  const nn = normName(name);
  if (!nn) return 0;
  const r = one<{ n: number }>("SELECT COUNT(DISTINCT norm_address) AS n FROM businesses WHERE mode = ? AND norm_name = ?", mode, nn);
  return r?.n ?? 0;
}

const COUNTER: Record<Outcome, string> = {
  selected: "selected",
  excluded: "excluded",
  manual: "manual",
  error: "errors",
  skipped: "skipped",
};

/** Вызывается в той же транзакции, что и запись результата. Полная сверка — в конце запуска. */
export function recordRunOutcome(runId: number, outcome: Outcome) {
  const column = COUNTER[outcome];
  run(`UPDATE runs SET ${column} = ${column} + 1, checked = checked + ?, heartbeat_at = ? WHERE id = ?`,
    outcome === "skipped" ? 0 : 1, now(), runId);
}

/** Счетчики запуска пересчитываются из текущих строк и неизменяемых снимков. */
export function recountRun(runId: number) {
  const rows = all<{ outcome: Outcome; n: number }>(`SELECT outcome,COUNT(*) n FROM (
    SELECT seq,outcome FROM run_items WHERE run_id=?
    UNION ALL SELECT h.seq,h.outcome FROM run_history h WHERE h.run_id=?
      AND NOT EXISTS(SELECT 1 FROM run_items ri WHERE ri.run_id=h.run_id AND ri.seq=h.seq)
    ) GROUP BY outcome`, runId, runId);
  const c: Record<string, number> = { selected: 0, excluded: 0, manual: 0, errors: 0, skipped: 0 };
  for (const r of rows) c[COUNTER[r.outcome]] = r.n;
  const checked = c.selected + c.excluded + c.manual + c.errors;
  run(
    "UPDATE runs SET selected = ?, excluded = ?, manual = ?, errors = ?, skipped = ?, checked = ?, heartbeat_at = ? WHERE id = ?",
    c.selected,
    c.excluded,
    c.manual,
    c.errors,
    c.skipped,
    checked,
    now(),
    runId,
  );
}

function compactUrl(value: string): string {
  const social = socialProfileUrl(value);
  if (social) return social;
  try { const url = new URL(value); url.hash = ""; return url.toString(); } catch { return value; }
}

/** Подтверждённые карточки остаются рабочими: удаляются только подробности автоматических проверок. */
function compactExpiredConfirmed(settings: Settings): number {
  const days = settings.retention.confirmedContentDays;
  if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) return 0;
  const cutoff = Date.now() - days * 86400_000;
  const cards = all<{ id: number; confirmed_at: string; content_fetched_at: string | null }>(`SELECT b.id,d.created_at confirmed_at,b.content_fetched_at
    FROM businesses b JOIN manual_decisions d ON d.id=(SELECT MAX(x.id) FROM manual_decisions x WHERE x.business_id=b.id)
    WHERE b.mode='real' AND d.decision='confirm' AND b.details_compacted_at IS NULL`);
  let count = 0;
  for (const card of cards) {
    const confirmedAt = Date.parse(card.confirmed_at), fetchedAt = Date.parse(card.content_fetched_at ?? "");
    if (!Number.isFinite(confirmedAt) || Math.max(confirmedAt, Number.isFinite(fetchedAt) ? fetchedAt : confirmedAt) >= cutoff) continue;
    const rows = all<{ id: number; website_evidence: string | null; social: string | null }>("SELECT id,website_evidence,social FROM run_items WHERE business_id=?", card.id);
    try {
      const compact = rows.map((row) => {
        const evidence = JSON.parse(row.website_evidence ?? "null") as { confirmed?: WebsiteEvidence[]; ambiguous?: WebsiteEvidence[]; references?: WebsiteEvidence[]; gaps?: string[]; socialLinks?: string[]; menus?: WebsiteEvidence[] } | null;
        const profiles = JSON.parse(row.social ?? "[]") as SocialProfile[];
        if (!Array.isArray(profiles)) throw new Error("Некорректные данные профиля");
        const links = (items: WebsiteEvidence[] | undefined) => (items ?? []).map(({ url, finalUrl, kind, source, ownership }) => ({
          url: compactUrl(url), ...(finalUrl ? { finalUrl: compactUrl(finalUrl) } : {}), kind, source, ownership, ownershipSignals: [],
        }));
        return { id: row.id, evidence: evidence ? JSON.stringify({ confirmed: links(evidence.confirmed), ambiguous: links(evidence.ambiguous),
          references: links(evidence.references), gaps: evidence.gaps ?? [], socialLinks: [...new Set((evidence.socialLinks ?? []).map(compactUrl))],
          ...(evidence.menus?.length ? { menus: links(evidence.menus) } : {}) }) : null,
        social: JSON.stringify(profiles.map(({ network, url, ownership, meaningfulPosts, lastPostAt, accessible, links }) => ({
          network, url: compactUrl(url), ownership, ownershipSignals: [], meaningfulPosts, lastPostAt, accessible,
          links: [...new Set((links ?? []).map(compactUrl))],
        }))) };
      });
      tx(() => {
        const stamp = now();
        const checks = JSON.stringify([{ key: "retention_compacted", label: "Архив подробных проверок", status: "info",
          detail: `Подробные автоматические проверки сокращены через ${days} дней после подтверждения. Итоги, контакты и ссылки сохранены`, at: stamp }]);
        for (const row of compact) run("UPDATE run_items SET website_evidence=?,social=?,premises=NULL,checks=? WHERE id=?", row.evidence,row.social,checks,row.id);
        run("UPDATE businesses SET details_compacted_at=? WHERE id=?", stamp, card.id);
      });
      count++;
    } catch { /* Повреждённый JSON сохраняем для восстановления, не удаляя его частично. */ }
  }
  return count;
}

/** Сокращение подтверждённых и отдельная добровольная очистка контента Google. */
export function purgeExpiredGoogleContent(settings: Settings = getSettings().settings): number {
  const compacted = compactExpiredConfirmed(settings);
  if (!settings.retention.automaticCleanup) return compacted;
  // Компактные ключи исключений и их названия постоянны: срок подробного
  // контента не может отменять запрет или уничтожать идентификацию бизнеса.
  const r = run(
    `UPDATE businesses SET name = NULL, address = NULL, phone = NULL, rating = NULL, reviews_count = NULL, maps_url = NULL,
       content_purged = 1
     WHERE mode = 'real' AND source IN ('google_places','google_maps_browser') AND content_purged = 0 AND content_expires_at IS NOT NULL AND content_expires_at < ?
       AND NOT EXISTS(SELECT 1 FROM manual_decisions d WHERE d.id=(SELECT MAX(x.id) FROM manual_decisions x WHERE x.business_id=businesses.id) AND d.decision='confirm')`,
    now(),
  );
  return compacted + Number(r.changes);
}

// ── Исключение: подробная карточка удаляется, история запуска сохраняется ───

/** Бизнес уже исключен — в новых поисках пропускается без проверок. */
export function isExcludedMark(mode: Mode, source: string, sourceId: string): boolean {
  return !!one("SELECT 1 FROM excluded_businesses WHERE mode = ? AND source = ? AND source_id = ?", mode, source, sourceId)
    || !!one("SELECT 1 FROM excluded_aliases WHERE mode = ? AND source = ? AND source_id = ?", mode, source, sourceId);
}

export interface ExcludedIdentity {
  id: number;
  mode: Mode;
  source: string;
  source_id: string;
  norm_name: string;
  norm_phone: string;
  norm_address: string;
  city: string;
  details: string;
}

/** Узнаём запрет по source/алиасу или контактам той же точки, а не по одному имени сети. */
export function findExcludedBusiness(mode: Mode, c: Pick<Candidate, "source" | "sourceId" | "name" | "phone" | "address"> & { city?: string }): ExcludedIdentity | undefined {
  const direct = one<ExcludedIdentity>("SELECT * FROM excluded_businesses WHERE mode=? AND source=? AND source_id=?", mode, c.source, c.sourceId)
    ?? one<ExcludedIdentity>(`SELECT e.* FROM excluded_aliases a JOIN excluded_businesses e ON e.id=a.excluded_id WHERE a.mode=? AND a.source=? AND a.source_id=?`, mode, c.source, c.sourceId);
  if (direct) return direct;
  const nn = normName(c.name), np = normPhone(c.phone), na = normAddress(c.address);
  const city = businessCity(c.address, c.city ?? UNKNOWN_CITY);
  if (na) {
    const exact = all<ExcludedIdentity>("SELECT * FROM excluded_businesses WHERE mode=? AND norm_address=?", mode, na)
      .find((e) => sameCity(city, e.city) && !!((nn && e.norm_name === nn) || (np && e.norm_phone === np)));
    if (exact) return exact;
    if (nn || np) {
      return identityMatches<ExcludedIdentity>("excluded_businesses", mode, nn, np)
        .find((e) => {
          let address: string | null = null;
          try { address = JSON.parse(e.details)?.address ?? null; } catch { /* identity columns remain usable */ }
          return sameLocation(c.address, city, address || e.norm_address, e.city);
        });
    }
    return undefined;
  }
  // Номер сети без адреса не гарантирует конкретный филиал: здесь нужны и имя, и телефон.
  if (nn && np) return all<ExcludedIdentity>("SELECT * FROM excluded_businesses WHERE mode=? AND norm_name=? AND norm_phone=? AND norm_address=''", mode, nn, np)
    .find((e) => sameCity(city, e.city));
  return undefined;
}

export function rememberExcludedAlias(excludedId: number, mode: Mode, source: string, sourceId: string) {
  run(`INSERT INTO excluded_aliases(mode,source,source_id,excluded_id) VALUES(?,?,?,?)
    ON CONFLICT(mode,source,source_id) DO UPDATE SET excluded_id=excluded.excluded_id`, mode, source, sourceId, excludedId);
}

function archiveBusinessHistory(businessId: number) {
  run(`INSERT OR IGNORE INTO run_history(run_id,seq,outcome,website_verdict,reasons,is_new_business,checked_at,name,category,city,rating,reviews_count,excluded_id)
    SELECT ri.run_id,ri.seq,ri.outcome,ri.website_verdict,ri.reasons,ri.is_new_business,ri.checked_at,b.name,b.category,b.city,b.rating,b.reviews_count,
      CASE WHEN ri.outcome='excluded' THEN e.id ELSE NULL END
    FROM run_items ri JOIN businesses b ON b.id=ri.business_id LEFT JOIN excluded_businesses e ON e.mode=b.mode AND e.source=b.source AND e.source_id=b.source_id WHERE b.id=?`, businessId);
}

export interface CompactLinks {
  websites?: string[];
  socials?: string[];
}

/**
 * Исключить бизнес: удалить проверки, статус лида, заметку, ручные решения и
 * журнал, оставив короткую отметку (идентификатор источника, название, категория,
 * город, дата, причины). runId/seq — если исключен автоматически в запуске (для списка
 * результатов этого запуска).
 */
export function excludeBusiness(businessId: number, opts: { runId?: number | null; seq?: number | null; reasons?: Reason[]; links?: CompactLinks; isNewBusiness?: boolean; websiteVerdict?: WebsiteVerdict | null } = {}): boolean {
  return tx(() => {
    const b = one<{ mode: Mode; source: string; source_id: string; name: string | null; category: string; city: string; content_expires_at: string | null;
      phone: string | null; address: string | null; maps_url: string | null; search_area: string | null; norm_name: string; norm_phone: string; norm_address: string; search_name: string; rating: number | null; reviews_count: number | null }>(
      "SELECT mode, source, source_id, name, category, city, content_expires_at, phone, address, maps_url, search_area,norm_name,norm_phone,norm_address,search_name,rating,reviews_count FROM businesses WHERE id = ?",
      businessId,
    );
    if (!b) return false;
    const latest = one<{ website_evidence: string | null; social: string | null }>(
      "SELECT website_evidence, social FROM run_items WHERE business_id = ? AND outcome <> 'skipped' ORDER BY id DESC LIMIT 1", businessId,
    );
    const evidence = JSON.parse(latest?.website_evidence ?? "{}") as {
      confirmed?: { url: string; finalUrl?: string }[]; ambiguous?: { url: string; finalUrl?: string }[]; socialLinks?: string[];
    };
    const profiles = JSON.parse(latest?.social ?? "[]") as { url: string }[];
    const details = {
      address: b.address, phone: b.phone, mapsUrl: b.maps_url,
      websites: [...new Set([...(opts.links?.websites ?? []), ...(evidence?.confirmed ?? []).map((e) => e.finalUrl ?? e.url),
        ...(evidence?.ambiguous ?? []).map((e) => e.finalUrl ?? e.url), ...(opts.reasons ?? []).flatMap((r) => r.evidenceUrl ? [r.evidenceUrl] : [])])],
      socials: [...new Set([...(opts.links?.socials ?? []), ...(evidence?.socialLinks ?? []), ...profiles.map((p) => p.url)])],
    };
    run(
      `INSERT INTO excluded_businesses (mode, source, source_id, name, category, city, run_id, seq, excluded_at, name_expires_at, reasons, details, search_area,norm_name,norm_phone,norm_address,search_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?,?,?,?)
       ON CONFLICT (mode, source, source_id) DO UPDATE SET name = excluded.name, category = excluded.category, city = excluded.city,
         run_id = excluded.run_id, seq = excluded.seq, excluded_at = excluded.excluded_at, name_expires_at = excluded.name_expires_at,
         reasons = excluded.reasons, details = excluded.details, search_area = excluded.search_area,
         norm_name=excluded.norm_name,norm_phone=excluded.norm_phone,norm_address=excluded.norm_address,search_name=excluded.search_name`,
      b.mode,
      b.source,
      b.source_id,
      b.name,
      b.category,
      b.city,
      opts.runId ?? null,
      opts.seq ?? null,
      now(),
      null,
      JSON.stringify((opts.reasons ?? []).filter((r) => r.kind === "exclude")),
      JSON.stringify(details),
      b.search_area,
      normName(b.name) || b.norm_name || "", normPhone(b.phone) || b.norm_phone || "", normAddress(b.address) || b.norm_address || "",
      b.name?.toLocaleLowerCase() ?? b.search_name ?? "",
    );
    run(`INSERT INTO excluded_aliases (mode, source, source_id, excluded_id)
      SELECT a.mode, a.source, a.source_id, e.id FROM business_aliases a
      JOIN excluded_businesses e ON e.mode = ? AND e.source = ? AND e.source_id = ? WHERE a.business_id = ?
      ON CONFLICT (mode, source, source_id) DO UPDATE SET excluded_id = excluded.excluded_id`, b.mode, b.source, b.source_id, businessId);
    archiveBusinessHistory(businessId);
    if (opts.runId != null && opts.seq != null) {
      const mark = one<{ id: number }>("SELECT id FROM excluded_businesses WHERE mode=? AND source=? AND source_id=?", b.mode, b.source, b.source_id)!;
      run(`INSERT OR IGNORE INTO run_history(run_id,seq,outcome,website_verdict,reasons,is_new_business,checked_at,name,category,city,rating,reviews_count,excluded_id)
        VALUES(?,?,'excluded',?,?,?,?,?,?,?,?,?,?)`, opts.runId, opts.seq, opts.websiteVerdict ?? null,
        JSON.stringify((opts.reasons ?? []).filter((r) => r.kind === "exclude")), opts.isNewBusiness ? 1 : 0, now(), b.name,b.category,b.city,b.rating,b.reviews_count,mark.id);
    }
    run("DELETE FROM run_items WHERE business_id = ?", businessId);
    run("DELETE FROM manual_decisions WHERE business_id = ?", businessId);
    run("DELETE FROM lead_events WHERE business_id = ?", businessId);
    run("DELETE FROM businesses WHERE id = ?", businessId);
    return true;
  });
}

/** Убрать из списка после просмотра, сохранив отметку для защиты от повторного отбора. */
export function dismissExcluded(id: number): boolean {
  return Number(run("UPDATE excluded_businesses SET dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ? AND archived_at IS NULL", now(), id).changes) > 0;
}

/** Вернуть в поиск: отметка удаляется, при следующем поиске бизнес найдется как новый. */
export function restoreExcluded(id: number): boolean {
  return Number(run("DELETE FROM excluded_businesses WHERE id = ? AND archived_at IS NULL", id).changes) > 0;
}

/**
 * Сжать ранее исключенные бизнесы, у которых еще хранится полная история
 * (данные до появления отметок). Итог берется как в аналитике: последнее ручное
 * решение, иначе последний автоматический результат.
 */
export function compactExcluded(): number {
  const rows = all<{ id: number; decision: string | null; outcome: string | null; run_id: number | null; seq: number | null; reasons: string | null }>(
    `SELECT b.id,
            (SELECT d.decision FROM manual_decisions d WHERE d.business_id = b.id ORDER BY d.id DESC LIMIT 1) AS decision,
            li.outcome, li.run_id, li.seq, li.reasons
     FROM businesses b
     LEFT JOIN run_items li ON li.id = (SELECT MAX(x.id) FROM run_items x WHERE x.business_id = b.id AND x.outcome <> 'skipped')`,
  );
  let n = 0;
  for (const r of rows) {
    if (r.decision === "exclude") {
      if (excludeBusiness(r.id, { reasons: [{ kind: "exclude", code: "manual_exclusion", text: "Исключён вручную" }] })) n++;
    } else if (r.decision == null && r.outcome === "excluded") {
      if (excludeBusiness(r.id, { runId: r.run_id, seq: r.seq, reasons: JSON.parse(r.reasons ?? "[]") })) n++;
    }
  }
  return n;
}
