import { Suspense } from "react";
import { AiManagerPage } from "@/components/ai-manager-page";

export const metadata = { title: "AI-менеджер" };

export default function Page() {
  return (
    <Suspense>
      <AiManagerPage />
    </Suspense>
  );
}
