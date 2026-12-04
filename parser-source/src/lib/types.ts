// Общие типы LEADFIND. Используются и сервером Next.js, и worker-процессом.

export type Mode = "real" | "demo";

export type RunStatus =
  | "queued"
  | "running"
  | "stopping"
  | "waiting_user" // требуется действие пользователя в окне браузера (CAPTCHA, вход, согласие)
  | "stopped"
  | "completed"
  | "failed"
  | "interrupted";

/** Итог проверки одного бизнеса в рамках запуска. */
export type Outcome = "selected" | "excluded" | "manual" | "error" | "skipped";

/** Текущая группа в аналитике с учётом ручного подтверждения. */
export type BusinessGroup = "selected" | "confirmed" | "manual" | "excluded";
export type EffectiveOutcome = Outcome | "confirmed";

/** Итог проверки сайта. */
export type WebsiteVerdict = "found" | "not_found" | "insufficient";

export type LeadStatus =
  | "new"
  | "manual_checked"
  | "contacted"
  | "discussion"
  | "deal"
  | "rejected";

export type CheckStatus = "passed" | "failed" | "warning" | "error" | "skipped" | "info";

/** Одна выполненная проверка — то, что видит пользователь в карточке. */
export interface CheckRecord {
  key: string;
  label: string;
  status: CheckStatus;
  detail: string;
  evidenceUrl?: string;
  at: string; // ISO
}

export type ReasonKind = "select" | "exclude" | "manual" | "info";

export interface Reason {
  kind: ReasonKind;
  code: string;
  text: string;
  evidenceUrl?: string;
}

/** Что представляет собой ссылка/страница. */
export type LinkKind =
  | "website" // собственный сайт / лендинг
  | "constructor" // сайт на конструкторе / бесплатном поддомене
  | "link_in_bio" // Taplink, Linktree и аналоги
  | "marketplace_store" // страница магазина на маркетплейсе
  | "chain_branch" // страница филиала на сайте сети
  | "online_store" // интернет-магазин
  | "social" // профиль соцсети / мессенджера
  | "directory" // карточка справочника
  | "maps" // Google Maps / карты
  | "menu" // электронное / QR-меню
  | "pdf_menu"
  | "media" // статья, СМИ, упоминание
  | "unknown";

export const SITE_KINDS: LinkKind[] = [
  "website",
  "constructor",
  "link_in_bio",
  "marketplace_store",
  "chain_branch",
  "online_store",
];

export interface WebsiteEvidence {
  url: string;
  finalUrl?: string;
  kind: LinkKind;
  title?: string;
  source: string; // откуда найдено: google_maps_link, social_link, web_search …
  ownership: "confirmed" | "unconfirmed" | "owner_provided";
  ownershipSignals: string[];
  note?: string;
}

export interface SocialProfile {
  network: string;
  url: string;
  ownership: "confirmed" | "unconfirmed";
  ownershipSignals: string[];
  /** null — источник не дает проверить публикации. */
  meaningfulPosts: number | null;
  lastPostAt: string | null;
  accessible: boolean;
  links: string[];
  /** Другие профили, указанные в шапке этой соцсети (отдельно от сайтов). */
  socialLinks?: string[];
  /** Только фактически прочитанное содержимое; старые записи могут не иметь этих полей. */
  bio?: string;
  recentPosts?: SocialPost[];
  contentNote?: string;
  note?: string;
}

export interface SocialPost {
  url: string;
  caption: string;
  publishedAt: string | null;
}

export type PremisesResult = "positive" | "negative" | "insufficient" | "not_checked";

export interface PremisesAssessment {
  result: PremisesResult;
  signals: string[];
  source: string;
  note?: string;
}

/**
 * Настройки v2. Действующих критериев отбора три:
 * 1) сайт не найден после проверки (обязательно, не настраивается);
 * 2) минимальное число отзывов; 3) минимальный рейтинг.
 * Соцсети, помещение, сети/франшизы и закрытость на отбор не влияют.
 */
