import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { openDb } from "../src/lib/db";

it("обновляет старую базу без потери отметок и повторно не сбрасывает причины и дату удаления", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "leadfind-migration-"));
  const file = path.join(dir, "test.db");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    // Схема excluded_businesses до появления причин и удаления из списка.
    db.exec(`CREATE TABLE excluded_businesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL, source TEXT NOT NULL, source_id TEXT NOT NULL,
      name TEXT, category TEXT NOT NULL, city TEXT NOT NULL,
      run_id INTEGER, seq INTEGER, excluded_at TEXT NOT NULL, name_expires_at TEXT,
      UNIQUE (mode, source, source_id)
    );
    INSERT INTO excluded_businesses (mode, source, source_id, name, category, city, excluded_at)
    VALUES ('real', 'google_maps_browser', 'legacy:1', 'Старый бизнес', 'кофейни', 'Киев', '2026-01-01');`);
    db.close();
    db = openDb(file);
    expect(db.prepare("SELECT source_id, name, reasons, dismissed_at FROM excluded_businesses WHERE id = 1").get())
      .toMatchObject({ source_id: "legacy:1", name: "Старый бизнес", reasons: "[]", dismissed_at: null });
    const reasons = JSON.stringify([{ kind: "exclude", code: "manual_exclusion", text: "Исключён вручную" }]);
    db.prepare("UPDATE excluded_businesses SET reasons = ?, dismissed_at = ? WHERE id = 1").run(reasons, "2026-11-28");
    db.close();
    db = openDb(file);
    expect(db.prepare("SELECT source_id, reasons, dismissed_at FROM excluded_businesses WHERE id = 1").get())
      .toMatchObject({ source_id: "legacy:1", reasons, dismissed_at: "2026-11-28" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
