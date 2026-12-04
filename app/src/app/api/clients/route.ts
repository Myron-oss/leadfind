import { handle } from "@/lib/api";
import { listClients } from "@/lib/overview";

export const dynamic = "force-dynamic";

export const GET = (req: Request) =>
  handle(() => {
    const sp = new URL(req.url).searchParams;
    return listClients({
      q: sp.get("q"),
      status: sp.get("status"),
      cursor: sp.get("cursor"),
      limit: sp.has("limit") ? Number(sp.get("limit")) : undefined,
    });
  });
