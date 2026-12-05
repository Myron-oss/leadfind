import { handle,body,idParam } from "@/lib/api";
import { changeLead,deleteLead } from "@/lib/tg-leads/repo";
export const dynamic="force-dynamic";
export const PATCH=(req:Request,{params}:{params:Promise<{id:string}>})=>handle(async()=>{
  changeLead(idParam((await params).id),await body(req));return {ok:true};
});
export const DELETE=(_:Request,{params}:{params:Promise<{id:string}>})=>handle(async()=>{
  deleteLead(idParam((await params).id));return {ok:true};
});
