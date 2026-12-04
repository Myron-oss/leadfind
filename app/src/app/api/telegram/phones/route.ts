import { handle } from "@/lib/api";
import { phoneStatuses } from "@/lib/telegram-phone";

export const dynamic = "force-dynamic";

/** Состояния проверки телефонов для видимых строк списка клиентов: ?ids=1,2,3 (до 100). */
export const GET = (req: Request) => handle(() => phoneStatuses(new URL(req.url).searchParams.get("ids")));
