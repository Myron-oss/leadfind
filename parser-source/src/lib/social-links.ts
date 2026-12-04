import { classifyUrl, hostOf, socialNetworkOf } from "./classify";
import type { SocialProfile } from "./types";

/** Ссылки для ручного просмотра сохраняются независимо от доступности выжимки. */
export function allSocialLinks(profiles: readonly Pick<SocialProfile, "url" | "network" | "socialLinks">[], discovered: readonly string[] = []) {
  const links = new Map<string, { network: string; url: string }>();
  const urls = [...profiles.flatMap((p) => [p.url, ...(p.socialLinks ?? [])]), ...discovered];
  for (const raw of urls) {
    const url = socialProfileUrl(raw);
    if (!url || links.has(url)) continue;
    links.set(url, { url, network: socialNetworkOf(hostOf(url) ?? "") ?? "Соцсеть" });
  }
  return [...links.values()];
}

/** Почтовые, служебные и медийные сервисы не являются сайтом бизнеса. */
export function isNonBusinessLink(url: string): boolean {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return true;
    const host = hostOf(url) ?? "";
    return ["gmail.com", "mail.google.com", "outlook.com", "hotmail.com", "live.com", "mail.yahoo.com",
      "proton.me", "protonmail.com", "icloud.com", "ukr.net", "i.ua", "mail.ru", "inbox.ru", "bk.ru", "list.ru", "mail.yandex.ru", "mail.yandex.com", "muse.ai",
      "accounts.google.com", "policies.google.com", "support.google.com", "play.google.com",
      "apps.apple.com", "privacycenter.instagram.com", "help.instagram.com", "help.facebook.com",
    ].some((h) => host === h || host.endsWith(`.${h}`));
  } catch { return true; }
}

/** Ключ именно профиля: рекламные параметры, мобильный домен и посты не создают дублей. */
export function socialProfileUrl(url: string): string | null {
  try {
    if (classifyUrl(url).kind !== "social" || isNonBusinessLink(url)) return null;
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
    let host = u.hostname.toLowerCase().replace(/^(?:www|m|mobile|web)\./, "");
    if (host === "fb.com") host = "facebook.com";
    if (host === "telegram.me") host = "t.me";
    if (host === "twitter.com") host = "x.com";
    if (host === "vk.ru") host = "vk.com";
    const parts = u.pathname.split("/").filter(Boolean);
    const first = parts[0]?.toLowerCase();
    if (!first || /^(?:login|accounts|account|challenge|checkpoint|explore|search|share|sharer|sharer.php|intent|help|privacy|legal|terms|settings|watch|reel|reels|p|stories|posts|groups|hashtag|hashtags|home|feed|photo.php|permalink.php)$/.test(first)) return null;
    if (host === "instagram.com" || host === "threads.net" || host === "threads.com" || host === "x.com") {
      return `https://${host}/${first}`;
    }
    if (host === "facebook.com") {
      if (first === "profile.php") {
        const id = u.searchParams.get("id");
        return id && /^\d+$/.test(id) ? `https://${host}/profile.php?id=${id}` : null;
      }
      if (first === "pages" || first === "people") {
        const id = parts.findLast((p) => /^\d{5,}$/.test(p));
        return id ? `https://${host}/profile.php?id=${id}` : null;
      }
      const username = first === "pg" ? parts[1]?.toLowerCase() : first;
      return username ? `https://${host}/${username}` : null;
    }
    if (host === "tiktok.com") return first.startsWith("@") ? `https://${host}/${first}` : null;
    if (host === "linkedin.com") return /^(company|in|school|showcase)$/.test(first) && parts[1] ? `https://${host}/${first}/${parts[1].toLowerCase()}` : null;
    if (host === "bsky.app") return first === "profile" && parts[1] ? `https://${host}/profile/${parts[1].toLowerCase()}` : null;
    if (host === "snapchat.com") return first === "add" && parts[1] ? `https://${host}/add/${parts[1].toLowerCase()}` : null;
    if (host === "t.me") {
      const channel = first === "s" ? parts[1]?.toLowerCase() : first;
      return channel && /^[a-z][a-z0-9_]{3,}$/.test(channel) ? `https://${host}/${channel}` : null;
    }
    if (host === "youtube.com") {
      if (first.startsWith("@")) return `https://${host}/${first}`;
      return /^(channel|c|user)$/.test(first) && parts[1] ? `https://${host}/${first}/${parts[1]}` : null;
    }
    if (host === "youtu.be") return null;
    if (host === "wa.me") return /^\d+$/.test(first) ? `https://${host}/${first}` : null;
    // Прочие поддерживаемые сети: сохраняем значимый путь и идентификатор контакта.
    u.protocol = "https:"; u.hostname = host; u.hash = "";
    for (const key of [...u.searchParams.keys()]) if (!/^(id|phone)$/.test(key)) u.searchParams.delete(key);
    u.pathname = u.pathname.replace(/\/+$/, "");
    return u.toString();
  } catch { return null; }
}
