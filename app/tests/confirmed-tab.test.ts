import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb, one, openDb, run, setDb } from "../src/lib/db";
import { addDecision, createRun, excludeManually, getBusiness, getRun, listBusinesses, listBusinessesPage, patchLead, stats } from "../src/lib/queries";
import { isConfirmedSource, previousSkipReason, rememberBusinessAlias, upsertBusiness } from "../src/lib/repo";
import { processRun } from "../src/lib/runner";
import { saveSettings } from "../src/lib/settings";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";
import { createDemoAdapters, setDemoDelayScale } from "./fixtures/fake-adapters";

const filters = { mode: "real" as const, city: null, category: null, periodDays: null, q: null };
const candidate: Candidate = { source: "test", sourceId: "confirmed:1", name: "Кава підтверджена", category: "кофейни", city: "Київ",
  address: "вулиця Тестова, 1, Київ", phone: "+380441112233", mapsUrl: null, rating: 4.7, reviewsCount: 50,
  businessStatus: "OPERATIONAL", websiteUri: null };

beforeEach(() => { setDb(openDb(":memory:")); process.env.LEADFIND_BROWSER_PATH = process.execPath; saveSettings(DEFAULT_SETTINGS); setDemoDelayScale(0); });
afterEach(() => { getDb().close(); setDb(null); });

function saved(c = candidate, outcome: "selected" | "manual" = "selected") {
  const runId = createRun({ city: c.city, categories: [c.category], limit: 1 }, null).id;
  const id = upsertBusiness("real", c, DEFAULT_SETTINGS).id;
  run(`INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,reasons,website_verdict,checks,checked_at)
    VALUES(?,?,1,1,?,'[]','not_found','[]','2026-11-29T10:00:00Z')`, runId, id, outcome);
  run("UPDATE runs SET status='completed',found=1,checked=1,selected=?,manual=? WHERE id=?", outcome === "selected" ? 1 : 0, outcome === "manual" ? 1 : 0, runId);
  return { id, runId };
}

describe("вкладка подтверждённых", () => {
  it.each(["selected", "manual"] as const)("подтверждение переносит из %s в отдельную группу и сохраняет историю", (group) => {
    const { id, runId } = saved(candidate, group); const before = stats(filters); const history = getRun(runId);
    patchLead(id, { note: "Позвонить в понедельник", leadStatus: "contacted" });
    const detail = addDecision(id, { decision: "confirm" });
    expect(listBusinesses(filters, group)).toHaveLength(0);
    expect(listBusinesses(filters, "confirmed")).toEqual([expect.objectContaining({ id, effective: "confirmed", decision: "confirm" })]);
    expect(detail.note).toBe("Позвонить в понедельник"); expect(detail.leadStatus).toBe("contacted");
    expect(getRun(runId)).toEqual(history);
    expect(stats(filters)).toMatchObject({ uniqueChecked: before.uniqueChecked, confirmed: 1, [group]: before[group] - 1 });
  });

  it("повтор запроса не создаёт второе подтверждение", () => {
    const { id } = saved(); const first = addDecision(id, { decision: "confirm" });
    expect(addDecision(id, { decision: "confirm" }).decisions).toEqual(first.decisions);
    expect(getBusiness(id).decisions).toHaveLength(1); expect(stats(filters).confirmed).toBe(1);
  });

  it("ранее сохранённые подтверждения попадают в новую вкладку без миграции данных", () => {
    const { id } = saved();
    run("INSERT INTO manual_decisions(business_id,decision,reason,created_at) VALUES(?,'confirm','Подтвержден вручную','2026-11-28')", id);
    expect(listBusinesses(filters, "confirmed").map((r) => r.id)).toEqual([id]); expect(listBusinesses(filters, "selected")).toHaveLength(0);
  });

  it("поддерживает фильтры и загрузку страниц без пропуска и дублирования строк", () => {
    const ids: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const { id } = saved({ ...candidate, sourceId: `confirmed:${n}`, name: `Кава ${n}`, address: `Тестова ${n}, Київ`, phone: `+38044111223${n}` });
      addDecision(id, { decision: "confirm" }); ids.push(id);
    }
    saved({ ...candidate, sourceId: "unconfirmed", address: "Тестова 10, Київ", phone: "+380441112299" });
    const first = listBusinessesPage(filters, "confirmed", { limit: 2 });
    const second = listBusinessesPage(filters, "confirmed", { limit: 2, cursor: first.nextCursor });
    expect([...first.items, ...second.items].map((r) => r.id).sort()).toEqual(ids.sort()); expect(second.nextCursor).toBeNull();
    expect(listBusinesses({ ...filters, q: "Кава 2", city: "Київ", category: "кофейни", periodDays: 36500 }, "confirmed")).toHaveLength(1);
    expect(listBusinesses({ ...filters, city: "Львів" }, "confirmed")).toHaveLength(0);
  });

  it("неподтверждённые бизнесы не попадают в новую вкладку", () => {
    saved(); expect(listBusinesses(filters, "confirmed")).toHaveLength(0); expect(stats(filters).confirmed).toBe(0);
  });

  it("не подтверждает неизвестный бизнес или некорректное решение", () => {
    expect(() => addDecision(999, { decision: "confirm" })).toThrow(/не найден/);
    const { id } = saved(); expect(() => addDecision(id, { decision: "exclude" })).toThrow();
    expect(stats(filters).confirmed).toBe(0);
  });

  it("исключение подтверждённого бизнеса переносит его в исключённые", () => {
    const { id } = saved(); addDecision(id, { decision: "confirm" }); excludeManually(id);
    expect(listBusinesses(filters, "confirmed")).toHaveLength(0); expect(stats(filters)).toMatchObject({ confirmed: 0, excluded: 1, uniqueChecked: 1 });
  });
});

