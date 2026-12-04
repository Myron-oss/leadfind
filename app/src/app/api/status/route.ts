import { handle } from "@/lib/api";
import { systemStatus } from "@/lib/queries";

export const dynamic = "force-dynamic";
export const GET = () => handle(() => systemStatus());
