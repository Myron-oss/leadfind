import { handle } from "@/lib/api";
import { telegramOverview } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

export const GET = () => handle(() => telegramOverview());
