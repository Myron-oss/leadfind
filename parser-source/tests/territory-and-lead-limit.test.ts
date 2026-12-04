import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { all, getDb, one, openDb, run, setDb } from "../src/lib/db";
import { createRun, getRun, listBusinesses, listExcluded, stats, addDecision } from "../src/lib/queries";
import { claimNextRun, processRun } from "../src/lib/runner";
import { excludeBusiness, upsertBusiness } from "../src/lib/repo";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";
import type { AdapterSet } from "../src/lib/adapters/types";

const base: Candidate = { source: "territory-test", sourceId: "one", name: "Кава Один", category: "кофейни", city: "Київ", address: "вул. Соборна, 1, Київ", phone: null, mapsUrl: null, rating: 4.8, reviewsCount: 50, businessStatus: "OPERATIONAL", websiteUri: null };
const filters = { mode: "real" as const, periodDays: null, city: null, category: null, q: null };
const candidate = (n: number, patch: Partial<Candidate> = {}): Candidate => ({ ...base, sourceId: String(n), name: `Кава ${n}`, address: `вул. Соборна, ${n}, Київ`, ...patch });
function adapter(pool: Candidate[]): AdapterSet {
  const availability = () => ({ ok: true, label: "test" });
  return { mode: "real", businessSearch: { id: "test", label: "test", source: base.source, availability, requestPriceUsd: null,
    search: vi.fn(async (q) => pool.filter((c) => !q.skip?.(c.sourceId)).slice(0, q.limit)),
    details: vi.fn(async (ref) => pool.find((c) => c.sourceId === ref.sourceId)!),
  }, webSearch: { id: "test", label: "test", availability, requestPriceUsd: null, search: vi.fn(async () => []) },
  pageFetcher: { id: "test", label: "test", availability, fetch: vi.fn(async () => { throw new Error("Unexpected fetch"); }) },
  social: { id: "test", label: "test", availability, inspect: vi.fn(async () => { throw new Error("Unexpected profile"); }) } };
}
function start(limit: number, city = "Київ") { const id = createRun({ city, categories: [base.category], limit }, null).id; expect(claimNextRun("qa")).toBe(id); return id; }
function saved(c: Candidate, outcome = "selected", seq = 1, runId?: number) {
  const id = runId ?? start(1); const b = upsertBusiness("real", c, DEFAULT_SETTINGS).id;
  run("INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,reasons,checks,checked_at) VALUES(?,?,?,1,?,'[]','[]','2026-11-29')", id, b, seq, outcome);
  if (!runId) run("UPDATE runs SET status='completed' WHERE id=?", id);
  return { runId: id, businessId: b };
}
beforeEach(() => { setDb(openDb(":memory:")); process.env.LEADFIND_BROWSER_PATH = process.execPath; });
afterEach(() => { getDb().close(); setDb(null); });

describe("лимит потенциальных клиентов", () => {
  it("добирает после найденных сайтов и показывает только потенциальных клиентов", async () => {
    const pool = [candidate(1, { websiteUri: "https://taplink.cc/test_one" }), candidate(2, { rating: 2 }), candidate(3), candidate(4), candidate(5)];
    const a = adapter(pool); a.webSearch.search = vi.fn(async (q) => { if (q.includes("Кава 4")) throw new Error("Temporary search failure"); return []; });
    const id = start(2); await processRun(id, a);
    const full = getRun(id); expect(full.run.status).toBe("completed"); expect(full.run.counters).toMatchObject({ checked: 4, excluded: 2, selected: 1, manual: 1 });
    expect(a.businessSearch.search).toHaveBeenCalledTimes(2); expect(a.businessSearch.details).toHaveBeenCalledTimes(4);
    const visible = getRun(id, 0, { potentialOnly: true }); expect(visible.items.map((x) => x.outcome)).toEqual(["selected", "manual"]);
    expect(visible.nextSeq).toBe(4); expect(full.items).toHaveLength(4); expect(one("SELECT 1 FROM businesses WHERE source_id='5'")).toBeUndefined();
  });
  it("повторы, подтверждённые и постоянные исключения не занимают места", async () => {
    saved(candidate(1)); const confirmed = saved(candidate(2)); addDecision(confirmed.businessId, { decision: "confirm" });
    const banned = saved(candidate(3)); excludeBusiness(banned.businessId);
    const id = start(1); const a = adapter([candidate(1), candidate(2), candidate(3), candidate(4)]); await processRun(id, a);
    expect(getRun(id).run.counters.selected).toBe(1); expect(getRun(id, 0, { potentialOnly: true }).items.map((x) => x.name)).toEqual(["Кава 4"]);
    expect(a.businessSearch.details).toHaveBeenCalledTimes(1);
  });
  it("завершается при исчерпании выдачи, даже если все карточки отклонены", async () => {
    const a = adapter(Array.from({ length: 5 }, (_, n) => candidate(n + 1, { rating: 1 })));
    const id = start(2); await processRun(id, a);
    expect(a.businessSearch.search).toHaveBeenCalledTimes(3); expect(getRun(id).run.counters.excluded).toBe(5);
    expect(getRun(id).run.message).toContain("потенциальных клиентов 0 из 2"); expect(getRun(id, 0, { potentialOnly: true }).items).toEqual([]);
  });
  it("не превышает лимит при параллельных проверках", async () => {
    const a = adapter(Array.from({ length: 10 }, (_, n) => candidate(n + 1)));
    const id = start(2); await processRun(id, a);
    expect(getRun(id).run.counters.selected).toBe(2); expect(a.businessSearch.details).toHaveBeenCalledTimes(2);
  });
  it("сохраняет техническую ошибку в истории, показывая её как ручную проверку", async () => {
    const a = adapter([candidate(1)]); a.businessSearch.details = vi.fn(async () => { throw new Error("Temporary Maps failure"); });
    const id = start(1); await processRun(id, a);
    expect(getRun(id).items[0].outcome).toBe("error"); expect(getRun(id, 0, { potentialOnly: true }).items[0].outcome).toBe("manual");
  });
  it("курсор проходит скрытые отказы и пропуски без повторной передачи старых строк", () => {
    const first = saved(candidate(1)); saved(candidate(2), "skipped", 2, first.runId); const excluded = saved(candidate(3), "selected", 3, first.runId);
    excludeBusiness(excluded.businessId, { runId: first.runId, seq: 4 });
    const page = getRun(first.runId, 0, { potentialOnly: true }); expect(page.items.map((x) => x.seq)).toEqual([1]); expect(page.nextSeq).toBe(4);
    expect(getRun(first.runId, page.nextSeq, { potentialOnly: true }).items).toEqual([]); expect(getRun(first.runId).items).toHaveLength(4);
  });
});

