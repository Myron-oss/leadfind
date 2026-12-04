import type { LinkKind } from "./types";

// Классификация ссылок по адресу. Это первый, «дешевый» этап: для части
// доменов назначение очевидно (соцсеть, Taplink, конструктор). Для меню и
// неизвестных доменов окончательное решение принимает анализ содержимого
// страницы (см. page-analysis.ts) — оцениваем назначение, а не только домен.

const SOCIAL_HOSTS = [
  "instagram.com",
  "facebook.com",
  "fb.com",
  "vk.com",
  "vk.ru",
  "ok.ru",
  "t.me",
  "telegram.me",
  "wa.me",
  "whatsapp.com",
  "api.whatsapp.com",
  "tiktok.com",
  "youtube.com",
  "youtu.be",
  "x.com",
  "twitter.com",
  "threads.net",
  "threads.com",
  "dzen.ru",
  "pinterest.com",
  "linkedin.com",
  "bsky.app",
  "snapchat.com",
  "max.ru",
  "viber.com",
];

const LINK_IN_BIO_HOSTS = [
  "taplink.cc",
  "taplink.ws",
  "taplink.ru",
  "linktr.ee",
  "linktree.com",
  "lnk.bio",
  "hipolink.me",
  "hipolink.net",
  "msha.ke",
  "bio.link",
  "beacons.ai",
  "campsite.bio",
  "solo.to",
  "mssg.me",
  "linkin.bio",
  "tap.bio",
  "flow.page",
  "carrd.co",
  "allmylinks.com",
  "lnkfi.re",
];

/** Конструкторы и бесплатные поддомены: любая страница бизнеса там — сайт. */
const CONSTRUCTOR_SUFFIXES = [
  "tilda.ws",
  "tilda.cc",
  "wixsite.com",
  "wix.com",
  "editorx.io",
  "webflow.io",
  "squarespace.com",
  "weebly.com",
  "ucoz.ru",
  "ucoz.net",
  "narod.ru",
  "business.site",
  "sites.google.com",
  "nethouse.ru",
  "flexbe.com",
  "flexbe.online",
  "notion.site",
  "framer.website",
  "framer.ai",
  "jimdosite.com",
  "jimdo.com",
  "wordpress.com",
  "blogspot.com",
  "github.io",
  "netlify.app",
  "vercel.app",
  "pages.dev",
  "mya5.ru",
  "ru.net",
  "craftum.io",
  "ukit.me",
  "umi.ru",
  "lpmotor.ru",
  "lpgenerator.ru",
  "ecwid.com",
  "insales.ru",
  "myshopify.com",
  "bitrix24.site",
  "bitrix24.shop",
  "yclients.com", // онлайн-запись с полноценной страницей компании — проверяется по содержимому
];

