import { handle,body,idParam } from "@/lib/api";
import { updateSource } from "@/lib/tg-leads/repo";
export const dynamic="force-dynamic";
export const PATCH=(req:Request,{params}:{params:Promise<{id:string}>})=>handle(async()=>{
  updateSource(idParam((await params).id),await body(req));return {ok:true};
});
