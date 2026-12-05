import { handle,body } from "@/lib/api";
import { z } from "zod";
import { getTgSettings,saveTgSettings,ensureTgCollectionEnabled } from "@/lib/tg-leads/repo";
const collectionToggle = z.object({ enabled: z.boolean() }).strict();
export const dynamic="force-dynamic";
export const GET=()=>handle(()=>({settings:getTgSettings()}));
export const PUT=(req:Request)=>handle(async()=>({settings:saveTgSettings(await body(req))}));
export const PATCH=(req:Request)=>handle(async()=>{
  // Старый открытый интерфейс может прислать выключение: сбор остаётся включённым.
  collectionToggle.parse(await body(req));
  return {settings:ensureTgCollectionEnabled()};
});
