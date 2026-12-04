import type { Candidate } from "./types";

export type CountryMatch = "inside" | "outside" | "unknown";

function normalized(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/ё/g, "е")
    .replace(/[’ʼ‘`]/g, "'").replace(/[‐‑–—]/g, "-").replace(/[.\s]+/g, " ").trim();
}

const UKRAINE = new Set(["україна", "украина", "ukraine", "ua", "україні", "украине", "україни", "украины"]);
function isUkraineQuery(area: string): boolean {
  const query = normalized(area.replace(/🇺🇦/gu, ""))
    .replace(/^(?:(?:вся країна|вся страна|вся|уся|усі міста|все города|по|країна|страна|country|all(?: of)?)\s+)+/u, "")
    .replace(/\s+country$/, "");
  return UKRAINE.has(query);
}

// Ограниченный маршрут крупных городов, а не обещание полного охвата страны.
// Варианты написания нужны для адресов карточек на разных языках.
const CITIES: ReadonlyArray<readonly [string, ...string[]]> = [
  ["Київ", "Киев", "Kyiv", "Kiev"],
  ["Львів", "Львов", "Lviv", "Lvov"],
  ["Харків", "Харьков", "Kharkiv", "Kharkov"],
  ["Одеса", "Одесса", "Odesa", "Odessa"],
  ["Дніпро", "Днепр", "Dnipro", "Дніпропетровськ", "Днепропетровск", "Dnipropetrovsk"],
  ["Запоріжжя", "Запорожье", "Zaporizhzhia", "Zaporozhye"],
  ["Вінниця", "Винница", "Vinnytsia", "Vinnitsa"],
  ["Полтава", "Poltava"],
  ["Чернівці", "Черновцы", "Chernivtsi", "Chernovtsy"],
  ["Черкаси", "Черкассы", "Cherkasy"],
  ["Житомир", "Zhytomyr", "Zhitomir"],
  ["Суми", "Сумы", "Sumy"],
  ["Чернігів", "Чернигов", "Chernihiv", "Chernigov"],
  ["Рівне", "Ровно", "Rivne", "Rovno"],
  ["Луцьк", "Луцк", "Lutsk"],
  ["Тернопіль", "Тернополь", "Ternopil", "Ternopol"],
  ["Івано-Франківськ", "Ивано-Франковск", "Ivano-Frankivsk", "Ivano-Frankovsk"],
  ["Ужгород", "Uzhhorod", "Uzhgorod"],
  ["Хмельницький", "Хмельницкий", "Khmelnytskyi", "Khmelnitsky"],
  ["Кропивницький", "Кропивницкий", "Kropyvnytskyi", "Кіровоград", "Кировоград", "Kirovohrad"],
  ["Миколаїв", "Николаев", "Mykolaiv", "Nikolaev"],
  ["Херсон", "Kherson"],
  ["Кривий Ріг", "Кривой Рог", "Kryvyi Rih", "Krivoy Rog"],
  ["Біла Церква", "Белая Церковь", "Bila Tserkva", "Belaya Tserkov"],
  ["Кременчук", "Кременчуг", "Kremenchuk", "Kremenchug"],
  ["Кам’янське", "Каменское", "Kamianske", "Кам'янське", "Дніпродзержинськ", "Днепродзержинск"],
  ["Краматорськ", "Краматорск", "Kramatorsk"],
  ["Слов’янськ", "Славянск", "Sloviansk", "Slavyansk", "Слов'янськ"],
];
/** Русские названия городов ограниченного маршрута — для подсказок формы. */
export const UKRAINE_ROUTE_CITIES: readonly string[] = CITIES.map((aliases) => (aliases[1] && /^[\p{Script=Cyrillic}\s’'-]+$/u.test(aliases[1]) ? aliases[1] : aliases[0]));

const CITY_ALIASES = new Set(CITIES.flatMap((aliases) => aliases.map(normalized)));

// Согласованный пользователем запрет. Он действует и для случайной выдачи
// Maps, и для прямого запроса, независимо от указанной в карточке страны.
const EXCLUDED_CITIES = [
  ["Донецьк", "Донецк", "Donetsk"],
  ["Луганськ", "Луганск", "Luhansk", "Lugansk"],
  ["Сімферополь", "Симферополь", "Simferopol", "Simferopol’", "Simferopolʹ"],
  ["Севастополь", "Sevastopol", "Sevastopol’", "Sevastopolʹ"],
  ["Маріуполь", "Мариуполь", "Mariupol", "Mariupol’", "Mariupolʹ"],
  ["Мелітополь", "Мелитополь", "Melitopol", "Melitopol’", "Melitopolʹ"],
  ["Бердянськ", "Бердянск", "Berdiansk", "Berdyansk"],
].flat().map(normalized);
const EXCLUDED_ALIASES = new Set(EXCLUDED_CITIES);

function localityPart(value: string): string {
  return addressPart(value)
    .replace(/^[23456789cfghjmpqrvwx]{2,8}\+[23456789cfghjmpqrvwx]{2,3}\s+/u, "")
    .replace(/^(?:м|г|city|місто|город)\s+/u, "").trim();
}

/** Название улицы или бизнеса не является доказательством его города. */
export function isExcludedSearchLocation(candidate: { city?: string | null; address?: string | null }): boolean {
  const cityParts = (candidate.city ?? "").split(/[,;\n]/u);
  if (cityParts.some((part) => EXCLUDED_ALIASES.has(localityPart(part)))) return true;
  const parts = (candidate.address ?? "").split(/[,;\n]/u).map(localityPart);
  if (parts.some((part) => EXCLUDED_ALIASES.has(part))) return true;
  // Иногда адрес приходит одной строкой без запятых: улица, номер, город.
  return parts.some((part) => /\d/u.test(part) && EXCLUDED_CITIES.some((city) => part.endsWith(` ${city}`)));
}

/** Только запрос на страну разворачивается в маршрут; конкретный город не меняется. */
export function searchAreas(area: string): string[] {
  if (isExcludedSearchLocation({ city: area })) return [];
  return isUkraineQuery(area) ? CITIES.map(([city]) => `${city}, Україна`) : [area];
}

let foreignNames: Set<string> | undefined;
function foreignCountryNames(): Set<string> {
  if (foreignNames) return foreignNames;
  const names = new Set([
    "Russia", "Russian Federation", "Российская Федерация", "Російська Федерація", "РФ",
    "USA", "US", "U.S.A.", "U.S.", "США", "United States of America", "UK", "U.K.", "Great Britain", "Великобритания",
    "Czech Republic", "Чешская Республика", "Чеська Республіка", "Türkiye", "Turkey", "Republic of Moldova",
  ].map(normalized));
  // Имена стран берём из ICU Node, без сетевого справочника или новой зависимости.
  // Неизвестные коды при fallback:none не создают ложных совпадений с адресами.
  for (const locale of ["uk", "ru", "en", "pl", "de", "fr", "es", "it", "ro", "tr"]) {
    const display = new Intl.DisplayNames([locale], { type: "region", fallback: "none" });
    for (let first = 65; first <= 90; first++) for (let second = 65; second <= 90; second++) {
      const code = String.fromCharCode(first, second);
      if (["UA", "EU", "UN", "ZZ"].includes(code)) continue;
      const name = display.of(code);
      if (name && !/^[A-Z]{2}$/.test(name)) {
        names.add(normalized(name));
        names.add(code.toLowerCase());
      }
    }
  }
  foreignNames = names;
  return names;
}

function addressPart(value: string): string {
  return normalized(value).replace(/^(?:адреса?|address|країна|страна|country)\s*:\s*/u, "")
    .replace(/^\d{2,3}[- ]?\d{3}\s+/u, "").replace(/\s+\d{5,6}$/u, "").trim();
}

/** Страна подтверждается адресом карточки; city может быть лишь регионом поиска. */
export function countryMatch(candidate: Pick<Candidate, "address" | "city">, requestedArea: string): CountryMatch {
  if (isExcludedSearchLocation(candidate)) return "outside";
  if (!isUkraineQuery(requestedArea)) return "inside";
  if (!candidate.address?.trim()) return "unknown";
  const parts = candidate.address.split(/[,;\n]/u).map(addressPart).filter(Boolean);
  const foreign = foreignCountryNames();
  // Чужая страна имеет приоритет над названием «Украина» и совпавшим городом.
  if (parts.some((part) => foreign.has(part))) return "outside";
  if (parts.some((part) => UKRAINE.has(part))) return "inside";
  if (parts.some((part) => CITY_ALIASES.has(part.replace(/^(?:(?:м|г|city)\s+|(?:місто|город)\s+)/u, "")))) return "inside";
  return "unknown";
}
