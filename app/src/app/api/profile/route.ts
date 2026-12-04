import { handle, body } from "@/lib/api";
import { getProfile, saveProfile } from "@/lib/overview";

export const dynamic = "force-dynamic";

export const GET = () => handle(() => getProfile());
export const PUT = (req: Request) => handle(async () => saveProfile(await body(req)));
