import { describe, it, expect, beforeEach, beforeAll } from "vitest";
import { openDb, setDb, all, one, run } from "../src/lib/db";
import { saveSettings, getSettings, normalizeSettings } from "../src/lib/settings";
import {
  createRun,
  getRun,
  stats,
  patchLead,
  getBusiness,
  addDecision,
  listBusinesses,
  listExcluded,
  stopRun,
  resumeRun,
  excludeManually,
  dismissFromExcluded,
  restoreFromExcluded,
} from "../src/lib/queries";
import { compactExcluded, isExcludedMark } from "../src/lib/repo";
import { processRun, markInterruptedRuns, claimNextRun, setWaitPollMs, type OutcomeEvent } from "../src/lib/runner";
import { createDemoAdapters, setDemoDelayScale } from "./fixtures/fake-adapters";
import { ActionRequiredError, type AdapterSet, type CandidateRef } from "../src/lib/adapters/types";
import { DEFAULT_SETTINGS, type Candidate, type Settings } from "../src/lib/types";

const ALL_CATS = ["кофейни", "салоны красоты", "барбершопы", "автомойки", "СТО", "детейлинг", "фитнес-студии", "пекарни"];

function settingsWith(patch: (s: Settings) => void): Settings {
  const s: Settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  s.limits.maxCandidatesPerRun = 200;
  patch(s);
  return s;
}

// Итоги фиксируются в момент решения: у исключенных причины в базе не хранятся.
const captured = new Map<number, Map<string, OutcomeEvent>>();

async function demoRun(opts: { cats?: string[]; city?: string; limit?: number; adapters?: AdapterSet } = {}) {
  const { id } = createRun({ city: opts.city ?? "Демоград", categories: opts.cats ?? ALL_CATS, limit: opts.limit ?? 200 }, null);
  run("UPDATE runs SET status = 'running' WHERE id = ?", id);
  const events = new Map<string, OutcomeEvent>();
  captured.set(id, events);
  await processRun(id, opts.adapters ?? createDemoAdapters(), (e) => {
    if (!events.has(e.name)) events.set(e.name, e);
  });
  return id;
}

function outcomeOf(runId: number, name: string) {
  const e = captured.get(runId)?.get(name);
  expect(e, `нет результата для «${name}»`).toBeDefined();
  return { outcome: e!.outcome, codes: e!.reasons.map((x) => x.code), reasons: e!.reasons, checks: e!.checks };
}

const ALL_DEMO = { mode: "real" as const, periodDays: null, city: null, category: null, q: null };
const marksCount = () => one<{ n: number }>("SELECT COUNT(*) n FROM excluded_businesses")!.n;

beforeAll(() => {
  // Наличие Chrome проверяется при создании запуска; в тестах браузер не запускается.
  process.env.LEADFIND_BROWSER_PATH = process.execPath;
});

beforeEach(() => {
  setDb(openDb(":memory:"));
  setDemoDelayScale(0);
  setWaitPollMs(10);
  saveSettings(settingsWith(() => {}));
});

