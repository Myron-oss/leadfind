import { handle } from "@/lib/api";
import { dashboard } from "@/lib/overview";

export const dynamic = "force-dynamic";

export const GET = (req: Request) =>
  handle(() => dashboard({ timeZone: new URL(req.url).searchParams.get("tz") }));
