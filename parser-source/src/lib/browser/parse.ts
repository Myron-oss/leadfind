// Разбор данных, прочитанных из окна браузера. Чистые функции без Playwright —
// покрыты тестами для разных языков интерфейса и форматов чисел.

import type { Candidate } from "../types";

const SPACES = /[\s   ']/g;

/** Рейтинг: «4,6», «4.6», «4,6 звезды», «Rated 4.6 out of 5». Вне диапазона 1–5 — null. */
export function parseRating(text: string | null | undefined): number | null {
  if (!text) return null;
  const dec = text.match(/(?<!\d)(\d)[.,](\d)(?!\d)/);
  const v = dec ? Number(`${dec[1]}.${dec[2]}`) : Number(text.match(/(?:^|[^\d.,])([1-5])(?:[^\d.,]|$)/)?.[1] ?? NaN);
  return Number.isFinite(v) && v >= 1 && v <= 5 ? v : null;
}

const MULT: [RegExp, number][] = [
  [/^(тыс|тис|k|к)/i, 1000],
  [/^(млн|m)/i, 1_000_000],
];

/**
 * Число из подписи: «1 234», «1,234», «1.234», «(1 205)», «1,2 тыс.», «12 тис.», «1.2K».
 * Целые числа с разделителями разрядов собираются; дробь допустима только с множителем.
 */
export function parseCount(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = text.match(/(\d[\d\s   '.,]*)\s*(тыс\.?|тис\.?|млн\.?|k|K|к|M)?/);
  if (!m) return null;
  const raw = m[1].replace(SPACES, "").replace(/[.,]$/, "");
  const suffix = m[2];
  if (suffix) {
    const mult = MULT.find(([re]) => re.test(suffix))?.[1] ?? 1;
    const num = Number(raw.replace(",", "."));
    return Number.isFinite(num) ? Math.round(num * mult) : null;
  }
  // Без множителя: «1,234» и «1.234» — разряды, а не дробь (отзывы — целые).
  const digits = raw.replace(/[.,]/g, "");
  if (!/^\d+$/.test(digits)) return null;
  return Number(digits);
}

const REVIEW_WORD = /(отзыв|відгук|review|recenz|opini)/i;
const PHOTO_WORD = /(фото|photo|світлин|знімк|зображ|image)/i;

/**
 * Число отзывов из подписей блока рейтинга. Подписи с фотографиями пропускаются,
 * чтобы количество фото не было принято за отзывы.
 */
export function parseReviewsCount(labels: string[], blockText: string): number | null {
  for (const l of labels) {
    if (!REVIEW_WORD.test(l) || PHOTO_WORD.test(l)) continue;
    // Берем число, стоящее непосредственно перед словом «отзыв/review».
    const m = l.match(/(\d[\d\s   '.,]*\s*(?:тыс\.?|тис\.?|млн\.?|k|K|к|M)?)\s*(?:отзыв|відгук|review)/i);
    const v = parseCount(m ? m[1] : l.replace(/^[^(]*?(\d)/, "$1"));
    if (v != null) return v;
  }
  // Запасной вариант: «(1 205)» в тексте блока рейтинга.
  const p = blockText.match(/\(([\d\s   '.,]+(?:\s*(?:тыс\.?|тис\.?|k|K|к))?)\)/);
  if (p) return parseCount(p[1]);
  return null;
}

/** Признак «нет отзывов» в шапке карточки. */
export function hasNoReviews(text: string): boolean {
  return /(Нет отзывов|Отзывов пока нет|No reviews|Немає відгуків|Відгуків ще немає)/i.test(text);
}

/** «Адрес: вул. Хрещатик, 1» → «вул. Хрещатик, 1». */
export function cleanLabel(label: string | null | undefined): string | null {
  if (!label) return null;
  const v = label.replace(/^\s*[^:]{1,25}:\s*/, "").replace(/\s+/g, " ").trim();
  return v || null;
}

/** data-item-id="phone:tel:+380441234567" → «+380441234567». */
export function phoneFromItemId(id: string | null | undefined, label?: string | null): string | null {
  if (id) {
    const m = id.match(/^phone:tel:(.+)$/);
    if (m) return decodeURIComponent(m[1]);
  }
  return cleanLabel(label);
}

/** Ссылки Google вида /url?q=… разворачиваются в исходный адрес. */
export function unwrapGoogleUrl(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, "https://www.google.com");
    if (/(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === "/url") {
      return u.searchParams.get("q") ?? u.searchParams.get("url");
    }
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Стабильный ключ места из ссылки Google Maps: ftid (0x…:0x…), place_id (ChIJ…) или путь. */
export function placeKeyFromUrl(href: string): string {
  const ftid = href.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
  if (ftid) return `ftid:${ftid[1].toLowerCase()}`;
  const pid = href.match(/!19s(ChIJ[\w-]+)/);
  if (pid) return `pid:${pid[1]}`;
  try {
    const u = new URL(href);
    return `path:${decodeURIComponent(u.pathname).split("/data=")[0].toLowerCase()}`;
  } catch {
    return `raw:${href}`;
  }
}

/** Канонический адрес карточки: без параметров интерфейса. */
export function canonicalMapsUrl(href: string): string {
  try {
    const u = new URL(href);
    u.search = "";
    return u.toString();
  } catch {
    return href;
  }
}

export function businessStatusFromText(text: string): Candidate["businessStatus"] {
  if (/(Закрыто навсегда|Больше не работает|Permanently closed|Остаточно закрито|Зачинено назавжди|Більше не працює)/i.test(text)) return "CLOSED_PERMANENTLY";
  if (/(Временно закрыто|Temporarily closed|Тимчасово закрито|Тимчасово зачинено)/i.test(text)) return "CLOSED_TEMPORARILY";
  return null;
}

/** Ссылка выдачи DuckDuckGo (//duckduckgo.com/l/?uddg=…) → исходный адрес. Рекламу — null. */
export function unwrapDdgHref(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, "https://duckduckgo.com");
    if (u.hostname.endsWith("duckduckgo.com")) {
      if (u.pathname.startsWith("/y.js")) return null; // реклама
      const target = u.searchParams.get("uddg");
      if (!target) return null;
      const t = new URL(target);
      if (t.hostname.endsWith("duckduckgo.com") && t.pathname.startsWith("/y.js")) return null;
      return t.toString();
    }
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export interface PageProbe {
  url: string;
  title: string;
  text: string;
  captchaFrame: boolean;
}

export interface Obstacle {
  kind: "captcha" | "consent" | "signin" | "blocked";
  message: string;
}

/** Признаки CAPTCHA, обязательного входа, окна согласия или блокировки на странице. */
export function detectObstacle(p: PageProbe): Obstacle | null {
  let host = "";
  let path = "";
  try {
    const u = new URL(p.url);
    host = u.hostname;
    path = u.pathname;
  } catch {
    /* about:blank и т.п. */
  }
  if (/(^|\.)consent\.(google|youtube)\./.test(host)) {
    return { kind: "consent", message: "Google просит выбрать настройки cookies" };
  }
  if (/(^|\.)accounts\.google\./.test(host)) {
    return { kind: "signin", message: "Google требует вход в аккаунт" };
  }
  if (/(^|\.)instagram\.com$/.test(host) && /^\/(accounts\/login|challenge)/.test(path)) {
    return { kind: "signin", message: "Instagram требует вход: войдите в свой аккаунт в окне браузера" };
  }
  if (/(^|\.)facebook\.com$/.test(host) && /^\/(login|checkpoint)/.test(path)) {
    return { kind: "signin", message: "Facebook требует вход: войдите в свой аккаунт в окне браузера" };
  }
  if (/(^|\.)tiktok\.com$/.test(host) && /^\/login/.test(path)) {
    return { kind: "signin", message: "TikTok требует вход: войдите в свой аккаунт в окне браузера" };
  }
  if ((/(^|\.)google\./.test(host) && path.startsWith("/sorry")) || p.captchaFrame) {
    return { kind: "captcha", message: "Показана проверка «Я не робот» (CAPTCHA)" };
  }
  const t = `${p.title}\n${p.text}`;
  if (/(unusual traffic|необычный трафик|незвичайний трафік|automated queries|автоматически(е|х) запрос)/i.test(t)) {
    return { kind: "captcha", message: "Источник обнаружил необычный трафик и просит подтверждение" };
  }
  if (/duckduckgo\./.test(host) && /(bots use DuckDuckGo|anomaly|Unfortunately, bots)/i.test(t)) {
    return { kind: "captcha", message: "DuckDuckGo просит подтвердить, что вы не робот" };
  }
  if (/(Access denied|Доступ запрещен|Доступ заборонено|Error 429|Too Many Requests)/i.test(p.title)) {
    return { kind: "blocked", message: "Источник временно ограничил доступ" };
  }
  return null;
}
