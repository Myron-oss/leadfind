import { handle } from "@/lib/api";
import { getTelegramStatus } from "@/lib/telegram-bridge";

export const dynamic = "force-dynamic";

export const GET = () => handle(() => getTelegramStatus());
