"use client";

import type {
  CheckRecord,
  EffectiveOutcome,
  LeadStatus,
  Mode,
  Outcome,
  PremisesAssessment,
  Reason,
  Settings,
  SocialProfile,
  WebsiteEvidence,
  WebsiteVerdict,
} from "./types";

// Клиентские запросы к API. Ключи и секреты сюда не попадают — только данные.

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public action?: string,
    public field?: string,
  ) {
    super(message);
  }
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  try {
    res = await fetch(url, { cache: "no-store", ...init, headers });
  } catch (e) {
    if (init?.signal?.aborted || (e instanceof Error && e.name === "AbortError")) throw e;
    throw new ApiError("Нет соединения с сервером LEADFIND", 0, "Проверьте, что приложение запущено (npm run dev), и обновите страницу");
  }
  let data;
  try { data = await res.json(); } catch {
    if (res.ok) throw new ApiError("Сервер вернул некорректный ответ", res.status, "Обновите страницу и проверьте журнал сервера");
    data = {};
  }
  if (!res.ok) {
    const error = data && typeof data === "object" ? data : {};
    throw new ApiError(error.error ?? `Ошибка ${res.status}`, res.status, error.action, typeof error.field === "string" ? error.field : undefined);
  }
  return data as T;
}

export interface RunView {
  id: number;
  mode: Mode;
  status: string;
  city: string;
  categories: string[];
  limit: number;
  settings: Settings;
  stage: number;
  currentItem: string | null;
  counters: { found: number; checked: number; selected: number; excluded: number; manual: number; errors: number; skipped: number };
  duplicatesInSearch: number;
  excludedBefore: number;
  costEstimateUsd: number;
  costNote: string | null;
  message: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  waitingSince: string | null;
  actionKind: string | null;
  coverage?: { requestedCategories: string[]; searchedCategories: string[]; unsearchedCategories: string[]; requestedAreas: string[]; searchedAreas: string[]; limited: boolean } | null;
}

export interface RunItemView {
  id: number;
  seq: number;
  outcome: Outcome;
  websiteVerdict: WebsiteVerdict | null;
  reasons: Reason[];
  isNewBusiness: boolean;
  checkedAt: string;
  businessId: number | null; // null — бизнес исключен, осталась только отметка
  excludedId: number | null;
  name: string;
  category: string;
  city: string;
  rating: number | null;
  reviewsCount: number | null;
  /** Поля карточки из той же сохранённой проверки; у свернутых исключений пустые. */
  mapsUrl: string | null;
  social: { network: string; url: string }[];
  menu: { url: string; kind: "menu" | "pdf_menu"; source: string; ownership: "confirmed" | "unconfirmed" | "owner_provided" } | null;
  checkedSources: string[];
}

export interface ExcludedRow {
  id: number;
  name: string;
  category: string;
  city: string;
  excludedAt: string;
  reasons: Reason[];
}

export interface SourceStatus {
  group: string;
  id: string;
  name: string;
  ok: boolean;
  label: string;
  reason?: string;
  cost: string;
}

export interface SystemStatus {
  worker: { online: boolean; heartbeatAt: string | null };
  browser: { available: boolean; label: string; open: boolean; note: string | null };
  webSearch?: { engine: "google" | "duckduckgo"; label: string };
  realReady: boolean;
  activeRun: RunView | null;
}

export interface BusinessRow {
  id: number;
  name: string;
  category: string;
  city: string;
  rating: number | null;
  reviewsCount: number | null;
  social: { network: string; url: string }[];
  websiteVerdict: WebsiteVerdict | null;
  autoOutcome: Outcome;
  effective: EffectiveOutcome;
  decision: "confirm" | "exclude" | null;
  leadStatus: LeadStatus;
  checkedAt: string;
  source: string;
}

export interface StatsView {
  uniqueChecked: number;
  selected: number;
  confirmed: number;
  excluded: number;
  excludedPending: number;
  manual: number;
  meta: { cities: string[]; categories: string[] };
}

export interface BusinessItem {
  id: number;
  runId: number;
  outcome: Outcome;
  websiteVerdict: WebsiteVerdict | null;
  websiteEvidence: { confirmed: WebsiteEvidence[]; ambiguous: WebsiteEvidence[]; gaps: string[]; references?: WebsiteEvidence[]; socialLinks?: string[]; menus?: WebsiteEvidence[] } | null;
  social: SocialProfile[];
  premises: PremisesAssessment | null;
  reasons: Reason[];
  checks: CheckRecord[];
  checkedAt: string;
  isNewBusiness: boolean;
  settingsSnapshot: Settings;
}

export interface BusinessDetail {
  id: number;
  mode: Mode;
  source: string;
  sourceId: string;
  name: string | null;
  category: string;
  city: string;
  address: string | null;
  phone: string | null;
  mapsUrl: string | null;
  rating: number | null;
  reviewsCount: number | null;
  businessStatus: string | null;
  leadStatus: LeadStatus;
  note: string;
  noteUpdatedAt: string | null;
  firstSeenAt: string;
  lastCheckedAt: string | null;
  contentExpiresAt: string | null;
  contentPurged: boolean;
  items: BusinessItem[];
  latestItem?: BusinessItem | null;
  nextItemsCursor?: number | null;
  decisions: { id: number; decision: "confirm"; reason: string; createdAt: string }[];
  events: { id: number; type: string; fromValue: string | null; toValue: string | null; createdAt: string }[];
}

export interface DashboardView {
  timeZone: string;
  stats: { uniqueChecked: number; selected: number; confirmed: number; manual: number; excluded: number };
  leads: { days: { date: string; count: number }[]; total: number };
  events: { id: string; kind: "run" | "status" | "note" | "confirm"; at: string; title: string; detail: string; href: string }[];
  integrations: { ai: { connected: false }; telegram: { connected: false } };
}

export type ClientStatus = "contacted" | "discussion" | "deal" | "rejected";

export interface ClientRow {
  id: number;
  name: string;
  category: string;
  city: string;
  rating: number | null;
  reviewsCount: number | null;
  leadStatus: ClientStatus;
  note: string;
  activityAt: string;
  telegramUrl: string | null;
  lastEvent: { type: string; fromValue: string | null; toValue: string | null; createdAt: string } | null;
}

export interface ClientsView {
  items: ClientRow[];
  nextCursor: string | null;
  counts: Record<ClientStatus, number>;
  total: number;
}

export interface ProfileView {
  displayName: string;
}

// ── Форматирование ──

export function fmtDate(iso: string | null | undefined, withTime = true) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: withTime ? undefined : "2-digit",
    hour: withTime ? "2-digit" : undefined,
    minute: withTime ? "2-digit" : undefined,
  });
}

export function fmtNum(n: number | null | undefined, digits = 0) {
  if (n == null) return "—";
  return n.toLocaleString("ru-RU", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function storageGet<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function storageSet(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* хранилище недоступно — не критично */
  }
}