describe("три критерия отбора", () => {
  it("рейтинг 3,8 при пороге 3,9 → исключение", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    expect(outcomeOf(id, "Кофейня Порог")).toMatchObject({ outcome: "excluded", codes: expect.arrayContaining(["low_rating"]) });
  });

  it("19 отзывов при минимуме 20 → исключение", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    expect(outcomeOf(id, "Кофейня Девятнадцать")).toMatchObject({ outcome: "excluded", codes: expect.arrayContaining(["few_reviews"]) });
  });

  it("ровно 3,9 и 20 отзывов → пороги пройдены", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    const o = outcomeOf(id, "Кофейня Ровно");
    expect(o.codes).toEqual(expect.arrayContaining(["rating_ok", "reviews_ok"]));
    expect(o.outcome).toBe("selected");
  });

  it("найден сайт → исключение (карточка, поиск, конструкторы, магазин, филиал, Taplink)", async () => {
    const id = await demoRun();
    for (const name of ["Медленный Кофе", "Пенка", "Салон Лаванда", "Барбершоп Гараж", "Автомойка Блеск", "Барбершоп Борода", "Студия Движение", "Салон Аура", "Кофейня Веранда", "Чашка Тест"]) {
      const o = outcomeOf(id, name);
      expect(o.outcome, name).toBe("excluded");
      expect(o.codes, name).toContain("site_found");
    }
  });

  it("нет ссылки в Maps, но сайт найден поиском → исключение", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    const o = outcomeOf(id, "Пенка");
    expect(o.outcome).toBe("excluded");
    expect(o.checks.find((c) => c.key === "maps_link")?.detail).toBe("Сайт не указан в карточке");
  });

  it("только электронное меню / PDF-меню → не исключать из-за меню", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    const b = outcomeOf(id, "Бариста Демо");
    expect(b.outcome).toBe("selected");
    expect(b.checks.some((c) => c.status === "passed" && /меню/i.test(c.detail))).toBe(true);
    expect(outcomeOf(id, "Кофейня Абзац").outcome).toBe("selected");
  });

  it("явный сайт в карточке исключает бизнес, справочники из поиска требуют отдельной оценки", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    expect(outcomeOf(id, "Кофейня Лиственница")).toMatchObject({ outcome: "excluded", codes: expect.arrayContaining(["site_found"]) });
    expect(outcomeOf(id, "Кофейня Лиственница").codes).not.toContain("site_ambiguous");
    // собственные домены, совпадающие с названием, по-прежнему исключаются
    expect(outcomeOf(id, "Медленный Кофе").outcome).toBe("excluded");
  });

  it("поиск завершен без сайта → кандидат с указанием области проверки", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    const o = outcomeOf(id, "Зерно и Пар");
    expect(o.outcome).toBe("selected");
    expect(o.reasons.find((r) => r.code === "scope")?.text).toBe("Проверены: карточка Google Maps, соцсеть из карточки, веб-поиск");
    expect(o.codes).toContain("no_site");
  });

  it("веб-поиск недоступен → ручная проверка, кандидат не выдается как полностью проверенный", async () => {
    const base = createDemoAdapters();
    const noSearch: AdapterSet = { ...base, webSearch: { ...base.webSearch, availability: () => ({ ok: false, label: "Веб-поиск недоступен" }) } };
    const id = await demoRun({ cats: ["кофейни"], adapters: noSearch });
    const o = outcomeOf(id, "Зерно и Пар");
    expect(o.outcome).toBe("manual");
    expect(o.reasons.find((r) => r.code === "scope")?.text).toMatch(/Веб-поиск не завершен/);
  });

  it("явная ссылка подтверждает сайт при тайм-ауте, ошибки поиска и рейтинга требуют проверки", async () => {
    const id = await demoRun();
    expect(outcomeOf(id, "Тихий Угол")).toMatchObject({ outcome: "excluded", codes: expect.arrayContaining(["site_found"]) });
    expect(outcomeOf(id, "Йога Лофт")).toMatchObject({ outcome: "manual", codes: expect.arrayContaining(["site_check_gap"]) });
    expect(outcomeOf(id, "Ноготок Демо")).toMatchObject({ outcome: "manual", codes: expect.arrayContaining(["no_rating", "no_reviews"]) });
  });

  it("неоднозначная принадлежность сайта → ручная проверка; статья СМИ не исключает", async () => {
    const id = await demoRun();
    expect(outcomeOf(id, "Кофейня Северная")).toMatchObject({ outcome: "manual", codes: expect.arrayContaining(["site_ambiguous"]) });
    expect(outcomeOf(id, "Автосервис Поршень")).toMatchObject({ outcome: "manual", codes: expect.arrayContaining(["site_ambiguous"]) });
    expect(outcomeOf(id, "Арабика Демо").outcome).toBe("selected");
  });

  it("сети, закрытость, соцсети и помещение больше не влияют на отбор", async () => {
    const id = await demoRun();
    expect(outcomeOf(id, "Кофе-Точка").outcome).toBe("selected");
    expect(outcomeOf(id, "Ламповая Кофейня").outcome).toBe("selected");
    expect(outcomeOf(id, "СТО Ключ").outcome).toBe("selected");
    expect(outcomeOf(id, "Барбер Лис").outcome).toBe("selected");
    for (const ev of captured.get(id)!.values()) {
      const codes = ev.reasons.map((r) => r.code);
      expect(codes).not.toContain("chain");
      expect(codes).not.toContain("closed");
      expect(codes).not.toContain("premises_manual");
    }
  });
});

