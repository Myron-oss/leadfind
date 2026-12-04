import { z } from "zod";
import { one, run, now } from "./db";
import { DEFAULT_SETTINGS, type Settings } from "./types";

// Схема v2: только три критерия отбора (сайт — всегда, отзывы, рейтинг)
// плюс технические параметры. Неизвестные поля (старые social/premises/…)
// отбрасываются и больше не влияют на запуски.
export const settingsSchema = z.object({
  reputation: z.object({
    minRating: z.number().min(0).max(5),
    minReviews: z.number().int().min(0).max(100000),
  }),
  exclusions: z.object({
    alreadyProcessed: z.boolean(),
    duplicates: z.boolean(),
  }),
  limits: z.object({
    maxCandidatesPerRun: z.number().int().min(1).max(200),
    spendLimitUsd: z.number().min(0).max(10000).nullable().default(null),
    concurrency: z.number().int().min(1).max(8),
  }),
  browser: z.object({
    actionDelaySec: z.number().min(1).max(15),
    mapsLanguage: z.enum(["ru", "uk", "en"]),
  }),
  retention: z
    .object({ automaticCleanup: z.boolean().default(false), googleContentDays: z.number().int().min(1).max(3650).nullable().default(null),
      confirmedContentDays: z.number().int().min(1).max(3650).nullable().default(30) })
    .refine((s) => !s.automaticCleanup || s.googleContentDays != null, { message: "Для автоматической очистки укажите срок хранения" })
    .default({ automaticCleanup: false, googleContentDays: null, confirmedContentDays: 30 }),
});

function round1(n: number) {
  return Math.round(n * 10) / 10;
}

const OLD_DEFAULT_MIN_REVIEWS = 5;

/**
 * Привести сохраненные настройки к v2.
 * Из v1 переносятся только рейтинг и число отзывов, если их явно меняли:
 * старое значение по умолчанию (5 отзывов) заменяется новым (20).
 * Старые параметры соцсетей, помещения, сетей и закрытости отбрасываются.
 */
export function normalizeSettings(stored: unknown): Settings {
  const s = (stored ?? {}) as Partial<Record<string, Record<string, unknown>>> & { version?: number };
  const rep = (s.reputation ?? {}) as { minRating?: unknown; minReviews?: unknown };
  const isV1 = s.version !== 2;
  let minReviews = typeof rep.minReviews === "number" ? rep.minReviews : DEFAULT_SETTINGS.reputation.minReviews;
  if (isV1 && minReviews === OLD_DEFAULT_MIN_REVIEWS) minReviews = DEFAULT_SETTINGS.reputation.minReviews;
  const pick = <T extends object>(base: T, from: unknown): T => {
    const out = { ...base };
    if (from && typeof from === "object") {
      for (const k of Object.keys(base) as (keyof T)[]) {
        const v = (from as Record<string, unknown>)[k as string];
        if (v !== undefined && typeof v === typeof base[k]) out[k] = v as T[keyof T];
      }
    }
    return out;
  };
  const limits = pick(DEFAULT_SETTINGS.limits, s.limits);
  const spend = (s.limits as { spendLimitUsd?: unknown } | undefined)?.spendLimitUsd;
  limits.spendLimitUsd = typeof spend === "number" && !isV1 ? spend : null;
  const days = s.retention?.googleContentDays;
  const confirmedDays = s.retention?.confirmedContentDays;
  const retention = { automaticCleanup: s.retention?.automaticCleanup === true && typeof days === "number" && days > 0,
    googleContentDays: typeof days === "number" && Number.isFinite(days) && days > 0 ? Math.floor(days) : null,
    confirmedContentDays: confirmedDays === null ? null : typeof confirmedDays === "number" && Number.isFinite(confirmedDays) && confirmedDays >= 1 && confirmedDays <= 3650 ? Math.floor(confirmedDays) : 30 };
  return {
    version: 2,
    reputation: {
      minRating: typeof rep.minRating === "number" ? round1(rep.minRating) : DEFAULT_SETTINGS.reputation.minRating,
      minReviews,
    },
    exclusions: pick(DEFAULT_SETTINGS.exclusions, s.exclusions),
    limits: { ...limits, maxCandidatesPerRun: Math.min(200, limits.maxCandidatesPerRun) },
    browser: pick(DEFAULT_SETTINGS.browser, s.browser),
    retention,
  };
}

export function getSettings(): { settings: Settings; updatedAt: string | null } {
  const row = one<{ json: string; updated_at: string }>("SELECT json, updated_at FROM settings WHERE id = 1");
  if (!row) return { settings: DEFAULT_SETTINGS, updatedAt: null };
  try {
    return { settings: normalizeSettings(JSON.parse(row.json)), updatedAt: row.updated_at };
  } catch {
    return { settings: DEFAULT_SETTINGS, updatedAt: row.updated_at };
  }
}

export function saveSettings(input: unknown): Settings {
  // Рейтинг округляем до 0,1 до валидации: 3.9000000001 из ползунка не должен падать.
  const raw = input as Settings;
  if (raw?.reputation && typeof raw.reputation.minRating === "number") {
    raw.reputation.minRating = round1(raw.reputation.minRating);
  }
  const parsed = { version: 2 as const, ...settingsSchema.parse(raw) } as Settings;
  const ts = now();
  run(
    `INSERT INTO settings (id, json, updated_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
    JSON.stringify(parsed),
    ts,
  );
  return parsed;
}
