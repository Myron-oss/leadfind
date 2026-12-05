import { z } from "zod";
import { handle } from "@/lib/api";
import { run } from "@/lib/db";
export const dynamic="force-dynamic";
export const DELETE=(_:Request,{params}:{params:Promise<{id:string}>})=>handle(async()=>{
  const id=z.string().regex(/^\d+$/).parse((await params).id);
  run('DELETE FROM tg_excluded_users WHERE user_id=?',id);return {ok:true};
});
