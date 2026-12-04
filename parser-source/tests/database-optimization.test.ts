import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { all, getDb, one, openDb, run, setDb, tx } from "../src/lib/db";
import { backupDatabase, maintainDatabase } from "../src/lib/db-maintenance";
import { createRun, getRun, listBusinessesPage, listExcludedPage, stats, dismissFromExcluded, restoreFromExcluded } from "../src/lib/queries";
import { excludeBusiness, isExcludedMark, needsRetry, rememberBusinessAlias, upsertBusiness } from "../src/lib/repo";
import { processRun } from "../src/lib/runner";
import { saveSettings } from "../src/lib/settings";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";
import { createDemoAdapters, setDemoDelayScale } from "./fixtures/fake-adapters";

const filters = { mode: "real" as const, city: null, category: null, periodDays: null, q: null };
const candidate: Candidate = {
  source: "test", sourceId: "point:1", name: "Одна точка", category: "кофейни", city: "Киев",
  phone: "+380441234567", address: "Киев, ул. Тестовая, 1", mapsUrl: "https://www.google.com/maps/place/test",
  rating: 4.5, reviewsCount: 50, businessStatus: "OPERATIONAL", websiteUri: null,
};

beforeEach(() => {
  setDb(openDb(":memory:"));
  process.env.LEADFIND_BROWSER_PATH = process.execPath;
  saveSettings({ ...structuredClone(DEFAULT_SETTINGS), limits: { ...DEFAULT_SETTINGS.limits, maxCandidatesPerRun: 200 } });
  setDemoDelayScale(0);
});
afterEach(() => { getDb().close(); setDb(null); });

async function demo() {
  const { id } = createRun({ city: "Демоград", categories: ["кофейни"], limit: 200 }, null);
  run("UPDATE runs SET status = 'running' WHERE id = ?", id);
  await processRun(id, createDemoAdapters());
  return id;
}

