"use client";

import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, type SystemStatus } from "@/lib/client";
import { Dock } from "@/components/ui/dock";
import { FloatingPaths } from "@/components/ui/floating-paths";
import { DotPatternBackground } from "@/components/ui/dot-pattern";
import { TopologyField } from "@/components/ui/topology-field";

// Общая оболочка: постоянный док, фон маршрута и опрос состояния worker/Chrome.
// Фон и док живут вне анимируемой обёртки страницы и не перемонтируются от опроса.

interface StatusCtx {
  status: SystemStatus | null;
  error: string | null;
  refresh: () => void;
}

const Ctx = createContext<StatusCtx>({ status: null, error: null, refresh: () => {} });
export const useStatus = () => useContext(Ctx);

function useSystemStatus(): StatusCtx {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<SystemStatus>("/api/status");
      setStatus(s);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const loop = async () => {
      await load();
      if (!alive) return;
      const visible = document.visibilityState === "visible";
      timer.current = setTimeout(loop, visible ? 2500 : 10000);
    };
    loop();
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  return { status, error, refresh: load };
}

type BackgroundKind = "paths" | "dots" | "topology" | "plain";

function backgroundFor(pathname: string): BackgroundKind {
  if (pathname === "/") return "paths";
  if (pathname.startsWith("/ai-manager")) return "topology";
  if (pathname.startsWith("/parser") || pathname.startsWith("/clients") || pathname.startsWith("/analytics")) return "dots";
  return "plain";
}

function RouteBackground({ kind }: { kind: BackgroundKind }) {
  if (kind === "paths") return <FloatingPaths />;
  if (kind === "dots") return <DotPatternBackground />;
  if (kind === "topology") return <TopologyField />;
  return <div className="pointer-events-none fixed inset-0 -z-10 bg-bg" aria-hidden="true" />;
}

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  const value = useSystemStatus();
  return (
    <Ctx.Provider value={value}>
      <div className="app-root relative isolate min-h-dvh">
        <a href="#main" className="skip-link">
          Перейти к содержимому
        </a>
        <RouteBackground kind={backgroundFor(pathname)} />
        <Dock />
        <main id="main" tabIndex={-1} className="app-main outline-none min-h-dvh pb-[max(32px,env(safe-area-inset-bottom))] pt-[max(28px,env(safe-area-inset-top))]">
          <div key={pathname} className="page-enter">
            {children}
          </div>
        </main>
      </div>
    </Ctx.Provider>
  );
}
