import { handle, idParam } from "@/lib/api";
import { stopRun, getRun } from "@/lib/queries";

export const POST = (_req: Request, { params }: { params: Promise<{ id: string }> }) =>
  handle(async () => {
    const id = idParam((await params).id);
    stopRun(id);
    return getRun(id, Number.MAX_SAFE_INTEGER);
  });
