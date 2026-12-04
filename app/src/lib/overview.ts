import { z } from "zod";
import { all, one, run, type SqlParam } from "./db";
import { EFFECTIVE_CTE, HttpError, nameFilter, stats } from "./queries";
import { cardFields } from "./card-fields";
import type { LeadStatus } from "./types";
import { LEAD_STATUS_LABEL, RUN_STATUS_LABEL } from "./types";

// Read-only сводки для Главной и вкладки «Клиенты». Только реальные данные
// SQLite с теми же ограничениями режима, архива и географии, что и в аналитике.
// AI и Telegram-аккаунт в этом этапе не подключены — их статусы не имитируются.

export const DEFAULT_TIME_ZONE = "Europe/Kiev";

export function safeTimeZone(raw: string | null | undefined): string {
  const tz = raw?.trim();
  if (!tz || tz.length > 64) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/** Календарная дата (YYYY-MM-DD) момента времени в часовом поясе пользователя. */
export function localDateKey(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Последние `count` календарных дней, заканчивая сегодняшним, в часовом поясе пользователя. */
export function lastCalendarDays(nowAt: Date, timeZone: string, count = 7): string[] {
  const [y, m, d] = localDateKey(nowAt, timeZone).split("-").map(Number);
  const days: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const day = new Date(Date.UTC(y, m - 1, d - i));
    days.push(day.toISOString().slice(0, 10));
  }
  return days;
}

export interface DashboardEvent {
  id: string;
  kind: "run" | "status" | "note" | "confirm";
  at: string;
  title: string;
  detail: string;
  href: string;
}

const RUN_EVENT_TITLE: Record<string, string> = {
  queued: "Поиск в очереди",
  running: "Идёт поиск",
  stopping: "Поиск останавливается",
  waiting_user: "Нужно действие в Chrome",
  stopped: "Поиск остановлен",
  completed: "Поиск завершён",
  failed: "Сбой поиска",
  interrupted: "Поиск прерван",
};

function plural(n: number, one: string, few: string, many: string) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

export function dashboard(options: { timeZone?: string | null; nowAt?: Date } = {}) {
  const timeZone = safeTimeZone(options.timeZone);
  const nowAt = options.nowAt ?? new Date();
  const summary = stats({ mode: "real", periodDays: null, city: null, category: null, q: null });

  // Динамика лидов: дата первой потенциальной проверки каждого текущего лида.
  const days = lastCalendarDays(nowAt, timeZone, 7);
  const since = new Date(nowAt.getTime() - 9 * 86400_000).toISOString();
  const leadRows = all<{ lead_at: string | null }>(
    `${EFFECTIVE_CTE}
     SELECT (SELECT MIN(x.checked_at) FROM run_items x WHERE x.business_id = eff.id AND x.outcome IN ('selected','manual','error')) AS lead_at
     FROM eff WHERE mode = 'real' AND effective IN ('selected','confirmed','manual')`,
  );
  const counts = new Map(days.map((d) => [d, 0]));
  for (const row of leadRows) {
    if (!row.lead_at || row.lead_at < since) continue;
    const key = localDateKey(new Date(row.lead_at), timeZone);
    if (counts.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const series = days.map((date) => ({ date, count: counts.get(date) ?? 0 }));

  // Последние события: запуски, ручные подтверждения, статусы и заметки.
  const events: DashboardEvent[] = [];
  const runs = all<{ id: number; status: string; city: string; categories: string; selected: number; manual: number; created_at: string; finished_at: string | null; started_at: string | null }>(
    "SELECT id, status, city, categories, selected, manual, created_at, started_at, finished_at FROM runs WHERE mode = 'real' AND archived_at IS NULL ORDER BY id DESC LIMIT 8",
  );
  for (const r of runs) {
    let categories: string[] = [];
    try { categories = JSON.parse(r.categories); } catch { /* старый формат не ломает сводку */ }
    const leads = r.selected + r.manual;
    const parts = [r.city, categories.slice(0, 2).join(", ") + (categories.length > 2 ? ` +${categories.length - 2}` : "")];
    if (r.status !== "queued") parts.push(`${leads} ${plural(leads, "потенциальный клиент", "потенциальных клиента", "потенциальных клиентов")}`);
    events.push({
      id: `run-${r.id}`,
      kind: "run",
      at: r.finished_at ?? r.started_at ?? r.created_at,
      title: RUN_EVENT_TITLE[r.status] ?? RUN_STATUS_LABEL[r.status as keyof typeof RUN_STATUS_LABEL] ?? r.status,
      detail: parts.filter(Boolean).join(" · "),
      href: `/parser?run=${r.id}`,
    });
  }
  const leadEvents = all<{ id: number; business_id: number; type: string; from_value: string | null; to_value: string | null; created_at: string; name: string | null }>(
    `SELECT e.id, e.business_id, e.type, e.from_value, e.to_value, e.created_at, b.name
     FROM lead_events e JOIN businesses b ON b.id = e.business_id
     WHERE b.mode = 'real' AND leadfind_location_allowed(b.city, b.address) = 1
     ORDER BY e.id DESC LIMIT 8`,
  );
  for (const e of leadEvents) {
    const name = e.name ?? "Бизнес";
    const label = (v: string | null) => LEAD_STATUS_LABEL[v as LeadStatus] ?? v ?? "—";
    events.push({
      id: `event-${e.id}`,
      kind: e.type === "status" ? "status" : "note",
      at: e.created_at,
      title: name,
      detail: e.type === "status" ? `Статус: ${label(e.from_value)} → ${label(e.to_value)}` : "Заметка изменена",
      href: `/parser?business=${e.business_id}`,
    });
  }
  const decisions = all<{ id: number; business_id: number; created_at: string; name: string | null }>(
    `SELECT d.id, d.business_id, d.created_at, b.name FROM manual_decisions d JOIN businesses b ON b.id = d.business_id
     WHERE d.decision = 'confirm' AND b.mode = 'real' AND leadfind_location_allowed(b.city, b.address) = 1
     ORDER BY d.id DESC LIMIT 8`,
  );
  for (const d of decisions) {
    events.push({ id: `confirm-${d.id}`, kind: "confirm", at: d.created_at, title: d.name ?? "Бизнес", detail: "Подтверждён вручную", href: `/parser?business=${d.business_id}` });
  }
  events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  return {
    timeZone,
    stats: {
      uniqueChecked: summary.uniqueChecked,
      selected: summary.selected,
      confirmed: summary.confirmed,
      manual: summary.manual,
      excluded: summary.excluded,
    },
    leads: { days: series, total: series.reduce((n, d) => n + d.count, 0) },
    events: events.slice(0, 6),
    integrations: { ai: { connected: false as const }, telegram: { connected: false as const } },
  };
}

// ── Клиенты ─────────────────────────────────────────────────────────────────

/**
 * Клиент — бизнес, с которым уже начата работа (статус лида выставлен вручную).
 * Ручное подтверждение лида само по себе клиентом не делает.
 */
export const CLIENT_STATUSES = ["contacted", "discussion", "deal", "rejected"] as const satisfies readonly LeadStatus[];
export type ClientStatus = (typeof CLIENT_STATUSES)[number];

const clientQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(CLIENT_STATUSES).optional(),
  cursor: z.string().max(512).regex(/^[A-Za-z0-9_-]+$/).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export function listClients(input: { q?: string | null; status?: string | null; cursor?: string | null; limit?: number }) {
  const parsed = clientQuerySchema.safeParse({
    q: input.q || undefined,
    status: input.status || undefined,
    cursor: input.cursor || undefined,
    limit: input.limit ?? 50,
  });
  if (!parsed.success) throw new HttpError(400, "Некорректные параметры списка клиентов");
  const { q, status, cursor, limit } = parsed.data;
  let after: { at: string; id: number } | null = null;
  if (cursor) {
    try {
      const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (typeof value.at !== "string" || value.at.length > 64 || !Number.isSafeInteger(value.id) || value.id <= 0) throw new Error();
      after = value;
    } catch {
      throw new HttpError(400, "Некорректный курсор страницы");
    }
  }
  const parts = ["mode = 'real'", `lead_status IN (${CLIENT_STATUSES.map(() => "?").join(",")})`, "leadfind_location_allowed(city, address) = 1"];
  const params: SqlParam[] = [...CLIENT_STATUSES];
  if (status) { parts.push("lead_status = ?"); params.push(status); }
  if (q) { const name = nameFilter(q); parts.push(name.sql); params.push(...name.params); }
  const rows = all<Record<string, unknown>>(
    `WITH c AS (
       SELECT b.*, COALESCE((SELECT MAX(e.created_at) FROM lead_events e WHERE e.business_id = b.id), b.first_seen_at) AS activity_at
       FROM businesses b WHERE ${parts.join(" AND ")}
     )
     SELECT c.id, c.name, c.category, c.city, c.address, c.rating, c.reviews_count, c.lead_status, c.note, c.maps_url, c.activity_at,
            li.social, li.website_evidence, li.reasons,
            le.type AS event_type, le.from_value AS event_from, le.to_value AS event_to, le.created_at AS event_at
     FROM c
     LEFT JOIN run_items li ON li.id = (SELECT x.id FROM run_items x WHERE x.business_id = c.id AND x.outcome <> 'skipped' ORDER BY x.id DESC LIMIT 1)
     LEFT JOIN lead_events le ON le.id = (SELECT y.id FROM lead_events y WHERE y.business_id = c.id ORDER BY y.id DESC LIMIT 1)
     ${after ? "WHERE (c.activity_at, c.id) < (?, ?)" : ""}
     ORDER BY c.activity_at DESC, c.id DESC LIMIT ?`,
    ...params, ...(after ? [after.at, after.id] : []), limit + 1,
  );
  const items = rows.slice(0, limit).map((r) => {
    const card = cardFields({ mapsUrl: r.maps_url, social: r.social, websiteEvidence: r.website_evidence, reasons: r.reasons });
    const telegram = card.social.find((s) => s.network === "Telegram") ?? null;
    return {
      id: Number(r.id),
      name: (r.name as string | null) ?? "Данные Google удалены по сроку хранения",
      category: String(r.category),
      city: String(r.city),
      rating: r.rating as number | null,
      reviewsCount: r.reviews_count as number | null,
      leadStatus: r.lead_status as ClientStatus,
      note: String(r.note ?? ""),
      activityAt: String(r.activity_at),
      telegramUrl: telegram?.url ?? null,
      lastEvent: r.event_type ? { type: String(r.event_type), fromValue: r.event_from as string | null, toValue: r.event_to as string | null, createdAt: String(r.event_at) } : null,
    };
  });
  const last = rows.length > limit ? rows[limit - 1] : null;
  const nextCursor = last ? Buffer.from(JSON.stringify({ at: last.activity_at, id: last.id })).toString("base64url") : null;
  const countRows = all<{ lead_status: ClientStatus; n: number }>(
    `SELECT lead_status, COUNT(*) AS n FROM businesses
     WHERE mode = 'real' AND lead_status IN (${CLIENT_STATUSES.map(() => "?").join(",")}) AND leadfind_location_allowed(city, address) = 1
     GROUP BY lead_status`,
    ...CLIENT_STATUSES,
  );
  const counts = Object.fromEntries(CLIENT_STATUSES.map((s) => [s, 0])) as Record<ClientStatus, number>;
  for (const c of countRows) counts[c.lead_status] = c.n;
  const total = CLIENT_STATUSES.reduce((n, s) => n + counts[s], 0);
  return { items, nextCursor, counts, total, integrations: { telegram: { connected: false as const }, ai: { connected: false as const } } };
}

// ── Профиль владельца (локально, отдельно от схемы настроек парсера) ────────

export const profileSchema = z.object({
  displayName: z.string().trim().max(40, "Имя — не длиннее 40 символов"),
}).strict();

export type Profile = z.infer<typeof profileSchema>;

export function getProfile(): Profile {
  const row = one<{ value: string }>("SELECT value FROM app_meta WHERE key = 'profile'");
  if (!row) return { displayName: "" };
  try {
    const parsed = profileSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : { displayName: "" };
  } catch {
    return { displayName: "" };
  }
}

export function saveProfile(input: unknown): Profile {
  const data = profileSchema.parse(input);
  run("INSERT INTO app_meta(key, value) VALUES('profile', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(data));
  return data;
}
