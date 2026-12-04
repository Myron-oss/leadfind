import { handle } from "@/lib/api";
import { searchTelegramDialogs } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

// Кандидаты для привязки: личные чаты с людьми. Сообщения при этом не читаются.
export const GET = (req: Request) => handle(() => searchTelegramDialogs(new URL(req.url).searchParams.get("q")));
