import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { all, getDb, one, openDb, run, setDb } from "../src/lib/db";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";
import { addDecision, createRun, getBusiness, getRun, listBusinesses, listExcluded, restoreFromExcluded } from "../src/lib/queries";
import { excludeBusiness, findExcludedBusiness, findExisting, isExcludedMark, previousSkipReason, purgeExpiredGoogleContent, recountRun, rememberExcludedAlias, upsertBusiness } from "../src/lib/repo";
import { businessCity } from "../src/lib/location";
import { normAddress } from "../src/lib/classify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeSettings, saveSettings } from "../src/lib/settings";
import { processRun } from "../src/lib/runner";
import { createDemoAdapters } from "./fixtures/fake-adapters";

const filters = { mode: "real" as const, periodDays: null, city: null, category: null, q: null };
const c: Candidate = { source: "qa", sourceId: "one", name: "Кава Аудит", category: "кофейни", city: "Київ", address: "вулиця Хрещатик, 1, Київ, 01001", phone: "+380441112233", mapsUrl: null, rating: 4.7, reviewsCount: 50, businessStatus: "OPERATIONAL", websiteUri: null };
beforeEach(() => { setDb(openDb(":memory:")); process.env.LEADFIND_BROWSER_PATH = process.execPath; });
afterEach(() => { getDb().close(); setDb(null); });

function saved(candidate = c, outcome = "selected", reasons: unknown[] = []) {
  const runId = createRun({ city: candidate.city, categories: [candidate.category], limit: 1 }, null).id;
  const id = upsertBusiness("real", candidate, DEFAULT_SETTINGS).id;
  run(`INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,reasons,website_verdict,checks,checked_at)
    VALUES(?,?,1,1,?,?,'not_found','[]','2026-11-29T10:00:00Z')`, runId, id, outcome, JSON.stringify(reasons));
  run("UPDATE runs SET status='completed' WHERE id=?", runId); recountRun(runId); return { id, runId };
}

