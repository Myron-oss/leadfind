import { z } from "zod";

// Лимит с запасом: одних ключевых слов по умолчанию 30, плюс «Минус-слова» из карточек.
export const TERMS_LIMIT = 1000;
const terms = z.array(z.string().trim().min(1).max(120, "Слово или фраза — не длиннее 120 символов"))
  .max(TERMS_LIMIT, `В списке не больше ${TERMS_LIMIT} строк`);
// Старые сохранённые формы могут присылать удалённые поля: они больше не участвуют в настройках.
function withoutRetiredPercentages(input: unknown): unknown {
  if(!input || typeof input!=='object' || Array.isArray(input)) return input;
  const value={...input} as Record<string,unknown>;
  delete value.sourceMinOrderPercent;
  delete value.sourceMaxAdPercent;
  return value;
}
export const tgSettingsSchema = z.preprocess(withoutRetiredPercentages, z.object({
  // Совместимость со старыми настройками: даже сохранённое false больше не отключает сбор.
  enabled: z.boolean().default(true).transform((): boolean => true),
  discoveryEnabled: z.boolean().default(false),
  services: terms.default(["разработка многостраничных сайтов и лендингов", "разработка Telegram-ботов", "разработка мини-приложений", "автоматизация и интеграции"]),
  languages: z.array(z.enum(["ru", "uk", "en"])).min(1).max(3).default(["ru", "uk", "en"]),
  regions: terms.default([]),
  keywords: terms.default(["сайт", "лендинг", "лендінг", "website", "landing", "интернет-магазин", "інтернет-магазин", "автоматизация", "автоматизація", "automation", "скрипт", "script", "бот", "bot", "mini app", "mini-app", "miniapp", "мини-апка", "мини-приложение", "мінізастосунок", "веб-приложение", "web app", "воронки", "воронок", "Chaterfy", "интеграция", "інтеграція", "CRM", "разработчик", "developer"]),
  exclusions: terms.default([]),
  freshnessHours: z.number().int().min(1).max(720).default(72),
  retentionDays: z.number().int().min(1).max(365).default(30),
  dailySearchLimit: z.number().int().min(1).max(100).default(20),
  targetSources: z.number().int().min(1).max(500).default(100),
  discoveryIntervalHours: z.number().int().min(1).max(168).default(24),
  autoSelectSources: z.boolean().default(true),
  sourceMinMembers: z.number().int().min(0).max(100_000_000).default(500),
  sourceHistoryDays: z.number().int().min(1).max(30).default(7),
  sourceObservationHours: z.number().int().min(1).max(168).default(24),
  sourceMaxObservationHours: z.number().int().min(1).max(720).default(72),
  sourceMinMessages: z.number().int().min(1).max(100_000).default(10),
  sourceMinOrders: z.number().int().min(1).max(10_000).default(3),
  sourceMaxIdleHours: z.number().int().min(1).max(720).default(72),
  sourceMaxOrderAgeHours: z.number().int().min(1).max(720).default(72),
  sourceEvaluationMinutes: z.number().int().min(1).max(1440).default(15),
  sourceObservationSlots: z.number().int().min(1).max(10).default(5),
}).strict()
  .refine(s => s.retentionDays * 24 >= s.freshnessHours, { message: "Хранение должно быть не короче окна актуальности", path: ["retentionDays"] })
  .refine(s => s.sourceMaxObservationHours >= s.sourceObservationHours, { message: "Максимальное наблюдение должно быть не короче испытательного срока", path: ["sourceMaxObservationHours"] }));
export type TgSettings = z.infer<typeof tgSettingsSchema>;
export const DEFAULT_TG_SETTINGS = tgSettingsSchema.parse({});
export const sourceStateSchema = z.enum(["candidate", "enabled", "paused", "excluded"]);
export const sourceReviewSchema = z.enum(["needs_review", "orders", "ads"]);
export const leadStatusSchema = z.enum(["new", "saved", "in_work", "hidden"]);
export type LeadStatus = z.infer<typeof leadStatusSchema>;
export type SourceState = z.infer<typeof sourceStateSchema>;
