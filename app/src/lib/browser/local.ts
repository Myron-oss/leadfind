import type { Page } from "playwright-core";
import type { Candidate, Settings, SocialPost, SocialProfile } from "../types";
import { ActionRequiredError, StopRequestedError, type AdapterSet, type BusinessSearchAdapter, type CandidateRef, type RunContext, type SocialAdapter, type WebResult, type WebSearchAdapter } from "../adapters/types";
import { pageFetcher } from "../adapters/page-fetcher";
import { classifyUrl, hostOf, socialNetworkOf } from "../classify";
import { detectBrowser, webSearchEngine, type WebSearchEngine } from "../sources";
import { businessCity } from "../location";
import { checkOwnership } from "../page-analysis";
import { isNonBusinessLink, socialProfileUrl } from "../social-links";
import type { BrowserSession } from "./session";
import { FACEBOOK_POSTS_JS, TELEGRAM_POSTS_JS, latestSocialPosts } from "./social-content";
import {
  businessStatusFromText,
  canonicalMapsUrl,
  cleanLabel,
  hasNoReviews,
  parseRating,
  parseReviewsCount,
  phoneFromItemId,
  placeKeyFromUrl,
  unwrapDdgHref,
  unwrapGoogleUrl,
} from "./parse";

// Поиск через видимое окно Chrome: Google Maps → соцсеть из карточки →
// обычная выдача поиска Google → найденные профили. Платные API не используются.
// Другой поисковик (DuckDuckGo) включается только явно: LEADFIND_WEB_SEARCH в .env.local.

const SOURCE = "google_maps_browser";
function checkActive(ctx: RunContext) {
  ctx.signal?.throwIfAborted();
  if (ctx.shouldStop()) throw new StopRequestedError();
}

// Скрипты страницы передаются строками: так в браузер не попадают служебные
// функции сборщика TypeScript.
const LIST_JS = `(() => {
  const feed = document.querySelector('div[role="feed"]');
  const root = feed || document;
  const items = [];
  for (const a of root.querySelectorAll('a[href*="/maps/place/"]')) {
    const card = a.closest('div.Nv2PK') || a.parentElement;
    const t = (card && card.innerText) || "";
    const sponsored = !!(card && card.querySelector('[aria-label*="Спонсор"],[aria-label*="Sponsored"],[aria-label*="Реклам"],[aria-label*="Спонсор"]'))
      || /^(Спонсор|Реклама|Sponsored|Спонсоровано|Ad)\\s*$/m.test(t);
    items.push({ href: a.href, name: (a.getAttribute("aria-label") || "").trim(), sponsored });
  }
  const tail = feed ? feed.innerText.slice(-600) : "";
  const end = /(конец списка|Больше результатов нет|просмотрели все|reached the end|end of the list|Більше результатів немає|переглянули всі|кінець списку)/i.test(tail)
    || !!document.querySelector("span.HlvSq");
  const h1 = document.querySelector('div[role="main"] h1');
  return { items, hasFeed: !!feed, end, isPlace: location.pathname.includes("/maps/place/") && !!h1, url: location.href };
})()`;

// Обычная выдача Google: органические результаты из #rso/#search. Реклама (#tads,
// #bottomads) и служебные ссылки Google не берутся.
const GOOGLE_RESULTS_JS = `(() => {
  const root = document.querySelector("#rso") || document.querySelector("#search");
  const rows = [];
  const seen = new Set();
  if (root) {
    for (const h3 of root.querySelectorAll("a h3")) {
      const a = h3.closest("a");
      if (!a || a.closest("#tads, #tadsb, #bottomads, [data-text-ad]")) continue;
      const href = a.getAttribute("href");
      if (!href || seen.has(href)) continue;
      seen.add(href);
      const block = a.closest("div.g, div.MjjYud, div[data-hveid]");
      const sn = block ? block.querySelector(".VwiC3b, [data-sncf], .IsZvec") : null;
      rows.push({ href, title: h3.innerText, snippet: sn ? sn.innerText : "" });
    }
  }
  const extra = [document.querySelector("#topstuff"), document.querySelector("#botstuff")].map((e) => (e && e.innerText) || "").join(" ");
  const explicitNoResults = /(did not match any documents|No results found for|ничего не найдено|не найдено ни одного документа|нічого не знайдено|не знайдено жодного документа)/i.test(extra);
  return { rows, explicitNoResults };
})()`;

