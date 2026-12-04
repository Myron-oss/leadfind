import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { all, getDb, one, openDb, run, setDb } from "../src/lib/db";
import { DEFAULT_SETTINGS, type Candidate } from "../src/lib/types";
import { normalizeSettings, saveSettings } from "../src/lib/settings";
import { addDecision, createRun, getRun, stopRun } from "../src/lib/queries";
import { claimNextRun, markInterruptedRuns, MAX_WAIT_MS, processRun, setCandidateBudgetMs, setWaitPollMs } from "../src/lib/runner";
import { acquireWorkerLease, heartbeatWorkerLease, releaseWorkerLease } from "../src/lib/worker-lease";
import { automaticBackup, restoreDatabase } from "../src/lib/db-maintenance";
import { BrowserSession } from "../src/lib/browser/session";
import { ActionRequiredError, type AdapterSet, type RunContext } from "../src/lib/adapters/types";
import { excludeBusiness, isExcludedMark, upsertBusiness } from "../src/lib/repo";

const candidate: Candidate = { source: "qa", sourceId: "one", name: "Кава Тест", city: "Київ", category: "кофейни", address: "вул. Хрещатик, 1, Київ", phone: "+380441112233", mapsUrl: null, rating: 4.9, reviewsCount: 50, businessStatus: "OPERATIONAL", websiteUri: null };
const available = () => ({ ok: true, label: "test" });
function adapters(): AdapterSet {
  return { mode: "real", businessSearch: { id: "test", label: "test", source: "qa", sequential: true, requestPriceUsd: null, availability: available, search: async () => [candidate], details: async (ref) => ({ ...candidate, ...ref }) },
    webSearch: { id: "test", label: "test", requestPriceUsd: null, availability: available, search: async () => [] },
    pageFetcher: { id: "test", label: "test", availability: available, fetch: async () => { throw new Error("unexpected request"); } },
    social: { id: "test", label: "test", availability: available, inspect: async () => { throw new Error("unexpected profile"); } } };
}
function start(categories = ["кофейни"], limit = 1) { const id = createRun({ city: "Київ", categories, limit }, null).id; expect(claimNextRun("owner")).toBe(id); return id; }
function abortable(ctx: RunContext): Promise<never> { return new Promise((_resolve, reject) => { ctx.signal?.addEventListener("abort", () => reject(ctx.signal?.reason), { once: true }); if (ctx.signal?.aborted) reject(ctx.signal.reason); }); }

beforeEach(() => { setDb(openDb(":memory:")); process.env.LEADFIND_BROWSER_PATH = process.execPath; setCandidateBudgetMs(180000); setWaitPollMs(5); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); setDb(null); setCandidateBudgetMs(180000); });

