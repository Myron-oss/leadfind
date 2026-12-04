"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { useVisibleLoop } from "./handoff-beam-utils/loop";

// Floating Paths (Главная). 36 оригинальных кубических кривых position = -1.
// Движение повторяет исходный Motion-пример: pathLength 0.3 → 1, opacity [0.3, 0.6, 0.3],
// pathOffset [0, 1, 0], linear, бесконечно, 20–30 с. Длительность стабильна по индексу.
// Значения пишутся прямо в атрибуты SVG из одного цикла: без React-рендера на кадр,
// с паузой на скрытой вкладке и вне экрана. Внешний polling не перезапускает анимацию.

const COUNT = 36;
const POSITION = -1;

interface PathSpec {
  id: number;
  d: string;
  width: number;
  strokeOpacity: number;
  duration: number;
}

function buildPaths(position: number): PathSpec[] {
  return Array.from({ length: COUNT }, (_, i) => ({
    id: i,
    d: `M-${380 - i * 5 * position} -${189 + i * 6}C-${380 - i * 5 * position} -${189 + i * 6} -${312 - i * 5 * position} ${216 - i * 6} ${
      152 - i * 5 * position
    } ${343 - i * 6}C${616 - i * 5 * position} ${470 - i * 6} ${684 - i * 5 * position} ${875 - i * 6} ${684 - i * 5 * position} ${875 - i * 6}`,
    width: 0.5 + i * 0.03,
    strokeOpacity: Math.min(1, 0.1 + i * 0.03),
    duration: 20 + ((i * 7) % 11),
  }));
}

/** Кадр исходной анимации в момент t (секунды) для пути длительностью d. */
export function floatingPathPose(t: number, d: number) {
  const u = (((t % d) + d) % d) / d;
  const tri = u < 0.5 ? u * 2 : 2 - u * 2; // 0 → 1 → 0
  return { pathLength: 0.3 + 0.7 * u, pathOffset: tri, opacity: 0.3 + 0.3 * tri };
}

const subscribeNoop = () => () => {};

export function FloatingPaths({ className }: { className?: string }) {
  const paths = useMemo(() => buildPaths(POSITION), []);
  const rootRef = useRef<SVGSVGElement>(null);
  const pathRefs = useRef<(SVGPathElement | null)[]>([]);
  const clock = useRef(0);
  const reducedPref = useReducedMotion();
  // SSR и первый клиентский рендер одинаковы: reduced motion учитывается только после гидрации.
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const reduce = mounted && reducedPref === true;

  const apply = (t: number) => {
    for (const p of paths) {
      const el = pathRefs.current[p.id];
      if (!el) continue;
      const pose = floatingPathPose(t, p.duration);
      el.setAttribute("stroke-dasharray", `${pose.pathLength} 1`);
      el.setAttribute("stroke-dashoffset", String(-pose.pathOffset));
      el.setAttribute("opacity", String(pose.opacity));
    }
  };

  useVisibleLoop(rootRef, (dt) => {
    clock.current += dt;
    apply(clock.current);
  }, { enabled: !reduce });

  // Статичный вариант при reduced motion — один кадр без цикла.
  useEffect(() => {
    if (!reduce) return;
    for (const el of pathRefs.current) {
      if (!el) continue;
      el.setAttribute("stroke-dasharray", "1 1");
      el.setAttribute("stroke-dashoffset", "0");
      el.setAttribute("opacity", "0.4");
    }
  }, [reduce]);

  return (
    <div className={cn("pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-bg", className)} aria-hidden="true">
      <svg
        ref={rootRef}
        className="floating-paths absolute text-[#8e8e94]"
        viewBox="0 0 696 316"
        fill="none"
        focusable="false"
        preserveAspectRatio="xMidYMid meet"
      >
        {paths.map((p) => (
          <path
            key={p.id}
            ref={(el) => {
              pathRefs.current[p.id] = el;
            }}
            d={p.d}
            stroke="currentColor"
            strokeWidth={p.width}
            strokeOpacity={p.strokeOpacity}
            pathLength={1}
            strokeDasharray="0.3 1"
            strokeDashoffset={0}
            opacity={0.6}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
    </div>
  );
}
