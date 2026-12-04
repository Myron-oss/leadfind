import { ScanLine } from "lucide-react";
import { FloatingPathsBackground } from "@/components/ui/floating-paths";
import { PearlButton } from "@/components/ui/pearl-button";

export default function FloatingPathsBackgroundExample() {
  return (
    <FloatingPathsBackground
      className="flex min-h-[480px] items-center rounded-[32px] border border-white/10 bg-[#151618] px-6 py-14 text-[#f4f4f5] md:aspect-16/9 md:px-14"
      position={-1}
    >
      <div className="max-w-[640px]">
        <div className="mb-8 flex items-center gap-2 text-sm text-[#afb2ba]">
          <ScanLine size={16} aria-hidden />
          LEADFIND / AI sales manager
        </div>
        <h1 className="text-[clamp(40px,6vw,80px)] leading-[1.05] font-medium tracking-[-0.045em]">
          Находи клиентов.
          <br />
          <span className="text-[#a5a8b0]">Остальное — AI.</span>
        </h1>
        <p className="mt-7 max-w-[370px] text-base leading-relaxed text-[#afb2ba] md:text-lg">
          Поиск бизнесов без сайта и переговоры в Telegram — в одном приложении.
        </p>
        <PearlButton
          href="/#search"
          className="mt-9"
          label="Найти бизнесы"
        />
        <p className="mt-6 text-xs text-[#afb2ba]">Концепт интерфейса · Telegram и AI-менеджер в планах</p>
      </div>
    </FloatingPathsBackground>
  );
}
