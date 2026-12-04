import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { all, getDb, one, openDb, run, setDb } from "../src/lib/db";
import { createRun, getRun, listBusinesses, listExcluded, listRuns, restoreFromExcluded, stats } from "../src/lib/queries";
import { excludeBusiness, findExcludedBusiness, isExcludedMark, rememberBusinessAlias, upsertBusiness } from "../src/lib/repo";
import { resetVisibleResults } from "../src/lib/visual-reset";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";
import { getSettings, saveSettings } from "../src/lib/settings";
import { processRun } from "../src/lib/runner";
import { createDemoAdapters } from "./fixtures/fake-adapters";

const filters = { mode: "real" as const, periodDays: null, city: null, category: null, q: null };
const candidate: Candidate = { source: "reset_test", sourceId: "one", name: "Кава", category: "кофейни", city: "Київ",
  phone: "+380441112233", address: "вул. Хрещатик, 1, Київ", mapsUrl: "https://www.google.com/maps/place/kava",
  rating: 4.7, reviewsCount: 80, businessStatus: "OPERATIONAL", websiteUri: null };
let browserPath: string | undefined;
beforeEach(() => { browserPath = process.env.LEADFIND_BROWSER_PATH; process.env.LEADFIND_BROWSER_PATH = process.execPath; setDb(openDb(":memory:")); });
afterEach(() => { getDb().close(); setDb(null); if (browserPath === undefined) delete process.env.LEADFIND_BROWSER_PATH; else process.env.LEADFIND_BROWSER_PATH = browserPath; });

function seed(c = candidate, key: string | null = null) {
  const runId = createRun({ city: c.city, categories: [c.category], limit: 1 }, key).id;
  const id = upsertBusiness("real", c, DEFAULT_SETTINGS).id;
  run(`INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,website_verdict,reasons,checks,checked_at)
    VALUES(?,?,1,1,'selected','not_found','[]','[]','2026-12-02')`, runId, id);
  run("UPDATE runs SET status='completed' WHERE id=?", runId);
  return { id, runId };
}

