import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import { candidateFromDetails, createLocalAdapters, profileLinks } from "../src/lib/browser/local";
import type { BrowserSession } from "../src/lib/browser/session";
import { socialProfileUrl } from "../src/lib/social-links";
import { decide, finalizeWebsite, newState, stageWebsite } from "../src/lib/checks";
import { DEFAULT_SETTINGS, type Candidate, type SocialProfile } from "../src/lib/types";
import { StopRequestedError, type RunContext } from "../src/lib/adapters/types";
import { createDemoAdapters } from "./fixtures/fake-adapters";
import { getDb, one, openDb, run, setDb } from "../src/lib/db";
import { createRun, getBusiness } from "../src/lib/queries";
import { processRun } from "../src/lib/runner";

const candidate: Candidate = { source: "test", sourceId: "social:1", name: "Kava NFT", city: "Дніпро",
  category: "кофейни", address: "вул. Центральна, 5", phone: "+380441112233", mapsUrl: null,
  rating: 4.7, reviewsCount: 40, businessStatus: "OPERATIONAL", websiteUri: null };
const ctx: RunContext = { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} };
const profile = (url: string, patch: Partial<SocialProfile> = {}): SocialProfile => ({ network: "Instagram", url,
  ownership: "confirmed", ownershipSignals: ["совпадает телефон"], accessible: true, links: [],
  meaningfulPosts: null, lastPostAt: null, ...patch });

function fixture(results: string[], profiles: Record<string, SocialProfile> = {}, pages: Record<string, string> = {}) {
  const ad = createDemoAdapters(); const opened: string[] = []; const fetched: string[] = [];
  ad.webSearch.search = async () => results.map((url) => ({ url, title: candidate.name, snippet: candidate.city }));
  ad.social.inspect = async (url) => { opened.push(url); return profiles[url] ?? profile(url); };
  ad.pageFetcher.fetch = async (url) => {
    fetched.push(url);
    if (!pages[url]) throw new Error("Незапланированная загрузка " + url);
    return { url, finalUrl: url, status: 200, body: pages[url], contentType: "text/html", redirects: [], truncated: false };
  };
  return { ad, opened, fetched };
}
async function inspect(c: Candidate, f: ReturnType<typeof fixture>) {
  const s = newState(c); await stageWebsite(s, f.ad, ctx); finalizeWebsite(s); return s;
}

describe("канонические адреса профилей", () => {
  it.each([
    ["http://www.instagram.com/Kava_NFT/?igsh=abc#bio", "https://instagram.com/kava_nft"],
    ["https://m.instagram.com/kava_nft/", "https://instagram.com/kava_nft"],
    ["http://fb.com/ShepitCoffeeBar?ref=maps", "https://facebook.com/shepitcoffeebar"],
    ["https://m.facebook.com/profile.php?id=12345&ref=maps", "https://facebook.com/profile.php?id=12345"],
    ["https://www.facebook.com/people/Kava/123456/", "https://facebook.com/profile.php?id=123456"],
    ["https://t.me/s/kavacafe/123", "https://t.me/kavacafe"],
    ["https://www.tiktok.com/@kava/video/123", "https://tiktok.com/@kava"],
  ])("%s → %s", (input, expected) => { expect(socialProfileUrl(input)).toBe(expected); });
  it.each(["https://instagram.com/reel/123/", "https://instagram.com/p/123/", "https://facebook.com/groups/coffee",
    "https://facebook.com/login/", "https://instagram.com/", "https://t.me/+invite", "https://instagram.com.evil.example/kava"])
  ("не принимает публикацию или служебную страницу %s за профиль", (url) => { expect(socialProfileUrl(url)).toBeNull(); });
  it("сохраняет значимый id Facebook", () => {
    expect(socialProfileUrl("https://facebook.com/profile.php?id=12345")).not.toBe(socialProfileUrl("https://facebook.com/profile.php?id=67890"));
  });
});

