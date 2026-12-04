import { Suspense } from "react";
import { ParserPage } from "@/components/parser-page";

export default function Page() {
  return (
    <Suspense>
      <ParserPage />
    </Suspense>
  );
}
