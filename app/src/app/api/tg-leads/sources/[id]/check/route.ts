import { handle,idParam } from "@/lib/api";
import { one } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { bridgeRequest } from "@/lib/telegram-bridge";
export const dynamic="force-dynamic";
export const POST=(_:Request,{params}:{params:Promise<{id:string}>})=>handle(async()=>{
  const source=one<{username:string}>("SELECT username FROM tg_sources WHERE id=?",idParam((await params).id));
  if(!source) throw new HttpError(404,"Источник не найден");
  return bridgeRequest('POST',`/v1/monitor/sources/${encodeURIComponent(source.username)}/check`);
});
