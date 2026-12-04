import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { businessCity, cityFromAddress, UNKNOWN_CITY } from "../src/lib/location";
import { candidateFromDetails } from "../src/lib/browser/local";
import { getDb, one, openDb, run, setDb } from "../src/lib/db";
import { excludeBusiness, isExcludedMark, upsertBusiness } from "../src/lib/repo";
import { createRun, getRun, stats } from "../src/lib/queries";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";

describe("город карточки и регион поиска", () => {
  it.each([
    ["вулиця Січових Стрільців, 1а, Дніпро, Дніпропетровська область, 49044", "Дніпро"],
    ["вулиця Павліченко, Біла Церква, Київська область, 09100", "Біла Церква"],
    ["вулиця Спаська, 5, Київ, 02000", "Київ"],
    ["Адреса: вул. Шевченка, 1, м. Львів, Львівська обл., 79000, Україна", "Львів"],
    ["площа Ринок, 1, Львів, Львівський район, Львівська область, Україна", "Львів"],
    ["Shevchenka Street, 25, Dnipro, Dnipropetrovsk Oblast, Ukraine, 49044", "Dnipro"],
    ["Україна, 49000, Дніпро, провулок Шевченка, 4", "Дніпро"],
    ["вул. Львівська, 1, Городок, Львівська область, 81500", "Городок"],
    ["вул. Перемоги, 5, 49044 Дніпро, Україна", "Дніпро"],
    ["F3PG+7F Дніпро, Дніпропетровська область, Україна", "Дніпро"],
    ["вул.Хрещатик, 1, Україна", null],
    ["Київська область, Україна", null],
    ["вулиця Шевченка, 4", null],
    ["", null],
  ])("%s → %s", (address, city) => {
    expect(cityFromAddress(address)).toBe(city);
  });

  it("страна и область не подставляются как город при отсутствии адреса", () => {
    expect(businessCity(null, "Украина")).toBe(UNKNOWN_CITY);
    expect(businessCity(null, "Україна")).toBe(UNKNOWN_CITY);
    expect(businessCity(null, "Київська область")).toBe(UNKNOWN_CITY);
    expect(businessCity("вулиця Шевченка, 4", "Київ")).toBe("Київ");
  });

  it("чтение карточки сохраняет отдельно страну запроса и фактический город", () => {
    const candidate = candidateFromDetails({
      name: "Кав'ярня", blockText: "4,5\n(30)", blockLabels: ["30 відгуків"], headText: "",
      address: "Адреса: вулиця Шевченка, 25, Дніпро, Дніпропетровська область, 49044",
      phoneId: "", phoneLabel: "", website: "", category: "", url: "https://www.google.com/maps/place/x",
    }, { source: "google_maps_browser", sourceId: "x", name: "Кав'ярня", city: "Украина", category: "кофейни" });
    expect(candidate.city).toBe("Дніпро");
    expect(candidate.searchArea).toBe("Украина");
  });
});

describe("сохранение городов и фильтр аналитики", () => {
  beforeEach(() => {
    setDb(openDb(":memory:"));
    process.env.LEADFIND_BROWSER_PATH = process.execPath;
  });
  afterEach(() => { getDb().close(); setDb(null); });

  it("поиск по стране распределяет лиды по городам, сохраняя исходный регион запуска", () => {
    const candidate: Candidate = {
      source: "test", sourceId: "dnipro:1", name: "Кава", category: "кофейни", city: "Украина", searchArea: "Украина",
      address: "вулиця Шевченка, 25, Дніпро, Дніпропетровська область, 49044", phone: null, mapsUrl: null,
      rating: 4.5, reviewsCount: 50, businessStatus: "OPERATIONAL", websiteUri: null,
    };
    const first = upsertBusiness("real", candidate, DEFAULT_SETTINGS).id;
    const second = upsertBusiness("real", { ...candidate, sourceId: "lviv:1", address: "площа Ринок, 1, Львів, Львівська область, 79000" }, DEFAULT_SETTINGS).id;
    const id = createRun({ city: "Украина", categories: ["кофейни"], limit: 2 }, null).id;
    run(`INSERT INTO run_items (run_id, business_id, seq, is_new_business, outcome, reasons, checks, checked_at)
      VALUES (?, ?, 1, 1, 'selected', '[]', '[]', '2026-11-28')`, id, first);
    excludeBusiness(second);
    const filters = { mode: "real" as const, periodDays: null, city: null, category: null, q: null };
    expect(stats(filters).meta.cities).toEqual(["Дніпро", "Львів"]);
    expect(stats({ ...filters, city: "Дніпро" }).selected).toBe(1);
    expect(stats({ ...filters, city: "Львів" }).excluded).toBe(1);
    expect(getRun(id).run.city).toBe("Украина");
    expect(one<{ search_area: string }>("SELECT search_area FROM businesses WHERE id = ?", first)?.search_area).toBe("Украина");
    expect(isExcludedMark("real", "test", "lviv:1")).toBe(true);
    upsertBusiness("real", { ...candidate, address: null }, DEFAULT_SETTINGS);
    expect(one<{ city: string }>("SELECT city FROM businesses WHERE id = ?", first)?.city).toBe("Дніпро");
    upsertBusiness("real", { ...candidate, sourceId: "unknown:1", address: null }, DEFAULT_SETTINGS);
    expect(stats(filters).meta.cities).toEqual(["Дніпро", "Львів"]);
  });
});

it("старые города исправляются по адресам, исходный регион и отметки исключения сохраняются", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "leadfind-city-migration-"));
  const file = path.join(dir, "test.db");
  let db = openDb(file);
  try {
    db.exec(`ALTER TABLE businesses DROP COLUMN search_area; ALTER TABLE excluded_businesses DROP COLUMN search_area;
      INSERT INTO businesses(mode,source,source_id,name,category,city,address,note,first_seen_at)
      VALUES ('real','test','old:1','Кава','кофейни','Украина','вулиця Шевченка, 25, Дніпро, Дніпропетровська область, 49044','Сохранить заметку','2026-01-01');
      INSERT INTO excluded_businesses(mode,source,source_id,name,category,city,excluded_at,details,dismissed_at)
      VALUES ('real','test','old:2','Кава 2','кофейни','Украина','2026-01-01','{"address":"площа Ринок, 1, Львів, Львівська область, 79000"}','2026-02-01'),
        ('real','test','old:3','Без адреса','кофейни','Украина','2026-01-01','{}',NULL);`);
    db.close();
    db = openDb(file);
    expect(db.prepare("SELECT city,search_area,note FROM businesses WHERE source_id='old:1'").get())
      .toMatchObject({ city: "Дніпро", search_area: "Украина", note: "Сохранить заметку" });
    expect(db.prepare("SELECT city,search_area,dismissed_at FROM excluded_businesses WHERE source_id='old:2'").get())
      .toMatchObject({ city: "Львів", search_area: "Украина", dismissed_at: "2026-02-01" });
    expect(db.prepare("SELECT city,search_area FROM excluded_businesses WHERE source_id='old:3'").get())
      .toMatchObject({ city: UNKNOWN_CITY, search_area: "Украина" });
    db.close();
    db = openDb(file);
    expect(db.prepare("SELECT COUNT(*) AS n FROM excluded_businesses").get()?.n).toBe(2);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
