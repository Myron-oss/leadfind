import type {
  Candidate,
  CheckRecord,
  CheckStatus,
  Outcome,
  PremisesAssessment,
  Reason,
  Settings,
  SocialProfile,
  WebsiteEvidence,
  WebsiteVerdict,
} from "./types";
import { SITE_KINDS, LINK_KIND_LABEL } from "./types";
import { classifyUrl, hostOf, normName, socialNetworkOf } from "./classify";
import { checkOwnership, detectPurpose, directoryPageReason, extractFacts, translit } from "./page-analysis";
import { BlockedUrlError } from "./safe-fetch";
import { UNKNOWN_CITY } from "./location";
import { isNonBusinessLink, socialProfileUrl } from "./social-links";
import { ActionRequiredError, SpendLimitError, StopRequestedError, type AdapterSet, type RunContext, type WebResult } from "./adapters/types";

// Проверки одного кандидата, разбитые на этапы. Каждая проверка записывается
// с результатом, деталями, ссылкой-доказательством и временем. Итог
// вычисляется правилами в decide(): исключение > ручная проверка > отбор.

export interface CandidateState {
  cand: Candidate;
  checks: CheckRecord[];
  reasons: Reason[];
  confirmedSites: WebsiteEvidence[];
  ambiguousSites: WebsiteEvidence[];
  siteCheckGaps: string[]; // почему проверку сайта нельзя считать полной
  /** Электронные/QR- и PDF-меню бизнеса. Отдельно от сайтов: на вердикт не влияют. */
  menus: WebsiteEvidence[];
  socialUrls: Set<string>;
  cardSocialUrls: Set<string>;
  relevantSearchSocial: Set<string>;
  socialProfiles: SocialProfile[];
  socialDiscoveryComplete: boolean;
  premises: PremisesAssessment | null;
  websiteVerdict: WebsiteVerdict | null;
  /** Все запросы дополнительного поиска выполнены без ошибок. */
  webSearchDone: boolean;
  /** Канонические адреса уже проверенных профилей из карточки и поиска. */
  openedSocial: Set<string>;
  visited: Set<string>;
  pageFetches: number;
}

export function newState(cand: Candidate): CandidateState {
  return {
    cand,
    checks: [],
    reasons: [],
    confirmedSites: [],
    ambiguousSites: [],
    siteCheckGaps: [],
    menus: [],
    socialUrls: new Set(),
    cardSocialUrls: new Set(),
    relevantSearchSocial: new Set(),
    socialProfiles: [],
    socialDiscoveryComplete: true,
    premises: null,
    websiteVerdict: null,
    webSearchDone: false,
    openedSocial: new Set(),
    visited: new Set(),
    pageFetches: 0,
  };
}

function check(s: CandidateState, key: string, label: string, status: CheckStatus, detail: string, evidenceUrl?: string) {
  s.checks.push({ key, label, status, detail, evidenceUrl, at: new Date().toISOString() });
}

function reason(s: CandidateState, kind: Reason["kind"], code: string, text: string) {
  if (!s.reasons.some((r) => r.code === code && r.text === text)) s.reasons.push({ kind, code, text });
}

export function isExcluded(s: CandidateState) {
  return s.reasons.some((r) => r.kind === "exclude");
}

const fmt = (n: number) => n.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
const MAX_PAGE_FETCHES = 24;
const MAX_MENU_DEPTH = 3;
const MAX_SOCIAL_PROFILES = 16;

// ── Этап 2: рейтинг и отзывы ─────────────────────────────────────────────────
// Действующие критерии: минимальный рейтинг и минимальное число отзывов.
// Состояние бизнеса показывается справочно и на отбор не влияет.

