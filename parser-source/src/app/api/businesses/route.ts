import { handle, parseFilters } from "@/lib/api";
import { listBusinessesPage, listExcludedPage, stats } from "@/lib/queries";

export const dynamic = "force-dynamic";

export const GET = (req: Request) =>
  handle(() => {
    const sp = new URL(req.url).searchParams;
    const f = parseFilters(sp);
    const tab = sp.get("tab");
    const options = { cursor: sp.get("cursor"), limit: sp.has("limit") ? Number(sp.get("limit")) : undefined };
    const summary = sp.get("pageOnly") === "1" ? null : stats(f);
    if (tab === "excluded") {
      const page = listExcludedPage(f, options);
      return { items: [], excluded: page.items, nextCursor: page.nextCursor, stats: summary };
    }
    const page = listBusinessesPage(f, tab === "confirmed" ? "confirmed" : tab === "manual" ? "manual" : "selected", options);
    return { items: page.items, excluded: [], nextCursor: page.nextCursor, stats: summary };
  });