type SearchRows = { rows: { href: string; title: string; snippet: string }[]; explicitNoResults: boolean };

/** Общая проверка выдачи: пустая страница без явного «ничего не найдено» — не результат. */
function searchResults(data: SearchRows | null, unwrap: (href: string) => string | null): WebResult[] {
  if (!data || !Array.isArray(data.rows) || (!data.rows.length && data.explicitNoResults !== true)) throw new Error("Страница поиска не показала результаты или явное сообщение об их отсутствии — проверка не завершена");
  const out: WebResult[] = [];
  for (const r of data.rows) {
    if (!r || typeof r.href !== "string" || typeof r.title !== "string" || !r.title.trim()) throw new Error("Результат выдачи прочитан не полностью — проверка не завершена");
    const url = unwrap(r.href);
    if (url) out.push({ url, title: r.title, snippet: r.snippet });
  }
  if (data.rows.length && !out.length && !data.explicitNoResults) throw new Error("Ссылки выдачи не удалось прочитать — формат поиска изменился");
  return out.slice(0, 10);
}

/** Ссылка из выдачи Google → адрес сайта. Внутренние страницы Google (поиск, картинки) — null. */
export function googleResultUrl(href: string): string | null {
  const url = unwrapGoogleUrl(href);
  if (!url) return null;
  try {
    const u = new URL(url);
    if (/(^|\.)google\.[a-z.]+$/.test(u.hostname) && !u.pathname.startsWith("/maps")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const SCROLL_JS = `(() => { const f = document.querySelector('div[role="feed"]'); if (!f) return false; f.scrollBy(0, Math.max(400, f.clientHeight * 0.9)); return true; })()`;

const DETAILS_JS = `(() => {
  const mains = [...document.querySelectorAll('div[role="main"]')];
  const main = mains.find((m) => m.querySelector("h1")) || document;
  const h1 = main.querySelector("h1");
  // Блок рейтинга рядом с названием. Блоки «похожих мест» не читаем — там чужие отзывы.
  const block = main.querySelector("div.F7nice");
  const blockLabels = block ? [...block.querySelectorAll("[aria-label]")].map((e) => e.getAttribute("aria-label")) : [];
  const addr = main.querySelector('button[data-item-id="address"]');
  const phone = main.querySelector('button[data-item-id^="phone:tel:"]');
  const site = main.querySelector('a[data-item-id="authority"]');
  const cat = main.querySelector('button[jsaction*="category"]');
  const links = [...main.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).filter(Boolean).slice(0, 120);
  return {
    name: h1 ? h1.textContent.trim() : "",
    blockText: block ? block.innerText : "",
    blockLabels,
    headText: (main.innerText || "").slice(0, 2500),
    address: addr ? (addr.getAttribute("aria-label") || addr.innerText) : "",
    phoneId: phone ? phone.getAttribute("data-item-id") : "",
    phoneLabel: phone ? (phone.getAttribute("aria-label") || phone.innerText) : "",
    website: site ? site.getAttribute("href") : "",
    category: cat ? cat.textContent.trim() : "",
    links,
    url: location.href,
  };
})()`;

interface ListState {
  items: { href: string; name: string; sponsored: boolean }[];
  hasFeed: boolean;
  end: boolean;
  isPlace: boolean;
  url: string;
}

interface DetailsRaw {
  name: string;
  blockText: string;
  blockLabels: string[];
  headText: string;
  address: string;
  phoneId: string;
  phoneLabel: string;
  website: string;
  category: string;
  links?: string[];
  url: string;
}

/** Собрать кандидата из прочитанных данных. Нечитаемые поля остаются null, а не 0. */
export function candidateFromDetails(raw: DetailsRaw, ref: CandidateRef): Candidate {
  const noReviews = hasNoReviews(raw.blockText || raw.headText.slice(0, 400));
  const rating = parseRating(raw.blockText.split("\n")[0]) ?? parseRating(raw.blockLabels.find((l) => /(звезд|зір|star)/i.test(l)) ?? "");
  // Ссылки на соцсети, указанные в карточке (включая поле «сайт», если там соцсеть).
  const socialLinks = [
    ...new Set(
      [raw.website, ...(raw.links ?? [])]
        .map((h) => unwrapGoogleUrl(h))
        .filter((u): u is string => !!u && classifyUrl(u).kind === "social" && !/(^|\.)google\./.test(hostOf(u) ?? ""))
        .map((u) => socialProfileUrl(u))
        .filter((u): u is string => !!u),
    ),
  ];
  let reviews = parseReviewsCount(raw.blockLabels, raw.blockText);
  if (reviews == null && noReviews) reviews = 0;
  const address = cleanLabel(raw.address);
  const searchArea = ref.searchArea ?? ref.city;
  return {
    source: SOURCE,
    sourceId: placeKeyFromUrl(raw.url) || ref.sourceId,
    name: raw.name || ref.name,
    category: ref.category,
    city: businessCity(address, searchArea),
    searchArea,
    address,
    phone: phoneFromItemId(raw.phoneId, raw.phoneLabel),
    mapsUrl: canonicalMapsUrl(raw.url),
    rating: noReviews && rating == null ? null : rating,
    reviewsCount: reviews,
    businessStatus: businessStatusFromText(raw.headText) ?? "OPERATIONAL",
    websiteUri: unwrapGoogleUrl(raw.website),
    primaryType: raw.category || null,
    socialLinks,
  };
}

// ── Соцсети ──────────────────────────────────────────────────────────────────

const SOCIAL_JS = `(() => {
  const txt = (el) => (el && el.innerText ? el.innerText : "");
  const host = location.hostname || new URL(location.href).hostname;
  // Сайты читаются только из шапки. Публикации собираются отдельно для описания.
  const selectors = /(^|\\.)facebook\\.com$/.test(host)
    ? ['[data-pagelet="ProfileIntroCard"]', '[data-pagelet="ProfileTilesFeed_0"]', '[data-pagelet="ProfileAbout"]']
    : /(^|\\.)tiktok\\.com$/.test(host) ? ['[data-e2e="user-detail"]']
    : /(^|\\.)(t\\.me|telegram\\.me)$/.test(host) ? ['.tgme_page', '.tgme_channel_info']
    : /(^|\\.)(x|twitter)\\.com$/.test(host) ? ['[data-testid="UserProfileHeader_Items"]', '[data-testid="UserDescription"]']
    : /(^|\\.)vk\\.(com|ru)$/.test(host) ? ['#page_info_wrap', '.ProfileInfo', '.page_info_wrap']
    : /(^|\\.)youtube\\.com$/.test(host) ? ['ytd-c4-tabbed-header-renderer', 'yt-page-header-renderer']
    : ['main header', '[role="main"] header', 'header'];
  const found = selectors.map((s) => document.querySelector(s)).filter(Boolean);
  const roots = [...new Set(/(^|\\.)(facebook|x|twitter)\\.com$/.test(host) ? found : found.slice(0, 1))];
  const meta = document.querySelector('meta[property="og:description"]') || document.querySelector('meta[name="description"]');
  const description = meta ? meta.getAttribute("content") || "" : "";
  const bio = roots.map(txt).join("\\n");
  const quotedBio = description.match(/(?:on Instagram|в Instagram|у Instagram):\\s*["“]([\\s\\S]*)["”]\\.?$/i);
  const telegramBio = /(^|\\.)(t\\.me|telegram\\.me)$/.test(host)
    ? document.querySelector('.tgme_page_description, .tgme_channel_info_description') : null;
  const recentPosts = /(^|\\.)facebook\\.com$/.test(host) ? ${FACEBOOK_POSTS_JS} : [];
  const links = roots.flatMap((el) => [...el.querySelectorAll("a[href]")].map((a) => a.href));
  const postLinks = [];
  if (/(^|\\.)instagram\\.com$/.test(host)) {
    const seen = new Set();
    let regular = 0, pinned = 0;
    for (const a of document.querySelectorAll('main a[href], [role="main"] a[href]')) {
      const match = (a.href || "").match(/^https:[/][/](?:www\\.)?instagram\\.com([/](?:[\\w.]+[/])?(?:p|reel)[/][\\w-]+)[/]?(?:[?#].*)?$/);
      if (!match) continue;
      const path = match[1];
      if (seen.has(path)) continue;
      seen.add(path);
      const pin = !!a.querySelector('svg[aria-label*="Pinned"], svg[aria-label*="Закреп"], svg[aria-label*="Закріп"]');
      if (pin ? pinned++ >= 3 : regular++ >= 3) continue;
      postLinks.push({ url: 'https://www.instagram.com' + path + '/', pinned: pin });
      if (regular >= 3 && pinned >= 3) break;
    }
  }
  // Явно подписанное поле «сайт» в блоке информации профиля Facebook.
  if (/(^|\\.)facebook\\.com$/.test(host)) {
    for (const a of document.querySelectorAll('[role="main"] a[href]')) {
      if (/^(?:websites?|сайт|вебсайт|веб-сайт|website link)$/i.test(a.getAttribute("aria-label") || "")) links.push(a.href);
    }
  }
  return {
    url: location.href,
    title: document.title || "",
    headerText: (description + "\\n" + bio).slice(0, 4000),
    bio: (telegramBio ? txt(telegramBio) : quotedBio ? quotedBio[1] : bio).slice(0, 2000),
    recentPosts,
    postLinks,
    hasProfileContent: bio.trim().length > 0 || links.length > 0,
    links: links.filter(Boolean).slice(0, 50),
    hasLoginForm: !!document.querySelector('input[name="username"], input[name="email"][type="text"], form#login_form, input[name="pass"]'),
    bodyText: txt(document.body).slice(0, 3000),
  };
})()`;

interface SocialRaw {
  url: string;
  title: string;
  headerText: string;
  hasProfileContent: boolean;
  links: string[];
  hasLoginForm: boolean;
  bodyText: string;
  bio?: string;
  postLinks?: { url: string; pinned: boolean }[];
  recentPosts?: SocialPost[];
}

export const INSTAGRAM_POST_JS = `(() => {
  const root = document.querySelector('article') || document.querySelector('main');
  const caption = root && root.querySelector('h1');
  const time = root && root.querySelector('time[datetime]');
  const meta = document.querySelector('meta[property="og:description"]');
  const description = meta ? meta.getAttribute('content') || '' : '';
  // В og:description Instagram ставит подпись после имени автора и даты.
  const quoted = description.match(/:\\s*["“]([\\s\\S]*)["”]\\.?$/);
  return { url: location.href, caption: (caption ? caption.innerText : quoted ? quoted[1] : '').slice(0, 2000),
    publishedAt: time ? time.getAttribute('datetime') : null };
})()`;

const UNAVAILABLE = /(isn't available|не доступн|недоступн|недоступна|content isn't available|Page Not Found|Сторінка недоступна|Эта страница недоступна|Ця сторінка недоступна|Couldn't find this account|Не удалось найти этот аккаунт)/i;
const SKIP_HOSTS = /(^|\.)(instagram|facebook|fb|meta|threads|tiktok|t\.me|telegram|youtube|youtu|google|apple|whatsapp|wa\.me|cdninstagram|fbcdn|twitter|x)\.[a-z.]+$/i;

/** Распаковать служебные переадресации соцсетей (l.instagram.com/?u=, l.facebook.com/l.php?u=). */
export function unwrapSocialRedirect(href: string): string | null {
  try {
    const u = new URL(href);
    if (/^l\.(instagram|facebook)\.com$/.test(u.hostname) || u.hostname === "lm.facebook.com") {
      const target = u.searchParams.get("u") ?? u.searchParams.get("target") ?? u.searchParams.get("url");
      return target ? new URL(target).toString() : null;
    }
    if (/(^|\.)tiktok\.com$/.test(u.hostname) && u.pathname.includes("/link/") && u.searchParams.get("target")) return new URL(u.searchParams.get("target")!).toString();
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

const DOMAIN_IN_TEXT = /(?<![\p{L}\p{N}_@.-])((?:https?:\/\/)?(?:www\.)?(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:[\p{L}]{2,63}|xn--[a-z0-9-]{2,59})(?::\d{1,5})?(?:\/[^\s"'<>)]*)?)(?![\p{L}\p{N}_-])/giu;

/** Внешние ссылки профиля: из ссылок страницы и из текста описания. */
export function profileLinks(raw: Pick<SocialRaw, "url" | "headerText" | "links">): string[] {
  const own = hostOf(raw.url) ?? "";
  const out = new Set<string>();
  const add = (url: string) => out.add(url.replace(/\/$/, ""));
  for (const href of raw.links) {
    const u = unwrapSocialRedirect(href);
    if (!u) continue;
    const h = hostOf(u) ?? "";
    if (!h || h === own || SKIP_HOSTS.test(h) || classifyUrl(u).kind === "social" || isNonBusinessLink(u)) continue;
    add(u);
  }
  // Удаляем email целиком: иначе из name@company.ua регулярное выражение извлечёт company.ua.
  const bio = raw.headerText.replace(/[^\s<>]+@[a-z0-9.-]+\.[a-z]{2,}/gi, " ");
  for (const m of bio.matchAll(DOMAIN_IN_TEXT)) {
    const v = m[1].replace(/[.,;:!?]+$/, "");
    const url = /^https?:/i.test(v) ? v : `https://${v}`;
    const h = hostOf(url) ?? "";
    if (h && !SKIP_HOSTS.test(h) && classifyUrl(url).kind !== "social" && !isNonBusinessLink(url)) {
      try { add(new URL(url).toString()); } catch { /* Некорректная подпись — не ссылка. */ }
    }
  }
  return [...out].slice(0, 10);
}

/** Профили в шапке сохраняем отдельно: они не являются внешними сайтами. */
export function profileSocialLinks(raw: Pick<SocialRaw, "url" | "headerText" | "links">): string[] {
  const own = socialProfileUrl(raw.url);
  const textLinks = [...raw.headerText.replace(/[^\s<>]+@[a-z0-9.-]+\.[a-z]{2,}/gi, " ").matchAll(DOMAIN_IN_TEXT)]
    .map((match) => /^https?:/i.test(match[1]) ? match[1] : `https://${match[1]}`);
  return [...new Set([...raw.links, ...textLinks].flatMap((href) => {
    const url = unwrapSocialRedirect(href.replace(/[.,;:!?]+$/, ""));
    const profile = url && socialProfileUrl(url);
    return profile && profile !== own ? [profile] : [];
  }))];
}

function withLang(url: string, lang: string) {
  try {
    const u = new URL(url);
    u.searchParams.set("hl", lang);
    return u.toString();
  } catch {
    return url;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


export function createLocalAdapters(session: BrowserSession, settings: Settings, engine: WebSearchEngine = webSearchEngine()): AdapterSet {
  session.delayMs = Math.round(settings.browser.actionDelaySec * 1000);
  const lang = settings.browser.mapsLanguage;

  const maps: BusinessSearchAdapter = {
    id: "local_maps",
    label: "Google Maps",
    requestPriceUsd: null,
    sequential: true,
    source: SOURCE,
    availability() {
      const b = detectBrowser();
      return b.available ? { ok: true, label: b.label } : { ok: false, label: "Браузер не найден", reason: b.label };
    },
    async search({ city, category, limit, skip }, ctx: RunContext): Promise<CandidateRef[]> {
      checkActive(ctx);
      const page = await session.page("maps", ctx);
      const url = `https://www.google.com/maps/search/${encodeURIComponent(`${category} ${city}`)}?hl=${lang}`;
      await session.goto(page, url, ctx);

      // Ждем результаты: список, одиночную карточку или препятствие.
      let state: ListState | null = null;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        checkActive(ctx);
        if (ctx.shouldStop()) return [];
        if (await session.gate(page, ctx)) continue;
        state = (await page.evaluate(LIST_JS)) as ListState;
        if (state && (state.hasFeed || state.isPlace)) break;
        await sleep(500);
      }
      if (!state || (!state.hasFeed && !state.isPlace)) {
        throw new Error("Google Maps не показал результаты поиска за 20 секунд");
      }

      const refs = new Map<string, CandidateRef>();
      const skipped = new Set<string>();
      const add = (href: string, name: string) => {
        const key = placeKeyFromUrl(href);
        if (refs.has(key) || skipped.has(key)) return;
        if (skip?.(key)) {
          skipped.add(key); // уже исключен ранее — не занимает место в лимите
          return;
        }
        refs.set(key, { source: SOURCE, sourceId: key, name: name || "Без названия", category, city, mapsUrl: canonicalMapsUrl(href) });
      };
      if (state.isPlace && !state.hasFeed) {
        add(state.url, "");
        return [...refs.values()];
      }
      let stale = 0;
      for (let i = 0; i < 40 && refs.size < limit && !ctx.shouldStop(); i++) {
        checkActive(ctx);
        const before = refs.size + skipped.size;
        for (const it of state.items) if (!it.sponsored) add(it.href, it.name); // рекламные карточки не берем
        if (refs.size >= limit || state.end) break;
        stale = refs.size + skipped.size === before ? stale + 1 : 0;
        if (stale >= 3) break; // Google больше не догружает — выдача ограничена
        await page.evaluate(SCROLL_JS);
        await sleep(Math.max(1200, session.delayMs));
        checkActive(ctx);
        if (await session.gate(page, ctx)) continue;
        state = (await page.evaluate(LIST_JS)) as ListState;
      }
      return [...refs.values()].slice(0, limit);
    },
    async details(ref, ctx): Promise<Candidate> {
      checkActive(ctx);
      const page = await session.page("maps", ctx);
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        checkActive(ctx);
        try {
          await session.goto(page, withLang(ref.mapsUrl ?? "", lang), ctx);
          await page.waitForSelector('div[role="main"] h1', { timeout: 15_000 });
          await page.waitForSelector("div.F7nice", { timeout: 4_000 }).catch(() => {});
          await sleep(400);
          checkActive(ctx);
          const raw = (await page.evaluate(DETAILS_JS)) as DetailsRaw;
          if (!raw.name) throw new Error("Не удалось прочитать название в карточке");
          return candidateFromDetails(raw, ref);
        } catch (e) {
          checkActive(ctx);
          lastErr = e;
          if (await session.gate(page, ctx)) continue;
        }
      }
      throw new Error(`Карточку Google Maps не удалось прочитать: ${(lastErr as Error)?.message?.split("\n")[0] ?? "неизвестная ошибка"}`);
    },
  };

  const google: WebSearchAdapter = {
    id: "local_google",
    label: "Поиск Google в Chrome",
    requestPriceUsd: null,
    availability() {
      const b = detectBrowser();
      return b.available ? { ok: true, label: "Поиск Google в Chrome" } : { ok: false, label: "Веб-поиск недоступен", reason: b.label };
    },
    async search(query, ctx): Promise<WebResult[]> {
      checkActive(ctx);
      const page = await session.page("search", ctx);
      const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=${lang}&num=10&pws=0`;
      await session.goto(page, url, ctx);
      await page.waitForSelector("#rso, #search, #topstuff, #botstuff", { timeout: 15_000 }).catch(() => {});
      checkActive(ctx);
      // Окно cookies или «Я не робот» — ждём действия пользователя в этом же окне Chrome.
      if (await session.gate(page, ctx)) {
        await session.goto(page, url, ctx);
        await page.waitForSelector("#rso, #search, #topstuff, #botstuff", { timeout: 15_000 }).catch(() => {});
      }
      return searchResults((await page.evaluate(GOOGLE_RESULTS_JS)) as SearchRows, googleResultUrl);
    },
  };

  const ddg: WebSearchAdapter = {
    id: "local_ddg",
    label: "DuckDuckGo в браузере",
    requestPriceUsd: null,
    availability() {
      const b = detectBrowser();
      return b.available ? { ok: true, label: "DuckDuckGo в браузере" } : { ok: false, label: "Веб-поиск недоступен", reason: b.label };
    },
    async search(query, ctx): Promise<WebResult[]> {
      checkActive(ctx);
      const page = await session.page("search", ctx);
      await session.goto(page, `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, ctx);
      await page.waitForSelector(".result__a, .no-results, .no-results__message", { timeout: 15_000 }).catch(() => {});
      checkActive(ctx);
      if (await session.gate(page, ctx)) {
        await session.goto(page, `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, ctx);
      }
      const data = (await page.evaluate(`(() => {
        const rows = [...document.querySelectorAll(".result")]
        .filter((r) => !r.classList.contains("result--ad"))
        .map((r) => { const a = r.querySelector("a.result__a"); const sn = r.querySelector(".result__snippet");
          return a ? { href: a.getAttribute("href"), title: a.innerText, snippet: sn ? sn.innerText : "" } : null; })
        .filter(Boolean);
        const noResults = document.querySelector('.no-results, .no-results__message');
        const message = noResults ? noResults.textContent || "" : "";
        return { rows, explicitNoResults: /(no results|nothing found|результат.*не найден|ничего не найден|нічого не знайден|результатів не знайден)/i.test(message) };
      })()`)) as SearchRows;
      return searchResults(data, unwrapDdgHref);
    },
  };

  const social: SocialAdapter = {
    id: "local_social",
    label: "Соцсеть из карточки",
    availability() {
      const b = detectBrowser();
      return b.available ? { ok: true, label: "Доступно" } : { ok: false, label: "Недоступно", reason: b.label };
    },
    async inspect(url, biz, ctx): Promise<SocialProfile> {
      checkActive(ctx);
      const network = socialNetworkOf(hostOf(url) ?? "") ?? "Соцсеть";
      const page = await session.page("social", ctx);
      let raw: SocialRaw | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        checkActive(ctx);
        await session.goto(page, url, ctx);
        await sleep(2500); // профиль догружается скриптами
        checkActive(ctx);
        raw = (await page.evaluate(SOCIAL_JS)) as SocialRaw;
        const content = raw.headerText.replace(/\s+/g, " ").trim();
        // Вход обязателен: форма входа вместо профиля — ждем, пока пользователь войдет сам.
        if (raw.hasLoginForm && content.length < 80) {
          await ctx.waitForUser(new ActionRequiredError("signin", `${network} требует вход: войдите в свой аккаунт в окне браузера`), async () => {
            checkActive(ctx);
            const r = (await page.evaluate(SOCIAL_JS)) as SocialRaw;
            return !r.hasLoginForm || r.headerText.replace(/\s+/g, " ").trim().length >= 80;
          });
          continue;
        }
        break;
      }
      if (!raw) throw new Error("Профиль не загрузился");
      const base: SocialProfile = {
        network,
        url,
        ownership: "unconfirmed",
        ownershipSignals: [],
        meaningfulPosts: null,
        lastPostAt: null,
        accessible: true,
        links: [],
      };
      if (UNAVAILABLE.test(`${raw.title}\n${raw.bodyText.slice(0, 600)}`)) {
        return { ...base, accessible: false, note: "Профиль недоступен или удален" };
      }
      if (!raw.hasProfileContent || !raw.headerText.trim()) return { ...base, accessible: false, note: "Описание и контакты профиля не удалось прочитать" };
      const own = checkOwnership({ title: raw.title, description: "", text: raw.headerText, links: [], ogType: "", hasArticleTag: false }, raw.url, biz);
      const links = profileLinks(raw);
      let recentPosts: SocialPost[] = latestSocialPosts(raw.recentPosts ?? [], network);
      let contentNote: string | undefined;
      if (network === "Instagram") {
        // Закреплённые записи могут быть старыми: сравниваем даты с первыми
        // тремя обычными, затем оставляем только три наиболее свежих.
        for (const post of raw.postLinks ?? []) {
          checkActive(ctx);
          try {
            await session.goto(page, post.url, ctx);
            await sleep(1200);
            checkActive(ctx);
            const parsed = await page.evaluate(INSTAGRAM_POST_JS) as SocialPost;
            const publishedAt = parsed.publishedAt && Number.isFinite(Date.parse(parsed.publishedAt)) ? parsed.publishedAt : null;
            const samePost = new URL(parsed.url).pathname.replace(/\/$/, "") === new URL(post.url).pathname.replace(/\/$/, "");
            if (samePost && (parsed.caption?.trim() || publishedAt) && (!post.pinned || publishedAt)) {
              recentPosts.push({ url: post.url, caption: parsed.caption?.trim() ?? "", publishedAt });
            }
          } catch (error) {
            checkActive(ctx);
            if (error instanceof ActionRequiredError || error instanceof StopRequestedError) throw error;
            contentNote = "Часть публикаций не удалось прочитать";
          }
        }
        recentPosts.sort((a, b) => (b.publishedAt ? Date.parse(b.publishedAt) : 0) - (a.publishedAt ? Date.parse(a.publishedAt) : 0));
        if (recentPosts.length < 3) contentNote = "Доступны тексты менее трёх публикаций";
      }
      if (network === "Telegram") {
        // Публичная лента канала доступна по /s/, обычная карточка её не содержит.
        const profile = socialProfileUrl(raw.url);
        if (profile) {
          checkActive(ctx);
          try {
            const feed = await session.page("social-feed", ctx);
            await session.goto(feed, profile.replace("https://t.me/", "https://t.me/s/"), ctx);
            checkActive(ctx);
            recentPosts = latestSocialPosts(await feed.evaluate(TELEGRAM_POSTS_JS) as SocialPost[], network);
          } catch (error) {
            checkActive(ctx);
            if (error instanceof ActionRequiredError || error instanceof StopRequestedError) throw error;
            contentNote = "Публичную ленту Telegram не удалось прочитать";
          }
        }
      }
      return { ...base, url: socialProfileUrl(raw.url) ?? url, ownership: own.confirmed ? "confirmed" : "unconfirmed",
        ownershipSignals: own.signals, links, socialLinks: profileSocialLinks(raw), bio: raw.bio?.trim(), recentPosts: recentPosts.slice(0, 3), contentNote,
        note: links.length ? `Ссылок в описании профиля: ${links.length}` : "В прочитанном описании профиля нет ссылок на сайт" };
    },
  };

  return {
    mode: "real",
    businessSearch: maps,
    webSearch: engine === "duckduckgo" ? ddg : google,
    pageFetcher, // найденные страницы загружаются с защитой от обращения к локальной сети
    social,
  };
}

export type { Page };