describe("визуальный сброс с сохранением запретов", () => {
  it("обнуляет списки и статистику, сохраняя компактные контакты, алиасы и историю", () => {
    const { id, runId } = seed(); rememberBusinessAlias(id, "real", candidate.source, "alternative");
    const other = upsertBusiness("real", { ...candidate, sourceId: "excluded", name: "Другая кава", address: "вул. Інша, 2, Київ" }, DEFAULT_SETTINGS).id;
    excludeBusiness(other);
    const settings = getSettings().settings;
    expect(resetVisibleResults()).toMatchObject({ compactedBusinesses: 1, archivedMarks: 2, archivedRuns: 1, protectedBusinesses: 2 });
    expect(listRuns("real")).toEqual([]); expect(listRuns(null)).toEqual([]);
    expect(() => getRun(runId)).toThrow("Запуск не найден");
    for (const tab of ["selected", "confirmed", "manual"] as const) expect(listBusinesses(filters, tab)).toEqual([]);
    expect(listExcluded(filters)).toEqual([]);
    expect(stats(filters)).toEqual({ uniqueChecked: 0, selected: 0, confirmed: 0, excluded: 0, excludedPending: 0, manual: 0, meta: { cities: [], categories: [] } });
    expect(isExcludedMark("real", candidate.source, candidate.sourceId)).toBe(true);
    expect(isExcludedMark("real", candidate.source, "alternative")).toBe(true);
    const mark = findExcludedBusiness("real", { ...candidate, sourceId: "new-id", address: "Київ, вул. Хрещатик, 1" });
    expect(mark).toBeDefined(); expect(JSON.parse(mark!.details)).toMatchObject({ address: candidate.address, phone: candidate.phone, mapsUrl: candidate.mapsUrl });
    expect(one("SELECT 1 FROM businesses WHERE id=?", id)).toBeUndefined();
    expect(one("SELECT 1 FROM run_items WHERE business_id=?", id)).toBeUndefined();
    expect(one("SELECT 1 FROM run_history WHERE run_id=?", runId)).toBeDefined();
    expect(one("SELECT 1 FROM runs WHERE id=? AND archived_at IS NOT NULL", runId)).toBeDefined();
    expect(getSettings().settings).toEqual(settings);
    expect(all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("прежние бизнесы не проходят новый отбор, даже с другими ID и отключёнными фильтрами повторов", async () => {
    seed(); resetVisibleResults();
    saveSettings({ ...DEFAULT_SETTINGS, exclusions: { duplicates: false, alreadyProcessed: false } });
    const ad = createDemoAdapters();
    const changed = { ...candidate, sourceId: "changed-id", address: "Київ, вул. Хрещатик, 1" };
    const fresh = { ...candidate, sourceId: "fresh", name: "Новая кава", address: "вул. Хрещатик, 99, Київ" };
    ad.businessSearch.search = async ({ skip }) => [candidate, changed, fresh].filter((c) => !skip?.(c.sourceId));
    ad.businessSearch.details = async (ref) => ref as Candidate;
    let checks = 0; ad.webSearch.search = async () => { checks++; return []; };
    const next = createRun({ city: candidate.city, categories: [candidate.category], limit: 1 }, null).id;
    run("UPDATE runs SET status='running' WHERE id=?", next); await processRun(next, ad);
    expect(listBusinesses(filters, "selected").map((b) => b.name)).toEqual([fresh.name]);
    expect(getRun(next, 0, { potentialOnly: true }).items.map((item) => item.name)).toEqual([fresh.name]);
    expect(checks).toBe(2); // два запроса только для новой точки: название и телефон
    expect(isExcludedMark("real", candidate.source, changed.sourceId)).toBe(true);
    expect(stats(filters).uniqueChecked).toBe(1);
  });

  it.each(["queued", "running", "waiting_user", "stopping"])("не меняет данные при активном запуске %s", (status) => {
    const { runId } = seed(); run("UPDATE runs SET status=? WHERE id=?", status, runId);
    expect(() => resetVisibleResults()).toThrow("Перед сбросом");
    expect(one("SELECT 1 FROM businesses")).toBeDefined(); expect(one("SELECT 1 FROM excluded_businesses")).toBeUndefined();
    expect(listRuns("real")).toHaveLength(1);
  });

  it("старое действие «вернуть в поиск» не снимает архивный запрет", () => {
    seed(); resetVisibleResults(); const mark = findExcludedBusiness("real", candidate)!;
    expect(() => restoreFromExcluded(mark.id)).toThrow(); expect(isExcludedMark("real", candidate.source, candidate.sourceId)).toBe(true);
  });

  it("повторный сброс не теряет отметки и старый ключ отправки не открывает архивный запуск", () => {
    const { runId } = seed(candidate, "old-submit"); resetVisibleResults();
    expect(resetVisibleResults()).toMatchObject({ compactedBusinesses: 0, archivedRuns: 0, archivedMarks: 0, protectedBusinesses: 1 });
    const next = createRun({ city: candidate.city, categories: [candidate.category], limit: 1 }, "old-submit");
    expect(next.id).not.toBe(runId); expect(next.reused).toBe(false);
  });

  it("ошибка при сворачивании карточки откатывает весь сброс", () => {
    seed(); seed({ ...candidate, sourceId: "two", address: "вул. Хрещатик, 2, Київ" });
    getDb().exec("CREATE TRIGGER fail_reset BEFORE DELETE ON businesses WHEN OLD.source_id='two' BEGIN SELECT RAISE(ABORT,'test reset failure'); END;");
    expect(() => resetVisibleResults()).toThrow("test reset failure");
    expect(all("SELECT id FROM businesses")).toHaveLength(2); expect(all("SELECT id FROM run_items")).toHaveLength(2);
    expect(all("SELECT id FROM excluded_businesses")).toEqual([]); expect(listRuns("real")).toHaveLength(2);
    expect(all("PRAGMA foreign_key_check")).toEqual([]);
  });
});
