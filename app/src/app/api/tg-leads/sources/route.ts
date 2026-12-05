import { z } from "zod";
import { handle,body } from "@/lib/api";
import { addSource,listSources } from "@/lib/tg-leads/repo";
import { HttpError } from "@/lib/errors";
export const dynamic="force-dynamic";
export const GET=()=>handle(()=>({sources:listSources()}));
export const POST=(req:Request)=>handle(async()=>{
  const input=z.object({username:z.string().trim().min(1).max(200)}).strict().parse(await body(req));
  const added=addSource(input);
  if(!added) throw new HttpError(409,"Источник уже в базе или достигнут её предел", "Проверьте список источников и предел базы в параметрах");
  return {added,sources:listSources()};
});