describe("QA: защита идентичности и нормализация", () => {
  it("украинские сокращения и индекс не создают новую точку", () => {
    expect(normAddress(c.address)).toBe(normAddress("вул. Хрещатик, 1, м. Київ"));
    const { id } = saved(); addDecision(id, { decision: "confirm" });
    expect(findExisting("real", { ...c, sourceId: "other-id", address: "вул. Хрещатик, 1, м. Київ" })?.id).toBe(id);
    expect(findExisting("real", { ...c, sourceId: "city-first", address: "м. Київ, вул. Хрещатик, 1" })?.id).toBe(id);
    expect(findExisting("real", { ...c, sourceId: "country-search", city: "Україна" })?.id).toBe(id);
    expect(normAddress("пр-т Перемоги, 1, Київ")).toBe(normAddress("проспект Перемоги, 1, Київ"));
  });
  it("сохраняет запрет при новом ID и узнаёт алиас до открытия", () => {
    const { id } = saved(); excludeBusiness(id, { reasons: [{ kind: "exclude", code: "site_found", text: "Сайт" }] });
    const mark = findExcludedBusiness("real", { ...c, sourceId: "new-id", address: "вул. Хрещатик, 1, м. Київ" });
    expect(mark).toBeDefined(); rememberExcludedAlias(mark!.id, "real", c.source, "new-id");
    expect(isExcludedMark("real", c.source, "new-id")).toBe(true);
    expect(findExcludedBusiness("real", { ...c, sourceId: "ordered-id", address: "Київ, вул. Хрещатик, 1" })?.id).toBe(mark!.id);
    expect(findExcludedBusiness("real", { ...c, sourceId: "country-search", city: "Україна" })?.id).toBe(mark!.id);
  });
  it("одинаковые телефон и название при разных адресах не объединяют филиалы", () => {
    const { id } = saved(); excludeBusiness(id);
    expect(findExcludedBusiness("real", { ...c, sourceId: "branch", address: "вул. Хрещатик, 99, Київ" })).toBeUndefined();
    expect(findExcludedBusiness("real", { ...c, sourceId: "other-city", city: "Львів", address: "вулиця Хрещатик, 1" })).toBeUndefined();
  });
  it("не возвращает исключённую точку без телефона при другом порядке адреса", () => {
    const { id } = saved({ ...c, phone: null }); excludeBusiness(id);
    expect(findExcludedBusiness("real", { ...c, phone: null, sourceId: "changed-id", address: "Київ, вул. Хрещатик, 1" })).toBeDefined();
    expect(findExcludedBusiness("real", { ...c, phone: null, sourceId: "other-house", address: "Київ, вул. Хрещатик, 99" })).toBeUndefined();
  });
  it("узнаёт исключённую точку по телефону и адресу после смены названия", () => {
    const { id } = saved(); excludeBusiness(id);
    expect(findExcludedBusiness("real", { ...c, name: "Кава Аудит Coffee", sourceId: "renamed", address: "Київ, вул. Хрещатик, 1" })).toBeDefined();
  });
  it.each([false, true])("полный запуск пропускает исключённую точку при новом ID, ошибка чтения: %s", async (detailsFail) => {
    const { id } = saved({ ...c, phone: null }); excludeBusiness(id);
    // Постоянное исключение действует даже при отключённых настройках повторов.
    saveSettings({ ...DEFAULT_SETTINGS, exclusions: { duplicates: false, alreadyProcessed: false } });
    const ad = createDemoAdapters();
    const next = { ...c, phone: null, sourceId: "changed", address: "Київ, вул. Хрещатик, 1" };
    ad.businessSearch.search = async ({ skip }) => skip?.(next.sourceId) ? [] : [next];
    ad.businessSearch.details = async () => { if (detailsFail) throw new Error("Карточка не загрузилась"); return next; };
    let searches = 0;
    ad.webSearch.search = async () => { searches++; return []; };
    const runId = createRun({ city: c.city, categories: [c.category], limit: 1 }, null).id;
    run("UPDATE runs SET status='running' WHERE id=?", runId); await processRun(runId, ad);
    expect(searches).toBe(0);
    expect(all("SELECT id FROM businesses")).toEqual([]);
    expect(getRun(runId, 0, { potentialOnly: true }).items).toEqual([]);
    expect(getRun(runId).run.excludedBefore).toBe(1);
    expect(isExcludedMark("real", c.source, next.sourceId)).toBe(true);
  });
  it("разные помещения в одном здании не объединяют филиалы", () => {
    const { id } = saved({ ...c, address: "вул. Хрещатик, 1, офіс 10, Київ" });
    expect(findExisting("real", { ...c, sourceId: "unit-20", address: "Київ, вул. Хрещатик, 1, офіс 20" })).toBeUndefined();
    excludeBusiness(id);
    expect(findExcludedBusiness("real", { ...c, sourceId: "unit-20", address: "Київ, вул. Хрещатик, 1, офіс 20" })).toBeUndefined();
  });
  it("миграция не уничтожает ключи после прежней очистки подробных данных", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "leadfind-qa-identity-"));
    const file = path.join(dir, "test.db");
    let db = openDb(file);
    try {
      db.exec(`INSERT INTO businesses(mode,source,source_id,category,city,first_seen_at,norm_name,norm_phone,norm_address,content_purged)
        VALUES('real','qa','purged','кофейни','Київ','2026-01-01','кава аудит','380441112233','вул хрещатик 1 київ',1);
        INSERT INTO excluded_businesses(mode,source,source_id,category,city,excluded_at,norm_name,norm_phone,norm_address)
        VALUES('real','qa','excluded-purged','кофейни','Київ','2026-01-01','кава аудит','380441112233','вул хрещатик 1 київ');
        DELETE FROM app_meta WHERE key='identity_ua_v1';`);
      db.close(); db = openDb(file);
      for (const table of ["businesses", "excluded_businesses"]) {
        expect(db.prepare(`SELECT norm_name,norm_phone,norm_address FROM ${table}`).get()).toMatchObject({
          norm_name: "кава аудит", norm_phone: "380441112233", norm_address: "ул хрещатик 1 київ",
        });
      }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("QA: неизменяемая история", () => {
  it("возврат исключённого не убирает строку из истории и не ломает счётчик", () => {
    const runId = createRun({ city: c.city, categories: [c.category], limit: 1 }, null).id;
    const id = upsertBusiness("real", c, DEFAULT_SETTINGS).id;
    excludeBusiness(id, { runId, seq: 1, isNewBusiness: true, websiteVerdict: "found", reasons: [{ kind: "exclude", code: "site_found", text: "Сайт найден" }] }); recountRun(runId);
    const mark = one<{ id: number }>("SELECT id FROM excluded_businesses")!; restoreFromExcluded(mark.id); recountRun(runId);
    const history = getRun(runId); expect(history.items).toHaveLength(1); expect(history.items[0].outcome).toBe("excluded");
    expect(history.items[0]).toMatchObject({ isNewBusiness: true, websiteVerdict: "found", rating: c.rating, reviewsCount: c.reviewsCount });
    expect(history.run.counters).toMatchObject({ checked: 1, excluded: 1 });
  });
  it("исключение лида сохраняет прежний результат без полной карточки", () => {
    const { id, runId } = saved(); const before = getRun(runId).items[0]; excludeBusiness(id);
    expect(one("SELECT 1 FROM businesses WHERE id=?", id)).toBeUndefined();
    const historical = getRun(runId).items[0]; expect(historical.name).toBe(before.name); expect(historical.outcome).toBe("selected");
    recountRun(runId); expect(getRun(runId).run.counters.selected).toBe(1);
  });
});

describe("QA: повтор временных сбоев", () => {
  it("повторяет временный manual, но не неоднозначную принадлежность", () => {
    const { id } = saved(c, "manual", [{ kind: "manual", code: "site_check_gap", text: "Временный тайм-аут" }]);
    expect(previousSkipReason(id, 99, DEFAULT_SETTINGS)).toBeNull();
    run("UPDATE run_items SET reasons=? WHERE business_id=?", JSON.stringify([{ kind: "manual", code: "region_unverified", text: "Адрес не прочитан" }]), id);
    expect(previousSkipReason(id, 99, DEFAULT_SETTINGS)).toBeNull();
    run("UPDATE run_items SET reasons=? WHERE business_id=?", JSON.stringify([{ kind: "manual", code: "site_ambiguous", text: "Нужен человек" }]), id);
    expect(previousSkipReason(id, 99, DEFAULT_SETTINGS)?.code).toBe("duplicate");
    addDecision(id, { decision: "confirm" }); expect(previousSkipReason(id, 99, DEFAULT_SETTINGS)?.code).toBe("confirmed");
  });
});

describe("QA: фильтры, город и срок хранения", () => {
  it("все ссылки соцсетей видны в аналитике, даже без доступа или подтверждения", () => {
    const { id } = saved();
    run("UPDATE run_items SET social=?,website_evidence=? WHERE business_id=?", JSON.stringify([
      { network: "Instagram", url: "https://www.instagram.com/Kava/", ownership: "unconfirmed", accessible: false, socialLinks: ["https://facebook.com/kava"] },
    ]), JSON.stringify({ socialLinks: ["https://instagram.com/kava?ref=maps", "https://t.me/kavacafe", "https://coffee.example/", "javascript:alert(1)"] }), id);
    expect(listBusinesses(filters, "selected")[0].social).toEqual([
      { network: "Instagram", url: "https://instagram.com/kava" },
      { network: "Facebook", url: "https://facebook.com/kava" },
      { network: "Telegram", url: "https://t.me/kavacafe" },
    ]);
  });
  it("срок подтверждённых по умолчанию 30 дней, явный null отключает сокращение", () => {
    expect(normalizeSettings({ retention: { googleContentDays: 30 } }).retention).toEqual({ automaticCleanup: false, googleContentDays: 30, confirmedContentDays: 30 });
    expect(normalizeSettings({ retention: { confirmedContentDays: null } }).retention.confirmedContentDays).toBeNull();
    expect(() => saveSettings({ ...DEFAULT_SETTINGS, retention: { ...DEFAULT_SETTINGS.retention, confirmedContentDays: 0 } })).toThrow();
  });
  it("свежеподтверждённая карточка хранит подробности 30 дней после подтверждения", () => {
    const { id } = saved();
    run("UPDATE businesses SET content_fetched_at='2000-01-01' WHERE id=?", id); addDecision(id, { decision: "confirm" });
    const before = getBusiness(id);
    expect(purgeExpiredGoogleContent()).toBe(0); expect(getBusiness(id).items).toEqual(before.items);
    run("UPDATE businesses SET source='google_maps_browser',content_expires_at='2000-01-01' WHERE id=?",id);
    expect(purgeExpiredGoogleContent({ ...DEFAULT_SETTINGS, retention: { ...DEFAULT_SETTINGS.retention, automaticCleanup: true, googleContentDays: 30 } })).toBe(0);
    expect(getBusiness(id).phone).toBe(c.phone);
    expect(getBusiness(id).detailsCompactedAt).toBeNull();
  });
  it("через 31 день сокращает только подтверждённые подробности, сохраняя карточку, ссылки и историю", () => {
    const { id, runId } = saved(); addDecision(id, { decision: "confirm" });
    run("UPDATE businesses SET note='Позвонить владельцу' WHERE id=?", id);
    const old = new Date(Date.now() - 31 * 86400_000).toISOString();
    run("UPDATE businesses SET content_fetched_at=? WHERE id=?", old,id);
    run("UPDATE manual_decisions SET created_at=? WHERE business_id=?", old,id);
    const evidence = { confirmed: [{ url: "https://coffee.example/#about", kind: "website", source: "web_search", ownership: "confirmed", ownershipSignals: ["длинное содержимое".repeat(1000)] }],
      ambiguous: [], gaps: [], socialLinks: ["https://www.facebook.com/profile.php?id=12345678&ref=maps"] };
    const social = [{ network: "Facebook", url: "https://www.facebook.com/profile.php?id=12345678&ref=maps", ownership: "confirmed", ownershipSignals: ["подробности".repeat(1000)], accessible: true, meaningfulPosts: 5, lastPostAt: old, links: ["https://coffee.example/"], note: "текст постов".repeat(1000) }];
    run("UPDATE run_items SET website_evidence=?,social=?,checks=?,premises=? WHERE business_id=?", JSON.stringify(evidence),JSON.stringify(social),JSON.stringify([{ detail: "содержимое".repeat(1000) }]),JSON.stringify({ note: "фото".repeat(1000) }),id);
    const unconfirmed = saved({ ...c, sourceId: "unconfirmed", address: "вул. Інша, 2, Київ" }).id;
    run("UPDATE businesses SET content_fetched_at=? WHERE id=?",old,unconfirmed);
    const before = one("SELECT name,address,phone,maps_url,norm_name,norm_phone,norm_address,note FROM businesses WHERE id=?",id);
    const counters = getRun(runId).run.counters;
    expect(purgeExpiredGoogleContent()).toBe(1);
    expect(one("SELECT name,address,phone,maps_url,norm_name,norm_phone,norm_address,note FROM businesses WHERE id=?",id)).toEqual(before);
    const card = getBusiness(id);
    expect(card.detailsCompactedAt).not.toBeNull(); expect(card.latestItem?.checks).toHaveLength(1);
    expect(card.latestItem?.checks[0].key).toBe("retention_compacted");
    expect(card.latestItem?.social[0].url).toBe("https://facebook.com/profile.php?id=12345678");
    expect(card.latestItem?.websiteEvidence.confirmed[0].url).toBe("https://coffee.example/");
    expect(card.decisions).toHaveLength(1); expect(getRun(runId).run.counters).toEqual(counters);
    expect(getBusiness(unconfirmed).detailsCompactedAt).toBeNull();
    expect(findExisting("real", { ...c, sourceId: "new-id" })?.id).toBe(id);
    expect(previousSkipReason(id, 99, DEFAULT_SETTINGS)?.code).toBe("confirmed"); expect(purgeExpiredGoogleContent()).toBe(0);
  });
  it("явное отключение сохраняет старые подтверждённые подробности", () => {
    const { id } = saved(); addDecision(id, { decision: "confirm" });
    run("UPDATE businesses SET content_fetched_at='2000-01-01' WHERE id=?",id); run("UPDATE manual_decisions SET created_at='2000-01-01' WHERE business_id=?",id);
    expect(purgeExpiredGoogleContent({ ...DEFAULT_SETTINGS, retention: { ...DEFAULT_SETTINGS.retention, confirmedContentDays: null } })).toBe(0);
    expect(getBusiness(id).detailsCompactedAt).toBeNull();
  });
  it("находит кириллицу и буквальные подчёркивания во всех группах", () => {
    saved({ ...c, name: "AUDIT_COFFEE" }); expect(listBusinesses({ ...filters, q: "AUDIT_COFFEE" }, "selected")).toHaveLength(1);
    const id = upsertBusiness("real", { ...c, sourceId: "two", address: "вул. Друга, 2, Київ" }, DEFAULT_SETTINGS).id; excludeBusiness(id);
    expect(listExcluded({ ...filters, q: "кава" })).toHaveLength(1);
    expect(listBusinesses({ ...filters, q: "%" }, "selected")).toHaveLength(0);
    expect(listBusinesses({ ...filters, q: "AUDIT%" }, "selected")).toHaveLength(0);
  });
  it("ТЦ не является городом", () => { expect(businessCity("вулиця Хрещатик, ТЦ Глобус", "Київ")).toBe("Київ"); });
  it("просроченные подробности Maps очищаются, постоянные ключи и исключения сохраняются", () => {
    const { id } = saved({ ...c, source: "google_maps_browser" });
    const settings = { ...structuredClone(DEFAULT_SETTINGS), retention: { automaticCleanup: true, googleContentDays: 30, confirmedContentDays: 30 } };
    run("UPDATE businesses SET content_expires_at='2000-01-01' WHERE id=?", id); purgeExpiredGoogleContent(settings);
    expect(one<{ content_purged: number }>("SELECT content_purged FROM businesses WHERE id=?", id)?.content_purged).toBe(1);
    expect(findExisting("real", { ...c, sourceId: "changed", address: "вул. Хрещатик, 1, Київ" })?.id).toBe(id);
    excludeBusiness(id); const before = all("SELECT norm_name,norm_phone,norm_address FROM excluded_businesses"); purgeExpiredGoogleContent();
    expect(all("SELECT norm_name,norm_phone,norm_address FROM excluded_businesses")).toEqual(before);
  });
  it("старый срок не удаляет данные без явного включения очистки", () => {
    const { id } = saved({ ...c, source: "google_maps_browser" });
    run("UPDATE businesses SET content_expires_at='2000-01-01' WHERE id=?", id);
    expect(purgeExpiredGoogleContent()).toBe(0);
    expect(one<{ name: string }>("SELECT name FROM businesses WHERE id=?", id)?.name).toBe(c.name);
  });
  it("история карточки загружается ограниченными страницами", () => {
    const { id, runId } = saved();
    for (let n = 2; n <= 60; n++) {
      const nextRun = createRun({ city: c.city, categories: [c.category], limit: 1 }, null).id;
      run(`INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,reasons,checks,checked_at) VALUES(?,?,?,0,'skipped','[]','[]','2026-11-29')`, nextRun, id, n);
      run("UPDATE runs SET status='completed' WHERE id=?", nextRun);
    }
    const first = getBusiness(id); expect(first.items).toHaveLength(50); expect(first.nextItemsCursor).not.toBeNull();
    const second = getBusiness(id, { beforeItem: first.nextItemsCursor! }); expect(second.items).toHaveLength(10);
    expect(first.latestItem?.outcome).toBe("selected");
    expect(new Set([...first.items,...second.items].map((x) => x.id)).size).toBe(60); expect(getRun(runId).items).toHaveLength(1);
  });
});