export interface Settings {
  version: 2;
  reputation: {
    minRating: number;
    minReviews: number;
  };
  /** Техническая обработка повторов (не критерий отбора). */
  exclusions: {
    alreadyProcessed: boolean;
    duplicates: boolean;
  };
  limits: {
    maxCandidatesPerRun: number;
    /** Только для старых платных API (не используются в локальном режиме). */
    spendLimitUsd: number | null;
    concurrency: number;
  };
  browser: {
    /** Пауза между действиями в браузере, секунды. */
    actionDelaySec: number;
    /** Язык интерфейса Google Maps (влияет на подписи, числа разбираются в любом формате). */
    mapsLanguage: "ru" | "uk" | "en";
  };
  retention: {
    automaticCleanup: boolean;
    googleContentDays: number | null;
    confirmedContentDays: number | null;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  version: 2,
  reputation: { minRating: 3.9, minReviews: 20 },
  exclusions: { alreadyProcessed: true, duplicates: true },
  limits: { maxCandidatesPerRun: 40, spendLimitUsd: null, concurrency: 3 },
  browser: { actionDelaySec: 2, mapsLanguage: "ru" },
  retention: { automaticCleanup: false, googleContentDays: null, confirmedContentDays: 30 },
};

/** Кандидат, полученный из источника поиска бизнесов. */
export interface Candidate {
  source: string; // google_maps_browser
  sourceId: string;
  name: string;
  category: string;
  city: string;
  /** Исходный регион запроса; city — населённый пункт из карточки. */
  searchArea?: string;
  address: string | null;
  phone: string | null;
  mapsUrl: string | null;
  rating: number | null;
  reviewsCount: number | null;
  businessStatus: "OPERATIONAL" | "CLOSED_TEMPORARILY" | "CLOSED_PERMANENTLY" | null;
  websiteUri: string | null;
  primaryType?: string | null;
  /** Ссылки на соцсети, указанные в карточке Google Maps. */
  socialLinks?: string[];
}

export const STAGES = [
  "Поиск в Google Maps",
  "Рейтинг и отзывы",
  "Сайт и соцсеть из карточки",
  "Веб-поиск",
  "Результат",
] as const;

export const LEAD_STATUS_LABEL: Record<LeadStatus, string> = {
  new: "Новый",
  manual_checked: "Проверен вручную",
  contacted: "Связались",
  discussion: "Обсуждение",
  deal: "Сделка",
  rejected: "Отказ",
};

export const OUTCOME_LABEL: Record<EffectiveOutcome, string> = {
  selected: "Отобран",
  confirmed: "Подтверждён",
  excluded: "Исключен",
  manual: "Ручная проверка",
  error: "Ошибка проверки",
  skipped: "Пропущен",
};

export const VERDICT_LABEL: Record<WebsiteVerdict, string> = {
  found: "Сайт найден",
  not_found: "Сайт не найден после проверки",
  insufficient: "Недостаточно данных",
};

export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  queued: "В очереди",
  running: "Выполняется",
  stopping: "Останавливается",
  waiting_user: "Требуется действие в браузере",
  stopped: "Остановлен",
  completed: "Завершен",
  failed: "Сбой",
  interrupted: "Прерван перезапуском",
};

export const LINK_KIND_LABEL: Record<LinkKind, string> = {
  website: "Собственный сайт",
  constructor: "Сайт на конструкторе",
  link_in_bio: "Презентационная страница (Taplink и аналоги)",
  marketplace_store: "Магазин на маркетплейсе",
  chain_branch: "Страница филиала на сайте сети",
  online_store: "Интернет-магазин",
  social: "Соцсеть / мессенджер",
  directory: "Карточка справочника",
  maps: "Карты",
  menu: "Электронное меню",
  pdf_menu: "PDF-меню",
  media: "Публикация / упоминание",
  unknown: "Не определено",
};