export function stageReputation(s: CandidateState, settings: Settings) {
  const c = s.cand;
  const { minRating, minReviews } = settings.reputation;

  if (c.businessStatus === "CLOSED_PERMANENTLY" || c.businessStatus === "CLOSED_TEMPORARILY") {
    const t = c.businessStatus === "CLOSED_PERMANENTLY" ? "закрыт навсегда" : "временно закрыт";
    check(s, "status", "Состояние бизнеса (справочно)", "info", `По данным карточки бизнес ${t}. На отбор не влияет`);
  } else if (c.businessStatus === "OPERATIONAL") {
    check(s, "status", "Состояние бизнеса (справочно)", "info", "Работает");
  }

  if (c.rating == null) {
    if (c.reviewsCount === 0) {
      check(s, "rating", "Рейтинг", "info", "У бизнеса нет оценок");
    } else {
      check(s, "rating", "Рейтинг", "warning", "Рейтинг не удалось прочитать — сравнить с порогом нельзя");
      reason(s, "manual", "no_rating", "Рейтинг не удалось прочитать — нужна ручная проверка");
    }
  } else if (c.rating < minRating) {
    check(s, "rating", "Рейтинг", "failed", `${fmt(c.rating)} ниже порога ${fmt(minRating)}`);
    reason(s, "exclude", "low_rating", `Рейтинг ниже порога: ${fmt(c.rating)} < ${fmt(minRating)}`);
  } else {
    check(s, "rating", "Рейтинг", "passed", `${fmt(c.rating)} ≥ ${fmt(minRating)}`);
    reason(s, "select", "rating_ok", `Рейтинг ${fmt(c.rating)} не ниже порога ${fmt(minRating)}`);
  }

  const reviews = c.reviewsCount;
  if (reviews == null) {
    check(s, "reviews", "Число отзывов", "warning", "Число отзывов не удалось прочитать");
    reason(s, "manual", "no_reviews", "Число отзывов не удалось прочитать — нужна ручная проверка");
  } else if (reviews < minReviews) {
    check(s, "reviews", "Число отзывов", "failed", `${reviews} — меньше минимума ${minReviews}`);
    reason(s, "exclude", "few_reviews", `Недостаточно отзывов: ${reviews} < ${minReviews}`);
  } else {
    check(s, "reviews", "Число отзывов", "passed", `${reviews} ≥ ${minReviews}`);
    reason(s, "select", "reviews_ok", `Отзывов ${reviews}, минимум ${minReviews}`);
  }
}

// ── Этап 3: ссылки и наличие сайта ──────────────────────────────────────────

const GENERIC = new Set([
  "кофейня", "кофейни", "кофе", "салон", "студия", "барбершоп", "барбер", "автосервис", "автомойка", "мойка", "сто",
  "детейлинг", "фитнес", "демо", "красоты", "центр", "бар", "кафе", "и", "с", "на", "пекарня", "йога",
]);

/** Похожа ли страница на страницу этого бизнеса (без подтверждения принадлежности). */
function looksSimilar(text: string, name: string): boolean {
  const tokens = normName(name).split(" ").filter((t) => t.length >= 4 && !GENERIC.has(t));
  if (!tokens.length) return false;
  const hay = ` ${normName(text)} `;
  return tokens.every((t) => hay.includes(t));
}

const LANG_SEGMENTS = new Set(["ru", "uk", "ua", "en", "index.html", "index.php", "home", "main"]);

// Варианты транслитерации сводятся к одному виду: й/ы → y/j/i, х → h/kh, ц → c/ts.
const canon = (x: string) => x.toLowerCase().replace(/kh/g, "h").replace(/ts/g, "c").replace(/[jyi]+/g, "i").replace(/w/g, "v").replace(/[^a-z0-9]/g, "");

/** Домен похож на название бизнеса (с транслитерацией). */
export function hostMatchesName(url: string, name: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = canon(u.hostname.replace(/^www\./, "").split(".").slice(0, -1).join(""));
  const tokens = normName(name)
    .split(" ")
    .filter((t) => t.length >= 3 && !GENERIC.has(t))
    .map((t) => canon(translit(t)))
    .filter((t) => t.length >= 3);
  const whole = canon(translit(normName(name).replace(/\s+/g, "")));
  return (whole.length >= 4 && (host.includes(whole) || whole.includes(host))) || tokens.some((t) => host.includes(t));
}