describe("проверка соцсетей из карточки и веб-поиска", () => {
  it("открывает найденный поиском профиль и находит настоящий сайт в его описании", async () => {
    const url = "https://instagram.com/kava_nft";
    const site = "https://kava-nft.example/";
    const f = fixture([url], { [url]: profile(url, { links: [site] }) }, { [site]: "<title>Kava NFT</title><p>Дніпро +380441112233</p>" });
    const s = await inspect(candidate, f);
    expect(f.opened).toEqual([url]); expect(decide(s)).toBe("excluded"); expect(s.confirmedSites[0].url).toBe(site);
  });
  it("не открывает дважды один профиль из карточки, разных поисковых запросов и вариантов URL", async () => {
    const f = fixture(["https://www.instagram.com/Kava_NFT/", "https://instagram.com/kava_nft?utm_source=search", "https://m.instagram.com/kava_nft/"]);
    const s = await inspect({ ...candidate, websiteUri: "http://instagram.com/kava_nft?igshid=123", socialLinks: ["https://instagram.com/kava_nft/"] }, f);
    expect(f.opened).toEqual(["https://instagram.com/kava_nft"]); expect(decide(s)).toBe("selected");
  });
  it("продолжает открывать другие профили из поиска, когда в первом сайта нет", async () => {
    const f = fixture(["https://instagram.com/kava_nft", "https://facebook.com/kavanft", "https://t.me/kavanft"]);
    await inspect(candidate, f); expect(f.opened).toHaveLength(3);
  });
  it("проверяет профиль в конце выдачи за лимитом загрузки обычных сайтов", async () => {
    const f = fixture([...Array.from({ length: 8 }, (_, i) => `https://ratelist.top/${281114 + i}`), "https://instagram.com/kava_nft"]);
    await inspect(candidate, f); expect(f.opened).toEqual(["https://instagram.com/kava_nft"]);
  });
  it("не использует ссылки чужого профиля с похожим именем", async () => {
    const url = "https://instagram.com/kava_nft";
    const f = fixture([url], { [url]: profile(url, { ownership: "unconfirmed", ownershipSignals: [], links: ["https://linktr.ee/foreign"] }) });
    const s = await inspect(candidate, f);
    expect(f.opened).toEqual([url]); expect(f.fetched).toHaveLength(0); expect(s.confirmedSites).toHaveLength(0);
  });
  it("подтягивает соцсети из шапки подтверждённого профиля и не зацикливается на взаимных ссылках", async () => {
    const fb = "https://facebook.com/kava_nft", ig = "https://instagram.com/kava_nft", tg = "https://t.me/kavanft";
    const f = fixture([fb], {
      [fb]: profile(fb, { network: "Facebook", socialLinks: [ig, tg, "https://www.instagram.com/kava_nft/"] }),
      [ig]: profile(ig, { socialLinks: [fb] }),
      [tg]: profile(tg, { network: "Telegram", socialLinks: [ig] }),
    });
    const s = await inspect(candidate, f);
    expect(f.opened).toEqual([fb, ig, tg]);
    expect([...s.socialUrls]).toEqual([fb, ig, tg]); expect(s.socialProfiles).toHaveLength(3);
    expect(decide(s)).toBe("selected"); expect(f.fetched).toEqual([]);
  });
  it("не обрезает список Maps до четырёх соцсетей и не считает их сайтом", () => {
    const links = ["https://instagram.com/kava", "https://facebook.com/kava", "https://t.me/kavanft", "https://tiktok.com/@kava", "https://youtube.com/@kava", "https://linkedin.com/company/kava"];
    const c = candidateFromDetails({ name: candidate.name, blockText: "4.7 (40)", blockLabels: [], headText: "", address: "", phoneId: "", phoneLabel: "", website: "", category: "", links,
      url: "https://google.com/maps/place/kava" }, candidate);
    expect(c.socialLinks).toEqual(links); expect(c.websiteUri).toBeNull();
  });
  it("ссылка на сайт в подтверждённом профиле считается наличием сайта без загрузки", async () => {
    const url = "https://instagram.com/kava_nft";
    const foreign = "https://video-service.example/";
    const f = fixture([url], { [url]: profile(url, { links: [foreign, "https://gmail.com", "https://muse.ai/"] }) }, { [foreign]: "<title>Video hosting</title><p>Upload your videos</p>" });
    const s = await inspect(candidate, f);
    expect(f.fetched).toEqual([]); expect(decide(s)).toBe("excluded"); expect(s.ambiguousSites).toHaveLength(0);
  });
  it("не пропускает настоящий сайт, если в профиле есть посторонняя ссылка", async () => {
    const url = "https://instagram.com/kava_nft"; const site = "https://kava-nft.example/";
    const f = fixture([url], { [url]: profile(url, { links: ["https://muse.ai/", site] }) }, { [site]: "<title>Kava NFT</title><p>Дніпро</p>" });
    expect(decide(await inspect(candidate, f))).toBe("excluded");
  });
  it("ссылка из подтверждённого профиля не требует контактов на странице", async () => {
    const url = "https://instagram.com/kava_nft"; const site = "https://another-project.example/";
    const f = fixture([url], { [url]: profile(url, { links: [site] }) }, { [site]: "<title>Kava NFT fan page</title><p>Community project</p>" });
    const s = await inspect(candidate, f);
    expect(s.confirmedSites).toHaveLength(1); expect(decide(s)).toBe("excluded");
  });
  it("дедуплицирует переадресацию fb.com и конечный профиль из выдачи", async () => {
    const f = fixture(["https://facebook.com/shepitcoffeebar/"]);
    await inspect({ ...candidate, websiteUri: "http://fb.com/shepitcoffeebar" }, f);
    expect(f.opened).toEqual(["https://facebook.com/shepitcoffeebar"]);
  });
  it("не открывает reel и группы из выдачи как профили бизнеса", async () => {
    const f = fixture(["https://instagram.com/reel/123", "https://facebook.com/groups/kava"]);
    await inspect(candidate, f); expect(f.opened).toHaveLength(0);
  });
  it("недоступность профиля из карточки сохраняет ручную проверку", async () => {
    const url = "https://instagram.com/kava_nft";
    const f = fixture([url], { [url]: profile(url, { accessible: false }) });
    expect(decide(await inspect({ ...candidate, websiteUri: url }, f))).toBe("manual"); expect(f.opened).toHaveLength(1);
  });
  it("недоступный профиль из релевантной выдачи не означает отсутствие сайта", async () => {
    const url = "https://instagram.com/kava_nft";
    const f = fixture([url], { [url]: profile(url, { accessible: false }) });
    expect(decide(await inspect(candidate, f))).toBe("manual");
  });
  it("ссылка из подтверждённого профиля имеет приоритет после неподтверждённого веб-результата", async () => {
    const url = "https://instagram.com/kava_nft"; const site = "https://another-project.example/";
    const f = fixture([site, url], { [url]: profile(url, { links: [site] }) }, { [site]: "<title>Другой проект</title><p>Никаких данных о бизнесе</p>" });
    const s = await inspect(candidate, f);
    expect(s.confirmedSites[0]).toMatchObject({ url: site, ownership: "owner_provided" });
    expect(decide(s)).toBe("excluded");
  });
  it.each(["https://kava.example/", "https://kava.tilda.ws/", "https://linktr.ee/kava"])("сайт %s из Maps достаточен без загрузки страницы", async (site) => {
    const f = fixture([]); const s = await inspect({ ...candidate, websiteUri: site }, f);
    expect(f.fetched).toEqual([]); expect(s.websiteVerdict).toBe("found"); expect(decide(s)).toBe("excluded");
  });
  it("остановка поиска не запускает открытие найденных профилей", async () => {
    const f = fixture(["https://instagram.com/kava_nft"]);
    let stopped = false;
    f.ad.webSearch.search = async () => { stopped = true; return [{ url: "https://instagram.com/kava_nft", title: candidate.name, snippet: "" }]; };
    await expect(stageWebsite(newState(candidate), f.ad, { ...ctx, shouldStop: () => stopped })).rejects.toBeInstanceOf(StopRequestedError);
    expect(f.opened).toHaveLength(0);
  });
});

