import { handle, body, idParam } from "@/lib/api";
import { clientPhoneLookup, patchClientPhone } from "@/lib/telegram-phone";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Состояние проверки телефона клиента в Telegram (кеш моста; Telegram не вызывается). */
export const GET = (_req: Request, { params }: Ctx) => handle(async () => clientPhoneLookup(idParam((await params).id)));
/** Включить/исключить из Telegram-обработки, режим первых черновиков, уточнённый номер. */
export const PATCH = (req: Request, { params }: Ctx) => handle(async () => patchClientPhone(idParam((await params).id), await body(req)));
