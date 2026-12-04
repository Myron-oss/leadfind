import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb, one, openDb, run, setDb } from "../src/lib/db";
import { classifyUrl } from "../src/lib/classify";
import { decide, finalizeWebsite, newState, stageReputation, stageWebsite } from "../src/lib/checks";
import { repairDirectoryDecisions } from "../src/lib/repair-directory-decisions";
import { createRun, getRun, stats } from "../src/lib/queries";
import { upsertBusiness } from "../src/lib/repo";
import { DEFAULT_SETTINGS, type Candidate, type CheckRecord, type Reason } from "../src/lib/types";
import type { RunContext } from "../src/lib/adapters/types";
import { createDemoAdapters } from "./fixtures/fake-adapters";

const candidate: Candidate = {
  source: "test", sourceId: "coffee:1", name: "Coffee Mug", category: "кофейни", city: "Київ",
  address: "вулиця Спаська, 5, Київ, 02000", phone: "+380441112233", mapsUrl: null,
  rating: 4.5, reviewsCount: 50, businessStatus: "OPERATIONAL", websiteUri: null,
};
const ctx: RunContext = { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} };
const official = `<title>Coffee Mug</title><h1>Coffee Mug</h1><nav>О нас Контакты Отзывы</nav><p>Київ +380441112233</p><button>Оставить отзыв</button>`;
const portal = `<title>Coffee Mug — отзывы, адрес</title><nav>Каталог компаний Все заведения</nav>
  <h1>Coffee Mug</h1><p>Київ +380441112233</p><button>Это ваша компания?</button><button>Оставить отзыв</button>`;

function adapters(results: string[], pages: Record<string, { body: string; finalUrl?: string; status?: number }> = {}) {
  const ad = createDemoAdapters();
  ad.webSearch.search = async () => results.map((url) => ({ url, title: candidate.name, snippet: "" }));
  ad.pageFetcher.fetch = async (url) => {
    const page = pages[url];
    if (!page) throw new Error("Незапланированная загрузка: " + url);
    return { url, finalUrl: page.finalUrl ?? url, status: page.status ?? 200, body: page.body,
      contentType: "text/html", redirects: [], truncated: false };
  };
  return ad;
}

async function inspect(c: Candidate, ad: ReturnType<typeof adapters>) {
  const state = newState(c);
  stageReputation(state, DEFAULT_SETTINGS);
  await stageWebsite(state, ad, ctx);
  finalizeWebsite(state);
  return state;
}

