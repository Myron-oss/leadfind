import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
// The supervisor deliberately uses plain Node.js so production needs no test/build runner.
import { restartDelay, supervise, WORKER_ALREADY_RUNNING } from "../scripts/worker-supervisor.mjs";
import { detectBrowser } from "../src/lib/sources";

function fixture(options: { maxRestarts?: number } = {}) {
  const runtime = Object.assign(new EventEmitter(), { exitCode: undefined as number | undefined });
  const children: (EventEmitter & { kill: ReturnType<typeof vi.fn> })[] = [];
  const spawnWorker = vi.fn(() => { const child = Object.assign(new EventEmitter(), { kill: vi.fn() }); children.push(child); return child; });
  const control = supervise({ ...options, runtime: runtime as unknown as NodeJS.Process, spawnWorker: spawnWorker as unknown as () => ChildProcess });
  return { runtime, children, spawnWorker, ...control };
}

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("worker supervisor", () => {
  it("caps the retry delay", () => { expect([1, 2, 5, 6, 20].map(restartDelay)).toEqual([1000, 2000, 16000, 30000, 30000]); });
  it("restarts failed spawn on close, never twice for error and exit", () => {
    const f = fixture(); const first = f.children[0];
    first.emit("error", new Error("spawn failed")); first.emit("exit", -1);
    vi.advanceTimersByTime(1000); expect(f.spawnWorker).toHaveBeenCalledTimes(1);
    first.emit("close", -1); vi.advanceTimersByTime(1000); expect(f.spawnWorker).toHaveBeenCalledTimes(2);
    f.stop(); f.children[1].emit("close", 0);
  });
  it("stops after the bounded crash budget and removes signal listeners", () => {
    const f = fixture({ maxRestarts: 2 });
    f.children[0].emit("close", 1); vi.advanceTimersByTime(1000);
    f.children[1].emit("close", 1); vi.advanceTimersByTime(2000);
    f.children[2].emit("close", 1); vi.advanceTimersByTime(60_000);
    expect(f.spawnWorker).toHaveBeenCalledTimes(3); expect(f.runtime.exitCode).toBe(1);
    expect(f.runtime.listenerCount("SIGINT")).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("does not compete with the existing worker owner", () => {
    const f = fixture(); f.children[0].emit("close", WORKER_ALREADY_RUNNING); vi.advanceTimersByTime(60_000);
    expect(f.spawnWorker).toHaveBeenCalledTimes(1); expect(f.runtime.exitCode).toBe(WORKER_ALREADY_RUNNING);
  });
  it("cancels a pending restart on shutdown", () => {
    const f = fixture(); f.children[0].emit("close", 1); f.stop(); vi.advanceTimersByTime(60_000);
    expect(f.spawnWorker).toHaveBeenCalledTimes(1); expect(f.runtime.exitCode).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["SIGTERM", "SIGINT"])("handles the %s signal argument as clean shutdown", (signal) => {
    const f = fixture(); f.runtime.emit(signal, signal); f.children[0].emit("close", null);
    expect(f.runtime.exitCode).toBe(0); expect(typeof f.runtime.exitCode).toBe("number");
    expect(f.runtime.listenerCount("SIGTERM")).toBe(0); expect(f.runtime.listenerCount("SIGINT")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("terminates once, then kills an unresponsive child after four seconds", () => {
    const f = fixture(); f.stop(); f.stop(); vi.advanceTimersByTime(3999);
    expect(f.children[0].kill.mock.calls).toEqual([["SIGTERM"]]);
    vi.advanceTimersByTime(1); expect(f.children[0].kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    f.children[0].emit("close", null); expect(f.runtime.exitCode).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("bounds repeated synchronous spawn failures", () => {
    const runtime = Object.assign(new EventEmitter(), { exitCode: undefined as number | undefined });
    const spawnWorker = vi.fn(() => { throw new Error("spawn unavailable"); });
    supervise({ maxRestarts: 1, runtime: runtime as unknown as NodeJS.Process, spawnWorker });
    vi.advanceTimersByTime(60_000);
    expect(spawnWorker).toHaveBeenCalledTimes(2); expect(runtime.exitCode).toBe(1); expect(vi.getTimerCount()).toBe(0);
  });
  it("debounces watch edits and waits for child close before relaunching", () => {
    const runtime = Object.assign(new EventEmitter(), { exitCode: undefined as number | undefined });
    const children: (EventEmitter & { kill: ReturnType<typeof vi.fn> })[] = [];
    const spawnWorker = vi.fn(() => { const child = Object.assign(new EventEmitter(), { kill: vi.fn() }); children.push(child); return child; });
    const callbacks: ((event: string, filename: string) => void)[] = [];
    const watchers: (EventEmitter & { close: ReturnType<typeof vi.fn> })[] = [];
    const watchDirectory = vi.fn((_folder, _options, callback) => {
      callbacks.push(callback); const watcher = Object.assign(new EventEmitter(), { close: vi.fn() }); watchers.push(watcher); return watcher;
    });
    const control = supervise({ watch: true, runtime: runtime as unknown as NodeJS.Process,
      spawnWorker: spawnWorker as unknown as () => ChildProcess, watchDirectory: watchDirectory as unknown as typeof fs.watch });
    callbacks[0]("change", "index.ts"); callbacks[0]("change", "index.ts");
    vi.advanceTimersByTime(200); expect(children[0].kill).toHaveBeenCalledOnce(); expect(children).toHaveLength(1);
    children[0].emit("close", 0); vi.advanceTimersByTime(50); expect(children).toHaveLength(2);
    callbacks[1]("change", "checks.ts"); control.stop(); children[1].emit("close", 0); vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(2); expect(watchers.every((watcher) => watcher.close.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("browser executable detection", () => {
  it("rejects directories and non-executable files; accepts an executable file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leadfind-browser-detect-"));
    try {
      vi.stubEnv("LEADFIND_BROWSER_PATH", dir); expect(detectBrowser().available).toBe(false);
      const file = path.join(dir, "chrome"); fs.writeFileSync(file, "browser fixture"); fs.chmodSync(file, 0o600);
      vi.stubEnv("LEADFIND_BROWSER_PATH", file);
      if (process.platform !== "win32") expect(detectBrowser().available).toBe(false);
      fs.chmodSync(file, 0o700); expect(detectBrowser()).toMatchObject({ available: true, path: file });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