describe("соцсеть из карточки Google Maps", () => {
  it("сайт в описании профиля (Linktree, ссылка в Telegram) → исключение без веб-поиска", async () => {
    const id = await demoRun();
    for (const name of ["Салон Ирис", "Детейлинг Глянец"]) {
      const o = outcomeOf(id, name);
      expect(o.outcome, name).toBe("excluded");
      expect(o.codes, name).toContain("site_found");
      expect(o.checks.some((c) => c.key === "social" && c.status === "passed"), name).toBe(true);
      expect(o.checks.some((c) => c.key === "web_search"), name).toBe(false);
    }
  });

  it("в профиле нет сайта → проверка продолжается веб-поиском и бизнес отбирается", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    const o = outcomeOf(id, "Зерно и Пар");
    expect(o.outcome).toBe("selected");
    const order = o.checks.map((c) => c.key);
    expect(order.indexOf("social")).toBeLessThan(order.indexOf("web_search"));
  });

  it("профиль из карточки не открылся → ручная проверка", async () => {
    const id = await demoRun({ cats: ["салоны красоты"] });
    expect(outcomeOf(id, "Студия Бархат")).toMatchObject({ outcome: "manual", codes: expect.arrayContaining(["site_check_gap"]) });
  });

  it("нет ни сайта, ни соцсети в карточке → после веб-поиска бизнес отбирается", async () => {
    const id = await demoRun();
    const o = outcomeOf(id, "Мойка Пена+");
    expect(o.outcome).toBe("selected");
    expect(o.checks.some((c) => c.key === "social")).toBe(false);
  });

  it("старые параметры соцсетей и помещения не влияют на новые запуски", () => {
    const old = {
      reputation: { minRating: 4.2, minReviews: 5 },
      social: { requireSocial: true, minPosts: 10, maxPostAgeDays: 30 },
      premises: { enabled: true, mode: "require_manual" },
      exclusions: { closed: true, chains: true, alreadyProcessed: true, duplicates: true },
      limits: { maxCandidatesPerRun: 60, spendLimitUsd: 5, concurrency: 3 },
    };
    const n = normalizeSettings(old);
    expect(n).not.toHaveProperty("social");
    expect(n).not.toHaveProperty("premises");
    expect(n.exclusions).toEqual({ alreadyProcessed: true, duplicates: true });
    expect(n.reputation).toEqual({ minRating: 4.2, minReviews: 20 }); // 5 — старое значение по умолчанию
    expect(normalizeSettings({ ...old, reputation: { minRating: 4.5, minReviews: 12 } }).reputation).toEqual({ minRating: 4.5, minReviews: 12 });
    expect(n.limits.spendLimitUsd).toBeNull();
    expect(normalizeSettings(undefined).reputation).toEqual({ minRating: 3.9, minReviews: 20 });
  });
});

describe("ожидание действия пользователя (CAPTCHA)", () => {
  function captchaAdapters(state: { blocked: boolean; checks: number }): AdapterSet {
    const base = createDemoAdapters();
    return {
      ...base,
      businessSearch: {
        ...base.businessSearch,
        sequential: true,
        async search(q, ctx) {
          const list = await base.businessSearch.search(q, ctx);
          return list.slice(0, 4);
        },
        async details(ref: CandidateRef, ctx) {
          // Вторая карточка упирается в CAPTCHA
          if (ref.name === "Кофейня Утро" && state.blocked) {
            await ctx.waitForUser(new ActionRequiredError("captcha", "Показана проверка «Я не робот» (CAPTCHA)"), async () => {
              state.checks++;
              return !state.blocked;
            });
          }
          return ref as Candidate;
        },
      },
    };
  }

  async function waitStatus(id: number, status: string) {
    for (let i = 0; i < 300; i++) {
      if (getRun(id).run.status === status) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`статус ${status} не наступил, сейчас ${getRun(id).run.status}`);
  }

  it("CAPTCHA переводит задание в ожидание; «Продолжить» без устранения не возобновляет; после устранения — продолжает", async () => {
    const state = { blocked: true, checks: 0 };
    const { id } = createRun({ city: "Демоград", categories: ["кофейни"], limit: 4 }, null);
    run("UPDATE runs SET status = 'running' WHERE id = ?", id);
    const p = processRun(id, captchaAdapters(state));
    await waitStatus(id, "waiting_user");
    const w = getRun(id).run;
    expect(w.message).toMatch(/CAPTCHA/);
    expect(w.counters.checked).toBeGreaterThan(0); // прогресс сохранен
    // «Продолжить», но препятствие не устранено — остаемся в ожидании
    resumeRun(id);
    for (let i = 0; i < 50 && state.checks === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(state.checks).toBe(1);
    expect(getRun(id).run.status).toBe("waiting_user");
    expect(getRun(id).run.message).toMatch(/еще не устранено/);
    // Пользователь прошел проверку
    state.blocked = false;
    resumeRun(id);
    await p;
    const done = getRun(id).run;
    expect(done.status).toBe("completed");
    expect(done.counters.selected + done.counters.manual + done.counters.errors).toBe(4);
    expect(done.counters.checked).toBeGreaterThanOrEqual(4);
  });

  it("«Остановить» во время ожидания сохраняет полученные результаты", async () => {
    const state = { blocked: true, checks: 0 };
    const { id } = createRun({ city: "Демоград", categories: ["кофейни"], limit: 4 }, null);
    run("UPDATE runs SET status = 'running' WHERE id = ?", id);
    const p = processRun(id, captchaAdapters(state));
    await waitStatus(id, "waiting_user");
    const before = getRun(id).run.counters.checked;
    stopRun(id);
    await p;
    const r = getRun(id).run;
    expect(r.status).toBe("stopped");
    expect(r.counters.checked).toBe(before);
    expect(before).toBeGreaterThan(0);
  });

  it("«Продолжить» доступно только в состоянии ожидания", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    expect(() => resumeRun(id)).toThrow(/не ожидает/);
  });
});