describe("территория в обработчике и аналитике", () => {
  it("отсекает скрытый в выдаче Maps исключённый город до проверки сайта и добирает клиента", async () => {
    const pool = [candidate(1, { city: "Севастополь", address: "Большая Морская ул., 39, Севастополь" }), candidate(2)];
    const a = adapter(pool); a.businessSearch.search = vi.fn(async (q) => pool.filter((c) => !q.skip?.(c.sourceId)).slice(0, q.limit).map((c) => ({ ...c, city: "Київ", address: null })));
    const id = start(1); await processRun(id, a);
    expect(getRun(id).items.map((x) => x.name)).toEqual(["Кава 2"]); expect(getRun(id).run.counters.selected).toBe(1);
    expect(a.webSearch.search).toHaveBeenCalledTimes(1); expect(one("SELECT 1 FROM businesses WHERE source_id='1'")).toBeUndefined();
  });
  it("не открывает ранее сохранённый бизнес из исключённого города", async () => {
    saved(candidate(1, { city: "Симферополь", address: "ул. Карла Маркса, Симферополь" }));
    const id = start(1); const a = adapter([candidate(1), candidate(2)]); await processRun(id, a);
    expect(getRun(id).items.map((x) => x.name)).toEqual(["Кава 2"]); expect(a.businessSearch.details).toHaveBeenCalledTimes(1);
  });
  it("прямой запрос исключённого города не запускает источник", async () => {
    const id = start(1, "Севастополь, Украина"); const a = adapter([candidate(1)]); await processRun(id, a);
    expect(a.businessSearch.search).not.toHaveBeenCalled(); expect(getRun(id).items).toEqual([]);
  });
  it("скрывает старые записи и отметки из всех текущих групп, сохраняя БД и историю", () => {
    const allowed = saved(candidate(1)); const manual = saved(candidate(2, { address: "Большая Морская ул., 39, Севастополь", city: "Севастополь" }), "manual");
    run("UPDATE businesses SET city='Київ' WHERE id=?", manual.businessId); // Адрес имеет приоритет над ошибочной меткой города.
    const confirmed = saved(candidate(3, { address: "Маріуполь", city: "Маріуполь" })); addDecision(confirmed.businessId, { decision: "confirm" });
    const excluded = saved(candidate(4, { address: "Бердянськ", city: "Бердянськ", category: "только скрытая категория" })); excludeBusiness(excluded.businessId);
    expect(listBusinesses(filters, "selected").map((b) => b.id)).toEqual([allowed.businessId]); expect(listBusinesses(filters, "manual")).toEqual([]);
    expect(listBusinesses(filters, "confirmed")).toEqual([]); expect(listExcluded(filters)).toEqual([]);
    expect(stats(filters)).toMatchObject({ uniqueChecked: 1, selected: 1, confirmed: 0, excluded: 0, manual: 0, meta: { cities: ["Київ"], categories: ["кофейни"] } });
    expect(all("SELECT * FROM businesses")).toHaveLength(3); expect(all("SELECT * FROM excluded_businesses")).toHaveLength(1);
    expect(getRun(manual.runId).items).toHaveLength(1); expect(getRun(manual.runId, 0, { potentialOnly: true }).items).toEqual([]);
    expect(getRun(excluded.runId).items[0].outcome).toBe("selected");
  });
});
