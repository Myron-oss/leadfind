import { handle, body, idParam } from "@/lib/api";
import { getBusiness, patchLead } from "@/lib/queries";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };
export const GET = (req: Request, { params }: Ctx) => handle(async () => {
  const sp = new URL(req.url).searchParams;
  return getBusiness(idParam((await params).id), {
    limit: sp.has("limit") ? Number(sp.get("limit")) : undefined,
    beforeItem: sp.has("beforeItem") ? Number(sp.get("beforeItem")) : undefined,
  });
});
export const PATCH = (req: Request, { params }: Ctx) =>
  handle(async () => patchLead(idParam((await params).id), await body(req)));
