import { handle, idParam } from "@/lib/api";
import { getRun } from "@/lib/queries";

export const dynamic = "force-dynamic";

export const GET = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  handle(async () => {
    const after = Number(new URL(req.url).searchParams.get("after") ?? 0) || 0;
    return getRun(idParam((await params).id), after, { potentialOnly: new URL(req.url).searchParams.get("potentialOnly") === "1" });
  });
