// Страна бизнеса для проверки телефона в Telegram (ISO 3166-1 alpha-2).
//
// Достоверный источник — только явное название страны в адресе карточки
// (Google обычно пишет «…, Київ, Україна, 02000»). Город поиска может быть
// лишь регионом запроса, поэтому по нему страна не определяется. Если страны
// в адресе нет, номер без международного кода проверяться не будет — мост
// покажет «Нужно уточнить номер», а не подставит +380.
//
// Нормализация парсера (classify.ts → normPhone) здесь не используется и не меняется.

const LOCALES = ["uk", "ru", "en", "pl", "de", "fr", "es", "it", "ro", "tr"];
const EXTRA: Record<string, string> = {
  "україна": "UA",
  "украина": "UA",
  "ukraine": "UA",
  "рф": "RU",
  "российская федерация": "RU",
  "usa": "US",
  "u.s.a.": "US",
  "сша": "US",
  "united states of america": "US",
  "uk": "GB",
  "u.k.": "GB",
  "great britain": "GB",
  "türkiye": "TR",
  "republic of moldova": "MD",
  "czech republic": "CZ",
};

const SKIP_CODES = new Set(["AA", "EU", "EZ", "UN", "ZZ", "DD", "YU", "CS", "SU", "ZR", "TP", "BU", "NT", "FX", "AN", "YD", "VD", "DY", "RH", "HV", "UK"]);

let names: Map<string, string> | undefined;

function normalized(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("uk")
    .replace(/[’`ʼ]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function countryNames(): Map<string, string> {
  if (names) return names;
  const map = new Map<string, string>(Object.entries(EXTRA));
  for (const locale of LOCALES) {
    const display = new Intl.DisplayNames([locale], { type: "region", fallback: "none" });
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        // Не страны и выведенные из оборота коды (ГДР, Югославия, СССР…): иначе «Germany» → DD.
        if (SKIP_CODES.has(code) || code.startsWith("X") || code.startsWith("Q")) continue;
        const name = display.of(code);
        if (name && !/^[A-Z]{2}$/.test(name)) {
          const key = normalized(name);
          if (!map.has(key)) map.set(key, code);
        }
      }
    }
  }
  names = map;
  return map;
}

function addressPart(value: string): string {
  return normalized(value)
    .replace(/^(?:країна|страна|country)\s*:\s*/u, "")
    .replace(/^\d{2,3}[- ]?\d{3}\s+/u, "")
    .replace(/\s+\d{4,6}$/u, "")
    .replace(/^\d{4,6}\s+/u, "")
    .trim();
}

export type PhoneRegion = { region: string; source: "address" };

/** Страна из адреса карточки или null, если явной страны в адресе нет. */
export function phoneRegionFromAddress(address: string | null | undefined): PhoneRegion | null {
  if (!address?.trim()) return null;
  const parts = address.split(/[,;\n]/u).map(addressPart).filter(Boolean);
  const map = countryNames();
  // Страна обычно в конце адреса — идём с конца.
  for (let i = parts.length - 1; i >= 0; i--) {
    const code = map.get(parts[i]);
    if (code) return { region: code, source: "address" };
  }
  return null;
}