describe("извлечение ссылок из описания", () => {
  it("не превращает почту на любом домене в сайт", () => {
    const links = profileLinks({ url: "https://instagram.com/kava", headerText: "Заказы: coffee@gmail.com; hello@brand.ua info@own-domain.com. Сайт: kava.ua", links: ["mailto:coffee@gmail.com", "https://gmail.com/", "https://muse.ai/", "https://outlook.com/"] });
    expect(links).toEqual(["https://kava.ua"]);
  });
  it("домен может быть указан одновременно в почте и отдельной ссылке на сайт", () => {
    const links = profileLinks({ url: "https://instagram.com/kava", headerText: "info@kava.ua · kava.ua", links: [] });
    expect(links).toEqual(["https://kava.ua"]);
  });
  it("скрипт читает шапку и не собирает ссылки из ленты и футера", async () => {
    const header = { innerText: "Kava NFT Дніпро kava.ua", querySelectorAll: () => [{ href: "https://kava.ua" }] };
    const session = { delayMs: 0, goto: async () => {}, page: async () => ({ evaluate: async (script: string) => runInNewContext(script, {
      location: { href: "https://instagram.com/kava_nft", hostname: "instagram.com" },
      document: { title: "Kava NFT", querySelector: (s: string) => s === "header" ? header : null,
        querySelectorAll: () => [{ href: "https://foreign.example" }], body: { innerText: "Рекомендации foreign.example" } },
    }) }) } as unknown as BrowserSession;
    const p = await createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect("https://instagram.com/kava_nft", candidate, ctx);
    expect(p.links).toEqual(["https://kava.ua"]); expect(p.ownership).toBe("confirmed");
  });
  it("не объявляет проверку полной, если прочитаны лишь метаданные, а биография не загрузилась", async () => {
    const session = { delayMs: 0, goto: async () => {}, page: async () => ({ evaluate: async (script: string) => runInNewContext(script, {
      location: { href: "https://facebook.com/kavanft", hostname: "facebook.com" },
      document: { title: "Kava NFT", querySelector: (s: string) => s.startsWith("meta[") ? { getAttribute: () => "Kava NFT Дніпро" } : null,
        querySelectorAll: () => [], body: { innerText: "Войти Смотреть публикации" } },
    }) }) } as unknown as BrowserSession;
    const p = await createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect("https://facebook.com/kavanft", candidate, ctx);
    expect(p.accessible).toBe(false); expect(p.links).toHaveLength(0);
  });
});

