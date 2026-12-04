import { afterEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { createLocalAdapters, INSTAGRAM_POST_JS } from "../src/lib/browser/local";
import type { BrowserSession } from "../src/lib/browser/session";
import { socialSummary } from "../src/lib/social-summary";
import { DEFAULT_SETTINGS, type SocialProfile } from "../src/lib/types";

const url = "https://www.instagram.com/kava/";
const biz = { name: "Кава", city: "Київ", phone: null, address: null };
const ctx = { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} };
const profile: SocialProfile = { network: "Instagram", url, ownership: "confirmed", ownershipSignals: [],
  accessible: true, meaningfulPosts: null, lastPostAt: null, links: [], bio: "Кава та десерти у Києві" };
afterEach(() => { vi.useRealTimers(); });

describe("краткое описание Instagram", () => {
  it("помещает био и три публикации в две короткие строки", () => {
    const summary = socialSummary({ ...profile, recentPosts: ["Новий десерт", "Кавова дегустація", "Сніданки"].map((caption, i) => ({
      caption, url: `https://instagram.com/p/${i}`, publishedAt: null,
    })) });
    expect(summary).toBe("Био: Кава та десерти у Києві\nПоследние 3 поста: Новий десерт · Кавова дегустація · Сніданки");
  });
  it("ограничивает длинный текст и не добавляет предложения без источника", () => {
    const summary = socialSummary({ ...profile, bio: "кофе ".repeat(500), recentPosts: Array.from({ length: 4 }, (_, i) => ({
      caption: `${i} ` + "десерты ".repeat(100), url: `${url}p/${i}`, publishedAt: null,
    })) });
    expect(summary.length).toBeLessThan(380); expect(summary).not.toContain("3 десерты");
    expect(summary.split("\n")).toHaveLength(2);
  });
  it("честно показывает отсутствие данных, старые записи и закрытый профиль", () => {
    expect(socialSummary({ ...profile, bio: undefined })).toContain("Био не прочитано");
    expect(socialSummary(profile)).toContain("Тексты последних постов недоступны");
    expect(socialSummary({ ...profile, accessible: false })).toContain("Instagram недоступен");
    expect(socialSummary({ ...profile, recentPosts: [{ url, caption: "Десерты", publishedAt: null }] })).toContain("1 из 3");
  });
});

describe("чтение публикаций Instagram", () => {
  it("берёт само био из метаданных профиля без счётчиков и кнопок шапки", async () => {
    vi.useFakeTimers();
    const header = { innerText: "Кава\n1,000 followers\nFollow\nДесерти", querySelectorAll: () => [] };
    const page = { evaluate: async (script: string) => runInNewContext(script, { location: { href: url, hostname: "www.instagram.com" }, document: {
      title: "Кава", querySelector: (s: string) => s === "header" ? header : s.startsWith("meta[") ? {
        getAttribute: () => '1,000 Followers, 100 Following, 10 Posts - Кава (@kava) on Instagram: "Кава та десерти у Києві"',
      } : null,
      querySelectorAll: () => [], body: { innerText: "Кава" },
    } }) };
    const session = { delayMs: 0, goto: async () => {}, page: async () => page } as unknown as BrowserSession;
    const pending = createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect(url, biz, ctx);
    await vi.runAllTimersAsync();
    expect((await pending).bio).toBe("Кава та десерти у Києві");
  });
  it("скрипт извлекает подпись и дату, а без подписи не читает комментарии", () => {
    const root = { querySelector: (s: string) => s === "h1" ? { innerText: "Новий десерт" } : { getAttribute: () => "2026-12-01T10:00:00Z" } };
    expect(runInNewContext(INSTAGRAM_POST_JS, { location: { href: url + "p/one" }, document: { querySelector: (s: string) => s === "article" ? root : null } }))
      .toMatchObject({ caption: "Новий десерт", publishedAt: "2026-12-01T10:00:00Z" });
    expect(runInNewContext(INSTAGRAM_POST_JS, { location: { href: url }, document: { querySelector: () => null } }).caption).toBe("");
  });
  it("читает подпись из метаданных, если Instagram не показал текст публикации", () => {
    const result = runInNewContext(INSTAGRAM_POST_JS, { location: { href: url }, document: {
      querySelector: (s: string) => s.startsWith("meta[") ? { getAttribute: () => '15 likes, 2 comments - kava on December 1, 2026: "Сніданки щодня".' } : null,
    } });
    expect(result.caption).toBe("Сніданки щодня");
  });
  it("старый закреплённый пост не вытесняет последние три, ссылки из постов не становятся сайтом", async () => {
    vi.useFakeTimers();
    let current = url;
    const captions = ["Старий закріплений", "Новий десерт", "Кава", "Сніданки"];
    const dates = ["2020-01-01", "2026-12-02", "2026-12-01", "2026-11-30"];
    const anchors = captions.map((_, i) => ({ href: `https://www.instagram.com/p/post${i}/`, querySelector: () => i === 0 ? {} : null }));
    const header = { innerText: "Кава Київ Десерти", querySelectorAll: () => [] };
    const page = { evaluate: async (script: string) => {
      if (script === INSTAGRAM_POST_JS) {
        const i = Number(current.match(/post(\d)/)?.[1]);
        return { url: current, caption: captions[i] + " https://unrelated.example", publishedAt: dates[i] };
      }
      return runInNewContext(script, { location: { href: url, hostname: "www.instagram.com" }, document: {
        title: "Кава", querySelector: (s: string) => s === "header" ? header : null,
        querySelectorAll: () => [...anchors, ...anchors], body: { innerText: "Кава" },
      } });
    } };
    const session = { delayMs: 0, goto: async (_page: unknown, target: string) => { current = target; }, page: async () => page } as unknown as BrowserSession;
    const pending = createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect(url, biz, ctx);
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.bio).toBe(header.innerText);
    expect(result.recentPosts?.map((p) => p.caption.split(" https")[0])).toEqual(captions.slice(1));
    expect(result.links).toEqual([]);
    expect(result.contentNote).toBeUndefined();
  });
  it("неудача чтения поста не отменяет чтение био и проверку сайта", async () => {
    vi.useFakeTimers();
    const page = { evaluate: async (script: string) => {
      if (script === INSTAGRAM_POST_JS) throw new Error("Пост недоступен");
      return { url, title: "Кава", headerText: "Кава Київ", bio: "Десерти", hasProfileContent: true, hasLoginForm: false,
        bodyText: "Кава", links: [], postLinks: [{ url: "https://www.instagram.com/p/one/", pinned: false }] };
    } };
    const session = { delayMs: 0, goto: async () => {}, page: async () => page } as unknown as BrowserSession;
    const pending = createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect(url, biz, ctx);
    await vi.runAllTimersAsync(); const result = await pending;
    expect(result.accessible).toBe(true); expect(result.bio).toBe("Десерти");
    expect(result.recentPosts).toEqual([]); expect(result.contentNote).toBeTruthy();
  });
});
