import { all, now, one, run, tx } from "./db";
import { HttpError } from "./errors";
import { excludeBusiness } from "./repo";
import type { Mode } from "./types";

/** Чистый интерфейс с постоянной защитой от отбора всех ранее найденных точек. */
export function resetVisibleResults(mode: Mode = "real") {
  return tx(() => {
    // Нельзя допустить запись проверяемой карточки одновременно со сбросом.
    if (one("SELECT 1 FROM runs WHERE status IN ('queued','running','stopping','waiting_user') LIMIT 1")) {
      throw new HttpError(409, "Перед сбросом дождитесь завершения активного поиска или остановите его");
    }
    const at = now();
    const businesses = all<{ id: number }>("SELECT id FROM businesses WHERE mode=?", mode);
    for (const business of businesses) {
      excludeBusiness(business.id, { reasons: [{ kind: "exclude", code: "visual_reset", text: "Найден до визуального сброса — повторно не отбирать" }] });
    }
    // Архивные запреты проверяются парсером независимо от настроек повторов.
    const marks = Number(run(`UPDATE excluded_businesses SET archived_at=?, dismissed_at=COALESCE(dismissed_at,?)
      WHERE mode=? AND archived_at IS NULL`, at, at, mode).changes);
    // История сохранена, но старые URL запусков и ключи повторной отправки
    // больше не должны возвращать прежний запуск в пустой интерфейс.
    const runs = Number(run("UPDATE runs SET archived_at=?,idempotency_key=NULL WHERE mode=? AND archived_at IS NULL", at, mode).changes);
    run("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", `visual_reset_${mode}`, at);
    return { at, compactedBusinesses: businesses.length, archivedMarks: marks, archivedRuns: runs,
      protectedBusinesses: one<{ n: number }>("SELECT COUNT(*) AS n FROM excluded_businesses WHERE mode=?", mode)!.n };
  });
}
