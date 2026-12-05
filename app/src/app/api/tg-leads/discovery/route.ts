import { handle } from "@/lib/api";
import { requestDiscovery } from "@/lib/tg-leads/discovery";
export const dynamic="force-dynamic";
export const POST=()=>handle(()=>{requestDiscovery();return {queued:true};});
