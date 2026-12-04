import { handle, idParam } from "@/lib/api";
import { resumeRun, getRun } from "@/lib/queries";

// «Продолжить» после действия пользователя в окне браузера.
export const POST = (_req: Request, { params }: { params: Promise<{ id: string }> }) =>
  handle(async () => {
    const id = idParam((await params).id);
    resumeRun(id);
    return getRun(id, Number.MAX_SAFE_INTEGER);
  });