describe("подтверждённые не попадают в следующий поиск", () => {
  it("не открывает карточку и не занимает лимит даже при отключённых фильтрах повторов", async () => {
    const { id } = saved(); addDecision(id, { decision: "confirm" });
    const settings = structuredClone(DEFAULT_SETTINGS); settings.exclusions = { duplicates: false, alreadyProcessed: false }; saveSettings(settings);
    expect(previousSkipReason(id, 999, settings)?.code).toBe("confirmed");
    const fresh = { ...candidate, sourceId: "fresh:1", name: "Нова кава", address: "Нова 2, Київ", phone: "+380441112299" };
    const ad = createDemoAdapters(); ad.businessSearch.source = candidate.source; const opened: string[] = [];
    ad.businessSearch.search = async (q) => [candidate, fresh].filter((c) => !q.skip?.(c.sourceId)).slice(0, q.limit);
    ad.businessSearch.details = async (ref) => { opened.push(ref.sourceId); return ref as Candidate; };
    ad.webSearch.search = async () => [];
    const runId = createRun({ city: "Київ", categories: ["кофейни"], limit: 1 }, null).id;
    run("UPDATE runs SET status='running' WHERE id=?", runId); await processRun(runId, ad);
    expect(opened).toEqual([fresh.sourceId]); expect(getRun(runId).run.counters).toMatchObject({ found: 1, checked: 1, selected: 1, skipped: 0 });
    expect(getRun(runId).items.map((r) => r.name)).toEqual([fresh.name]);
    expect(listBusinesses(filters, "confirmed").map((r) => r.id)).toEqual([id]);
  });

  it("пропускает альтернативный ID и не показывает подтверждённого в результатах запуска", async () => {
    const { id } = saved(); rememberBusinessAlias(id, "real", candidate.source, "alternate:1"); addDecision(id, { decision: "confirm" });
    expect(isConfirmedSource("real", candidate.source, "alternate:1")).toBe(true);
    expect(isConfirmedSource("demo", candidate.source, "alternate:1")).toBe(false);
    const ad = createDemoAdapters(); ad.businessSearch.search = async () => [{ ...candidate, sourceId: "alternate:1" }];
    let opened = 0; ad.businessSearch.details = async () => { opened++; return candidate; };
    const runId = createRun({ city: "Київ", categories: ["кофейни"], limit: 1 }, null).id;
    run("UPDATE runs SET status='running' WHERE id=?", runId); await processRun(runId, ad);
    expect(opened).toBe(0); expect(getRun(runId).items).toHaveLength(0); expect(getRun(runId).run.counters.found).toBe(0);
  });

  it("не возвращает в отбор подтверждённый бизнес, узнанный по контактам под новым ID", async () => {
    const { id } = saved(); addDecision(id, { decision: "confirm" });
    const ad = createDemoAdapters(); ad.businessSearch.search = async () => [{ ...candidate, sourceId: "new-source-id" }];
    const runId = createRun({ city: "Київ", categories: ["кофейни"], limit: 1 }, null).id;
    run("UPDATE runs SET status='running' WHERE id=?", runId); await processRun(runId, ad);
    expect(getRun(runId).items).toHaveLength(0); expect(getRun(runId).run.counters).toMatchObject({ found: 0, checked: 0 });
    expect(isConfirmedSource("real", candidate.source, "new-source-id")).toBe(true);
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM businesses")?.n).toBe(1);
  });
});
