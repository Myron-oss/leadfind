import { handle,body,idParam } from "@/lib/api";
import { leadFeedback } from "@/lib/tg-leads/repo";
export const dynamic="force-dynamic";
export const POST=(req:Request,{params}:{params:Promise<{id:string}>})=>handle(async()=>leadFeedback(idParam((await params).id),await body(req)));
