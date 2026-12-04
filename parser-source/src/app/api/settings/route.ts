import { handle, body } from "@/lib/api";
import { getSettings, saveSettings } from "@/lib/settings";

export const dynamic = "force-dynamic";
export const GET = () => handle(() => getSettings());
export const PUT = (req: Request) =>
  handle(async () => {
    saveSettings(await body(req));
    return getSettings();
  });