describe("исключенные: история удаляется, остается отметка", () => {
  it("причины исключения сохраняются вместе со ссылкой на найденный сайт", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    const rows = listExcluded(ALL_DEMO);
    expect(rows.find((r) => r.name === "Кофейня Порог")?.reasons).toEqual([
      expect.objectContaining({ kind: "exclude", code: "low_rating", text: expect.stringContaining("3,8 < 3,9") }),
    ]);
    expect(rows.find((r) => r.name === "Кофейня Девятнадцать")?.reasons).toEqual([
      expect.objectContaining({ code: "few_reviews", text: expect.stringContaining("19 < 20") }),
    ]);
    const site = rows.find((r) => r.name === "Медленный Кофе")!;
    expect(site.reasons).toEqual([
      expect.objectContaining({ code: "site_found", evidenceUrl: "https://medlennyj-kofe.example/" }),
    ]);
    expect(getRun(id).items.find((r) => r.excludedId === site.id)?.reasons).toEqual(site.reasons);
    saveSettings(settingsWith((s) => { s.reputation.minRating = 5; s.reputation.minReviews = 100; }));
    expect(listExcluded(ALL_DEMO).find((r) => r.id === site.id)?.reasons).toEqual(site.reasons);
  });

  it("сохраняет все причины, если бизнес не прошёл несколько критериев", async () => {
    const adapters = createDemoAdapters();
    const search = adapters.businessSearch.search;
    adapters.businessSearch.search = async (q, ctx) =>
      (await search(q, ctx)).map((c) => c.name === "Кофейня Порог" ? { ...c, reviewsCount: 1 } : c);
    await demoRun({ cats: ["кофейни"], adapters });
    expect(listExcluded(ALL_DEMO).find((r) => r.name === "Кофейня Порог")?.reasons.map((r) => r.code))
      .toEqual(["low_rating", "few_reviews"]);
  });

  it("«Удалить» скрывает запись, сохраняя причины, статистику и результаты запуска", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    const mark = listExcluded(ALL_DEMO)[0];
    const before = stats(ALL_DEMO);
    const runBefore = getRun(id);
    dismissFromExcluded(mark.id);
    const stored = one<{ dismissed_at: string; reasons: string; source: string; source_id: string }>(
      "SELECT * FROM excluded_businesses WHERE id = ?", mark.id,
    )!;
    expect(stored.dismissed_at).toBeTruthy();
    expect(JSON.parse(stored.reasons)).toEqual(mark.reasons);
    expect(isExcludedMark("real", stored.source, stored.source_id)).toBe(true);
    expect(listExcluded(ALL_DEMO).some((r) => r.id === mark.id)).toBe(false);
    expect(stats(ALL_DEMO)).toEqual({ ...before, excludedPending: before.excludedPending - 1 });
    expect(getRun(id)).toEqual(runBefore);
    // Повторный запрос безопасен и сохраняет первоначальную дату просмотра.
    dismissFromExcluded(mark.id);
    expect(one<{ dismissed_at: string }>("SELECT dismissed_at FROM excluded_businesses WHERE id = ?", mark.id)?.dismissed_at)
      .toBe(stored.dismissed_at);
  });

  it("удалённый из списка бизнес пропускается даже при отключённых фильтрах повторов", async () => {
    await demoRun({ cats: ["кофейни"] });
    const mark = listExcluded(ALL_DEMO).find((r) => r.name === "Кофейня Порог")!;
    dismissFromExcluded(mark.id);
    saveSettings(settingsWith((s) => { s.exclusions.duplicates = false; s.exclusions.alreadyProcessed = false; }));
    const next = await demoRun({ cats: ["кофейни"] });
    expect(captured.get(next)!.has(mark.name)).toBe(false);
    expect(one("SELECT 1 FROM excluded_businesses WHERE id = ? AND dismissed_at IS NOT NULL", mark.id)).toBeDefined();
    expect(listExcluded(ALL_DEMO).some((r) => r.id === mark.id)).toBe(false);
  });

  it("«Вернуть в поиск» отдельно снимает запрет, в том числе после удаления из списка", async () => {
    await demoRun({ cats: ["кофейни"] });
    const b = one<{ id: number }>("SELECT id FROM businesses WHERE name = 'Зерно и Пар'")!;
    excludeManually(b.id);
    const mark = listExcluded(ALL_DEMO).find((r) => r.name === "Зерно и Пар")!;
    expect(mark.reasons).toEqual([{ kind: "exclude", code: "manual_exclusion", text: "Исключён вручную" }]);
    dismissFromExcluded(mark.id);
    restoreFromExcluded(mark.id);
    expect(one("SELECT 1 FROM excluded_businesses WHERE id = ?", mark.id)).toBeUndefined();
    const next = await demoRun({ cats: ["кофейни"] });
    expect(outcomeOf(next, mark.name).outcome).toBe("selected");
    expect(() => dismissFromExcluded(mark.id)).toThrow(/не найден/);
  });

  it("автоматически исключенный бизнес сворачивается в отметку без истории", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    expect(outcomeOf(id, "Медленный Кофе").outcome).toBe("excluded");
    expect(one("SELECT 1 FROM businesses WHERE name = 'Медленный Кофе'")).toBeUndefined();
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM run_items WHERE outcome = 'excluded'")!.n).toBe(0);
    expect(one<{ run_id: number }>("SELECT run_id FROM excluded_businesses WHERE name = 'Медленный Кофе'")?.run_id).toBe(id);
    const c = getRun(id).run.counters;
    expect(c.checked).toBe(c.selected + c.excluded + c.manual + c.errors);
    expect(getRun(id).items.find((i) => i.name === "Медленный Кофе")).toMatchObject({ outcome: "excluded", businessId: null });
  });

  it("исключение вручную удаляет статус, заметку и журнал; возврат делает бизнес снова новым", async () => {
    await demoRun({ cats: ["кофейни"] });
    const b = one<{ id: number }>("SELECT id FROM businesses WHERE name = 'Зерно и Пар'")!;
    patchLead(b.id, { leadStatus: "contacted", note: "Позвонить" });
    excludeManually(b.id);
    expect(one("SELECT 1 FROM lead_events WHERE business_id = ?", b.id)).toBeUndefined();
    const id2 = await demoRun({ cats: ["кофейни"] });
    expect(captured.get(id2)!.has("Зерно и Пар")).toBe(false);
    expect(getRun(id2).run.excludedBefore).toBe(marksCount());
    restoreFromExcluded(listExcluded(ALL_DEMO).find((x) => x.name === "Зерно и Пар")!.id);
    const id3 = await demoRun({ cats: ["кофейни"] });
    expect(outcomeOf(id3, "Зерно и Пар").outcome).toBe("selected");
  });

  it("старые полные записи исключенных сворачиваются", async () => {
    const id = await demoRun({ cats: ["кофейни"] });
    run(`INSERT INTO businesses (mode, source, source_id, name, category, city, first_seen_at) VALUES ('demo','demo','old:1','Старая Кофейня','кофейни','Демоград','2026-01-01')`);
    const oldId = one<{ id: number }>("SELECT id FROM businesses WHERE source_id = 'old:1'")!.id;
    const reasons = [{ kind: "exclude", code: "low_rating", text: "Рейтинг ниже порога: 3 < 3,9" }];
    run(`INSERT INTO run_items (run_id, business_id, seq, is_new_business, outcome, reasons, checks, checked_at) VALUES (?, ?, 999, 1, 'excluded', ?, '[]', '2026-01-01')`, id, oldId, JSON.stringify(reasons));
    expect(compactExcluded()).toBe(1);
    expect(compactExcluded()).toBe(0);
    expect(listExcluded({ ...ALL_DEMO, mode: "demo" }).find((r) => r.name === "Старая Кофейня")?.reasons).toEqual(reasons);
  });
});

