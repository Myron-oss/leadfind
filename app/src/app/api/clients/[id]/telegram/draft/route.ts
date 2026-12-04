import { handle, body, idParam } from "@/lib/api";
import { applySuggestion } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// Явная замена черновика в Telegram сохранённым предложением AI (после конфликта).
// Текст берётся у моста, а не из браузера. Отправки нет — только поле ввода.
export const POST = (req: Request, { params }: Ctx) => handle(async () => applySuggestion(idParam((await params).id), await body(req)));
