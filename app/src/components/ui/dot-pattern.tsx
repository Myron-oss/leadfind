"use client";

import { useId, type SVGProps } from "react";
import { cn } from "@/lib/utils";

// Dot Pattern (Парсер, Клиенты). Статичный SVG по исходному компоненту:
// точки 24×24, мягкая радиальная маска. Каждый экземпляр получает свой useId.

interface DotPatternProps extends SVGProps<SVGSVGElement> {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  cx?: number;
  cy?: number;
  cr?: number;
}

export function DotPattern({ width = 24, height = 24, x = 0, y = 0, cx = 1, cy = 1, cr = 1, className, ...props }: DotPatternProps) {
  const id = useId();
  return (
    <svg
      {...props}
      aria-hidden="true"
      focusable="false"
      className={cn("pointer-events-none absolute inset-0 h-full w-full fill-neutral-400/25", className)}
    >
      <defs>
        <pattern id={id} width={width} height={height} patternUnits="userSpaceOnUse" patternContentUnits="userSpaceOnUse" x={x} y={y}>
          <circle cx={cx} cy={cy} r={cr} />
        </pattern>
      </defs>
      <rect width="100%" height="100%" strokeWidth={0} fill={`url(#${id})`} />
    </svg>
  );
}

/** Фон страницы: точки на #0B0B0D с мягкой маской к краям. */
export function DotPatternBackground() {
  return (
    <div className="pointer-events-none fixed inset-0 -z-10 bg-bg" aria-hidden="true">
      <DotPattern className="[mask-image:radial-gradient(ellipse_75%_70%_at_50%_45%,#000_35%,transparent_100%)]" />
    </div>
  );
}
