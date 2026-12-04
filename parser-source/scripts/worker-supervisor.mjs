import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WORKER_ALREADY_RUNNING = 73;
export function restartDelay(attempt) { return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1)); }

/** Перезапускает аварийно завершившийся worker, но не создаёт второго владельца БД. */
export function supervise({ watch = false, entry = "worker/index.ts", maxRestarts = 5,
  spawnWorker = () => spawn(process.execPath, ["--import", "tsx", entry], { stdio: "inherit", env: process.env }),
  runtime = process, watchDirectory = fs.watch,
} = {}) {
  let child = null;
  let timer = null;
  let killTimer = null;
  let debounce = null;
  let stopping = false;
  let shutdownCode = 0;
  let changing = false;
  let attempts = 0;
  let startedAt = 0;
  const watchers = [];
  const cleanup = () => {
    clearTimeout(timer); clearTimeout(debounce); clearTimeout(killTimer);
    timer = debounce = killTimer = null;
    for (const watcher of watchers.splice(0)) watcher.close();
    runtime.removeListener("SIGTERM", onSignal); runtime.removeListener("SIGINT", onSignal);
  };
  const finish = (code) => { stopping = true; cleanup(); runtime.exitCode = code; };
  const launch = () => {
    timer = null;
    if (stopping) return;
    changing = false;
    startedAt = Date.now();
    let current;
    const closed = (code) => {
      // close приходит после error (в том числе ошибки spawn) и после закрытия stdio.
      // На exit не перезапускаем: старый процесс ещё может удерживать его потоки.
      if (current && child !== current) return;
      child = null;
      clearTimeout(killTimer); killTimer = null;
      if (stopping) { finish(shutdownCode); return; }
      if (code === WORKER_ALREADY_RUNNING) { finish(WORKER_ALREADY_RUNNING); return; }
      if (changing) { timer = setTimeout(launch, 50); return; }
      if (Date.now() - startedAt > 60_000) attempts = 0;
      attempts++;
      if (attempts > maxRestarts) {
        console.error("[worker supervisor] Worker repeatedly failed; inspect the error above.");
        finish(code || 1); return;
      }
      const delay = restartDelay(attempts);
      console.warn(`[worker supervisor] Restart ${attempts}/${maxRestarts} in ${delay} ms`);
      timer = setTimeout(launch, delay);
    };
    try {
      current = spawnWorker(); child = current;
      current.on("error", (error) => console.error("[worker supervisor]", error.message));
      current.once("close", closed);
    } catch (error) {
      console.error("[worker supervisor]", error.message);
      closed(1);
    }
  };
  const endChild = () => {
    if (!child || killTimer) return;
    const current = child;
    current.kill("SIGTERM");
    killTimer = setTimeout(() => { if (child === current) current.kill("SIGKILL"); }, 4000);
    killTimer.unref?.();
  };
  const stop = (exitCode = 0) => {
    if (stopping) return;
    shutdownCode = exitCode;
    stopping = true; cleanup();
    if (child) endChild(); else finish(shutdownCode);
  };
  const onSignal = () => stop(0);
  runtime.once("SIGTERM", onSignal); runtime.once("SIGINT", onSignal);
  if (watch) {
    try {
      for (const folder of ["worker", "src/lib"]) {
        const watcher = watchDirectory(folder, { recursive: true }, (_event, filename) => {
          if (!filename?.toString().endsWith(".ts") || stopping) return;
          clearTimeout(debounce);
          debounce = setTimeout(() => {
            changing = true;
            clearTimeout(timer); timer = null;
            if (child) endChild(); else launch();
          }, 200);
        });
        watcher.on("error", (error) => { console.error("[worker supervisor] Watch failed:", error.message); stop(1); });
        watchers.push(watcher);
      }
    } catch (error) {
      console.error("[worker supervisor] Watch failed:", error.message);
      finish(1);
    }
  }
  launch();
  return { stop };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) supervise({ watch: process.argv.includes("--watch") });
