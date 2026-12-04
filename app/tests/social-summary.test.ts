import { afterEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { selectSummaryProfile, socialSummary } from "../src/lib/social-summary";
import { createLocalAdapters, profileSocialLinks } from "../src/lib/browser/local";
import { FACEBOOK_POSTS_JS, TELEGRAM_POSTS_JS, latestSocialPosts } from "../src/lib/browser/social-content";
import { socialProfileUrl } from "../src/lib/social-links";
import type { BrowserSession } from "../src/lib/browser/session";
import { DEFAULT_SETTINGS, type SocialProfile } from "../src/lib/types";

const profile = (network: string, patch: Partial<SocialProfile> = {}): SocialProfile => ({ network,
  url: network === "Telegram" ? "https://t.me/kavacafe" : `https://${network.toLowerCase()}.com/kava`,
  ownership: "confirmed", ownershipSignals: [], accessible: true, meaningfulPosts: null, lastPostAt: null, links: [], bio: `${network} био`, ...patch });
afterEach(() => vi.useRealTimers());

describe("один источник описания, все ссылки соцсетей", () => {
  it("предпочитает Instagram независимо от порядка обнаружения, не смешивает содержимое", () => {
    const list = [profile("Telegram"), profile("Facebook"), profile("Instagram")];
    expect(selectSummaryProfile(list)?.network).toBe("Instagram");
    expect(list.map((p) => p.network)).toEqual(["Telegram", "Facebook", "Instagram"]);
    expect(socialSummary(selectSummaryProfile(list)!)).not.toContain("Facebook био");
  });
  it("переходит к Facebook, затем Telegram, затем другой соцсети", () => {
    expect(selectSummaryProfile([profile("Telegram"), profile("Facebook")])?.network).toBe("Facebook");
    expect(selectSummaryProfile([profile("Instagram", { accessible: false }), profile("Facebook", { bio: "", recentPosts: [] }), profile("Telegram")])?.network).toBe("Telegram");
    expect(selectSummaryProfile([profile("VK", { url: "https://vk.com/kava" })])?.network).toBe("VK");
  });
  it("не выбирает чужой, недоступный или пустой профиль; постов достаточно без био", () => {
    expect(selectSummaryProfile([profile("Instagram", { ownership: "unconfirmed" }), profile("Facebook", { accessible: false }), profile("Telegram", { bio: "  " })])).toBeUndefined();
    const telegram = profile("Telegram", { bio: undefined, recentPosts: [{ url: "https://t.me/kavacafe/1", caption: "Меню", publishedAt: null }] });
    expect(selectSummaryProfile([telegram])).toBe(telegram);
    expect(socialSummary({ ...telegram, accessible: false })).toContain("Telegram недоступен");
  });
  it("извлекает соцсети из ссылок и текста био, не включая сайт, email и свой профиль", () => {
    expect(profileSocialLinks({ url: "https://facebook.com/kava", headerText: "Instagram: instagram.com/kava · tg: t.me/kavacafe, mail@instagram.com",
      links: ["https://facebook.com/kava/", "https://l.facebook.com/l.php?u=https%3A%2F%2Finstagram.com%2FKava%2F", "https://kava.example/", "https://instagram.com/reel/123/"] }))
      .toEqual(["https://instagram.com/kava", "https://t.me/kavacafe"]);
  });
  it.each([
    ["https://linkedin.com/company/Kava/?trk=x", "https://linkedin.com/company/kava"],
    ["https://bsky.app/profile/Kava.example/post/123", "https://bsky.app/profile/kava.example"],
    ["https://snapchat.com/add/Kava", "https://snapchat.com/add/kava"],
    ["https://linkedin.com/jobs", null],
  ])("сохраняет профиль %s как соцсеть", (url, expected) => expect(socialProfileUrl(url)).toBe(expected));
});

describe("публикации Facebook и Telegram", () => {
  it("чтение Facebook берёт текст публикации и дату, пропуская блоки без сообщения", () => {
    const root = { querySelector: (s: string) => s.startsWith('[data-ad-') ? { innerText: "Дегустация кофе" }
      : s.startsWith('a[href') ? { href: "https://facebook.com/kava/posts/123" }
      : s.startsWith('time[') ? { getAttribute: (attr: string) => attr === "datetime" ? "2026-12-02" : null } : null };
    const raw = runInNewContext(FACEBOOK_POSTS_JS, { location: { href: "https://facebook.com/kava" }, document: { querySelectorAll: () => [root, root, { querySelector: () => null }] } });
    expect(latestSocialPosts(raw, "Facebook")).toEqual([{ url: "https://facebook.com/kava/posts/123", caption: "Дегустация кофе", publishedAt: "2026-12-02" }]);
  });
  it("Telegram берёт три свежие записи", () => {
    const roots = Array.from({ length: 4 }, (_, i) => ({ querySelector: (s: string) => s.startsWith('.tgme_widget_message_text') ? { innerText: `Пост ${i} https://other.example/` }
      : s.startsWith('a.') ? { href: `https://t.me/kavacafe/${i}` }
      : { getAttribute: () => `2026-11-${26 + i}` } }));
    const raw = runInNewContext(TELEGRAM_POSTS_JS, { document: { querySelectorAll: () => roots } });
    expect(latestSocialPosts(raw, "Telegram").map((p) => p.url)).toEqual(["https://t.me/kavacafe/3", "https://t.me/kavacafe/2", "https://t.me/kavacafe/1"]);
  });
  it("отбрасывает повторы, чужой домен и недатированный закреплённый пост", () => {
    const post = { url: "https://facebook.com/kava/posts/1", caption: "Пост", publishedAt: "2026-12-01" };
    expect(latestSocialPosts([post, post, { ...post, url: "https://foreign.example/" }, { ...post, url: "https://facebook.com/kava/posts/2", pinned: true, publishedAt: null }], "Facebook")).toEqual([post]);
  });
  it("адаптер сохраняет био, посты и соцсети Facebook отдельно от сайтов", async () => {
    vi.useFakeTimers();
    const url = "https://facebook.com/kava";
    const page = { evaluate: async () => ({ url, title: "Кава", headerText: "Кава Київ", bio: "Десерти", hasProfileContent: true, hasLoginForm: false,
      bodyText: "Кава", links: ["https://instagram.com/kava"], recentPosts: [{ url: url + "/posts/1", caption: "Новое меню", publishedAt: "2026-12-02" }] }) };
    const session = { goto: async () => {}, page: async () => page } as unknown as BrowserSession;
    const pending = createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect(url, { name: "Кава", city: "Київ", phone: null, address: null }, { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} });
    await vi.runAllTimersAsync(); const result = await pending;
    expect(result.bio).toBe("Десерти"); expect(result.recentPosts?.[0].caption).toBe("Новое меню");
    expect(result.socialLinks).toEqual(["https://instagram.com/kava"]); expect(result.links).toEqual([]);
  });
  it("адаптер читает публичную ленту Telegram и сохраняет профиль без /s/", async () => {
    vi.useFakeTimers(); const opened: string[] = [];
    const page = { evaluate: async (script: string) => script === TELEGRAM_POSTS_JS
      ? [{ url: "https://t.me/kavacafe/1", caption: "Новое меню", publishedAt: "2026-12-02" }]
      : { url: "https://t.me/kavacafe", title: "Кава", headerText: "Кава Київ", bio: "Десерти", hasProfileContent: true, hasLoginForm: false, bodyText: "Кава", links: [] } };
    const session = { goto: async (_page: unknown, url: string) => { opened.push(url); }, page: async () => page } as unknown as BrowserSession;
    const pending = createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect("https://t.me/kavacafe", { name: "Кава", city: "Київ", phone: null, address: null }, { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} });
    await vi.runAllTimersAsync(); const result = await pending;
    expect(opened).toEqual(["https://t.me/kavacafe", "https://t.me/s/kavacafe"]);
    expect(result.url).toBe("https://t.me/kavacafe"); expect(result.recentPosts?.[0].caption).toBe("Новое меню");
  });
});
