import { all, now, run, tx } from "./db";
import { classifyUrl, hostOf } from "./classify";
import { isNonBusinessLink, socialProfileUrl } from "./social-links";
import type { CheckRecord, Reason, WebsiteEvidence, WebsiteVerdict } from "./types";

interface Evidence {
  confirmed: WebsiteEvidence[];
  ambiguous: WebsiteEvidence[];
  gaps: string[];
  references?: WebsiteEvidence[];
  socialLinks?: string[];
}

/** Исправляем только сохранённые ссылки на достоверно известные справочники, без повторного поиска. */
export function repairDirectoryDecisions(): { updated: number; selected: number } {
  return tx(() => {
    const rows = all<{ id: number; run_id: number; outcome: string; reasons: string; checks: string; website_evidence: string }>(`
      SELECT ri.id, ri.run_id, ri.outcome, ri.reasons, ri.checks, ri.website_evidence FROM run_items ri
      WHERE (ri.outcome = 'manual' OR (ri.outcome = 'selected' AND ri.checks LIKE '%"directory_reclassified"%')) AND ri.id = (
        SELECT x.id FROM run_items x WHERE x.business_id = ri.business_id AND x.outcome <> 'skipped' ORDER BY x.id DESC LIMIT 1
      )`);
    let updated = 0;
    let selected = 0;
    for (const row of rows) {
      let evidence: Evidence | null;
      let originalReasons: Reason[];
      let checks: CheckRecord[];
      try {
        evidence = JSON.parse(row.website_evidence ?? "null");
        originalReasons = JSON.parse(row.reasons);
        checks = JSON.parse(row.checks);
      } catch { continue; }
      if (!Array.isArray(evidence?.ambiguous) || !Array.isArray(originalReasons) || !Array.isArray(checks)) continue;
      const pendingSocial = (evidence.socialLinks ?? []).map(socialProfileUrl).filter((url) => url && !checks.some((c) =>
        c.key === "social" && c.status === "passed" && c.evidenceUrl && socialProfileUrl(c.evidenceUrl) === url));
      const ignored = evidence.ambiguous.filter((e) => classifyUrl(e.finalUrl ?? e.url).kind === "directory" || isNonBusinessLink(e.finalUrl ?? e.url));
      if (!ignored.length && !(row.outcome === "selected" && pendingSocial.length)) continue;
      evidence.ambiguous = evidence.ambiguous.filter((e) => !ignored.includes(e));
      const remainingHosts = new Set(evidence.ambiguous.flatMap((e) => [hostOf(e.url), hostOf(e.finalUrl ?? e.url)]));
      const ignoredHosts = new Set(ignored.flatMap((e) => [hostOf(e.url), hostOf(e.finalUrl ?? e.url)]).filter((h) => h && !remainingHosts.has(h)));
      const reasons = originalReasons.filter((r) =>
        r.code !== "site_ambiguous" || ![...ignoredHosts].some((host) => r.text.startsWith(`Похожая страница ${host}:`)),
      );
      evidence.references = [...(evidence.references ?? []), ...ignored.map((e) => ({ ...e, kind: classifyUrl(e.finalUrl ?? e.url).kind === "directory" ? "directory" as const : "unknown" as const }))];
      for (const e of ignored) checks.push({
        key: "directory_reclassified", label: "Уточнение классификации ссылки", status: "passed",
        detail: `${hostOf(e.finalUrl ?? e.url)} — справочник или служебный сервис, не собственный сайт бизнеса. Прежнее предупреждение о ручной проверке этой ссылки снято`,
        evidenceUrl: e.finalUrl ?? e.url, at: now(),
      });
      // Старый запуск ещё не открывал соцсети из выдачи: снятие ложного предупреждения
      // не должно задним числом объявлять такую проверку полной.
      if (pendingSocial.length) {
        const gap = "В прежнем запуске найдены соцсети, содержимое которых ещё не проверено";
        evidence.gaps = [...new Set([...(evidence.gaps ?? []), gap])];
        if (!reasons.some((r) => r.text === gap)) reasons.push({ kind: "manual", code: "site_check_gap", text: gap });
        for (let i = reasons.length - 1; i >= 0; i--) if (reasons[i].code === "no_site") reasons.splice(i, 1);
      }
      const verdict: WebsiteVerdict = evidence.confirmed?.length ? "found" : evidence.ambiguous.length || evidence.gaps?.length ? "insufficient" : "not_found";
      if (verdict === "not_found" && !reasons.some((r) => r.code === "no_site")) reasons.push({ kind: "select", code: "no_site", text: "Сайт не найден после проверки" });
      const reputationPassed = ["rating", "reviews"].every((key) => checks.some((c) => c.key === key && c.status === "passed"));
      const searchPassed = checks.some((c) => c.key === "web_search" && c.status === "passed")
        && !checks.some((c) => c.key === "web_search" && (c.status === "error" || c.status === "skipped"));
      const promote = verdict === "not_found" && reputationPassed && searchPassed && !reasons.some((r) => r.kind === "manual" || r.kind === "exclude");
      const outcome = promote ? "selected" : "manual";
      run(`UPDATE run_items SET outcome = ?, website_verdict = ?, website_evidence = ?, reasons = ?, checks = ? WHERE id = ?`,
        outcome, verdict, JSON.stringify(evidence), JSON.stringify(reasons), JSON.stringify(checks), row.id);
      if (outcome !== row.outcome) {
        const delta = promote ? 1 : -1;
        run("UPDATE runs SET manual = MAX(0, manual - ?), selected = MAX(0, selected + ?) WHERE id = ?", delta, delta, row.run_id);
        if (promote) selected++;
      }
      updated++;
    }
    return { updated, selected };
  });
}