describe("QA worker ownership", () => {
  it("does not evict a live peer even with old heartbeat", () => {
    expect(acquireWorkerLease("first", 111, () => true)).toBe(true);
    run("UPDATE worker_state SET heartbeat_at='2000-01-01'");
    expect(acquireWorkerLease("second", 222, () => true)).toBe(false);
    expect(heartbeatWorkerLease("second", 222)).toBe(false); expect(releaseWorkerLease("second", 222)).toBe(false);
    expect(one<{ worker_id: string }>("SELECT worker_id FROM worker_state")?.worker_id).toBe("first");
    expect(acquireWorkerLease("second", 222, () => false)).toBe(true);
    expect(releaseWorkerLease("first", 111)).toBe(false); expect(releaseWorkerLease("second", 222)).toBe(true);
  });
  it("claims only for the database owner", () => {
    const id = createRun({ city: "Київ", categories: ["кофейни"], limit: 1 }, null).id;
    acquireWorkerLease("owner", 111, () => false);
    expect(claimNextRun("intruder")).toBeNull(); expect(claimNextRun("owner")).toBe(id);
    expect(claimNextRun("owner")).toBeNull();
  });
  it("closing a non-owner browser session does not reset the active owner's state", async () => {
    acquireWorkerLease("peer", process.pid + 1, () => false); run("UPDATE worker_state SET browser_open=1,browser_note='active'");
    await new BrowserSession().close(); expect(one("SELECT browser_open,browser_note FROM worker_state")).toMatchObject({ browser_open: 1, browser_note: "active" });
    releaseWorkerLease("peer", process.pid + 1); acquireWorkerLease("owner"); run("UPDATE worker_state SET browser_open=1");
    await new BrowserSession().close(); expect(one("SELECT browser_open FROM worker_state")).toMatchObject({ browser_open: 0 });
  });
  it("old executor never overwrites interrupted status or writes a late result", async () => {
    const id = start(); const a = adapters();
    a.businessSearch.details = async (ref) => { markInterruptedRuns("test", "owner"); return { ...candidate, ...ref }; };
    await processRun(id, a);
    expect(getRun(id).run.status).toBe("interrupted"); expect(all("SELECT * FROM run_items")).toHaveLength(0);
    expect(all("SELECT * FROM businesses")).toHaveLength(0);
  });
  it("stop aborts an in-flight operation and does not start the next candidate", async () => {
    const id = start(); const a = adapters(); let opened = 0;
    a.businessSearch.details = async (_ref, ctx) => { opened++; setTimeout(() => stopRun(id), 10); return abortable(ctx); };
    await processRun(id, a);
    expect(opened).toBe(1); expect(getRun(id).run.status).toBe("stopped"); expect(getRun(id).items).toHaveLength(0);
  });
  it("a transport error racing with Stop remains stopped", async () => {
    const id = start(); const a = adapters(); a.businessSearch.search = async () => { stopRun(id); throw new Error("net::ERR_ABORTED"); };
    await processRun(id, a); expect(getRun(id).run.status).toBe("stopped");
  });
  it("spend limit cancels already pending parallel candidates", async () => {
    saveSettings({ ...DEFAULT_SETTINGS, limits: { ...DEFAULT_SETTINGS.limits, concurrency: 2, spendLimitUsd: 0 } });
    const id = start(["кофейни"], 2); const a = adapters(); a.businessSearch.sequential = false;
    a.businessSearch.search = async () => [candidate, { ...candidate, sourceId: "two" }]; let pending: AbortSignal | undefined;
    a.businessSearch.details = async (ref, ctx) => {
      if (ref.sourceId === "one") { await new Promise((resolve) => setTimeout(resolve, 10)); ctx.charge(1, "test"); return candidate; }
      pending = ctx.signal; return abortable(ctx);
    };
    await processRun(id, a); expect(pending?.aborted).toBe(true); expect(getRun(id).run.status).toBe("stopped");
  });
  it("terminal database failure aborts other pending operations", async () => {
    saveSettings({ ...DEFAULT_SETTINGS, limits: { ...DEFAULT_SETTINGS.limits, concurrency: 2 } });
    const id = start(["кофейни"], 2); const a = adapters(); a.businessSearch.sequential = false;
    a.businessSearch.search = async () => [candidate, { ...candidate, sourceId: "two" }]; let pending: AbortSignal | undefined;
    getDb().exec("CREATE TRIGGER reject_item BEFORE INSERT ON run_items BEGIN SELECT RAISE(ABORT,'qa write failure'); END");
    a.businessSearch.details = async (ref, ctx) => {
      if (ref.sourceId === "one") { await new Promise((resolve) => setTimeout(resolve, 10)); return candidate; }
      pending = ctx.signal; return abortable(ctx);
    };
    await processRun(id, a); expect(pending?.aborted).toBe(true); expect(getRun(id).run.status).toBe("failed");
    expect(getRun(id).items).toHaveLength(0);
  });
  it("candidate deadline yields retryable error and permits a subsequent successful run", async () => {
    setCandidateBudgetMs(20); const id = start(); const a = adapters();
    a.businessSearch.details = async (_ref, ctx) => abortable(ctx);
    await processRun(id, a); expect(getRun(id).items[0].outcome).toBe("error");
    setCandidateBudgetMs(180000); const second = start(); await processRun(second, adapters());
    expect(getRun(second).items[0].outcome).toBe("selected");
  });
  it("a stuck search DOM operation also has a finite network deadline", async () => {
    setCandidateBudgetMs(20); const id = start(); const a = adapters(); let signal: AbortSignal | undefined;
    a.businessSearch.search = async (_q, ctx) => { signal = ctx.signal; return abortable(ctx); };
    await processRun(id, a); expect(signal?.aborted).toBe(true); expect(getRun(id).run.status).toBe("failed"); expect(getRun(id).items).toHaveLength(0);
  });
  it("human challenge wait pauses candidate deadline", async () => {
    setCandidateBudgetMs(30); const id = start(); const a = adapters();
    a.businessSearch.details = async (ref, ctx) => {
      const interval = setInterval(() => { const s = one<{ status: string }>("SELECT status FROM runs WHERE id=?", id)?.status; if (s === "waiting_user") run("UPDATE runs SET resume_requested_at='resume' WHERE id=?", id); }, 40);
      try { await ctx.waitForUser(new ActionRequiredError("captcha", "test"), async () => true); }
      finally { clearInterval(interval); }
      ctx.signal?.throwIfAborted(); return { ...candidate, ...ref };
    };
    await processRun(id, a); expect(getRun(id).run.status).toBe("completed"); expect(getRun(id).items[0].outcome).toBe("selected");
  });
  it("expired human wait aborts parallel operations", async () => {
    saveSettings({ ...DEFAULT_SETTINGS, limits: { ...DEFAULT_SETTINGS.limits, concurrency: 2 } });
    const id = start(["кофейни"], 2); const a = adapters(); a.businessSearch.sequential = false;
    a.businessSearch.search = async () => [candidate, { ...candidate, sourceId: "two" }];
    const originalNow = Date.now; let shifted = false; vi.spyOn(Date, "now").mockImplementation(() => originalNow() + (shifted ? MAX_WAIT_MS + 1000 : 0));
    let pending: AbortSignal | undefined;
    a.businessSearch.details = async (ref, ctx) => {
      if (ref.sourceId === "one") { setTimeout(() => { shifted = true; }, 10); await ctx.waitForUser(new ActionRequiredError("captcha", "test"), async () => false); return candidate; }
      pending = ctx.signal; return abortable(ctx);
    };
    await processRun(id, a); expect(pending?.aborted).toBe(true); expect(getRun(id).run.status).toBe("stopped");
  });
  it("failed details retry preserves saved contacts, ratings and identity keys", async () => {
    const previous = start(); const b = upsertBusiness("real", candidate, DEFAULT_SETTINGS);
    run(`INSERT INTO run_items(run_id,business_id,seq,is_new_business,outcome,reasons,checks,checked_at) VALUES(?,?,1,1,'manual',?,'[]','2026-11-29')`, previous, b.id, JSON.stringify([{ kind: "manual", code: "site_check_gap", text: "timeout" }]));
    run("UPDATE runs SET status='completed' WHERE id=?", previous);
    const before = one("SELECT address,phone,rating,reviews_count,norm_phone,norm_address FROM businesses WHERE id=?", b.id);
    const id = start(); const a = adapters(); a.businessSearch.search = async () => [{ source: candidate.source, sourceId: candidate.sourceId, name: candidate.name, city: candidate.city, category: candidate.category }];
    a.businessSearch.details = async () => { throw new Error("Maps timeout"); }; await processRun(id, a);
    expect(one("SELECT address,phone,rating,reviews_count,norm_phone,norm_address FROM businesses WHERE id=?", b.id)).toEqual(before);
    expect(getRun(id).items[0].outcome).toBe("error");
  });
  it("manual confirmation during verification wins over automatic result", async () => {
    const id = start(); const a = adapters();
    a.webSearch.search = async () => { const b = one<{ id: number }>("SELECT id FROM businesses")!; addDecision(b.id, { decision: "confirm" }); return []; };
    await processRun(id, a); expect(getRun(id).items).toHaveLength(0);
    expect(one<{ decision: string }>("SELECT decision FROM manual_decisions")?.decision).toBe("confirm");
  });
  it("exclusion under another source ID is remembered and never opens again", async () => {
    const b = upsertBusiness("real", candidate, DEFAULT_SETTINGS); excludeBusiness(b.id);
    const a = adapters(); let opened = 0; a.businessSearch.search = async () => [{ ...candidate, sourceId: "new-id", address: "вулиця Хрещатик, 1, Київ" }];
    a.businessSearch.details = async (ref) => { opened++; return { ...candidate, ...ref }; };
    const first = start(); await processRun(first, a); const second = start(); await processRun(second, a);
    expect(opened).toBe(0); expect(isExcludedMark("real", "qa", "new-id")).toBe(true); expect(all("SELECT * FROM businesses")).toHaveLength(0);
  });
  it("distributes a finite limit across categories and reports coverage", async () => {
    const id = start(["кофейни", "пекарни", "салоны"], 6); const a = adapters(); const searched: string[] = [];
    a.businessSearch.search = async (q) => { searched.push(q.category); return Array.from({ length: q.limit }, (_, n) => ({ ...candidate, name: `${q.category} ${n}`, category: q.category, sourceId: `${q.category}-${n}`, phone: null, address: `вул. ${q.category}, ${n + 1}, Київ` })); };
    await processRun(id, a); expect(searched).toEqual(["кофейни", "пекарни", "салоны"]);
    expect(getRun(id).run.coverage).toMatchObject({ searchedCategories: searched, unsearchedCategories: [], limited: true });
    expect(getRun(id).items).toHaveLength(6);
  });
  it("Ukraine uses qualified city queries and guards actual country before selection", async () => {
    const id = createRun({ city: "Украина", categories: ["кофейни"], limit: 3 }, null).id; claimNextRun("owner");
    const a = adapters(); const searched: string[] = [];
    a.businessSearch.search = async (q) => {
      searched.push(q.city); const n = searched.length;
      return [{ ...candidate, sourceId: String(n), name: `Кава ${n}`, city: q.city,
        address: n === 1 ? "Nowy Swiat 1, Warszawa, Polska" : n === 2 ? null : "вул. Хрещатик, 3, Київ, Україна", phone: null }];
    };
    await processRun(id, a);
    expect(searched).toHaveLength(4); expect(searched.every((area) => area.endsWith(", Україна"))).toBe(true);
    const result = getRun(id); expect(result.run.status).toBe("completed"); expect(result.run.coverage?.searchedAreas).toEqual(searched);
    expect(result.items.map((item) => item.outcome).sort()).toEqual(["manual", "selected", "selected"]);
    expect(one("SELECT 1 FROM businesses WHERE source_id='1'")).toBeUndefined();
    expect(result.items.find((item) => item.outcome === "manual")?.reasons[0].code).toBe("region_unverified");
  });
});

