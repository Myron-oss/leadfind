"use client";

import type { ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";

export function FloatingPathsBackground({
  position,
  children,
  className,
}: {
  position: number;
  className?: string;
  children: ReactNode;
}) {
  const reduceMotion = useReducedMotion();
  const paths = Array.from({ length: 36 }, (_, i) => ({
    id: i,
    d: `M-${380 - i * 5 * position} -${189 + i * 6}C-${
      380 - i * 5 * position
    } -${189 + i * 6} -${312 - i * 5 * position} ${216 - i * 6} ${
      152 - i * 5 * position
    } ${343 - i * 6}C${616 - i * 5 * position} ${470 - i * 6} ${
      684 - i * 5 * position
    } ${875 - i * 6} ${684 - i * 5 * position} ${875 - i * 6}`,
    width: 0.5 + i * 0.03,
    // Stable on the server and client, including when the parent re-renders.
    duration: 20 + ((i * 7) % 11),
  }));

  return (
    <div className={cn("relative isolate w-full overflow-hidden", className)}>
      <div className="pointer-events-none absolute inset-0 -z-10" aria-hidden="true">
        <svg
          className="h-full w-full text-current"
          viewBox="0 0 696 316"
          fill="none"
          focusable="false"
        >
          {paths.map((path) => (
            <motion.path
              key={path.id}
              d={path.d}
              stroke="currentColor"
              strokeWidth={path.width}
              strokeOpacity={Math.min(1, 0.1 + path.id * 0.03)}
              initial={{ pathLength: 0.3, opacity: 0.6 }}
              animate={reduceMotion ? { pathLength: 1, opacity: 0.4, pathOffset: 0 } : {
                pathLength: 1,
                opacity: [0.3, 0.6, 0.3],
                pathOffset: [0, 1, 0],
              }}
              transition={reduceMotion ? { duration: 0 } : {
                duration: path.duration,
                repeat: Number.POSITIVE_INFINITY,
                ease: "linear",
              }}
            />
          ))}
        </svg>
      </div>
      {children}
    </div>
  );
}
