"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Compass, House, MessageCircle, Settings, Sparkles, Users, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

// Постоянный вертикальный док слева. Адаптация пользовательского dock-референса:
// без чужого фона, брендинга и чтения computed style в render. Активный пункт
// выступает вправо, чуть крупнее и с серебристой подсветкой. Настоящая навигация.

export interface DockItem {
  href: string;
  label: string;
  icon: LucideIcon | "ai";
  match: (pathname: string) => boolean;
}

export const DOCK_ITEMS: DockItem[] = [
  { href: "/", label: "Главная", icon: House, match: (p) => p === "/" },
  { href: "/parser", label: "Парсер", icon: Compass, match: (p) => p.startsWith("/parser") || p.startsWith("/analytics") },
  { href: "/clients", label: "Клиенты", icon: Users, match: (p) => p.startsWith("/clients") },
  { href: "/ai-manager", label: "AI-менеджер", icon: "ai", match: (p) => p.startsWith("/ai-manager") },
];
export const DOCK_SETTINGS: DockItem = { href: "/settings", label: "Настройки", icon: Settings, match: (p) => p.startsWith("/settings") };

/** Иконка AI: пузырь чата с искрой, как в макете. */
function AiIcon({ className }: { className?: string }) {
  return (
    <span className={cn("relative inline-grid place-items-center", className)}>
      <MessageCircle className="dock-svg" strokeWidth={1.9} aria-hidden />
      <Sparkles className="absolute left-1/2 top-1/2 size-[46%] -translate-x-1/2 -translate-y-1/2" strokeWidth={2} aria-hidden />
    </span>
  );
}

function DockLink({ item, active }: { item: DockItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <li className="dock-li">
      <Link
        href={item.href}
        aria-current={active ? "page" : undefined}
        aria-label={item.label}
        className="dock-item group"
        data-active={active ? "true" : undefined}
      >
        {Icon === "ai" ? <AiIcon className="dock-icon" /> : <Icon className="dock-icon dock-svg" strokeWidth={1.9} aria-hidden />}
        <span className="dock-tip" aria-hidden="true">
          {item.label}
        </span>
      </Link>
    </li>
  );
}

export function Dock() {
  const pathname = usePathname() ?? "/";
  return (
    <nav aria-label="Основная навигация" className="dock">
      <ul className="dock-list">
        {DOCK_ITEMS.map((item) => (
          <DockLink key={item.href} item={item} active={item.match(pathname)} />
        ))}
        <li aria-hidden="true" className="dock-sep" />
        <DockLink item={DOCK_SETTINGS} active={DOCK_SETTINGS.match(pathname)} />
      </ul>
    </nav>
  );
}
