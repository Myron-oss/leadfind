import { handle, body } from "@/lib/api";
import { telegramLogin } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

// Вход в Telegram-аккаунт с сайта: {step: "start", phone} → {step: "code", code} →
// (если включена 2FA) {step: "password", password}; {step: "cancel"} — отменить.
// Только с этого компьютера и только со страницы приложения (src/proxy.ts).
// Номер, код и пароль уходят лишь на локальный мост и не логируются.
export const POST = (req: Request) => handle(async () => telegramLogin(await body(req)));
