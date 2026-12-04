import { describe, expect, it, vi } from "vitest";
import https from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { EventEmitter } from "node:events";
import { gzipSync } from "node:zlib";
import { createDemoAdapters } from "./fixtures/fake-adapters";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";
import { addressComponents, checkOwnership, extractFacts } from "../src/lib/page-analysis";
import { decide, finalizeWebsite, newState, stageWebsite } from "../src/lib/checks";
import { candidateFromDetails, createLocalAdapters, googleResultUrl, profileLinks, unwrapSocialRedirect } from "../src/lib/browser/local";
import { webSearchEngine } from "../src/lib/sources";
import { safeFetch, withRetry } from "../src/lib/safe-fetch";
import { StopRequestedError, type RunContext } from "../src/lib/adapters/types";
import type { BrowserSession } from "../src/lib/browser/session";

const candidate: Candidate = { source: "qa", sourceId: "precision:1", name: "Coffee Audit", category: "кофейни", city: "Київ",
  address: "вулиця Хрещатик, 1, Київ", phone: "+380441112233", mapsUrl: null, rating: 4.7, reviewsCount: 50,
  businessStatus: "OPERATIONAL", websiteUri: null };
const ctx: RunContext = { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} };
const website = "https://coffee-audit.example/";
function fixture(body: string, opts: { status?: number; truncated?: boolean; fail?: boolean; relevant?: boolean } = {}) {
  const ad = createDemoAdapters();
  const url = opts.relevant === false ? "https://another-company.example/" : website;
  ad.webSearch.search = async () => [{ url, title: opts.relevant === false ? "Other company" : candidate.name, snippet: "" }];
  ad.pageFetcher.fetch = async () => {
    if (opts.fail) throw new Error("Тайм-аут запроса");
    return { url, finalUrl: url, status: opts.status ?? 200, contentType: "text/html", body, redirects: [], truncated: opts.truncated ?? false };
  };
  return ad;
}
async function inspect(ad: ReturnType<typeof fixture>, c = candidate) {
  const s = newState(c); await stageWebsite(s, ad, ctx); finalizeWebsite(s); return s;
}

describe("QA F01 — непрочитанный сайт не означает отсутствие сайта", () => {
  it.each([403, 404, 429, 503])("релевантный результат HTTP %i требует проверки", async (status) => {
    const s = await inspect(fixture("", { status })); expect(decide(s)).toBe("manual"); expect(s.websiteVerdict).toBe("insufficient");
  });
  it("тайм-аут релевантного результата требует проверки", async () => {
    expect(decide(await inspect(fixture("", { fail: true })))).toBe("manual");
  });
  it("пустой HTML релевантного сайта не доказывает отсутствие сайта", async () => {
    expect(decide(await inspect(fixture("<html><body></body></html>")))).toBe("manual");
  });
  it("ошибка нерелевантного результата не мешает отбору", async () => {
    expect(decide(await inspect(fixture("", { fail: true, relevant: false })))).toBe("selected");
  });
  it("JavaScript-оболочка не считается полностью прочитанным сайтом", async () => {
    const s = await inspect(fixture(`<title>Loading</title><div id="root"></div><script>document.body.innerText='Coffee Audit Київ';</script>`));
    expect(decide(s)).toBe("manual"); expect(s.siteCheckGaps).not.toHaveLength(0);
  });
  it("длинный текст загрузки в JavaScript-оболочке не превращает релевантный результат в чужой сайт", async () => {
    expect(decide(await inspect(fixture('<title>Loading</title><div id="root">Please wait while we load the information for this page. This can take a few moments.</div><script src="/app.js"></script>')))).toBe("manual");
  });
  it("усечённый ответ не даёт уверенного результата", async () => {
    expect(decide(await inspect(fixture("<title>Coffee Audit</title><p>Київ</p>", { truncated: true })))).toBe("manual");
  });
  it("обрывок страницы с признаками отзывов не доказывает, что это справочник", async () => {
    expect(decide(await inspect(fixture("<title>Coffee Audit — отзывы</title><p>Залишити відгук. Каталог організацій. Додати компанію.</p>", { truncated: true })))).toBe("manual");
  });
  it("настоящий сайт продолжает исключать бизнес", async () => {
    expect(decide(await inspect(fixture("<title>Coffee Audit</title><p>Київ +380441112233</p>")))).toBe("excluded");
  });
});

