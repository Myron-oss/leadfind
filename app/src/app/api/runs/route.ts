import { handle, body } from "@/lib/api";
import { createRun, listRuns } from "@/lib/queries";

export const dynamic = "force-dynamic";

export const GET = () => handle(() => ({ runs: listRuns("real") }));

export const POST = (req: Request) =>
  handle(async () => createRun(await body(req), req.headers.get("idempotency-key")));