describe("QA browser cancellation", () => {
  function context(signal: AbortSignal): RunContext { return { signal, shouldStop: () => signal.aborted, charge() {}, waitForUser: async () => {} }; }
  it("never retries navigation after cancellation accompanying a transient failure", async () => {
    const session = new BrowserSession(); session.delayMs = 0; const ac = new AbortController(); let calls = 0;
    const page = { goto: async () => { calls++; ac.abort(new Error("cancelled")); throw new Error("net::ERR_TIMED_OUT"); } } as unknown as Page;
    await expect(session.goto(page, "https://example.com", context(ac.signal))).rejects.toThrow("cancelled"); expect(calls).toBe(1);
  });
  it("closes pending navigation on abort and skips obstacle probing", async () => {
    const session = new BrowserSession(); session.delayMs = 0; const ac = new AbortController(); let closed = false; let probed = false;
    session.gate = async () => { probed = true; return false; };
    const page = { goto: () => new Promise(() => {}), close: async () => { closed = true; } } as unknown as Page;
    const result = session.goto(page, "https://example.com", context(ac.signal)); setTimeout(() => ac.abort(new Error("cancelled")), 5);
    await expect(result).rejects.toThrow("cancelled"); expect(closed).toBe(true); expect(probed).toBe(false);
  });
  it("does not give the next candidate a page still closing after cancellation", async () => {
    const session = new BrowserSession(); session.delayMs = 0; const ac = new AbortController();
    let finishClose!: () => void;
    const page = { isClosed: () => false, url: () => "about:blank", setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, goto: () => new Promise(() => {}), close: () => new Promise<void>((resolve) => { finishClose = resolve; }) };
    const replacement = { ...page, goto: async () => {} };
    Object.assign(session, { context: { pages: () => [page], newPage: async () => replacement } });
    const old = await session.page("maps"); const task = session.goto(old, "https://example.com", context(ac.signal));
    await new Promise((resolve) => setTimeout(resolve, 0)); ac.abort(new Error("cancelled"));
    await expect(task).rejects.toThrow("cancelled"); expect(await session.page("maps")).toBe(replacement); finishClose();
  });
  it("cancels stuck DOM reads in obstacle checks and adapter page handles", async () => {
    const session = new BrowserSession(); const ac = new AbortController(); let closed = 0;
    const page = { isClosed: () => false, url: () => "about:blank", setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, evaluate: () => new Promise(() => {}), close: async () => { closed++; } };
    const task = session.gate(page as unknown as Page, context(ac.signal)); ac.abort(new Error("cancelled"));
    await expect(task).rejects.toThrow("cancelled"); expect(closed).toBe(1);
    const other = new BrowserSession(); const second = new AbortController(); Object.assign(other, { context: { pages: () => [page] } });
    const handle = await other.page("social", context(second.signal)); const reading = handle.evaluate("long DOM read"); second.abort(new Error("deadline"));
    await expect(reading).rejects.toThrow("deadline"); expect(closed).toBe(2);
  });
  it("cancels tab creation and closes any late-created page", async () => {
    const session = new BrowserSession(); const ac = new AbortController(); let finish!: (value: Page) => void; let closed = false;
    Object.assign(session, { context: { pages: () => [], newPage: () => new Promise<Page>((resolve) => { finish = resolve; }) } });
    const task = session.page("maps", context(ac.signal)); await new Promise((resolve) => setTimeout(resolve, 0)); ac.abort(new Error("cancelled"));
    await expect(task).rejects.toThrow("cancelled"); finish({ close: async () => { closed = true; } } as unknown as Page);
    await new Promise((resolve) => setTimeout(resolve, 0)); expect(closed).toBe(true);
  });
});