describe("справочники и собственные сайты", () => {
  it.each([
    "https://mesta.com.ua/ua/place/coffee-mug/",
    "https://www.mesta.com.ua/place/coffee-mug/",
    "https://www.jpnumber.com/numberinfo_06_7332_7686.html",
    "https://ratelist.top/281114",
    "https://wanderlog.com/place/details/3642158/belkastrelka-coffeebar",
  ])("%s не считается сайтом и не требует ручной проверки", async (url) => {
    expect(classifyUrl(url).kind).toBe("directory");
    // Для известных площадок даже не требуется загружать HTML.
    const state = await inspect(candidate, adapters([url]));
    expect(decide(state)).toBe("selected");
    expect(state.ambiguousSites).toHaveLength(0);
    expect(state.websiteVerdict).toBe("not_found");
  });

  it("неизвестный каталог с совпавшими контактами также не мешает отбору", async () => {
    const url = "https://city-directory.example/place/coffee-mug";
    const state = await inspect(candidate, adapters([url], { [url]: { body: portal } }));
    expect(decide(state)).toBe("selected");
    expect(state.confirmedSites).toHaveLength(0);
    expect(state.ambiguousSites).toHaveLength(0);
    expect(state.checks.some((c) => c.detail.includes("Карточка на сторонней площадке"))).toBe(true);
  });

  it("неизвестный домен в поле сайта Google Maps считается сайтом по правилу явной ссылки", async () => {
    const url = "https://catalog.example/coffee-mug";
    const state = await inspect({ ...candidate, websiteUri: url }, adapters([], { [url]: { body: portal } }));
    expect(decide(state)).toBe("excluded");
  });

  it("каталог с числовыми карточками и похожими заведениями распознаётся по содержимому", async () => {
    const url = "https://unknown-ratings.example/281114";
    const body = `<title>Coffee Mug — отзывы</title><h1>Coffee Mug</h1><p>Отзывы посетителей Похожие места</p>
      <a href="/281115">Кафе 1</a><a href="/281116">Кафе 2</a><a href="/281117">Кафе 3</a>`;
    expect(decide(await inspect(candidate, adapters([url], { [url]: { body } })))).toBe("selected");
  });

  it("Poster menu.ps.me считается электронным меню, а не неизвестным сайтом", async () => {
    const url = "https://menu.ps.me/vLuDOR012QA";
    expect(classifyUrl(url).kind).toBe("menu");
    const state = await inspect({ ...candidate, websiteUri: url }, adapters([], {
      [url]: { body: "<title>Coffee Mug — меню</title><p>Еспресо 40 грн Капучино 60 грн Лате 70 грн</p>" },
    }));
    expect(decide(state)).toBe("selected");
  });

  it("явная ссылка Google Maps не требует загрузки даже при перенаправлении", async () => {
    const url = "https://redirect.example/cafe";
    const state = await inspect({ ...candidate, websiteUri: url }, adapters([], {
      [url]: { body: "", finalUrl: "https://mesta.com.ua/place/coffee-mug/", status: 403 },
    }));
    expect(decide(state)).toBe("excluded");
    expect(state.siteCheckGaps).toHaveLength(0);
  });

  it("отзывы на собственном сайте не превращают его в справочник", async () => {
    const url = "https://coffee-mug.example/reviews";
    const state = await inspect(candidate, adapters([url], { [url]: { body: official } }));
    expect(decide(state)).toBe("excluded");
    expect(state.websiteVerdict).toBe("found");
  });

  it("указанный бизнесом сайт с подтверждёнными контактами допустим на домене с другим названием", async () => {
    const url = "https://hospitality-group.example/brands/coffee-mug";
    const state = await inspect({ ...candidate, websiteUri: url }, adapters([], { [url]: { body: official } }));
    expect(decide(state)).toBe("excluded");
  });

  it("после справочника продолжается поиск настоящего сайта", async () => {
    const url = "https://coffee-mug.example/";
    const state = await inspect(candidate, adapters(["https://mesta.com.ua/place/coffee-mug/", url], { [url]: { body: official } }));
    expect(decide(state)).toBe("excluded");
    expect(state.confirmedSites[0].url).toBe(url);
  });

  it("сомнительный сайт без признаков каталога сохраняет ручную проверку", async () => {
    const url = "https://unknown.example/profile/coffee-mug";
    const state = await inspect(candidate, adapters([url], { [url]: { body: official } }));
    expect(decide(state)).toBe("manual");
  });
});