describe("QA F04 — контакты и принадлежность", () => {
  it.each(["Київ, вулиця Хрещатик, 1", "вул. Хрещатик, 1, Київ"])("разбирает улицу в %s", (address) => {
    expect(addressComponents(address, "Київ")).toEqual({ street: "хрещатик", house: "1" });
  });
  it("город с номером другого дома не подтверждает адрес", () => {
    const own = checkOwnership(extractFacts("<title>Другой бизнес</title><p>Київ, вулиця Інша, 1</p>", website), website, { ...candidate, address: "Київ, вулиця Хрещатик, 1" });
    expect(own.confirmed).toBe(false); expect(own.signals).not.toContain("совпадает адрес");
  });
  it("сопоставляет английский адрес с номером перед улицей", () => {
    const own = checkOwnership(extractFacts("<title>Coffee Audit</title><p>London. 12 Main Street</p>", website), website, { ...candidate, phone: null, city: "London", address: "12 Main Street, London" });
    expect(own.confirmed).toBe(true); expect(own.conflicts).toEqual([]); expect(own.signals).toContain("совпадает адрес");
  });
  it("совпадение названия и города не отменяет конфликт телефона", () => {
    const own = checkOwnership(extractFacts("<title>Coffee Audit</title><p>Київ +380999998877</p>", website), website, candidate);
    expect(own.confirmed).toBe(false); expect(own.conflicts).toContain("указан другой телефон");
  });
  it("номер в другом месте страницы не подменяет номер дома", () => {
    const own = checkOwnership(extractFacts("<title>Coffee Audit</title><p>Київ, вулиця Хрещатик, 99</p><p>Зал 1</p>", website), website, candidate);
    expect(own.confirmed).toBe(false); expect(own.conflicts).toContain("указан другой адрес");
  });
  it("дополнительный телефон не мешает, если один телефон совпал", () => {
    const own = checkOwnership(extractFacts("<title>Coffee Audit</title><p>Київ +380999998877; +380441112233</p>", website), website, candidate);
    expect(own.confirmed).toBe(true);
  });
  it("даты не принимаются за конфликтующий телефон", () => {
    const own = checkOwnership(extractFacts("<title>Coffee Audit</title><p>Київ, основано 2026-11-29</p>", website), website, candidate);
    expect(own.conflicts).not.toContain("указан другой телефон");
  });
  it("явная ссылка из Google Maps подтверждает наличие сайта независимо от содержимого", async () => {
    const ad = fixture("<title>Coffee Audit</title><p>Київ +380999998877</p>"); ad.webSearch.search = async () => [];
    expect(decide(await inspect(ad, { ...candidate, websiteUri: website }))).toBe("excluded");
  });
  it("некорректная HTML-сущность не обрушает анализ", () => {
    expect(() => extractFacts("<title>&#99999999999;</title>", website)).not.toThrow();
  });
});

