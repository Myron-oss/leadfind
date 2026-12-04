import { hostOf, socialNetworkOf } from "../classify";
import type { SocialPost } from "../types";

interface FeedPost extends SocialPost { pinned?: boolean }

/** Фильтруем повторы и чужие URL; закрепление не означает свежесть. */
export function latestSocialPosts(posts: readonly FeedPost[], network: string): SocialPost[] {
  const seen = new Set<string>();
  return posts.flatMap((post) => {
    if (!post || typeof post.url !== "string" || typeof post.caption !== "string"
      || socialNetworkOf(hostOf(post.url) ?? "") !== network) return [];
    const publishedAt = post.publishedAt && Number.isFinite(Date.parse(post.publishedAt)) ? post.publishedAt : null;
    const caption = post.caption.replace(/\s+/g, " ").trim().slice(0, 2000);
    if ((!caption && !publishedAt) || (post.pinned && !publishedAt)) return [];
    const key = `${post.url.replace(/[?#].*$/, "").replace(/\/$/, "")}|${caption}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ url: post.url, caption, publishedAt }];
  }).sort((a, b) => (b.publishedAt ? Date.parse(b.publishedAt) : 0) - (a.publishedAt ? Date.parse(a.publishedAt) : 0)).slice(0, 3);
}

export const FACEBOOK_POSTS_JS = String.raw`(() => {
  const roots = [...document.querySelectorAll('[role="main"] [role="article"], [role="feed"] [role="article"]')];
  return [...new Set(roots)].slice(0, 12).flatMap((root) => {
    // Только текст самой публикации. Комментарии, кнопки и рекомендации не читаются.
    const message = root.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
    if (!message || !message.innerText.trim()) return [];
    const link = root.querySelector('a[href*="/posts/"], a[href*="story_fbid="], a[href*="/videos/"], a[href*="/reel/"]');
    const time = root.querySelector('time[datetime], abbr[data-utime]');
    const unix = time && time.getAttribute('data-utime');
    const unixDate = unix && /^[0-9]+$/.test(unix) ? new Date(Number(unix) * 1000) : null;
    const publishedAt = time && (time.getAttribute('datetime') || (unixDate && Number.isFinite(unixDate.getTime()) ? unixDate.toISOString() : null));
    const pinned = !!root.querySelector('[aria-label*="Pinned"], [aria-label*="Закреп"], [aria-label*="Закріп"]');
    return [{ url: link ? link.href : location.href, caption: message.innerText.slice(0, 2000), publishedAt: publishedAt || null, pinned }];
  });
})()`;

export const TELEGRAM_POSTS_JS = String.raw`(() => {
  const roots = [...document.querySelectorAll('.tgme_widget_message')];
  // Telegram отдаёт ленту от старых записей к новым.
  return roots.slice(-6).reverse().flatMap((root) => {
    const message = root.querySelector('.tgme_widget_message_text');
    const link = root.querySelector('a.tgme_widget_message_date');
    const time = root.querySelector('time[datetime]');
    if (!link || (!message && !time)) return [];
    return [{ url: link.href, caption: message ? message.innerText.slice(0, 2000) : '', publishedAt: time ? time.getAttribute('datetime') : null }];
  });
})()`;
