import type { LinkKind } from "./types";
import { normAddress, normName, normPhone } from "./classify";

// Анализ содержимого страницы. Работает только с признаками текста:
// HTML не исполняется, «инструкции» внутри страницы игнорируются.

export interface PageFacts {
  title: string;
  description: string;
  text: string; // нормализованный видимый текст (обрезан)
  links: string[];
  ogType: string;
  hasArticleTag: boolean;
}

function decodeEntities(s: string): string {
  const codePoint = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : "�";
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, d) => codePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => codePoint(parseInt(h, 16)));
}

export function extractFacts(html: string, baseUrl: string): PageFacts {
  const title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim()).slice(0, 300);
  const description = decodeEntities(
    html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? "",
  ).slice(0, 500);
  const ogType = (html.match(/<meta[^>]+property=["']og:type["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? "").toLowerCase();
  const hasArticleTag = /<article[\s>]/i.test(html);
  const links: string[] = [];
  for (const m of html.matchAll(/<a\s[^>]*href=["']([^"'#][^"']*)["']/gi)) {
    try {
      const u = new URL(decodeEntities(m[1]), baseUrl);
      if (u.protocol === "http:" || u.protocol === "https:") links.push(u.toString());
    } catch {
      /* пропускаем */
    }
    if (links.length > 300) break;
  }
  const text = decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60_000);
  return { title, description, text, links: [...new Set(links)], ogType, hasArticleTag };
}

// Разделы презентационной страницы: русский, украинский, английский.
const PRESENTATION_SECTIONS: [string, RegExp][] = [
  ["о нас", /(?:^|[^а-яёіїє])(?:о нас|про нас)(?:[^а-яёіїє]|$)|о компании|про компанію|наша история|наша історія|about us|(?:^|\W)about(?:\W|$)/i],
  ["контакты", /контакты|контакти|contacts?(?:\W|$)/i],
  ["адреса", /наши адреса|наші адреси|адреси|locations|our stores/i],
  ["галерея", /галерея|фотографии интерьера|портфолио|наши работы|gallery|portfolio/i],
  ["отзывы", /отзывы|відгуки|reviews|testimonials/i],
  ["услуги", /услуги|послуги|наши процедуры|прайс-лист|services/i],
  ["команда", /команда|наши мастера|наші майстри|наши специалисты|our team/i],
  ["бронирование / запись", /забронировать|забронювати|бронирование|бронювання|записаться|записатися|онлайн-запись|book a table|reservation/i],
  ["вакансии", /вакансии|вакансії|careers|jobs/i],
  ["акции", /акции|акції|спецпредложения|special offers/i],
  ["блог / новости", /(?:^|[^а-яёіїє])блог(?:[^а-яёіїє]|$)|новости|новини|(?:^|\W)blog(?:\W|$)|(?:^|\W)news(?:\W|$)/i],
  ["доставка и оплата", /доставка и оплата|доставка і оплата|условия доставки|умови доставки|delivery/i],
];

const STORE_PATTERNS = /в корзину|оформить заказ|каталог товаров|корзина|артикул|у кошик|кошик|оформити замовлення/gi;
const PRICE_PATTERN = /\d[\d\s]{0,6}\s?(?:грн\.?|₴|₽|руб\.?|р\.)/gi;
const CHAIN_PATTERN = /наши (?:кофейни|салоны|заведения|филиалы|адреса|точки)|все адреса|адреса заведений|выберите (?:город|филиал)|франшиза/i;

export interface PurposeResult {
  kind: LinkKind;
  sections: string[];
  priceCount: number;
  storeHits: number;
  why: string;
}

/** Несколько признаков площадки с карточками компаний; раздел «Отзывы» сам по себе недостаточен. */
export function directoryPageReason(facts: PageFacts, url: string, thirdPartySubpage: boolean): string | null {
  const text = `${facts.title} ${facts.description} ${facts.text}`;
  const platform = /(?:каталог|справочник|довідник)\s+(?:компаний|организаций|предприятий|компаній|організацій|підприємств|закладів|заведений|кафе|ресторанів|ресторанов|бізнесу)|business directory|company directory|telephone directory|телефонн(?:ый|ий)\s+(?:справочник|довідник)/i.test(text);
  const claim = /(?:это|це)\s+ваш[а-яіїє]*\s+(?:компания|организация|компанія|організація|заклад)|(?:вы|ви)\s+(?:владелец|власник)\s+(?:компании|компанії|закладу)|claim (?:this |your )?(?:business|listing)|manage this listing/i.test(text);
  const addBusiness = /добавить\s+(?:компанию|организацию|заведение)|додати\s+(?:компанію|організацію|заклад)|add (?:a |your )?(?:business|listing)/i.test(text);
  const reviews = /отзыв|відгук|reviews?/i.test(text);
  const listings = /все\s+(?:заведения|компании|организации)|усі\s+(?:заклади|компанії|організації)|схожі\s+(?:заклади|компанії)|похожие\s+(?:места|заведения|компании)|другие\s+(?:компании|заведения)|similar (?:places|businesses)|all businesses/i.test(text);
  let listingLinks = 0;
  try {
    const host = new URL(url).hostname;
    listingLinks = new Set(facts.links.filter((link) => {
      const u = new URL(link);
      return u.hostname === host && (/\/(?:place|places|firm|company|companies|listing|listings)\/[^/]+/i.test(u.pathname) || /^\/\d{4,}\/?$/.test(u.pathname));
    }).map((link) => new URL(link).pathname)).size;
  } catch { /* Некорректные адреса не являются признаком каталога. */ }
  const multipleListings = listingLinks >= 3;
  const directory =
    (platform && (claim || addBusiness || reviews || listings || thirdPartySubpage)) ||
    ((claim || addBusiness) && (listings || multipleListings || reviews)) ||
    (thirdPartySubpage && reviews && (listings || multipleListings));
  if (!directory) return null;
  const signals = [platform && "каталог компаний", (claim || addBusiness) && "управление карточками компаний",
    (listings || multipleListings) && "список других заведений", reviews && "отзывы посетителей"].filter(Boolean);
  return `Карточка на сторонней площадке: ${signals.join(", ")}`;
}

/**
 * Определить назначение страницы по содержимому.
 * hintKind — результат классификации по адресу (меню / конструктор / свой домен).
 */
export function detectPurpose(facts: PageFacts, hintKind: LinkKind): PurposeResult {
  const hay = `${facts.title} ${facts.description} ${facts.text}`;
  const sections = PRESENTATION_SECTIONS.filter(([, re]) => re.test(hay)).map(([n]) => n);
  const priceCount = (hay.match(PRICE_PATTERN) ?? []).length;
  const storeHits = (hay.match(STORE_PATTERNS) ?? []).length;

  if (facts.ogType === "article" || (facts.hasArticleTag && /автор|опубликовано|читать также/i.test(hay))) {
    return { kind: "media", sections, priceCount, storeHits, why: "Страница — публикация (статья), а не страница бизнеса" };
  }

  const menuLike = priceCount >= 3 && sections.length <= 2;
  // «Простое меню» допускается только на специализированном сервисе меню.
  // Страница на собственном домене или конструкторе — это сайт, даже если на ней в основном меню.
  if (hintKind === "menu") {
    if (menuLike && /меню|блюд|напит|позиции|позиції|menu/i.test(hay)) {
      return {
        kind: "menu",
        sections,
        priceCount,
        storeHits,
        why: `Простое меню: ${priceCount} цен, разделов презентации — ${sections.length}`,
      };
    }
  }
  if (hintKind === "menu") {
    if (sections.length >= 3) {
      return {
        kind: "website",
        sections,
        priceCount,
        storeHits,
        why: `На сервисе меню размещена полноценная страница бизнеса: ${sections.join(", ")}`,
      };
    }
    return { kind: "menu", sections, priceCount, storeHits, why: "Электронное меню без презентационных разделов" };
  }
  if (hintKind === "marketplace_store" || hintKind === "link_in_bio") {
    return { kind: hintKind, sections, priceCount, storeHits, why: hintKind === "marketplace_store" ? "Страница магазина на маркетплейсе" : "Презентационная страница со ссылками" };
  }
  if (CHAIN_PATTERN.test(hay)) {
    return { kind: "chain_branch", sections, priceCount, storeHits, why: "Страница сети с несколькими адресами / филиалами" };
  }
  if (storeHits >= 3 && priceCount >= 5) {
    return { kind: "online_store", sections, priceCount, storeHits, why: "Интернет-магазин: каталог, корзина, оформление заказа" };
  }
  return {
    kind: hintKind === "constructor" ? "constructor" : "website",
    sections,
    priceCount,
    storeHits,
    why: sections.length ? `Разделы страницы: ${sections.join(", ")}` : "Страница бизнеса",
  };
}

// Простая транслитерация для сравнения домена с названием.
const TR: Record<string, string> = {
  і: "i", ї: "yi", є: "ye", ґ: "g",
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};
export function translit(s: string): string {
  return [...s.toLowerCase()].map((c) => TR[c] ?? c).join("").replace(/[^a-z0-9]/g, "");
}

export interface OwnershipInput {
  name: string;
  phone: string | null;
  address: string | null;
  city: string;
}

export interface OwnershipResult {
  confirmed: boolean;
  signals: string[];
  conflicts: string[];
}

export interface AddressComponents { street: string; house: string }

/** Только улица с номером дома: город не может служить совпадением улицы. */
export function addressComponents(address: string | null, city = ""): AddressComponents | null {
  if (!address) return null;
  const marked = /(?:^|[\s,;])(?:вулиця|вул|улица|ул|провулок|пров|переулок|пер|проспект|просп|пр-т|бульвар|бул|набережна|набережная|площа|площадь)\.?\s+([\p{L}\d'’ʼ .-]{2,90}?)[,\s]+(\d+[a-zа-яіїє]?(?:[/-]\d+[a-zа-яіїє]?)?)(?=[\s,;.]|$)/iu.exec(address);
  if (marked) return { street: normName(marked[1]), house: marked[2].toLowerCase() };
  const english = /\b(\d+[a-z]?)\s+([\p{L}.'’ -]{2,70}?)\s+(?:street|st|road|rd|avenue|ave|lane|boulevard)\b/iu.exec(address);
  if (english) return { street: normName(english[2]), house: english[1].toLowerCase() };
  // Краткий адрес без типа улицы допускается только как отдельный компонент адреса.
  const cityNorm = normName(city);
  for (const part of address.split(/[,;\n]/)) {
    const normalized = normName(part);
    if (!normalized || normalized === cityNorm || /^(?:м|г|місто|город)\s/.test(normalized) || /^(?:тц|трц|бц|торгов|бізнес|бизнес)/.test(normalized)) continue;
    const short = /^([\p{L}'’ʼ .-]{3,70}?)\s+(\d+[a-zа-яіїє]?(?:[/-]\d+[a-zа-яіїє]?)?)$/iu.exec(part.trim());
    if (short) return { street: normName(short[1]), house: short[2].toLowerCase() };
  }
  return null;
}

function phoneNumbers(text: string): string[] {
  return [...new Set([...text.matchAll(/\+?\d[\d ()\-.\u00a0]{5,}\d/g)]
    .filter((m) => !/\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4}/.test(m[0]))
    .map((m) => ({ raw: m[0], normalized: normPhone(m[0]), before: text.slice(Math.max(0, m.index! - 20), m.index) }))
    .filter((p) => p.normalized.length >= 7 && p.normalized.length <= 15
      && (p.raw.startsWith("+") || p.normalized.length >= 10 || /тел|phone|call|моб/i.test(p.before)))
    .map((p) => p.normalized))];
}

/** Подтвердить принадлежность страницы конкретному бизнесу. */
export function checkOwnership(facts: PageFacts, url: string, biz: OwnershipInput): OwnershipResult {
  const signals: string[] = [];
  const conflicts: string[] = [];
  const hay = `${facts.title} ${facts.description} ${facts.text}`;
  const hayNorm = normName(hay);
  const phone = normPhone(biz.phone);
  const phones = phoneNumbers(hay);
  const phoneHit = !!phone && phones.some((p) => p === phone || (phone.length >= 10 && p.length >= 10 && p.slice(-10) === phone.slice(-10)));
  if (phoneHit) signals.push("совпадает телефон");
  else if (phone && phones.length) conflicts.push("указан другой телефон");

  const name = normName(biz.name);
  const nameHit = name.length >= 3 && ` ${hayNorm} `.includes(` ${name} `);
  if (nameHit) signals.push("совпадает название");

  const addr = addressComponents(biz.address, biz.city);
  if (addr) {
    const pageAddress = addressComponents(hay, biz.city);
    const hayAddr = ` ${normAddress(hay)} `;
    const street = normAddress(addr.street);
    const pair = `${street} ${normAddress(addr.house)}`;
    const addressHit = street.length >= 3 && (hayAddr.includes(` ${pair} `)
      || !!pageAddress && normAddress(pageAddress.street) === street && normAddress(pageAddress.house) === normAddress(addr.house));
    if (addressHit) signals.push("совпадает адрес");
    else if (pageAddress && !phoneHit) conflicts.push("указан другой адрес");
  }
  const city = normName(biz.city);
  const cityHit = city.length >= 3 && ` ${hayNorm} `.includes(` ${city} `);
  if (cityHit) signals.push("упоминается город");

  try {
    const host = translit(new URL(url).hostname.replace(/^www\./, "").split(".")[0]);
    const tn = translit(name.replace(/\s+/g, ""));
    if (tn.length >= 4 && (host.includes(tn) || tn.includes(host))) signals.push("домен совпадает с названием");
  } catch {
    /* ignore */
  }

  // Конфликт: на странице другой город, а нашего нет.
  if (!cityHit && /(?:г\.|м\.|город|місто)\s*[\p{Lu}][\p{L}]+/u.test(hay)) {
    conflicts.push("на странице указан другой город");
  }

  const strong = signals.includes("совпадает телефон") || signals.includes("совпадает адрес");
  const confirmed =
    conflicts.length === 0 &&
    (strong || (nameHit && (cityHit || signals.includes("домен совпадает с названием"))));
  return { confirmed, signals, conflicts };
}
