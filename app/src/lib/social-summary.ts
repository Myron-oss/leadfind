import type { SocialProfile } from "./types";

function short(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}

/** Краткая выжимка из источника без генерации неподтверждённых фактов. */
export function socialSummary(profile: SocialProfile): string {
  if (!profile.accessible) return `${profile.network} недоступен — описание не прочитано.`;
  const bio = profile.bio ? `Био: ${short(profile.bio, 150)}` : "Био не прочитано.";
  const posts = (profile.recentPosts ?? []).slice(0, 3);
  const captions = posts.map((p) => p.caption.trim() ? short(p.caption, 65) : "без подписи");
  const label = posts.length === 3 ? "Последние 3 поста" : `Доступно постов: ${posts.length} из 3`;
  const feed = captions.length ? `${label}: ${captions.join(" · ")}` : "Тексты последних постов недоступны.";
  return `${bio}\n${feed}`;
}

/** Все соцсети остаются в карточке, описание всегда принадлежит одному профилю. */
export function selectSummaryProfile(profiles: readonly SocialProfile[]): SocialProfile | undefined {
  const priority = ["Instagram", "Facebook", "Telegram"];
  const rank = (p: SocialProfile) => {
    const index = priority.indexOf(p.network);
    return index < 0 ? priority.length : index;
  };
  return profiles.filter((p) => p.accessible && p.ownership === "confirmed"
    && (p.bio?.trim() || p.recentPosts?.some((post) => post.caption.trim())))
    .sort((a, b) => rank(a) - rank(b))[0];
}
