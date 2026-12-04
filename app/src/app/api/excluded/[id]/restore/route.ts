import { handle, idParam } from "@/lib/api";
import { restoreFromExcluded } from "@/lib/queries";

// Вернуть в поиск: отметка удаляется, бизнес снова может попасть в выдачу как новый.
export const POST = (_req: Request, { params }: { params: Promise<{ id: string }> }) =>
  handle(async () => restoreFromExcluded(idParam((await params).id)));