describe("уточнение сохранённых результатов без повторного открытия бизнеса", () => {
  beforeEach(() => { setDb(openDb(":memory:")); process.env.LEADFIND_BROWSER_PATH = process.execPath; });
  afterEach(() => { getDb().close(); setDb(null); });

  function savedManual(extraGap = false) {
    const id = createRun({ city: "Київ", categories: ["кофейни"], limit: 1 }, null).id;
    const businessId = upsertBusiness("real", candidate, DEFAULT_SETTINGS).id;
    const evidence = { confirmed: [], ambiguous: [{ url: "https://mesta.com.ua/place/coffee-mug/", kind: "website", ownership: "unconfirmed" }], gaps: extraGap ? ["Профиль недоступен"] : [] };
    const reasons: Reason[] = [{ kind: "manual", code: "site_ambiguous", text: "Похожая страница mesta.com.ua: нужна ручная проверка" }];
    if (extraGap) reasons.push({ kind: "manual", code: "site_check_gap", text: "Профиль недоступен" });
    const checks: CheckRecord[] = ["rating", "reviews", "web_search"].map((key) => ({ key, label: key, status: "passed", detail: "ok", at: "2026-01-01" }));
    run(`INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,website_verdict,reasons,checks,website_evidence,checked_at)
      VALUES(?,?,1,1,'manual','insufficient',?,?,?,'2026-01-01')`, id, businessId, JSON.stringify(reasons), JSON.stringify(checks), JSON.stringify(evidence));
    run("UPDATE runs SET status='completed',found=1,checked=1,manual=1 WHERE id=?", id);
    return { id, businessId };
  }

  it("снимает единственную ложную причину, сохраняет ссылку и исправляет счётчики один раз", () => {
    const { id, businessId } = savedManual();
    expect(repairDirectoryDecisions()).toEqual({ updated: 1, selected: 1 });
    const item = one<{ outcome: string; website_evidence: string; checks: string }>("SELECT outcome,website_evidence,checks FROM run_items WHERE business_id=?", businessId)!;
    expect(item.outcome).toBe("selected");
    expect(JSON.parse(item.website_evidence).references[0].url).toBe("https://mesta.com.ua/place/coffee-mug/");
    expect(JSON.parse(item.checks)).toHaveLength(4);
    expect(getRun(id).run.counters).toMatchObject({ manual: 0, selected: 1, checked: 1 });
    expect(stats({ mode: "real", periodDays: null, city: null, category: null, q: null }).selected).toBe(1);
    expect(repairDirectoryDecisions()).toEqual({ updated: 0, selected: 0 });
    expect(one("SELECT 1 FROM businesses WHERE id=?", businessId)).toBeDefined();
  });

  it("другие незавершённые проверки продолжают требовать ручного решения", () => {
    savedManual(true);
    expect(repairDirectoryDecisions()).toEqual({ updated: 1, selected: 0 });
    expect(one<{ outcome: string }>("SELECT outcome FROM run_items")?.outcome).toBe("manual");
  });

  it("не объявляет старый результат полным, если соцсети из поиска ещё не открывались", () => {
    const { businessId } = savedManual();
    const row = one<{ website_evidence: string }>("SELECT website_evidence FROM run_items WHERE business_id=?", businessId)!;
    const evidence = JSON.parse(row.website_evidence); evidence.socialLinks = ["https://instagram.com/coffee_mug"];
    run("UPDATE run_items SET website_evidence=? WHERE business_id=?", JSON.stringify(evidence), businessId);
    expect(repairDirectoryDecisions()).toEqual({ updated: 1, selected: 0 });
    expect(one<{ outcome: string; website_verdict: string }>("SELECT outcome,website_verdict FROM run_items WHERE business_id=?", businessId))
      .toMatchObject({ outcome: "manual", website_verdict: "insufficient" });
    expect(repairDirectoryDecisions()).toEqual({ updated: 0, selected: 0 });
  });

  it("снимает ложное предупреждение о почте без удаления сохранённых ссылок и других причин", () => {
    const { businessId } = savedManual(true);
    run("UPDATE run_items SET website_evidence = replace(website_evidence, 'https://mesta.com.ua/place/coffee-mug/', 'https://gmail.com'), reasons = replace(reasons, 'mesta.com.ua', 'gmail.com') WHERE business_id=?", businessId);
    expect(repairDirectoryDecisions()).toEqual({ updated: 1, selected: 0 });
    const row = one<{ reasons: string; website_evidence: string }>("SELECT reasons,website_evidence FROM run_items WHERE business_id=?", businessId)!;
    expect(JSON.parse(row.reasons).some((r: Reason) => r.code === "site_ambiguous")).toBe(false);
    expect(JSON.parse(row.website_evidence).references[0].url).toBe("https://gmail.com");
  });

  it("сохраняет корректные счётчики, если ранее исправленный результат имеет непроверенные соцсети", () => {
    const { id, businessId } = savedManual();
    repairDirectoryDecisions();
    const row = one<{ website_evidence: string }>("SELECT website_evidence FROM run_items WHERE business_id=?", businessId)!;
    const evidence = JSON.parse(row.website_evidence); evidence.socialLinks = ["https://instagram.com/coffee_mug"];
    run("UPDATE run_items SET website_evidence=? WHERE business_id=?", JSON.stringify(evidence), businessId);
    expect(repairDirectoryDecisions()).toEqual({ updated: 1, selected: 0 });
    expect(getRun(id).run.counters).toMatchObject({ manual: 1, selected: 0, checked: 1 });
    expect(repairDirectoryDecisions()).toEqual({ updated: 0, selected: 0 });
  });
});
