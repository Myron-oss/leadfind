import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { dbPath, getDb } from "./db";

/** Согласованная копия, включающая зафиксированные данные WAL. Исходник не меняется. */
export function backupDatabase(source = dbPath(), destination?: string): string {
  const target = destination ?? path.join(path.dirname(source), "backups", `leadfind-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  if (fs.existsSync(target)) throw new Error("Файл резервной копии уже существует");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const input = new DatabaseSync(source, { readOnly: true });
  try {
    input.exec("PRAGMA busy_timeout = 5000");
    input.prepare("VACUUM INTO ?").run(target);
    const copy = new DatabaseSync(target, { readOnly: true });
    try {
      const integrity = copy.prepare("PRAGMA integrity_check").all();
      if (integrity.length !== 1 || integrity[0].integrity_check !== "ok" || copy.prepare("PRAGMA foreign_key_check").all().length) {
        throw new Error("Резервная копия не прошла проверку целостности");
      }
    } finally {
      copy.close();
    }
    return target;
  } finally {
    input.close();
  }
}

/** Вызывается в простое. При занятом читателе сразу уступаем, ничего не удаляя. */
export function maintainDatabase(db = getDb()) {
  const previous = db.prepare("PRAGMA busy_timeout").get()?.timeout as number;
  try {
    db.exec("PRAGMA busy_timeout = 0");
    return db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number };
  } finally {
    db.exec(`PRAGMA busy_timeout = ${Number.isInteger(previous) ? previous : 5000}`);
  }
}

/** Восстановление в НОВЫЙ файл: открытая рабочая БД никогда не подменяется. */
export function restoreDatabase(source: string, destination: string): string {
  const check = new DatabaseSync(source, { readOnly: true });
  try {
    for (const name of ["settings", "runs", "businesses", "run_items", "excluded_businesses"]) {
      if (!check.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)) throw new Error("Это не резервная копия LEADFIND");
    }
  } finally { check.close(); }
  return backupDatabase(source, destination);
}

/** Только собственные автоматические снимки; ручные резервные копии не удаляются. */
export function automaticBackup({ source = dbPath(), intervalMs = 6 * 60 * 60 * 1000, keep = 14, at = Date.now() } = {}): string | null {
  const directory = path.join(path.dirname(source), "backups", "automatic");
  fs.mkdirSync(directory, { recursive: true });
  const snapshots = fs.readdirSync(directory).filter((name) => /^auto-\d{4}-[\dTZ.-]+\.db$/.test(name))
    .map((name) => ({ file: path.join(directory, name), at: fs.statSync(path.join(directory, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  const elapsed = snapshots[0] ? at - snapshots[0].at : Infinity;
  if (intervalMs > 0 && elapsed < intervalMs) return null;
  const destination = path.join(directory, `auto-${new Date(at).toISOString().replace(/[:.]/g, "-")}.db`);
  const result = backupDatabase(source, destination);
  // Удаление старых снимков выполняется только после проверки нового.
  for (const snapshot of snapshots.slice(Math.max(0, keep - 1))) fs.unlinkSync(snapshot.file);
  return result;
}
