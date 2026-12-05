// Окружение (.env.local) — до любых модулей, читающих LEADFIND_* переменные.
import "./env";
import crypto from "node:crypto";
import { getDb, run } from "../src/lib/db";
import { claimNextRun, markInterruptedRuns, processRun } from "../src/lib/runner";
import { createLocalAdapters } from "../src/lib/browser/local";
import { getSession, markBrowserIdle } from "../src/lib/browser/session";
import { normalizeSettings } from "../src/lib/settings";
import { compactExcluded, purgeExpiredGoogleContent } from "../src/lib/repo";
import { automaticBackup, maintainDatabase } from "../src/lib/db-maintenance";
import { repairDirectoryDecisions } from "../src/lib/repair-directory-decisions";
import { acquireWorkerLease, heartbeatWorkerLease, releaseWorkerLease } from "../src/lib/worker-lease";
import { startTgMonitor } from "../src/lib/tg-leads/worker";
import { discoverOnce, recoverDiscovery } from "../src/lib/tg-leads/discovery";

// Worker LEADFIND: выполняет задания из очереди в SQLite отдельно от HTTP-запросов.
// Запуск: npm run worker (или вместе с интерфейсом: npm run dev).

const workerId = `w-${crypto.randomBytes(4).toString("hex")}`;
const db = getDb();
let stopping = false;
let ownsLease = false;

function heartbeat() {
  if (!heartbeatWorkerLease(workerId)) {
    stopping = true;
    throw new Error("Worker утратил владение базой; выполнение остановлено");
  }
}

async function main() {
  if (!acquireWorkerLease(workerId)) {
    console.error("[worker] другой worker уже работает с этой базой; второй экземпляр завершён");
    process.exitCode = 73;
    return;
  }
  ownsLease = true;
  const snapshot = automaticBackup();
  if (snapshot) console.log(`[worker] резервная копия: ${snapshot}`);
  const interrupted = markInterruptedRuns();
  if (interrupted) console.log(`[worker] помечено прерванных заданий: ${interrupted}`);
  const purged = purgeExpiredGoogleContent();
  if (purged) console.log(`[worker] удален просроченный контент Google: ${purged}`);
  const reclassified = repairDirectoryDecisions();
  if (reclassified.updated) console.log(`[worker] уточнены ссылки справочников: ${reclassified.updated}, переведено в отбор: ${reclassified.selected}`);
  // Старые исключения сворачиваются по прежним правилам. VACUUM не блокирует запуск worker.
  const compacted = compactExcluded();
  if (compacted) {
    console.log(`[worker] исключенных свернуто в отметки: ${compacted}`);
  }
  db.exec("PRAGMA optimize");
  heartbeat();
  const hb = setInterval(() => {
    try { heartbeat(); }
    catch (e) { console.error(`[worker] ${(e as Error).message}`); markInterruptedRuns("Worker утратил владение базой", workerId); void getSession().close(); }
  }, 2000);
  const purgeTimer = setInterval(() => purgeExpiredGoogleContent(), 3600_000);
  recoverDiscovery();
  const stopTgMonitor = startTgMonitor(() => ownsLease && !stopping);
  console.log(`[worker] ${workerId} запущен, база: ${db ? "ok" : "?"}`);

  let lastMaintenance = 0;
  while (!stopping) {
    const id = claimNextRun(workerId);
    if (id == null) {
      await discoverOnce(() => stopping || !ownsLease || !!db.prepare("SELECT 1 FROM runs WHERE status IN ('queued','running','stopping','waiting_user') LIMIT 1").get());
      if (Date.now() - lastMaintenance >= 60_000) {
        lastMaintenance = Date.now();
        try {
          maintainDatabase(db);
          automaticBackup();
        } catch (e) {
          console.warn("[worker] обслуживание WAL отложено:", (e as Error).message);
        }
      }
      await new Promise((r) => setTimeout(r, 800));
      continue;
    }
    const row = db.prepare("SELECT mode, settings_snapshot FROM runs WHERE id = ?").get(id) as { mode: string; settings_snapshot: string };
    console.log(`[worker] запуск #${id}`);
    const adapters = createLocalAdapters(getSession(), normalizeSettings(JSON.parse(row.settings_snapshot)));
    // Короткая строка итога в лог (без cookies и личных данных): помогает понять решение,
    // даже если история исключенного бизнеса удалена.
    await processRun(id, adapters, (e) => {
      const main = e.reasons.find((r) => r.kind === "exclude") ?? e.reasons.find((r) => r.kind === "manual") ?? e.reasons.find((r) => r.code === "scope");
      console.log(`[worker] #${id} ${e.name} → ${e.outcome}${main ? `: ${main.text}` : ""}`);
    });
    markBrowserIdle();
    console.log(`[worker] запуск #${id} завершен`);
  }
  clearInterval(hb);
  clearInterval(purgeTimer);
  stopTgMonitor();
  releaseWorkerLease(workerId);
  ownsLease = false;
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    // Задание не остается «работающим»: сразу получает понятный статус.
    try {
      const n = ownsLease ? markInterruptedRuns("Выполнение прервано остановкой приложения", workerId) : 0;
      if (n) console.log(`[worker] прервано заданий: ${n}`);
      run("UPDATE worker_state SET browser_open = 0, browser_note = NULL WHERE id = 1 AND worker_id = ?", workerId);
    } catch {
      /* база может быть закрыта */
    }
    const t = setTimeout(() => process.exit(0), 3000);
    getSession()
      .close()
      .finally(() => {
        clearTimeout(t);
        if (ownsLease) releaseWorkerLease(workerId);
        process.exit(0);
      });
  });
}

main().catch((e) => {
  console.error("[worker] фатальная ошибка", e);
  if (ownsLease) {
    try { markInterruptedRuns("Worker завершился из-за ошибки", workerId); releaseWorkerLease(workerId); } catch { /* аварийный выход */ }
  }
  process.exit(1);
});
