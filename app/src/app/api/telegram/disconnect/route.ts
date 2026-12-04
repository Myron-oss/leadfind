import { handle, body } from "@/lib/api";
import { disconnectTelegram } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

// Явное действие пользователя: отключить аккаунт и отозвать сессию моста.
export const POST = (req: Request) => handle(async () => disconnectTelegram(await body(req)));