/** Внутренняя страница на домене, который не похож на название бизнеса. */
export function isThirdPartySubpage(url: string, name: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const segments = u.pathname.split("/").filter((x) => x && !LANG_SEGMENTS.has(x.toLowerCase()));
  if (segments.length === 0) return false; // главная страница домена — сайт
  return !hostMatchesName(url, name);
}

type Source = "google_maps_link" | "web_search" | "social_link" | "menu_link";
const SOURCE_LABEL: Record<Source, string> = {
  google_maps_link: "ссылка в карточке Google Maps",
  web_search: "дополнительный поиск",
  social_link: "ссылка в профиле соцсети",
  menu_link: "ссылка со страницы меню",
};

/**
 * Оценить ссылку как возможный сайт бизнеса.
 * ownerProvided — ссылку указал сам бизнес (карточка, подтвержденный профиль).
 */
function checkCancellation(ctx: RunContext) {
  ctx.signal?.throwIfAborted();
  if (ctx.shouldStop()) throw new StopRequestedError();
}

/** Меню сохраняется как доказательство только для ссылок самого бизнеса или релевантной страницы. */
function addMenu(s: CandidateState, e: WebsiteEvidence) {
  const key = (e.finalUrl ?? e.url).replace(/#.*$/, "").replace(/\/$/, "");
  if (s.menus.some((m) => (m.finalUrl ?? m.url).replace(/#.*$/, "").replace(/\/$/, "") === key)) return;
  s.menus.push(e);
}

function siteGap(s: CandidateState, message: string) {
  if (!s.siteCheckGaps.includes(message)) s.siteCheckGaps.push(message);
}

export async function evaluateUrl(s: CandidateState, url: string, source: Source, ownerProvided: boolean, ad: AdapterSet, ctx: RunContext, searchResult?: WebResult, depth = 0) {
  checkCancellation(ctx);
  const norm = url.replace(/#.*$/, "").replace(/\/$/, "");
  // Ссылка, позднее найденная в подтверждённом профиле, получает приоритет
  // над предыдущим неподтверждённым результатом веб-поиска.
  if (s.visited.has(norm) && !ownerProvided) return;
  s.visited.add(norm);
  const cls = classifyUrl(url);
  const label = `Ссылка: ${hostOf(url) ?? url}`;
  const relevantResult = !!searchResult && (looksSimilar(`${searchResult.title} ${searchResult.snippet}`, s.cand.name)
    || hostMatchesName(url, s.cand.name)
    || checkOwnership({ title: searchResult.title, description: "", text: searchResult.snippet, links: [], ogType: "", hasArticleTag: false }, url, s.cand).confirmed);
  const potentiallyOwned = ownerProvided || relevantResult;
  if (isNonBusinessLink(url)) {
    check(s, "link", label, "info", "Почтовая или служебная ссылка — не является сайтом бизнеса", url);
    return;
  }
  const ev = (kind: WebsiteEvidence["kind"], ownership: WebsiteEvidence["ownership"], signals: string[], title?: string, note?: string, finalUrl?: string): WebsiteEvidence => ({
    url,
    finalUrl,
    kind,
    title,
    source: SOURCE_LABEL[source],
    ownership,
    ownershipSignals: signals,
    note,
  });

  switch (cls.kind) {
    case "social":
      {
        const profile = socialProfileUrl(url);
        if (profile) s.socialUrls.add(profile);
        check(s, "link", label, "info", profile ? `${cls.network ?? "Соцсеть"} — ссылка на профиль (${SOURCE_LABEL[source]})`
          : "Публикация или служебная страница соцсети — не профиль бизнеса", url);
      }
      return;
    case "maps":
    case "directory":
      check(s, "link", label, "passed", `${LINK_KIND_LABEL[cls.kind]} — допустимо`, url);
      return;
    case "media":
      check(s, "link", label, "info", "Публикация в СМИ — не является сайтом бизнеса", url);
      return;
    case "pdf_menu":
      if (potentiallyOwned) addMenu(s, ev("pdf_menu", ownerProvided ? "owner_provided" : "unconfirmed", ownerProvided ? ["указана самим бизнесом"] : [], undefined, cls.reason));
      check(s, "link", label, "passed", "PDF-меню — допустимо", url);
      return;
    case "unknown":
      check(s, "link", label, "warning", cls.reason, url);
      return;
  }

  // Явная ссылка на сайт в Maps или подтверждённом профиле — самостоятельное
  // доказательство наличия сайта. Ошибки загрузки и отсутствие контактов его не отменяют.
  if (SITE_KINDS.includes(cls.kind) && ownerProvided) {
    s.confirmedSites.push(ev(cls.kind, "owner_provided", ["указана самим бизнесом"], undefined, cls.reason));
    check(s, "site", label, "failed", `${LINK_KIND_LABEL[cls.kind]} — считается сайтом (${SOURCE_LABEL[source]})`, url);
    return;
  }

  // Для остальных — загрузить страницу и оценить назначение.
  if (s.pageFetches >= MAX_PAGE_FETCHES || depth > MAX_MENU_DEPTH) {
    siteGap(s, "Достигнут предел обхода ссылок одного бизнеса — проверка не завершена");
    check(s, "site", label, "warning", "Достигнут предел обхода ссылок", url);
    return;
  }
  s.pageFetches++;
  let res;
  try {
    res = await ad.pageFetcher.fetch(url, { signal: ctx.signal });
    checkCancellation(ctx);
  } catch (e) {
    checkCancellation(ctx);
    if (e instanceof SpendLimitError || e instanceof ActionRequiredError || e instanceof StopRequestedError) throw e;
    const msg = e instanceof BlockedUrlError ? `Заблокировано правилами безопасности: ${e.message}` : (e as Error).message;
    if (potentiallyOwned) {
      siteGap(s, `Не удалось открыть ${hostOf(url)}: ${msg}`);
      check(s, "site", label, "error", `Страница не открылась (${msg}). Это не доказывает отсутствие сайта`, url);
    } else {
      check(s, "site", label, "info", `Результат поиска не открылся (${msg})`, url);
    }
    return;
  }

  const finalClass = classifyUrl(res.finalUrl);
  if (isNonBusinessLink(res.finalUrl)) {
    check(s, "link", label, "info", "Перенаправление на почтовый или служебный сервис — не сайт бизнеса", res.finalUrl);
    return;
  }
  if (finalClass.kind === "directory" || finalClass.kind === "maps" || finalClass.kind === "media") {
    check(s, "link", label, "passed", `${LINK_KIND_LABEL[finalClass.kind]} после перенаправления — не является сайтом бизнеса`, res.finalUrl);
    return;
  }
  if (finalClass.kind === "social") {
    const profile = socialProfileUrl(res.finalUrl);
    if (profile) s.socialUrls.add(profile);
    check(s, "link", label, "info", "Ссылка ведёт на соцсеть — проверка продолжается", res.finalUrl);
    return;
  }

  if (res.status >= 400 || res.status === 0) {
    if (potentiallyOwned) {
      siteGap(s, `Ссылка ${hostOf(url)} не работает (HTTP ${res.status})`);
      check(s, "site", label, "error", `HTTP ${res.status}. Неработающая ссылка не доказывает отсутствие сайта`, url);
    } else {
      check(s, "site", label, "info", `Результат поиска недоступен (HTTP ${res.status})`, url);
    }
    return;
  }
  if (/application\/pdf/i.test(res.contentType)) {
    if (potentiallyOwned) addMenu(s, ev("pdf_menu", ownerProvided ? "owner_provided" : "unconfirmed", ownerProvided ? ["указана самим бизнесом"] : [], undefined, "PDF-документ", res.finalUrl));
    check(s, "link", label, "passed", "PDF-документ (меню) — допустимо", url);
    return;
  }

  const facts = extractFacts(res.body, res.finalUrl);
  const incomplete = res.truncated || !/text\/html|application\/xhtml\+xml/i.test(res.contentType)
    || facts.text.trim().length < 15 && cls.kind !== "menu" && finalClass.kind !== "menu"
    || facts.text.length < 30 && /<script\b|id=["'](?:root|app|__next)["']/i.test(res.body)
    || /enable javascript|javascript (?:is required|disabled)|увімкніть javascript|включите javascript/i.test(facts.text);
  if (incomplete && potentiallyOwned) {
    siteGap(s, `Содержимое ${hostOf(url)} прочитано не полностью${res.truncated ? " (превышен размер ответа)" : " (нужна проверка страницы в браузере)"}`);
    check(s, "site", label, "warning", "Недостаточно содержимого для проверки сайта — отсутствие сайта не подтверждено", url);
    return;
  }
  const directoryReason = directoryPageReason(facts, res.finalUrl, isThirdPartySubpage(res.finalUrl, s.cand.name));
  if (directoryReason) {
    check(s, "link", label, "passed", `${directoryReason}. Не считается собственным сайтом и не требует ручного отбора`, res.finalUrl);
    return;
  }
  const purpose = detectPurpose(facts, finalClass.kind);
  const own = checkOwnership(facts, res.finalUrl, { name: s.cand.name, phone: s.cand.phone, address: s.cand.address, city: s.cand.city });

  if (purpose.kind === "media" && cls.kind === "website" && hostMatchesName(res.finalUrl, s.cand.name)) {
    // Разметка «статья» на домене с названием бизнеса — это страница его сайта.
    purpose.kind = "website";
    purpose.why = "Страница собственного сайта (домен совпадает с названием)";
  }
  if (purpose.kind === "media") {
    check(s, "link", label, "info", `${purpose.why}. Не исключаем из-за упоминания`, url);
    return;
  }
  if (purpose.kind === "menu") {
    if (potentiallyOwned || own.confirmed) {
      addMenu(s, ev("menu", ownerProvided ? "owner_provided" : own.confirmed ? "confirmed" : "unconfirmed",
        ownerProvided ? [...new Set(["указана самим бизнесом", ...own.signals])] : own.signals, facts.title, purpose.why, res.finalUrl));
    }
    check(s, "link", label, "passed", `${purpose.why} — допустимо, проверка продолжается`, url);
    // Переходы со страницы меню: собственные сайты, на которые оно ссылается.
    const host = hostOf(res.finalUrl);
    for (const link of facts.links.slice(0, 40)) {
      checkCancellation(ctx);
      const lc = classifyUrl(link);
      if (hostOf(link) === host) continue;
      if (lc.kind === "social") {
        const profile = socialProfileUrl(link);
        if (profile) s.socialUrls.add(profile);
      }
      else if (SITE_KINDS.includes(lc.kind)) await evaluateUrl(s, link, "menu_link", false, ad, ctx, undefined, depth + 1);
      if (s.confirmedSites.length) return;
    }
    return;
  }

  // Это страница сайта (website / constructor / chain_branch / online_store / link_in_bio / marketplace).
  const kind = purpose.kind;
  // Страница о бизнесе внутри чужого домена (каталог, справочник, агрегатор) — не доказательство
  // собственного сайта. Не исключаем, а отправляем на ручную проверку.
  const relevant = ownerProvided || own.confirmed || looksSimilar(`${facts.title} ${facts.text}`, s.cand.name);
  if (!relevant) {
    if (potentiallyOwned) {
      siteGap(s, `Релевантный результат ${hostOf(url)} открыт, но принадлежность страницы бизнесу не удалось проверить`);
      check(s, "site", label, "warning", "Поисковый результат похож на бизнес, но страница не содержит достаточных признаков для проверки", url);
      return;
    }
    check(s, "link", label, "info", "Страница не относится к бизнесу", url);
    return;
  }
  // Ссылка из биографии сама по себе не подтверждает владение внешним доменом.
  // Сервисы, партнёры и другие проекты не должны превращаться в сайт этого бизнеса.
  if (source === "social_link" && !own.confirmed && !hostMatchesName(res.finalUrl, s.cand.name)
    && !own.signals.some((signal) => signal === "совпадает название")) {
    check(s, "link", label, "info", "Внешняя ссылка профиля: нет признаков принадлежности этому бизнесу", url);
    return;
  }
  if (finalClass.kind === "website" && kind === "website" && isThirdPartySubpage(res.finalUrl, s.cand.name) && !(ownerProvided && own.confirmed)) {
    s.ambiguousSites.push(
      ev(kind, "unconfirmed", own.signals, facts.title, "страница бизнеса на стороннем сайте (похоже на каталог или справочник) — проверьте вручную", res.finalUrl),
    );
    check(s, "site", label, "warning", "Страница о бизнесе на стороннем сайте: домен не совпадает с названием. Похоже на каталог — нужна ручная проверка", url);
    return;
  }
  const ownerSignals = own.signals.filter((x) => x !== "упоминается город");
  if (ownerProvided && own.conflicts.length === 0 && (own.confirmed || (source !== "social_link" && ownerSignals.length > 0))) {
    s.confirmedSites.push(ev(kind, own.confirmed ? "confirmed" : "owner_provided", own.signals, facts.title, purpose.why, res.finalUrl));
    check(s, "site", label, "failed", `${LINK_KIND_LABEL[kind]}: ${purpose.why}. Принадлежность: ${own.signals.join(", ") || "указана бизнесом"}`, url);
  } else if (!ownerProvided && own.confirmed) {
    s.confirmedSites.push(ev(kind, "confirmed", own.signals, facts.title, purpose.why, res.finalUrl));
    check(s, "site", label, "failed", `${LINK_KIND_LABEL[kind]} (${SOURCE_LABEL[source]}). Принадлежность подтверждена: ${own.signals.join(", ")}`, url);
  } else if (ownerProvided || looksSimilar(`${facts.title} ${facts.text}`, s.cand.name)) {
    const why = ownerProvided
      ? "ссылка указана бизнесом, но на странице нет признаков этого бизнеса"
      : `похожая страница, принадлежность не подтверждена${own.conflicts.length ? ` (${own.conflicts.join(", ")})` : ""}`;
    s.ambiguousSites.push(ev(kind, "unconfirmed", own.signals, facts.title, why, res.finalUrl));
    check(s, "site", label, "warning", `${LINK_KIND_LABEL[kind]}: ${why}`, url);
  } else {
    check(s, "link", label, "info", "Страница не относится к бизнесу", url);
  }
}

/** Шаг 1: ссылка в карточке Google Maps. */
export async function stageCardLink(s: CandidateState, ad: AdapterSet, ctx: RunContext) {
  const c = s.cand;
  for (const u of [c.websiteUri, ...(c.socialLinks ?? [])]) {
    if (!u) continue;
    const profile = socialProfileUrl(u);
    if (profile) { s.socialUrls.add(profile); s.cardSocialUrls.add(profile); }
  }
  if (c.websiteUri) {
    check(s, "maps_link", "Ссылка в карточке Google Maps", "info", `Указана ссылка: ${c.websiteUri}`, c.websiteUri);
    await evaluateUrl(s, c.websiteUri, "google_maps_link", true, ad, ctx);
  } else {
    check(s, "maps_link", "Ссылка в карточке Google Maps", "info", "Сайт не указан в карточке");
  }
}

/**
 * Открыть ещё не проверенные профили. Для найденных поиском требуется подтверждение
 * принадлежности; ссылка в карточке Google Maps служит отдельным подтверждением.
 */
export async function stageCardSocial(s: CandidateState, ad: AdapterSet, ctx: RunContext) {
  for (const url of s.socialUrls) {
    checkCancellation(ctx);
    if (ctx.shouldStop() || s.confirmedSites.length) return;
    if (s.openedSocial.has(url)) continue;
    if (s.socialProfiles.length >= MAX_SOCIAL_PROFILES) {
      siteGap(s, "Достигнут предел проверки профилей одного бизнеса — проверка не завершена");
      return;
    }
    s.openedSocial.add(url);
    const fromCard = s.cardSocialUrls.has(url);
    const network = socialNetworkOf(hostOf(url) ?? "") ?? "Соцсеть";
    let p: SocialProfile;
    try {
      p = await ad.social.inspect(url, { name: s.cand.name, phone: s.cand.phone, address: s.cand.address, city: s.cand.city }, ctx);
      checkCancellation(ctx);
    } catch (e) {
      checkCancellation(ctx);
      if (e instanceof SpendLimitError || e instanceof ActionRequiredError || e instanceof StopRequestedError) throw e;
      p = { network, url, ownership: "unconfirmed", ownershipSignals: [], meaningfulPosts: null, lastPostAt: null, accessible: false, links: [], note: (e as Error).message };
    }
    s.socialProfiles.push(p);
    const finalProfile = socialProfileUrl(p.url);
    if (finalProfile) s.openedSocial.add(finalProfile);
    if (!p.accessible) {
      // Чужой недоступный профиль из общей выдачи не доказывает пробел в проверке бизнеса.
      if (fromCard || s.relevantSearchSocial.has(url)) s.siteCheckGaps.push(`Профиль ${network} не открылся: ${p.note ?? "недоступен"}`);
      check(s, "social", `Профиль ${network}`, "error", `${p.note ?? "Недоступен"}. Недоступный профиль не доказывает отсутствие сайта`, url);
      continue;
    }
    if (fromCard) {
      p.ownership = "confirmed";
      p.ownershipSignals = [...new Set([...p.ownershipSignals, "ссылка из карточки Google Maps"])];
    }
    if (p.ownership !== "confirmed") {
      check(s, "social", `Профиль ${network}`, "info", "Профиль из поиска открыт, принадлежность бизнесу не подтверждена. Внешние ссылки не использованы", url);
      if (p.ownershipSignals.includes("совпадает название") && p.links.length) {
        s.siteCheckGaps.push(`У похожего профиля ${network} есть внешние ссылки, но принадлежность профиля бизнесу не подтверждена`);
      }
      continue;
    }
    check(s, "social", `Профиль ${network}`, "passed", p.note ?? "Профиль открыт", url);
    for (const link of p.socialLinks ?? []) {
      const profile = socialProfileUrl(link);
      if (profile) s.socialUrls.add(profile);
    }
    for (const link of p.links) {
      checkCancellation(ctx);
      if (ctx.shouldStop()) return;
      await evaluateUrl(s, link, "social_link", true, ad, ctx);
      if (s.confirmedSites.length) return;
    }
  }
}

/** Шаг 3: поиск по названию с городом и по телефону. */
export async function stageWebSearch(s: CandidateState, ad: AdapterSet, ctx: RunContext) {
  const c = s.cand;
  const avail = ad.webSearch.availability();
  if (!avail.ok) {
    s.siteCheckGaps.push("Веб-поиск недоступен");
    check(s, "web_search", "Веб-поиск", "skipped", `${avail.label}. ${avail.reason ?? ""}`.trim());
    return;
  }
  const searchLocation = c.city === UNKNOWN_CITY ? c.searchArea ?? "" : c.city;
  const queries = [`"${c.name}" ${searchLocation}`.trim()];
  if (c.phone) queries.push(c.phone);
  let failed = false;
  for (const q of queries) {
    checkCancellation(ctx);
    if (ctx.shouldStop()) return;
    try {
      const results = await ad.webSearch.search(q, ctx);
      checkCancellation(ctx);
      check(s, "web_search", `Поиск: ${q}`, "passed", `${ad.webSearch.label}. Результатов: ${results.length}`);
      // Сохраняем все найденные профили, включая ссылки за лимитом загрузки обычных сайтов.
      for (const r of results) {
        const profile = socialProfileUrl(r.url);
        if (!profile) continue;
        s.socialUrls.add(profile);
        if (looksSimilar(`${r.title} ${r.snippet}`, c.name)) s.relevantSearchSocial.add(profile);
      }
      for (const r of results.slice(0, 8)) {
        if (ctx.shouldStop()) return;
        await evaluateUrl(s, r.url, "web_search", false, ad, ctx, r);
        if (s.confirmedSites.length) return;
      }
    } catch (e) {
      checkCancellation(ctx);
      failed = true;
      if (e instanceof SpendLimitError || e instanceof ActionRequiredError || e instanceof StopRequestedError) throw e;
      s.siteCheckGaps.push(`Ошибка поиска «${q}»: ${(e as Error).message}`);
      check(s, "web_search", `Поиск: ${q}`, "error", `${(e as Error).message}. Ошибка не означает отсутствие сайта`);
    }
  }
  s.webSearchDone = !failed;
  if (!ctx.shouldStop() && !s.confirmedSites.length) await stageCardSocial(s, ad, ctx);
}

/** Все шаги проверки сайта подряд (без смены этапов). */
export async function stageWebsite(s: CandidateState, ad: AdapterSet, ctx: RunContext) {
  await stageCardLink(s, ad, ctx);
  if (s.confirmedSites.length || ctx.shouldStop()) return;
  await stageCardSocial(s, ad, ctx);
  if (s.confirmedSites.length || ctx.shouldStop()) return;
  await stageWebSearch(s, ad, ctx);
}

/** Итог проверки сайта. */
export function finalizeWebsite(s: CandidateState) {
  if (s.confirmedSites.length) {
    s.websiteVerdict = "found";
    const e = s.confirmedSites[0];
    reason(s, "exclude", "site_found", `${LINK_KIND_LABEL[e.kind]}: ${e.finalUrl ?? e.url}`);
  } else if (s.ambiguousSites.length || s.siteCheckGaps.length) {
    s.websiteVerdict = "insufficient";
    for (const a of s.ambiguousSites) reason(s, "manual", "site_ambiguous", `Похожая страница ${hostOf(a.url)}: ${a.note ?? "принадлежность не подтверждена"}`);
    for (const g of s.siteCheckGaps) reason(s, "manual", "site_check_gap", g);
  } else {
    s.websiteVerdict = "not_found";
    reason(s, "select", "no_site", "Сайт не найден после проверки");
  }
}

/** Остаток может появиться только при остановке или раннем обнаружении сайта. */
export function noteSocialLinks(s: CandidateState) {
  const rest = [...s.socialUrls].filter((u) => !s.openedSocial.has(u));
  if (rest.length) check(s, "social_ref", "Другие ссылки на соцсети", "info", `Найдено в выдаче: ${rest.length}. Не открывались`, rest[0]);
}

/** Область проверки — показывается в карточке и причинах. */
export function scopeNote(s: CandidateState) {
  const parts = ["карточка Google Maps"];
  if (s.socialProfiles.some((p) => p.accessible && s.cardSocialUrls.has(socialProfileUrl(p.url) ?? p.url))) parts.push("соцсеть из карточки");
  if (s.socialProfiles.some((p) => p.accessible && !s.cardSocialUrls.has(socialProfileUrl(p.url) ?? p.url))) parts.push("соцсеть из поиска");
  if (s.webSearchDone) parts.push("веб-поиск");
  const text = s.webSearchDone ? `Проверены: ${parts.join(", ")}` : `Проверены: ${parts.join(", ")}. Веб-поиск не завершен`;
  reason(s, "info", "scope", text);
}

// ── Итог ─────────────────────────────────────────────────────────────────────

export function decide(s: CandidateState): Outcome {
  if (s.reasons.some((r) => r.kind === "exclude")) return "excluded";
  if (s.reasons.some((r) => r.kind === "manual")) return "manual";
  return "selected";
}
