import { handle, body, idParam } from "@/lib/api";
import { addDecision } from "@/lib/queries";

export const POST = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  handle(async () => addDecision(idParam((await params).id), await body(req)));
