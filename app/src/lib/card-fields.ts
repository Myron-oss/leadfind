import { allSocialLinks } from "./social-links";
import type { Reason, SocialProfile, WebsiteEvidence } from "./types";

// Поля карточки результата запуска. Берутся только из сохранённой проверки
// (run_items.social / website_evidence / reasons) и карточки Google Maps.
// Ничего не угадывается по названию бизнеса.

export interface CardMenu {
  url: string;
  kind: "menu" | "pdf_menu";
  source: string;
  ownership: WebsiteEvidence["ownership"];
}

export interface CardFields {
  mapsUrl: string | null;
  social: { network: string; url: string }[];
  /** Подтверждённое меню бизнеса (kind menu / pdf_menu); неподтверждённые не показываются как тег. */
  menu: CardMenu | null;
  /** Источники, которые реально были прочитаны при проверке. */
  checkedSources: string[];
}

function parse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    const value = JSON.parse(raw);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function httpUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Меню из evidence: сначала указанное самим бизнесом, затем подтверждённое проверкой. */
export function pickMenu(menus: readonly WebsiteEvidence[] | undefined): CardMenu | null {
  const ranked = (menus ?? [])
    .filter((m) => (m.kind === "menu" || m.kind === "pdf_menu") && m.ownership !== "unconfirmed")
    .sort((a, b) => (a.ownership === "owner_provided" ? 0 : 1) - (b.ownership === "owner_provided" ? 0 : 1));
  for (const m of ranked) {
    const url = httpUrl(m.finalUrl ?? m.url);
    if (url) return { url, kind: m.kind as CardMenu["kind"], source: m.source, ownership: m.ownership };
  }
  return null;
}

export function cardFields(input: { mapsUrl: unknown; social: unknown; websiteEvidence: unknown; reasons: unknown }): CardFields {
  const profiles = parse<SocialProfile[]>(input.social, []);
  const list = Array.isArray(profiles) ? profiles : [];
  const evidence = parse<{ socialLinks?: string[]; menus?: WebsiteEvidence[] } | null>(input.websiteEvidence, null);
  const reasons = parse<Reason[]>(input.reasons, []);
  const social = allSocialLinks(list, Array.isArray(evidence?.socialLinks) ? evidence.socialLinks : []);
  const checkedSources = ["Google Maps"];
  for (const p of list) {
    if (p.accessible && p.network && !checkedSources.includes(p.network)) checkedSources.push(p.network);
  }
  const scope = Array.isArray(reasons) ? reasons.find((r) => r?.code === "scope")?.text ?? "" : "";
  if (/веб-поиск/i.test(scope) && !/не завершен/i.test(scope)) checkedSources.push("веб-поиск");
  return {
    mapsUrl: httpUrl(input.mapsUrl),
    social,
    menu: pickMenu(Array.isArray(evidence?.menus) ? evidence.menus : undefined),
    checkedSources,
  };
}
