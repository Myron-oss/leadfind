import { handle, body, idParam } from "@/lib/api";
import { bindClientDialog, clientTelegram, patchClientDialog, unbindClientDialog } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Переписка клиента из привязанного диалога Telegram, состояние и черновик моста. */
export const GET = (_req: Request, { params }: Ctx) => handle(async () => clientTelegram(idParam((await params).id)));
/** Привязать выбранный пользователем диалог (AI по умолчанию выключен). */
export const POST = (req: Request, { params }: Ctx) => handle(async () => bindClientDialog(idParam((await params).id), await body(req)));
/** Включить/выключить AI-черновики (включение — только с подтверждённым согласием). */
export const PATCH = (req: Request, { params }: Ctx) => handle(async () => patchClientDialog(idParam((await params).id), await body(req)));
/** Отвязать диалог: мост перестаёт его слушать и удаляет сохранённую историю. */
export const DELETE = (_req: Request, { params }: Ctx) => handle(async () => unbindClientDialog(idParam((await params).id)));
