import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZodError } from "zod";
import { getDb, one, openDb, run, setDb } from "../src/lib/db";
import { addDecision, createRun, getRun, patchLead } from "../src/lib/queries";
import { findExcludedBusiness, isExcludedMark, upsertBusiness } from "../src/lib/repo";
import { getSettings, saveSettings } from "../src/lib/settings";
import { DEFAULT_SETTINGS, type Candidate, type WebsiteEvidence } from "../src/lib/types";
import { cardFields, pickMenu } from "../src/lib/card-fields";
import { dashboard, getProfile, lastCalendarDays, listClients, localDateKey, safeTimeZone, saveProfile } from "../src/lib/overview";
import { decide, finalizeWebsite, newState, stageWebsite } from "../src/lib/checks";
import { profileDir } from "../src/lib/browser/session";
import { loadLocalEnv } from "../worker/env";
import { createDemoAdapters, setDemoDelayScale } from "./fixtures/fake-adapters";
import type { RunContext } from "../src/lib/adapters/types";

const candidate: Candidate = { source: "test", sourceId: "app:1", name: "Кава Тест", category: "кофейни", city: "Київ",
  address: "вулиця Тестова, 1, Київ", phone: "+380441112233", mapsUrl: "https://www.google.com/maps/place/?q=place_id:abc", rating: 4.7, reviewsCount: 50,
  businessStatus: "OPERATIONAL", websiteUri: null };

beforeEach(() => { setDb(openDb(":memory:")); process.env.LEADFIND_BROWSER_PATH = process.execPath; saveSettings(DEFAULT_SETTINGS); setDemoDelayScale(0); });
afterEach(() => { getDb().close(); setDb(null); });

const instagram = { network: "Instagram", url: "https://instagram.com/kava_test", ownership: "confirmed", ownershipSignals: [], meaningfulPosts: 3,
  lastPostAt: null, accessible: true, links: [], bio: "Кав'ярня", recentPosts: [] };
const menu: WebsiteEvidence = { url: "https://kava.choiceqr.com/", kind: "menu", source: "ссылка в профиле соцсети", ownership: "owner_provided", ownershipSignals: [] };

function item(opts: { c?: Candidate; outcome?: "selected" | "manual"; social?: unknown[]; evidence?: unknown; checkedAt?: string; runId?: number } = {}) {
  const c = opts.c ?? candidate;
  const runId = opts.runId ?? createRun({ city: c.city, categories: [c.category], limit: 1 }, null).id;
  const id = upsertBusiness("real", c, DEFAULT_SETTINGS).id;
  run(`INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,reasons,website_verdict,website_evidence,social,checks,checked_at)
    VALUES(?,?,(SELECT COALESCE(MAX(seq),0)+1 FROM run_items WHERE run_id=?),1,?,?,'not_found',?,?,'[]',?)`, runId, id, runId, opts.outcome ?? "selected",
  JSON.stringify([{ kind: "info", code: "scope", text: "Проверены: карточка Google Maps, соцсеть из карточки, веб-поиск" }]),
  JSON.stringify(opts.evidence ?? { confirmed: [], ambiguous: [], gaps: [], socialLinks: ["https://t.me/kava_test"], menus: [menu] }),
  JSON.stringify(opts.social ?? [instagram]), opts.checkedAt ?? new Date().toISOString());
  run("UPDATE runs SET status='completed' WHERE id=?", runId);
  return { id, runId };
}