describe("оптимизация без изменения результатов", () => {
  it("известные точки пропускаются до details, сохраняя счётчики и лимит запуска", async () => {
    await demo();
    const before = stats(filters);
    const retryIds = all<{ id: number }>("SELECT id FROM businesses").filter((b) => needsRetry(b.id));
    const adapters = createDemoAdapters();
    let opened = 0;
    adapters.businessSearch.details = async (ref) => { opened++; return ref as Candidate; };
    const { id } = createRun({ city: "Демоград", categories: ["кофейни"], limit: 200 }, null);
    run("UPDATE runs SET status = 'running' WHERE id = ?", id);
    await processRun(id, adapters);
    const counters = getRun(id).run.counters;
    expect(opened).toBe(retryIds.length); // повторяем только временные пробелы, остальные карточки не открываются
    expect(counters.found).toBeGreaterThan(0);
    expect(counters.checked).toBe(retryIds.length);
    expect(counters.skipped + counters.checked).toBe(counters.found);
    expect(stats(filters)).toEqual(before);
  });

  it("отключение фильтров повторов по-прежнему разрешает новую проверку", async () => {
    await demo();
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.exclusions = { duplicates: false, alreadyProcessed: false };
    settings.limits.maxCandidatesPerRun = 200;
    saveSettings(settings);
    const adapters = createDemoAdapters();
    let opened = 0;
    adapters.businessSearch.details = async (ref) => { opened++; return ref as Candidate; };
    const { id } = createRun({ city: "Демоград", categories: ["кофейни"], limit: 200 }, null);
    run("UPDATE runs SET status = 'running' WHERE id = ?", id);
    await processRun(id, adapters);
    expect(opened).toBeGreaterThan(0);
    expect(getRun(id).run.counters.checked).toBeGreaterThan(0);
  });

  it("ошибка чтения карточки не блокирует следующую попытку", async () => {
    const adapters = createDemoAdapters();
    adapters.businessSearch.search = async () => [candidate];
    adapters.businessSearch.details = async () => { throw new Error("карточка не загрузилась"); };
    const first = createRun({ city: "Киев", categories: ["кофейни"], limit: 1 }, null).id;
    run("UPDATE runs SET status = 'running' WHERE id = ?", first);
    await processRun(first, adapters);
    expect(getRun(first).run.counters.errors).toBe(1);
    let opened = 0;
    adapters.businessSearch.details = async () => { opened++; return candidate; };
    const second = createRun({ city: "Киев", categories: ["кофейни"], limit: 1 }, null).id;
    run("UPDATE runs SET status = 'running' WHERE id = ?", second);
    await processRun(second, adapters);
    expect(opened).toBe(1);
    expect(getRun(second).run.counters.errors).toBe(0);
  });

  it("компактная запись хранит контакты и альтернативные ID, а возврат удаляет все запреты", () => {
    const { id } = upsertBusiness("real", candidate, DEFAULT_SETTINGS);
    rememberBusinessAlias(id, "real", candidate.source, "list:1");
    excludeBusiness(id, { links: { websites: ["https://site.example/", "https://site.example/"], socials: ["https://t.me/coffee"] } });
    const mark = one<{ id: number; details: string }>("SELECT id, details FROM excluded_businesses")!;
    expect(JSON.parse(mark.details)).toEqual({
      phone: candidate.phone, address: candidate.address, mapsUrl: candidate.mapsUrl,
      websites: ["https://site.example/"], socials: ["https://t.me/coffee"],
    });
    dismissFromExcluded(mark.id);
    expect(isExcludedMark("real", candidate.source, candidate.sourceId)).toBe(true);
    expect(isExcludedMark("real", candidate.source, "list:1")).toBe(true);
    restoreFromExcluded(mark.id);
    expect(isExcludedMark("real", candidate.source, "list:1")).toBe(false);
    expect(all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("разные ID списка и карточки узнаются до открытия и после исключения", async () => {
    const adapters = createDemoAdapters();
    adapters.businessSearch.source = candidate.source;
    adapters.businessSearch.search = async () => [{ ...candidate, sourceId: "list:1" }];
    let opened = 0;
    adapters.businessSearch.details = async () => { opened++; return candidate; };
    const search = async () => {
      const id = createRun({ city: "Киев", categories: ["кофейни"], limit: 1 }, null).id;
      run("UPDATE runs SET status = 'running' WHERE id = ?", id);
      await processRun(id, adapters);
      return getRun(id).run;
    };
    await search();
    expect(opened).toBe(1);
    expect((await search()).counters.skipped).toBe(1);
    expect(opened).toBe(1);
    const b = one<{ id: number }>("SELECT id FROM businesses WHERE source_id = ?", candidate.sourceId)!;
    excludeBusiness(b.id);
    expect((await search()).excludedBefore).toBe(1);
    expect(opened).toBe(1);
  });

  it("вложенное исключение полностью откатывается при ошибке внешней транзакции", () => {
    const { id } = upsertBusiness("real", candidate, DEFAULT_SETTINGS);
    expect(() => tx(() => { excludeBusiness(id); throw new Error("rollback"); })).toThrow("rollback");
    expect(one("SELECT id FROM businesses WHERE id = ?", id)).toBeDefined();
    expect(isExcludedMark("real", candidate.source, candidate.sourceId)).toBe(false);
  });

  it("страницы исключений возвращают все записи без дублей при одинаковом времени", () => {
    tx(() => {
      for (let i = 0; i < 1205; i++) run(`INSERT INTO excluded_businesses
        (mode, source, source_id, name, category, city, excluded_at) VALUES ('real','test',?,?,'кофейни','Киев','2026-01-01')`, `p:${i}`, `Бизнес ${i}`);
    });
    const ids: number[] = [];
    let cursor: string | null = null;
    do {
      const page = listExcludedPage(filters, { limit: 127, cursor });
      ids.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids).toHaveLength(1205);
    expect(new Set(ids).size).toBe(1205);
    expect(ids[0]).toBe(1205);
    expect(ids.at(-1)).toBe(1);
    expect(() => listExcludedPage(filters, { cursor: "bad" })).toThrow(/курсор/);
    expect(() => listExcludedPage(filters, { limit: 0 })).toThrow();
  });

  it("страницы лидов сохраняют тот же отбор и порядок", async () => {
    await demo();
    const normal = listBusinessesPage(filters, "selected").items;
    const first = listBusinessesPage(filters, "selected", { limit: 1 });
    expect(first.items).toHaveLength(1);
    const next = listBusinessesPage(filters, "selected", { limit: 100, cursor: first.nextCursor });
    expect([...first.items, ...next.items]).toEqual(normal);
  });
});

it("кэш SQL не скрывает изменения, записанные другим соединением", () => {
  const previous = getDb();
  const dir = mkdtempSync(path.join(tmpdir(), "leadfind-cache-"));
  const file = path.join(dir, "test.db");
  const db = openDb(file);
  const writer = openDb(file);
  try {
    db.exec("CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO payload VALUES (1, 'before')");
    setDb(db);
    expect(one<{ value: string }>("SELECT value FROM payload WHERE id = ?", 1)?.value).toBe("before");
    writer.exec("UPDATE payload SET value = 'after' WHERE id = 1");
    expect(one<{ value: string }>("SELECT value FROM payload WHERE id = ?", 1)?.value).toBe("after");
  } finally {
    setDb(previous); writer.close(); db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

it("резервная копия включает WAL, а обслуживание уступает активному читателю", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "leadfind-wal-"));
  const file = path.join(dir, "source.db");
  const db = openDb(file);
  let reader: DatabaseSync | undefined;
  try {
    db.exec("CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO payload VALUES (1, 'initial')");
    reader = new DatabaseSync(file, { readOnly: true });
    reader.exec("BEGIN; SELECT * FROM payload");
    db.exec("UPDATE payload SET value = 'committed'");
    const copy = backupDatabase(file, path.join(dir, "backup.db"));
    const check = new DatabaseSync(copy, { readOnly: true });
    try { expect(check.prepare("SELECT value FROM payload").get()?.value).toBe("committed"); }
    finally { check.close(); }
    expect(() => backupDatabase(file, copy)).toThrow(/существует/);
    expect(maintainDatabase(db).busy).toBe(1);
    expect(db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5000);
    reader.exec("ROLLBACK");
    expect(maintainDatabase(db).busy).toBe(0);
    expect(statSync(`${file}-wal`).size).toBe(0);
    expect(db.prepare("SELECT value FROM payload").get()?.value).toBe("committed");
  } finally {
    reader?.close(); db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