describe("сохранение и дубли", () => {
  it("повторно найденный бизнес не создает дубль и не увеличивает число уникальных", async () => {
    const id1 = await demoRun();
    const n1 = one<{ n: number }>("SELECT COUNT(*) n FROM businesses")!.n;
    expect(all("SELECT 1 FROM run_items ri JOIN businesses b ON b.id = ri.business_id WHERE ri.run_id = ? AND b.name = 'Кофейня-Пекарня Дубль'", id1)).toHaveLength(1);
    expect(getRun(id1).run.duplicatesInSearch).toBeGreaterThanOrEqual(1);
    const unique1 = stats(ALL_DEMO).uniqueChecked;
    const id2 = await demoRun();
    expect(one<{ n: number }>("SELECT COUNT(*) n FROM businesses")!.n).toBe(n1);
    const r2 = getRun(id2).run.counters;
    expect(r2.skipped + r2.checked).toBe(r2.found); // временные manual-пробелы повторяются, завершённые проверки пропускаются
    expect(stats(ALL_DEMO).uniqueChecked).toBe(unique1);
  });

  it("счетчики запуска сходятся", async () => {
    const id = await demoRun();
    const c = getRun(id).run.counters;
    expect(c.checked).toBe(c.selected + c.excluded + c.manual + c.errors);
    expect(c.found).toBe(c.checked + c.skipped);
  });

  it("настройки сохраняются, снимок запуска не меняется задним числом", async () => {
    saveSettings(settingsWith((s) => (s.reputation.minRating = 4.3)));
    expect(getSettings().settings.reputation.minRating).toBe(4.3);
    const id = await demoRun({ cats: ["кофейни"] });
    saveSettings(settingsWith((s) => (s.reputation.minRating = 2)));
    expect(getRun(id).run.settings.reputation.minRating).toBe(4.3);
    expect(outcomeOf(id, "Кофейня Ровно").outcome).toBe("excluded");
  });

  it("статус лида, заметка и подтверждение сохраняются", async () => {
    await demoRun({ cats: ["кофейни"] });
    const b = one<{ id: number }>("SELECT id FROM businesses WHERE name = 'Зерно и Пар'")!;
    patchLead(b.id, { leadStatus: "rejected", note: "Позвонить в пятницу" });
    addDecision(b.id, { decision: "confirm" });
    const d = getBusiness(b.id);
    expect(d.leadStatus).toBe("rejected");
    expect(d.note).toBe("Позвонить в пятницу");
    expect(listBusinesses(ALL_DEMO, "selected").some((x) => x.id === b.id)).toBe(false);
    expect(listBusinesses(ALL_DEMO, "confirmed").some((x) => x.id === b.id)).toBe(true);
  });

  it("прогресс доступен после обновления; прерванный запуск получает статус", async () => {
    const { id } = createRun({ city: "Демоград", categories: ["кофейни"], limit: 20 }, "key-1");
    expect(createRun({ city: "Демоград", categories: ["кофейни"], limit: 20 }, "key-1").id).toBe(id);
    expect(() => createRun({ city: "Иной", categories: ["кофейни"], limit: 20 }, null)).toThrow(/выполняется/);
    expect(claimNextRun("w-test")).toBe(id);
    run("UPDATE runs SET status = 'waiting_user' WHERE id = ?", id);
    expect(markInterruptedRuns("Выполнение прервано остановкой приложения")).toBe(1);
    const r = getRun(id).run;
    expect(r.status).toBe("interrupted");
    expect(r.message).toMatch(/остановкой приложения/);
  });

  it("остановка сохраняет полученные результаты", async () => {
    setDemoDelayScale(0.3);
    const { id } = createRun({ city: "Демоград", categories: ALL_CATS, limit: 200 }, null);
    run("UPDATE runs SET status = 'running' WHERE id = ?", id);
    const p = processRun(id, createDemoAdapters());
    // Останавливаем после первых сохраненных результатов
    for (let i = 0; i < 500 && getRun(id).run.counters.checked < 3; i++) await new Promise((r) => setTimeout(r, 10));
    stopRun(id);
    await p;
    const r = getRun(id).run;
    expect(r.status).toBe("stopped");
    expect(r.counters.checked).toBeGreaterThan(0);
    expect(r.counters.checked + r.counters.skipped).toBeLessThanOrEqual(r.counters.found);
  });

});