describe("HTTP — целостность и кодировка ответа", () => {
  async function response(bytes: Buffer, headers: Record<string, string>, complete = true, maxBytes?: number) {
    const mock = vi.spyOn(https, "request").mockImplementationOnce(((...args: unknown[]) => {
      const callback = args[2] as (res: IncomingMessage) => void;
      const req = new EventEmitter() as ClientRequest;
      req.end = (() => {
        queueMicrotask(() => {
          const res = new EventEmitter() as IncomingMessage;
          Object.assign(res, { headers, statusCode: 200, complete });
          callback(res); res.emit("data", bytes); res.emit("end"); res.emit("close"); req.emit("close");
        });
        return req;
      }) as ClientRequest["end"];
      return req;
    }) as typeof https.request);
    try { return await safeFetch(website, { maxBytes }); } finally { mock.mockRestore(); }
  }
  it("читает gzip, даже если сервер проигнорировал запрос identity", async () => {
    const html = "<title>Кав’ярня Київ</title>";
    expect((await response(gzipSync(html), { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" })).body).toBe(html);
  });
  it("читает кириллицу в windows-1251", async () => {
    const bytes = Buffer.from([0xca, 0xe8, 0xe5, 0xe2]);
    expect((await response(bytes, { "content-type": "text/html; charset=windows-1251" })).body).toBe("Киев");
  });
  it("не возвращает оборванный ответ как успешный HTML", async () => {
    await expect(response(Buffer.from("<html>"), { "content-type": "text/html" }, false)).rejects.toThrow(/оборвался/);
  });
  it("ограничивает распакованный размер ответа", async () => {
    await expect(response(gzipSync("a".repeat(10_000)), { "content-type": "text/html", "content-encoding": "gzip" }, true, 100)).rejects.toThrow(/декодировать/);
  });
});

describe.each(["google", "duckduckgo"] as const)("QA F05 — состояние поисковой выдачи (%s)", (engine) => {
  function searchAdapter(data: unknown) {
    const page = { waitForSelector: async () => {}, evaluate: async () => data };
    const session = { page: async () => page, goto: async () => {}, gate: async () => false } as unknown as BrowserSession;
    return createLocalAdapters(session, DEFAULT_SETTINGS, engine).webSearch;
  }
  it("пустой контейнер не доказывает отсутствие результатов", async () => {
    await expect(searchAdapter({ rows: [], explicitNoResults: false }).search("Coffee Audit", ctx)).rejects.toThrow(/не завершена/);
  });
  it("явное отсутствие результатов является успешным пустым ответом", async () => {
    await expect(searchAdapter({ rows: [], explicitNoResults: true }).search("Coffee Audit", ctx)).resolves.toEqual([]);
  });
  it("неподдерживаемая форма ответа не маскируется под пустую выдачу", async () => {
    await expect(searchAdapter([]).search("Coffee Audit", ctx)).rejects.toThrow(/не завершена/);
  });
});

describe("QA F10/F11 — профили и ссылки из описания", () => {
  it("сохраняет значимый Facebook id из дополнительных ссылок Maps", () => {
    const c = candidateFromDetails({ name: candidate.name, blockText: "4,7", blockLabels: ["50 відгуків"], headText: "", address: candidate.address!, phoneId: "", phoneLabel: "", website: "", category: "",
      links: ["https://facebook.com/profile.php?id=12345678&ref=maps"], url: "https://google.com/maps/place/CoffeeAudit/" }, candidate);
    expect(c.socialLinks).toEqual(["https://facebook.com/profile.php?id=12345678"]);
  });
  it.each(["coffeeaudit.coffee", "coffeeaudit.company", "coffeeaudit.agency", "coffeeaudit.dev", "кава.укр"])("извлекает домен %s целиком", (domain) => {
    const links = profileLinks({ url: "https://instagram.com/coffee_audit", headerText: `Наш сайт ${domain}`, links: [] });
    expect(links).toEqual([new URL(`https://${domain}`).toString().replace(/\/$/, "")]);
  });
  it("не отбрасывает обычный путь /link/menu", () => {
    expect(unwrapSocialRedirect("https://coffeeaudit.example/link/menu")).toBe("https://coffeeaudit.example/link/menu");
  });
  it("не распаковывает похожий, но чужой домен tiktok", () => {
    expect(unwrapSocialRedirect("https://eviltiktok.com/link/?target=https://example.com/")).toBe("https://eviltiktok.com/link/?target=https://example.com/");
  });
});

describe("QA F12 — отмена и бюджет обхода", () => {
  it("передаёт контекст отмены во все браузерные вкладки", async () => {
    const seen: Array<{ name: string; context: RunContext }> = [];
    const session = { page: async (name: string, context: RunContext) => { seen.push({ name, context }); throw new Error("Контекст получен"); } } as unknown as BrowserSession;
    const ad = createLocalAdapters(session, DEFAULT_SETTINGS);
    await expect(ad.businessSearch.search({ city: candidate.city, category: candidate.category, limit: 1 }, ctx)).rejects.toThrow("Контекст получен");
    await expect(ad.businessSearch.details!(candidate, ctx)).rejects.toThrow("Контекст получен");
    await expect(ad.webSearch.search("Coffee Audit", ctx)).rejects.toThrow("Контекст получен");
    await expect(ad.social.inspect("https://instagram.com/coffee_audit", candidate, ctx)).rejects.toThrow("Контекст получен");
    expect(seen.map((s) => s.name)).toEqual(["maps", "maps", "search", "social"]);
    expect(seen.every((s) => s.context === ctx)).toBe(true);
  });
  it("отмена чтения Maps не запускает повторную попытку и проверку препятствий", async () => {
    const ac = new AbortController(); let calls = 0; let gates = 0;
    const session = { page: async () => ({}), goto: async () => { calls++; ac.abort(new Error("Остановлено")); throw new Error("net::ERR_TIMED_OUT"); },
      gate: async () => { gates++; return false; } } as unknown as BrowserSession;
    const details = createLocalAdapters(session, DEFAULT_SETTINGS).businessSearch.details!;
    await expect(details(candidate, { ...ctx, signal: ac.signal })).rejects.toThrow("Остановлено");
    expect(calls).toBe(1); expect(gates).toBe(0);
  });
  it("не делает новый HTTP-запрос после остановки во время чтения меню", async () => {
    const ad = fixture(""); let stopped = false; let fetched = 0;
    ad.pageFetcher.fetch = async (url) => {
      fetched++; stopped = true;
      return { url, finalUrl: url, status: 200, contentType: "text/html", body: '<title>Меню</title><a href="https://other.example">Другой сайт</a>', redirects: [], truncated: false };
    };
    await expect(stageWebsite(newState({ ...candidate, websiteUri: "https://audit.choiceqr.com/" }), ad, { ...ctx, shouldStop: () => stopped })).rejects.toBeInstanceOf(StopRequestedError);
    expect(fetched).toBe(1);
  });
  it("вложенные меню ограничены глубиной, а не обходятся бесконечно", async () => {
    const ad = fixture(""); let fetched = 0; ad.webSearch.search = async () => [];
    ad.pageFetcher.fetch = async (url) => {
      fetched++; return { url, finalUrl: `https://${fetched % 2 ? 'other' : 'audit'}.choiceqr.com/?page=${fetched}`, status: 200, contentType: "text/html", body: `<title>Меню</title><a href="https://next${fetched}.example/">Меню</a>`, redirects: [], truncated: false };
    };
    const s = await inspect(ad, { ...candidate, websiteUri: "https://audit.choiceqr.com/" });
    expect(fetched).toBeLessThanOrEqual(4); expect(decide(s)).toBe("manual");
  });
  it("отменённая загрузка не начинает сетевой запрос", async () => {
    const ac = new AbortController(); ac.abort(new Error("Остановлено"));
    await expect(safeFetch("https://example.com", { signal: ac.signal })).rejects.toThrow("Остановлено");
  });
  it("не обходит бесконечную цепочку ссылок между профилями", async () => {
    const ad = fixture(""); let opened = 0; ad.webSearch.search = async () => [];
    ad.social.inspect = async (url) => {
      opened++;
      return { network: "Instagram", url, ownership: "confirmed", ownershipSignals: [], meaningfulPosts: null, lastPostAt: null,
        accessible: true, links: [`https://instagram.com/coffee_audit_${opened}`] };
    };
    const s = await inspect(ad, { ...candidate, websiteUri: "https://instagram.com/coffee_audit" });
    expect(opened).toBe(16); expect(decide(s)).toBe("manual");
  });
  it("отмена прерывает паузу повторной попытки", async () => {
    const ac = new AbortController(); let calls = 0;
    const result = withRetry(async () => { calls++; throw new Error("timeout"); }, { signal: ac.signal, delayMs: 10_000 });
    ac.abort(new Error("Остановлено")); await expect(result).rejects.toThrow("Остановлено"); expect(calls).toBe(1);
  });
});

describe("поиск Google в Chrome по умолчанию", () => {
  it("по умолчанию — Google; DuckDuckGo только при явном LEADFIND_WEB_SEARCH", () => {
    expect(webSearchEngine({} as NodeJS.ProcessEnv)).toBe("google");
    expect(webSearchEngine({ LEADFIND_WEB_SEARCH: "bing" } as unknown as NodeJS.ProcessEnv)).toBe("google");
    expect(webSearchEngine({ LEADFIND_WEB_SEARCH: "DuckDuckGo" } as unknown as NodeJS.ProcessEnv)).toBe("duckduckgo");
  });

  it("открывает обычную выдачу google.com в окне Chrome и берёт органические ссылки", async () => {
    const visited: string[] = [];
    const data = {
      rows: [
        { href: "https://kava.example/", title: "Kava — офіційний сайт", snippet: "Київ" },
        { href: "/url?q=https://instagram.com/kava_ua&sa=U", title: "Kava (@kava_ua)", snippet: "" },
        { href: "/search?q=kava&tbm=isch", title: "Картинки", snippet: "" },
      ],
      explicitNoResults: false,
    };
    const page = { waitForSelector: async () => {}, evaluate: async () => data };
    const session = { page: async () => page, goto: async (_p: unknown, url: string) => { visited.push(url); }, gate: async () => false } as unknown as BrowserSession;
    const ad = createLocalAdapters(session, DEFAULT_SETTINGS, "google");
    expect(ad.webSearch.id).toBe("local_google");
    const res = await ad.webSearch.search("Kava Київ", ctx);
    expect(visited[0]).toMatch(/^https:\/\/www\.google\.com\/search\?q=Kava%20%D0%9A%D0%B8%D1%97%D0%B2&hl=/);
    expect(res.map((r) => r.url)).toEqual(["https://kava.example/", "https://instagram.com/kava_ua"]);
  });

  it("служебные страницы Google не считаются сайтами, Google Maps — остаются", () => {
    expect(googleResultUrl("/url?q=https://kava.example/menu&sa=U")).toBe("https://kava.example/menu");
    expect(googleResultUrl("https://www.google.com/search?q=x")).toBeNull();
    expect(googleResultUrl("https://maps.google.com/maps?cid=1")).toBe("https://maps.google.com/maps?cid=1");
    expect(googleResultUrl("javascript:void(0)")).toBeNull();
  });
});