describe("критерии запуска и неизменяемый снимок", () => {
  it("рейтинг и отзывы из панели попадают в settings_snapshot", () => {
    const { id } = createRun({ city: "Київ", categories: ["кофейни"], limit: 2, criteria: { minRating: 4.25, minReviews: 75 } }, "k1");
    const r = getRun(id).run;
    expect(r.settings.reputation).toEqual({ minRating: 4.3, minReviews: 75 });
    expect(getSettings().settings.reputation).toEqual(DEFAULT_SETTINGS.reputation);
  });
  it("изменение настроек после старта не меняет уже созданный запуск", () => {
    const { id } = createRun({ city: "Київ", categories: ["кофейни"], limit: 2, criteria: { minRating: 4, minReviews: 30 } }, null);
    saveSettings({ ...DEFAULT_SETTINGS, reputation: { minRating: 1, minReviews: 0 } });
    expect(getRun(id).run.settings.reputation).toEqual({ minRating: 4, minReviews: 30 });
  });
  it("без критериев снимок берётся из сохранённых настроек", () => {
    saveSettings({ ...DEFAULT_SETTINGS, reputation: { minRating: 4.5, minReviews: 10 } });
    const { id } = createRun({ city: "Київ", categories: ["кофейни"], limit: 2 }, null);
    expect(getRun(id).run.settings.reputation).toEqual({ minRating: 4.5, minReviews: 10 });
  });
  it("повтор с тем же idempotency-key не создаёт второй запуск", () => {
    const body = { city: "Київ", categories: ["кофейни"], limit: 2, criteria: { minRating: 4, minReviews: 30 } };
    const first = createRun(body, "same-key"); const second = createRun(body, "same-key");
    expect(second).toEqual({ id: first.id, reused: true });
  });
  it("второй активный запуск получает конфликт 409", () => {
    createRun({ city: "Київ", categories: ["кофейни"], limit: 2 }, null);
    expect(() => createRun({ city: "Одеса", categories: ["кофейни"], limit: 2, criteria: { minRating: 4, minReviews: 1 } }, null)).toThrow(expect.objectContaining({ status: 409 }));
  });
  it("неизвестные поля не отбрасываются молча", () => {
    expect(() => createRun({ city: "Київ", categories: ["кофейни"], limit: 2, country: "Украина" }, null)).toThrow(ZodError);
    expect(() => createRun({ city: "Київ", categories: ["кофейни"], limit: 2, criteria: { minRating: 4, minReviews: 1, onlyNoSite: false } }, null)).toThrow(ZodError);
  });
  it("невалидные пороги отклоняются сервером", () => {
    expect(() => createRun({ city: "Київ", categories: ["кофейни"], limit: 2, criteria: { minRating: 6, minReviews: 1 } }, null)).toThrow(ZodError);
    expect(() => createRun({ city: "Київ", categories: ["кофейни"], limit: 2, criteria: { minRating: 4, minReviews: 1.5 } }, null)).toThrow(ZodError);
  });
  it("лимит выше сохранённого максимума отклоняется", () => {
    expect(() => createRun({ city: "Київ", categories: ["кофейни"], limit: DEFAULT_SETTINGS.limits.maxCandidatesPerRun + 1 }, null)).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe("поля карточки результата", () => {
  it("getRun отдаёт реальные соцсети, Maps, меню и источники из сохранённой проверки", () => {
    const { runId } = item();
    const [row] = getRun(runId, 0, { potentialOnly: true }).items;
    expect(row.mapsUrl).toBe(candidate.mapsUrl);
    expect(row.social.map((s) => s.network).sort()).toEqual(["Instagram", "Telegram"]);
    expect(row.menu).toEqual({ url: menu.url, kind: "menu", source: menu.source, ownership: "owner_provided" });
    expect(row.checkedSources).toEqual(["Google Maps", "Instagram", "веб-поиск"]);
  });
  it("без данных ничего не подставляется", () => {
    const { runId } = item({ c: { ...candidate, sourceId: "app:2", mapsUrl: null }, social: [], evidence: { confirmed: [], ambiguous: [], gaps: [] } });
    const [row] = getRun(runId).items;
    expect(row).toMatchObject({ mapsUrl: null, social: [], menu: null, checkedSources: ["Google Maps", "веб-поиск"] });
  });
  it("неподтверждённое меню не становится QR-тегом", () => {
    expect(pickMenu([{ ...menu, ownership: "unconfirmed" }])).toBeNull();
    expect(pickMenu([{ ...menu, kind: "website" }])).toBeNull();
    expect(pickMenu([{ ...menu, url: "javascript:alert(1)" }])).toBeNull();
  });
  it("повреждённый JSON не ломает карточку", () => {
    expect(cardFields({ mapsUrl: "ftp://x", social: "{", websiteEvidence: "nope", reasons: null })).toEqual({ mapsUrl: null, social: [], menu: null, checkedSources: ["Google Maps"] });
  });
});

describe("меню как WebsiteEvidence", () => {
  const ctx: RunContext = { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} };
  const menuPage = "<title>Меню Кава Тест</title><h1>Меню</h1><p>Капучино 60 грн</p><p>Латте 70 грн</p><p>Круасан 55 грн</p><p>Сирники 120 грн</p>";
  it("QR-меню из карточки сохраняется отдельно и не становится сайтом", async () => {
    const ad = createDemoAdapters(); ad.webSearch.search = async () => [];
    ad.pageFetcher.fetch = async (url) => ({ url, finalUrl: url, status: 200, contentType: "text/html", body: menuPage, redirects: [], truncated: false });
    const s = newState({ ...candidate, websiteUri: "https://kava.choiceqr.com/" });
    await stageWebsite(s, ad, ctx); finalizeWebsite(s);
    expect(s.menus).toEqual([expect.objectContaining({ kind: "menu", ownership: "owner_provided", url: "https://kava.choiceqr.com/" })]);
    expect(s.confirmedSites).toHaveLength(0);
    expect(decide(s)).toBe("selected");
  });
  it("PDF-меню из карточки сохраняется с kind pdf_menu", async () => {
    const ad = createDemoAdapters(); ad.webSearch.search = async () => [];
    const s = newState({ ...candidate, websiteUri: "https://files.example.com/kava-menu.pdf" });
    await stageWebsite(s, ad, ctx);
    expect(s.menus).toEqual([expect.objectContaining({ kind: "pdf_menu", ownership: "owner_provided" })]);
  });
  it("меню чужого бизнеса из общей выдачи не сохраняется", async () => {
    const ad = createDemoAdapters();
    ad.webSearch.search = async () => [{ url: "https://other.choiceqr.com/", title: "Інше кафе", snippet: "" }];
    ad.pageFetcher.fetch = async (url) => ({ url, finalUrl: url, status: 200, contentType: "text/html", body: "<title>Інше кафе</title><p>Борщ 90 грн</p><p>Чай 30 грн</p>", redirects: [], truncated: false });
    const s = newState(candidate);
    await stageWebsite(s, ad, ctx);
    expect(s.menus).toEqual([]);
  });
});

describe("сводка Главной", () => {
  it("пустая база честно пуста", () => {
    const d = dashboard({ timeZone: "Europe/Kiev" });
    expect(d.stats).toEqual({ uniqueChecked: 0, selected: 0, confirmed: 0, manual: 0, excluded: 0 });
    expect(d.leads.total).toBe(0); expect(d.leads.days).toHaveLength(7); expect(d.events).toEqual([]);
    expect(d.integrations).toEqual({ ai: { connected: false }, telegram: { connected: false } });
  });
  it("считает уникальные бизнесы, а не строки запусков, и группирует по дням часового пояса", () => {
    const nowAt = new Date("2026-12-03T10:00:00Z");
    const first = item({ checkedAt: "2026-12-02T22:30:00Z" }); // 3 декабря 00:30 по Киеву
    item({ c: candidate, runId: createRun({ city: "Київ", categories: ["кофейни"], limit: 1 }, null).id, checkedAt: "2026-12-03T08:00:00Z" });
    item({ c: { ...candidate, sourceId: "app:3", name: "Пекарня", phone: "+380441110000", address: "Тестова 9, Київ" }, outcome: "manual", checkedAt: "2026-11-29T12:00:00Z" });
    const d = dashboard({ timeZone: "Europe/Kiev", nowAt });
    expect(d.stats).toMatchObject({ uniqueChecked: 2, selected: 1, manual: 1 });
    expect(d.leads.days.map((x) => x.date)).toEqual(["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(d.leads.days.find((x) => x.date === "2026-12-03")?.count).toBe(1);
    expect(d.leads.days.find((x) => x.date === "2026-11-29")?.count).toBe(1);
    expect(d.leads.total).toBe(2);
    patchLead(first.id, { note: "перезвонить" }); addDecision(first.id, { decision: "confirm" });
    const events = dashboard({ timeZone: "Europe/Kiev", nowAt }).events;
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(["run", "note", "confirm"]));
    expect(events.find((e) => e.kind === "confirm")?.href).toBe(`/parser?business=${first.id}`);
    expect(events.every((e) => e.href.startsWith("/parser?"))).toBe(true);
  });
  it("часовой пояс валидируется", () => {
    expect(safeTimeZone("Mars/Base")).toBe("Europe/Kiev");
    expect(safeTimeZone("America/New_York")).toBe("America/New_York");
    expect(localDateKey(new Date("2026-12-02T22:30:00Z"), "Europe/Kiev")).toBe("2026-12-03");
    expect(lastCalendarDays(new Date("2026-03-29T12:00:00Z"), "Europe/Kiev", 3)).toEqual(["2026-03-27", "2026-03-28", "2026-03-29"]);
  });
});

describe("клиенты", () => {
  it("подтверждение лида не делает бизнес клиентом; клиент — только с рабочим статусом", () => {
    const a = item();
    addDecision(a.id, { decision: "confirm" });
    expect(listClients({}).items).toEqual([]);
    patchLead(a.id, { leadStatus: "contacted" });
    const list = listClients({});
    expect(list.items).toEqual([expect.objectContaining({ id: a.id, leadStatus: "contacted", telegramUrl: "https://t.me/kava_test" })]);
    expect(list.counts.contacted).toBe(1); expect(list.total).toBe(1);
    expect(list.items[0].lastEvent).toMatchObject({ type: "status", fromValue: "new", toValue: "contacted" });
  });
  it("Telegram-ссылка только если найдена", () => {
    const a = item({ social: [], evidence: { confirmed: [], ambiguous: [], gaps: [] } });
    patchLead(a.id, { leadStatus: "discussion" });
    expect(listClients({}).items[0].telegramUrl).toBeNull();
  });
  it("фильтр, поиск и курсор без пропусков и дублей", () => {
    const ids: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const b = item({ c: { ...candidate, sourceId: `app:c${n}`, name: `Клієнт ${n}`, phone: `+38044999000${n}`, address: `Тестова ${n + 20}, Київ` } });
      patchLead(b.id, { leadStatus: n === 3 ? "deal" : "contacted" }); ids.push(b.id);
    }
    const first = listClients({ limit: 2 });
    const second = listClients({ limit: 2, cursor: first.nextCursor });
    expect([...first.items, ...second.items].map((c) => c.id).sort()).toEqual([...ids].sort());
    expect(second.nextCursor).toBeNull();
    expect(listClients({ status: "deal" }).items.map((c) => c.id)).toEqual([ids[2]]);
    expect(listClients({ q: "клієнт 2" }).items.map((c) => c.id)).toEqual([ids[1]]);
    expect(() => listClients({ status: "confirmed" })).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe("удаление клиента с защитой от повторного отбора", () => {
  it("убирает клиента через API, сохраняя его базовые данные и ключи исключения", async () => {
    const { id } = item();
    patchLead(id, { leadStatus: "contacted", note: "Заметка клиента" });
    expect(listClients({}).total).toBe(1);
    const { POST } = await import("../src/app/api/businesses/[id]/exclude/route");
    const response = await POST(new Request(`http://127.0.0.1:3000/api/businesses/${id}/exclude`, { method: "POST" }), { params: Promise.resolve({ id: String(id) }) });
    expect(response.status).toBe(200);
    expect(listClients({})).toMatchObject({ items: [], total: 0, counts: { contacted: 0 } });
    expect(one("SELECT id FROM businesses WHERE id=?", id)).toBeUndefined();
    const mark = one<{ name: string; category: string; city: string; details: string }>("SELECT name,category,city,details FROM excluded_businesses WHERE source_id=?", candidate.sourceId)!;
    expect(mark).toMatchObject({ name: candidate.name, category: candidate.category, city: candidate.city });
    expect(JSON.parse(mark.details)).toMatchObject({ phone: candidate.phone, address: candidate.address });
    expect(isExcludedMark("real", candidate.source, candidate.sourceId)).toBe(true);
    expect(findExcludedBusiness("real", { ...candidate, sourceId: "changed-after-deletion" })).toBeDefined();
  });
});

describe("локальный профиль", () => {
  it("имя хранится отдельно от настроек парсера", () => {
    expect(getProfile()).toEqual({ displayName: "" });
    expect(saveProfile({ displayName: "  Мирон " })).toEqual({ displayName: "Мирон" });
    expect(getProfile()).toEqual({ displayName: "Мирон" });
    expect(getSettings().settings).toEqual(DEFAULT_SETTINGS);
    expect(() => saveProfile({ displayName: "x".repeat(41) })).toThrow(ZodError);
    expect(() => saveProfile({ displayName: "A", role: "admin" })).toThrow(ZodError);
  });
});

describe("загрузка окружения worker", () => {
  const saved = process.env.LEADFIND_BROWSER_PROFILE;
  afterEach(() => { if (saved === undefined) delete process.env.LEADFIND_BROWSER_PROFILE; else process.env.LEADFIND_BROWSER_PROFILE = saved; });

  it("профиль из .env.local применяется даже после импорта session.ts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leadfind-env-"));
    const file = path.join(dir, ".env.local");
    fs.writeFileSync(file, "LEADFIND_BROWSER_PROFILE=/tmp/leadfind-profile-from-file\n");
    delete process.env.LEADFIND_BROWSER_PROFILE;
    expect(profileDir()).toBe(path.join(os.homedir(), ".leadfind", "browser-profile"));
    expect(loadLocalEnv(file)).toBe(true);
    expect(profileDir()).toBe("/tmp/leadfind-profile-from-file");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("явное значение окружения важнее файла", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leadfind-env-"));
    const file = path.join(dir, ".env.local");
    fs.writeFileSync(file, "LEADFIND_BROWSER_PROFILE=/tmp/from-file\n");
    process.env.LEADFIND_BROWSER_PROFILE = "/tmp/from-shell";
    loadLocalEnv(file);
    expect(profileDir()).toBe("/tmp/from-shell");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("отсутствующий файл не ломает запуск, пустое значение даёт путь по умолчанию", () => {
    expect(loadLocalEnv("/nonexistent/.env.local")).toBe(false);
    expect(profileDir({ LEADFIND_BROWSER_PROFILE: "  " })).toBe(path.join(os.homedir(), ".leadfind", "browser-profile"));
  });
  it("worker импортирует окружение раньше остальных модулей", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "worker", "index.ts"), "utf8");
    const imports = [...src.matchAll(/^import\s.*$/gm)].map((m) => m[0]);
    expect(imports[0]).toBe('import "./env";');
    expect(src).not.toMatch(/PROFILE_DIR/);
  });
});
