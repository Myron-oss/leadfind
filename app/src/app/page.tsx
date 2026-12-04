import { redirect } from "next/navigation";
import { HomePage } from "@/components/home-page";

export const metadata = { title: "Главная" };

// Раньше «/» был парсером: старые ссылки /?run=ID ведут в /parser?run=ID.
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const rawRun = Array.isArray(sp.run) ? sp.run[0] : sp.run;
  if (rawRun !== undefined) {
    const id = Number(rawRun);
    redirect(Number.isSafeInteger(id) && id > 0 ? `/parser?run=${id}` : "/parser");
  }
  return <HomePage />;
}