describe("сохранение проверенных соцсетей", () => {
  it("полный запуск сохраняет профиль для аналитики, а повторный не открывает бизнес и соцсеть заново", async () => {
    const oldBrowserPath = process.env.LEADFIND_BROWSER_PATH;
    setDb(openDb(":memory:")); process.env.LEADFIND_BROWSER_PATH = process.execPath;
    try {
      const url = "https://instagram.com/kava_nft";
      const content = { bio: "Кава та десерти", recentPosts: [{ url: "https://instagram.com/p/one/", caption: "Нові сніданки", publishedAt: "2026-12-01" }] };
      const f = fixture([url, url + "/?igsh=123"], { [url]: profile(url, content) });
      f.ad.businessSearch.search = async () => [candidate];
      const first = createRun({ city: candidate.city, categories: [candidate.category], limit: 1 }, null).id;
      run("UPDATE runs SET status='running' WHERE id=?", first);
      await processRun(first, f.ad);
      const item = one<{ outcome: string; social: string }>("SELECT outcome,social FROM run_items WHERE run_id=?", first)!;
      expect(item.outcome).toBe("selected"); expect(JSON.parse(item.social)).toHaveLength(1);
      expect(JSON.parse(item.social)[0]).toMatchObject({ url, accessible: true, ownership: "confirmed" });
      const business = one<{ business_id: number }>("SELECT business_id FROM run_items WHERE run_id=?", first)!;
      expect(getBusiness(business.business_id).latestItem?.social[0]).toMatchObject(content);
      const second = createRun({ city: candidate.city, categories: [candidate.category], limit: 1 }, null).id;
      run("UPDATE runs SET status='running' WHERE id=?", second);
      await processRun(second, f.ad);
      expect(f.opened).toEqual([url]);
      expect(one<{ outcome: string }>("SELECT outcome FROM run_items WHERE run_id=?", second)?.outcome).toBe("skipped");
    } finally {
      getDb().close(); setDb(null);
      if (oldBrowserPath === undefined) delete process.env.LEADFIND_BROWSER_PATH;
      else process.env.LEADFIND_BROWSER_PATH = oldBrowserPath;
    }
  });
});