const MARKETPLACE_STORE_PATTERNS: { host: string; path: RegExp }[] = [
  { host: "prom.ua", path: /^\/(ua\/)?c\d+/i },
  { host: "rozetka.com.ua", path: /^\/(ua\/)?seller\//i },
  { host: "olx.ua", path: /^\/(uk\/)?(shop|list\/user)\//i },
  { host: "epicentrk.ua", path: /^\/(ua\/)?shop\/seller/i },
  { host: "ozon.ru", path: /^\/(seller|brand)\//i },
  { host: "wildberries.ru", path: /^\/(seller|brands)\//i },
  { host: "wb.ru", path: /^\/(seller|brands)\//i },
  { host: "market.yandex.ru", path: /^\/(business|store|shop)/i },
  { host: "avito.ru", path: /^\/(brands|user)\//i },
  { host: "etsy.com", path: /^\/shop\//i },
  { host: "amazon.com", path: /^\/(stores|shops)\//i },
  { host: "megamarket.ru", path: /^\/shop\//i },
  { host: "aliexpress.ru", path: /^\/store\//i },
  { host: "aliexpress.com", path: /^\/store\//i },
];

const DIRECTORY_HOSTS = [
  "ratelist.top",
  "wanderlog.com",
  "mesta.com.ua",
  "jpnumber.com", // поиск телефонных номеров и отзывы о звонках
  "smartinfo.com.ua",
  "restaurantguru.com",
  "restaurantguru.ru",
  "kyivfood.com",
  "tomato.ua",
  "2gis.ua",
  "ua-region.com.ua",
  "ua-region.info",
  "rating.ua",
  "2gis.ru",
  "2gis.com",
  "2gis.kz",
  "zoon.ru",
  "yell.ru",
  "flamp.ru",
  "tripadvisor.com",
  "tripadvisor.ru",
  "restoclub.ru",
  "yelp.com",
  "foursquare.com",
  "spr.ru",
  "orgpage.ru",
  "list-org.com",
  "rusprofile.ru",
  "afisha.ru",
  "prodoctorov.ru",
];

const MAPS_PATTERNS: { host: string; path?: RegExp }[] = [
  { host: "maps.google.com" },
  { host: "maps.app.goo.gl" },
  { host: "goo.gl", path: /^\/maps/i },
  { host: "google.com", path: /^\/maps/i },
  { host: "yandex.ru", path: /^\/maps/i },
  { host: "yandex.com", path: /^\/maps/i },
];

/** Сервисы электронного / QR-меню и доставки. Назначение уточняется по содержимому. */
const MENU_HOSTS = [
  "menu.ps.me",
  "choiceqr.com",
  "glovoapp.com",
  "boltfood.ua",
  "food.bolt.eu",
  "eda.yandex.ru",
  "market-delivery.yandex.ru",
  "deliveryclub.ru",
  "menu.ru",
  "qr-menu.ru",
  "menuqr.ru",
  "menu.app",
  "menuonline.ru",
  "tapmenu.ru",
  "e-menu.app",
  "menu-online.app",
  "chibbis.ru",
  "starterapp.ru",
];

const MEDIA_HOSTS = [
  "pravda.com.ua",
  "unian.ua",
  "unian.net",
  "rbc.ua",
  "korrespondent.net",
  "liga.net",
  "nv.ua",
  "tsn.ua",
  "ain.ua",
  "dou.ua",
  "ria.ru",
  "tass.ru",
  "rbc.ru",
  "kommersant.ru",
  "lenta.ru",
  "vc.ru",
  "habr.com",
  "pikabu.ru",
  "fontanka.ru",
  "the-village.ru",
  "wikipedia.org",
  "medium.com",
];

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function hostMatches(host: string, base: string) {
  return host === base || host.endsWith("." + base);
}

export interface UrlClassification {
  kind: LinkKind;
  /** Нужно ли подтвердить назначение по содержимому страницы. */
  needsContent: boolean;
  network?: string;
  reason: string;
}

export function socialNetworkOf(host: string): string | null {
  const map: [string, string][] = [
    ["instagram.com", "Instagram"],
    ["facebook.com", "Facebook"],
    ["fb.com", "Facebook"],
    ["vk.com", "VK"],
    ["vk.ru", "VK"],
    ["ok.ru", "Одноклассники"],
    ["t.me", "Telegram"],
    ["telegram.me", "Telegram"],
    ["wa.me", "WhatsApp"],
    ["whatsapp.com", "WhatsApp"],
    ["api.whatsapp.com", "WhatsApp"],
    ["tiktok.com", "TikTok"],
    ["youtube.com", "YouTube"],
    ["youtu.be", "YouTube"],
    ["x.com", "X"],
    ["twitter.com", "X"],
    ["threads.net", "Threads"],
    ["threads.com", "Threads"],
    ["dzen.ru", "Дзен"],
    ["pinterest.com", "Pinterest"],
    ["linkedin.com", "LinkedIn"],
    ["bsky.app", "Bluesky"],
    ["snapchat.com", "Snapchat"],
    ["max.ru", "MAX"],
    ["viber.com", "Viber"],
  ];
  for (const [base, name] of map) if (hostMatches(host, base)) return name;
  return null;
}

export function classifyUrl(rawUrl: string): UrlClassification {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { kind: "unknown", needsContent: false, reason: "Некорректный адрес" };
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname || "/";

  if (/\.pdf$/i.test(path)) {
    return { kind: "pdf_menu", needsContent: false, reason: "PDF-документ (меню, прайс)" };
  }
  for (const p of MAPS_PATTERNS) {
    if (hostMatches(host, p.host) && (!p.path || p.path.test(path))) {
      return { kind: "maps", needsContent: false, reason: "Ссылка на карты" };
    }
  }
  if (SOCIAL_HOSTS.some((h) => hostMatches(host, h))) {
    return { kind: "social", needsContent: false, network: socialNetworkOf(host) ?? undefined, reason: "Профиль соцсети или мессенджера" };
  }
  if (LINK_IN_BIO_HOSTS.some((h) => hostMatches(host, h))) {
    return { kind: "link_in_bio", needsContent: false, reason: `Презентационная страница (${host})` };
  }
  for (const p of MARKETPLACE_STORE_PATTERNS) {
    if (hostMatches(host, p.host) && p.path.test(path)) {
      return { kind: "marketplace_store", needsContent: false, reason: `Страница магазина на маркетплейсе (${host})` };
    }
  }
  if (DIRECTORY_HOSTS.some((h) => hostMatches(host, h))) {
    return { kind: "directory", needsContent: false, reason: `Карточка справочника (${host})` };
  }
  if (MEDIA_HOSTS.some((h) => hostMatches(host, h))) {
    return { kind: "media", needsContent: false, reason: `Публикация в СМИ / медиа (${host})` };
  }
  if (MENU_HOSTS.some((h) => hostMatches(host, h))) {
    return { kind: "menu", needsContent: true, reason: `Сервис электронного меню (${host}) — назначение уточняется по содержимому` };
  }
  if (CONSTRUCTOR_SUFFIXES.some((h) => hostMatches(host, h))) {
    // yclients и подобные сервисы записи: оцениваем по содержимому, но по умолчанию — сайт.
    return { kind: "constructor", needsContent: true, reason: `Конструктор / бесплатный поддомен (${host})` };
  }
  return { kind: "website", needsContent: true, reason: `Собственный домен (${host})` };
}

/** Нормализация для сопоставления и дедупликации. */
const NAME_STOP = new Set(["ооо", "ип", "зао", "оао", "пао", "llc", "ltd"]);
const ADDR_MAP: Record<string, string> = {
  вулиця: "ул", вул: "ул", street: "ул", st: "ул",
  провулок: "пер", пров: "пер", lane: "пер",
  avenue: "пр", ave: "пр", площа: "пл", майдан: "пл",
  набережна: "наб", набережная: "наб", узвіз: "узв", проїзд: "проезд",
  улица: "ул", ул: "ул", проспект: "пр", просп: "пр", пр: "пр", "пр-т": "пр",
  переулок: "пер", пер: "пер", бульвар: "бул", б: "бул", бул: "бул", шоссе: "ш", ш: "ш",
  площадь: "пл", пл: "пл", дом: "", д: "", корпус: "к", корп: "к", к: "к", строение: "с", стр: "с",
  город: "", г: "", місто: "", м: "", россия: "", україна: "", украина: "", ukraine: "",
  киев: "київ", kyiv: "київ", kiev: "київ",
};

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»"'`’“”]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export function normName(s: string | null | undefined): string {
  if (!s) return "";
  return tokens(s).filter((t) => !NAME_STOP.has(t)).join(" ");
}

export function normPhone(s: string | null | undefined): string {
  if (!s) return "";
  let d = s.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("8")) d = "7" + d.slice(1);
  if (d.length === 10 && d.startsWith("0")) d = "38" + d; // украинский местный формат 0XX XXX XX XX
  return d.length >= 7 ? d : "";
}

export function normAddress(s: string | null | undefined): string {
  if (!s) return "";
  return tokens(s.replace(/(^|[^\p{L}])пр[-–]т(?=$|[^\p{L}])/giu, "$1пр"))
    .filter((t) => !/^\d{5,6}$/.test(t)) // украинский / международный почтовый индекс
    .map((t) => (t in ADDR_MAP ? ADDR_MAP[t] : t))
    .filter(Boolean)
    .join(" ");
}
