import { handle, idParam } from "@/lib/api";
import { liveDraft } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// Текущий черновик в Telegram: только признак «пусто/наш/пользовательский» и хеш, без текста.
export const GET = (_req: Request, { params }: Ctx) => handle(async () => liveDraft(idParam((await params).id)));