describe("QA backup and retention policy", () => {
  it("legacy retention never enables automatic content loss", () => {
    expect(normalizeSettings({ ...DEFAULT_SETTINGS, retention: { googleContentDays: 30 } }).retention).toEqual({ automaticCleanup: false, googleContentDays: 30, confirmedContentDays: 30 });
    expect(() => saveSettings({ ...DEFAULT_SETTINGS, retention: { automaticCleanup: true, googleContentDays: null } })).toThrow();
  });
  it("rotates only verified automatic snapshots and restores to a new file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leadfind-qa-backup-")); const source = path.join(dir, "original.db"); const db = openDb(source); db.close();
    try {
      const first = automaticBackup({ source, intervalMs: 0, keep: 1, at: Date.now() - 10000 })!;
      const manual = path.join(path.dirname(first), "manual.db"); fs.copyFileSync(source, manual);
      const next = automaticBackup({ source, intervalMs: 0, keep: 1 })!; expect(fs.existsSync(first)).toBe(false); expect(fs.existsSync(manual)).toBe(true);
      expect(automaticBackup({ source })).toBeNull(); const restored = path.join(dir, "restored.db"); expect(restoreDatabase(next, restored)).toBe(restored);
      expect(() => restoreDatabase(next, restored)).toThrow("уже существует"); const verify = openDb(restored); expect(verify.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok"); verify.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
