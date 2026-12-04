import { handle, body, idParam } from "@/lib/api";
import { clientBinding, clientBindingHistory, removeClientBinding } from "@/lib/telegram-phone";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** История привязки клиента к аккаунту Telegram. */
export const GET = (_req: Request, { params }: Ctx) => handle(async () => clientBindingHistory(idParam((await params).id)));
/** {op: "confirm", bindingId} — подтвердить найденный аккаунт; {op: "correct", peerId} — указать правильный диалог. */
export const POST = (req: Request, { params }: Ctx) => handle(async () => clientBinding(idParam((await params).id), await body(req)));
/** Удалить привязку (сам диалог в Telegram не меняется). */
export const DELETE = (_req: Request, { params }: Ctx) => handle(async () => removeClientBinding(idParam((await params).id)));
