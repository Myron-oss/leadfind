"use client";

import { useId, useRef } from "react";
import type { DashboardView } from "@/lib/client";
import { useElementSize } from "@/components/ui/handoff-beam-utils/canvas";

// Компактный график «Новые лиды за 7 дней». Только реальные значения по дням;
// при нуле за неделю — честное пустое состояние без искусственной кривой.

function dayLabel(date: string, withYear = false) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: withYear ? "numeric" : undefined, timeZone: "UTC" }).replace(".", "").replace(/\s?г\.?$/u, "");
}

/** Монотонная кубическая кривая (Fritsch–Carlson): не выходит за реальные значения. */
function monotonePath(pts: { x: number; y: number }[]) {
  if (pts.length < 2) return "";
  const n = pts.length;
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1].x - pts[i].x);
    m.push((pts[i + 1].y - pts[i].y) / dx[i]);
  }
  const t: number[] = [m[0]];
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2);
  t.push(m[n - 2]);
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const a = t[i] / m[i];
    const b = t[i + 1] / m[i];
    const h = a * a + b * b;
    if (h > 9) {
      const k = 3 / Math.sqrt(h);
      t[i] = k * a * m[i];
      t[i + 1] = k * b * m[i];
    }
  }
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let i = 0; i < n - 1; i++) {
    const c1x = pts[i].x + dx[i] / 3;
    const c1y = pts[i].y + (t[i] * dx[i]) / 3;
    const c2x = pts[i + 1].x - dx[i] / 3;
    const c2y = pts[i + 1].y - (t[i + 1] * dx[i]) / 3;
    d += ` C${c1x},${c1y} ${c2x},${c2y} ${pts[i + 1].x},${pts[i + 1].y}`;
  }
  return d;
}

export function LeadChart({ data }: { data: DashboardView | null }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const { width } = useElementSize(boxRef);
  const gradientId = useId();
  const days = data?.leads.days ?? [];
  const total = data?.leads.total ?? 0;
  const range = days.length ? `${dayLabel(days[0].date)} — ${dayLabel(days[days.length - 1].date, true)}` : "";

  const H = 150;
  const padX = 14;
  const top = 26;
  const bottom = H - 26;
  const w = Math.max(240, width);
  const max = Math.max(1, ...days.map((d) => d.count));
  const pts = days.map((d, i) => ({
    x: padX + (i * (w - padX * 2)) / Math.max(1, days.length - 1),
    y: bottom - (d.count / max) * (bottom - top),
  }));
  const line = monotonePath(pts);
  const last = pts[pts.length - 1];
  const labelIdx = w < 420 ? [0, 3, 6] : [0, 2, 4, 6];

  return (
    <div className="min-w-0 lg:pr-10">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1">
        <h2 className="h2 text-[21px]">Новые лиды</h2>
        {range ? <span className="pt-1 text-[14px] text-[#a8a8b0]">{range}</span> : null}
      </div>
      <div className="mt-3 flex items-center gap-4">
        <span className="stat-value text-[44px]">{data ? total : "—"}</span>
        <span className="h-8 w-px bg-white/15" aria-hidden="true" />
        <span className="text-[15px] text-[#c4c4ca]">За 7 дней</span>
      </div>
      <div ref={boxRef} className="mt-4 w-full">
        {data && total === 0 ? (
          <div className="flex h-[150px] flex-col justify-end">
            <p className="mb-6 text-[14px] text-muted">За последние 7 дней новых лидов нет. Запустите поиск — динамика появится здесь.</p>
            <div className="h-px bg-white/15" />
            <div className="mt-2 flex justify-between text-[12.5px] text-subtle">
              {labelIdx.map((i) => (days[i] ? <span key={i}>{dayLabel(days[i].date)}</span> : null))}
            </div>
          </div>
        ) : data ? (
          <svg width="100%" height={H} viewBox={`0 0 ${w} ${H}`} role="img" aria-label={`Новые лиды по дням: ${days.map((d) => `${dayLabel(d.date)} — ${d.count}`).join(", ")}`}>
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.2" />
                <stop offset="100%" stopColor="#ffffff" stopOpacity="0.02" />
              </linearGradient>
            </defs>
            <line x1={padX} x2={w - padX} y1={bottom} y2={bottom} stroke="rgb(255 255 255 / 0.18)" />
            {labelIdx.map((i) =>
              pts[i] ? <line key={`t${i}`} x1={pts[i].x} x2={pts[i].x} y1={bottom} y2={bottom + 5} stroke="rgb(255 255 255 / 0.28)" /> : null,
            )}
            {line ? <path d={`${line} L${last.x},${bottom} L${pts[0].x},${bottom} Z`} fill={`url(#${gradientId})`} /> : null}
            {line ? <path d={line} fill="none" stroke="#f4f4f5" strokeWidth={2} strokeLinecap="round" /> : null}
            {last ? (
              <>
                <circle cx={last.x} cy={last.y} r={4} fill="#ffffff" />
                <text x={last.x} y={last.y - 12} textAnchor="end" fill="#e4e4e7" fontSize="13">
                  {days[days.length - 1].count}
                </text>
              </>
            ) : null}
            {labelIdx.map((i) =>
              pts[i] ? (
                <text key={`l${i}`} x={pts[i].x} y={H - 4} textAnchor={i === 0 ? "start" : i === days.length - 1 ? "end" : "middle"} fill="#a8a8b0" fontSize="12.5">
                  {dayLabel(days[i].date)}
                </text>
              ) : null,
            )}
          </svg>
        ) : (
          <div className="h-[150px]" />
        )}
      </div>
      {data ? (
        <p className="mt-3 text-[14px] text-[#b4b4bb]">
          Подтверждено вручную {data.stats.confirmed}
          <span aria-hidden="true" className="mx-2 text-subtle">·</span>
          Исключено {data.stats.excluded}
        </p>
      ) : null}
    </div>
  );
}
