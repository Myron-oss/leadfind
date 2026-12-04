"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ArrowRight, BarChart3, Radar, Settings2, Loader2 } from "lucide-react";
import { api, type SystemStatus } from "@/lib/client";

interface StatusCtx {
  status: SystemStatus | null;
  error: string | null;
  refresh: () => void;
}

const Ctx = createContext<StatusCtx>({ status: null, error: null, refresh: () => {} });
export const useStatus = () => useContext(Ctx);

const TABS = [
  { href: "/", label: "Парсер", icon: Radar },
  { href: "/analytics", label: "Аналитика", icon: BarChart3 },
  { href: "/settings", label: "Настройки", icon: Settings2 },
];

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
      // Пока идет поиск — чаще; в простое — реже и только на видимой вкладке.
      const active = document.visibilityState === "visible";
      timer.current = setTimeout(loop, active ? 2500 : 10000);
    };
    loop();
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  return { status, error, refresh: load };
}

function Logo() {
  return (
    <Link href="/" className="flex items-center gap-2.5 shrink-0" aria-label="LEADFIND — на главную">
      <span className="grid place-items-center w-8 h-8 bg-accent text-accent-ink rounded-[3px] font-[family-name:var(--font-display)] font-black text-[10px] leading-[0.85] tracking-[0.04em] text-center">
        LE
        <br />
        AD
      </span>
      <span className="font-[family-name:var(--font-display)] font-extrabold text-[15px] tracking-[-0.02em]">
        LEAD<span className="text-accent">FIND</span>
      </span>
    </Link>
  );
}

export function ConnectionPill({ compact = false }: { compact?: boolean }) {
  const { status, error } = useStatus();
  let color = "var(--color-subtle)";
  let text = "Проверка…";
  let title = "";
  if (error) {
    color = "var(--color-danger)";
    text = "Нет связи с сервером";
    title = error;
  } else if (status && !status.worker.online) {
    color = "var(--color-danger)";
    text = "Worker не запущен";
    title = "Задания не выполняются. Запустите npm run dev (или npm run worker)";
  } else if (status?.activeRun?.status === "waiting_user") {
    color = "var(--color-danger)";
    text = "Требуется действие в браузере";
  } else if (status?.realReady) {
    color = "var(--color-ok)";
    text = status.browser.open ? "Браузер открыт" : "Готов к поиску";
    title = status.browser.label;
  } else if (status) {
    color = "var(--color-accent)";
    text = "Chrome не найден";
    title = status.browser.label;
  }
  return (
    <Link
      href="/settings#connections"
      title={title || text}
      className="flex items-center gap-2 h-8 px-2.5 rounded-[4px] border border-line text-[12px] text-muted link transition-colors min-w-0"
    >
      <span className="dot" style={{ background: color }} />
      <span className={compact ? "truncate max-w-[130px]" : "truncate"}>{text}</span>
    </Link>
  );
}

function PrimaryAction() {
  const { status } = useStatus();
  const active = status?.activeRun;
  if (active) {
    return (
      <Link href={`/?run=${active.id}`} className="btn btn-primary">
        <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />
        {active.status === "waiting_user" ? `Нужно действие #${active.id}` : `Идет поиск #${active.id}`}
      </Link>
    );
  }
  return (
    <Link href="/#search" className="btn btn-primary">
      Новый поиск <ArrowRight size={14} aria-hidden />
    </Link>
  );
}

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const value = useSystemStatus();
  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));

  return (
    <Ctx.Provider value={value}>
      <div className="app-root min-h-dvh flex flex-col">
        {/* Верхняя навигация */}
        <header className="sticky top-0 z-40 bg-bg/95 backdrop-blur-[2px] border-b border-line" style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}>
          <div className="mx-auto max-w-[1360px] h-14 px-4 md:px-6 flex items-center gap-4">
            <Logo />
            <nav className="hidden md:flex items-center gap-1 ml-6 h-full" aria-label="Разделы">
              {TABS.map((t) => (
                <Link
                  key={t.href}
                  href={t.href}
                  aria-current={isActive(t.href) ? "page" : undefined}
                  className="relative h-full flex items-center px-3.5 font-[family-name:var(--font-display)] text-[11px] font-bold tracking-[0.1em] uppercase text-muted aria-[current=page]:text-text link transition-colors"
                >
                  {t.label}
                  <span
                    className="absolute left-3.5 right-3.5 bottom-0 h-[2px] bg-accent origin-left transition-transform duration-200 ease-[var(--ease-out)]"
                    style={{ transform: isActive(t.href) ? "scaleX(1)" : "scaleX(0)" }}
                  />
                </Link>
              ))}
            </nav>
            <div className="ml-auto flex items-center gap-2.5 min-w-0">
              <div className="hidden sm:block min-w-0">
                <ConnectionPill />
              </div>
              <div className="hidden md:block">
                <PrimaryAction />
              </div>
              <div className="sm:hidden min-w-0">
                <ConnectionPill compact />
              </div>
            </div>
          </div>
        </header>

        <main className="flex-1 w-full mx-auto max-w-[1360px] px-4 md:px-6 pt-6 md:pt-10 pb-28 md:pb-16">
          <div key={pathname} className="page-enter">
            {children}
          </div>
        </main>

        {/* Мобильная навигация снизу */}
        <nav
          className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-surface border-t border-line safe-bottom"
          aria-label="Разделы"
        >
          <div className="grid grid-cols-3 h-16">
            {TABS.map((t) => {
              const Icon = t.icon;
              const on = isActive(t.href);
              return (
                <Link
                  key={t.href}
                  href={t.href}
                  aria-current={on ? "page" : undefined}
                  className="relative flex flex-col items-center justify-center gap-1 text-[10.5px] font-semibold tracking-[0.02em] text-subtle aria-[current=page]:text-accent transition-colors active:scale-[0.96] duration-150"
                >
                  <span
                    className="absolute top-0 inset-x-6 h-[2px] bg-accent transition-opacity duration-200"
                    style={{ opacity: on ? 1 : 0 }}
                  />
                  <Icon size={19} strokeWidth={on ? 2.4 : 2} aria-hidden />
                  {t.label}
                </Link>
              );
            })}
          </div>
        </nav>
      </div>
    </Ctx.Provider>
  );
}
