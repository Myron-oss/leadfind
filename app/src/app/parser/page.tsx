import { Suspense } from "react";
import { ParserPage } from "@/components/parser-page";

export const metadata = { title: "Парсер" };

export default function Page() {
  return (
    <Suspense>
      <ParserPage />
    </Suspense>
  );
}
