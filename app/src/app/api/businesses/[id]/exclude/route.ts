import { handle, idParam } from "@/lib/api";
import { excludeManually } from "@/lib/queries";

// Исключить вручную: история бизнеса удаляется, остается отметка.
export const POST = (_req: Request, { params }: { params: Promise<{ id: string }> }) =>
  handle(async () => excludeManually(idParam((await params).id)));
