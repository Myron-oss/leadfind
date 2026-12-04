/** Регион запроса и населённый пункт карточки — разные данные. */
export const UNKNOWN_CITY = "Город не определён";

const COUNTRIES = new Set([
  "україна", "украина", "ukraine", "ua",
  "россия", "російська федерація", "russia", "польща", "польша", "polska", "poland",
  "білорусь", "беларусь", "belarus", "молдова", "moldova", "румунія", "румыния", "romania",
  "німеччина", "германия", "germany", "deutschland", "чехія", "чехия", "czechia",
  "france", "франція", "франция", "italia", "italy", "spain", "españa",
  "united states", "united states of america", "usa", "сша", "united kingdom", "uk", "canada",
]);
const ADMIN_AREA = /(?:^|\s)(?:область|обл\.?|район|р-н|region|oblast|district|county|province|воєводство|województwo)(?:\s|$)/i;
const STREET = /^(?:вулиця|вул\.?|улица|ул\.?|провулок|пров\.?|переулок|пер\.?|проспект|просп\.?|пр-т|бульвар|бул\.?|площа|площадь|майдан|набережна|набережная|шосе|шоссе|узвіз|проїзд|проезд|дорога|тупик|квартал|пл\.?)(?:\s|$)|(?:^|\s)(?:street|st\.?|road|rd\.?|avenue|ave\.?|lane|boulevard|square)$/i;
const BUILDING = /^(?:тц|трц|трк|бц|жк|торгов(?:ий|ый|ельно)|бізнес[- ]?центр|бизнес[- ]?центр|офіс|офис|поверх|этаж|корпус|павільйон|павильон|будинок|здание|shopping|business center|mall)(?:\s|[-.,]|$)/i;

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

export function isBroadSearchArea(value: string): boolean {
  const area = normalized(value).replace(/^(?:вся країна|страна|країна|country|вся)\s+/i, "");
  return COUNTRIES.has(area) || ADMIN_AREA.test(area);
}

/** Город берём из адреса, пропуская индекс, страну, область, район и улицу. */
export function cityFromAddress(address: string | null | undefined): string | null {
  if (!address) return null;
  const parts = address.replace(/^\s*(?:адреса?|address):\s*/i, "").split(/[,;\n]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    let part = parts[i].trim().replace(/\s+/g, " ");
    if (!part || /^\d[\d\s-]*$/.test(part) || /^[A-Z]{2,3}\s+\d[\d\s-]*$/.test(part)) continue;
    part = part.replace(/^\d{2,3}[- ]?\d{3}\s+/, "").replace(/\s+\d{5,6}$/, "");
    // Сокращённый адрес Google иногда начинается с Plus Code.
    part = part.replace(/^[23456789CFGHJMPQRVWX]{2,8}\+[23456789CFGHJMPQRVWX]{2,3}\s+/i, "");
    if (isBroadSearchArea(part) || STREET.test(part) || BUILDING.test(part) || /^(?:вул|ул|пров|пер|просп|бул|пл)\./i.test(part) || /^\d/.test(part) || /\+/.test(part)) continue;
    const locality = part.replace(/^(?:(?:м\.|г\.|с\.|смт\.)\s*|(?:смт|город|місто|село|селище)\s+)/i, "").trim();
    if (locality && /^[\p{L}][\p{L}\s.'’ʼ\-–]+$/u.test(locality)) return locality;
  }
  return null;
}

export function businessCity(address: string | null | undefined, searchArea: string): string {
  return cityFromAddress(address) ?? (searchArea && !isBroadSearchArea(searchArea) ? searchArea : UNKNOWN_CITY);
}
