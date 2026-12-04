import { handle, idParam } from "@/lib/api";
import { dismissFromExcluded } from "@/lib/queries";

// Удалить из списка, сохранив отметку, которая блокирует повторный отбор.
export const POST = (_req: Request, { params }: { params: Promise<{ id: string }> }) =>
  handle(async () => dismissFromExcluded(idParam((await params).id)));
