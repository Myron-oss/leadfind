"use client";

import { AlertTriangle, CheckCircle2, CircleDashed, Info, MinusCircle, XCircle } from "lucide-react";
import type { CheckStatus, EffectiveOutcome, WebsiteVerdict } from "@/lib/types";
import { OUTCOME_LABEL, VERDICT_LABEL } from "@/lib/types";

export function OutcomeBadge({ outcome, manualOverride }: { outcome: EffectiveOutcome; manualOverride?: boolean }) {
  return (
    <span className={`badge badge-${outcome === "confirmed" ? "selected" : outcome}`}>
      {OUTCOME_LABEL[outcome]}
      {manualOverride ? <span className="opacity-70 font-normal">· вручную</span> : null}
    </span>
  );
}

export function VerdictText({ verdict }: { verdict: WebsiteVerdict | null }) {
  if (!verdict) return <span className="text-subtle">—</span>;
  const color = verdict === "found" ? "var(--color-muted)" : verdict === "not_found" ? "var(--color-accent)" : "var(--color-text)";
  return (
    <span className="inline-flex items-center gap-1.5" style={{ color }}>
      <span className="dot" style={{ background: color, opacity: verdict === "insufficient" ? 0.5 : 1 }} />
      {VERDICT_LABEL[verdict]}
    </span>
  );
}

export function Switch({ checked, onChange, label, id }: { checked: boolean; onChange: (v: boolean) => void; label: string; id?: string }) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={label}
      className="switch"
      onClick={() => onChange(!checked)}
    />
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: React.ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex p-[3px] rounded-[5px] bg-bg border border-line-strong">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={`h-8 px-3 rounded-[3px] text-[12.5px] font-semibold transition-[background-color,color] duration-150 disabled:opacity-40 disabled:cursor-not-allowed ${
              on ? "bg-accent text-accent-ink" : "text-muted hover:text-text"
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function StatCard({ value, label, hint, size = "lg" }: { value: React.ReactNode; label: string; hint?: string; size?: "lg" | "md" }) {
  return (
    <div className="stat">
      <div className={`stat-value ${size === "lg" ? "text-[clamp(30px,4vw,44px)]" : "text-[26px]"}`}>{value}</div>
      <div className="stat-label mt-3">{label}</div>
      {hint ? <div className="text-[11.5px] text-subtle mt-1">{hint}</div> : null}
    </div>
  );
}

export function CheckIcon({ status }: { status: CheckStatus }) {
  const p = { size: 15, "aria-hidden": true, className: "shrink-0 mt-[2px]" } as const;
  switch (status) {
    case "passed":
      return <CheckCircle2 {...p} color="var(--color-accent)" />;
    case "failed":
      return <XCircle {...p} color="var(--color-muted)" />;
    case "warning":
      return <AlertTriangle {...p} color="var(--color-accent)" />;
    case "error":
      return <AlertTriangle {...p} color="var(--color-danger)" />;
    case "skipped":
      return <MinusCircle {...p} color="var(--color-subtle)" />;
    default:
      return <Info {...p} color="var(--color-subtle)" />;
  }
}

export function ErrorBox({ message, action, onRetry }: { message: string; action?: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="panel border-[color-mix(in_oklab,var(--color-danger)_45%,transparent)] p-4 flex gap-3 items-start fade-in">
      <AlertTriangle size={18} color="var(--color-danger)" className="shrink-0 mt-0.5" aria-hidden />
      <div className="flex-1 min-w-0">
        <div className="font-semibold">{message}</div>
        {action ? <div className="text-muted text-[13px] mt-1">{action}</div> : null}
      </div>
      {onRetry ? (
        <button className="btn btn-ghost btn-sm" onClick={onRetry}>
          Повторить
        </button>
      ) : null}
    </div>
  );
}

export function Empty({ title, children, icon }: { title: string; children?: React.ReactNode; icon?: React.ReactNode }) {
  return (
    <div className="panel border-dashed p-8 md:p-10 text-center flex flex-col items-center gap-3 fade-in">
      <div className="text-accent">{icon ?? <CircleDashed size={26} aria-hidden />}</div>
      <div className="font-[family-name:var(--font-display)] font-bold text-[15px] uppercase tracking-[-0.01em]">{title}</div>
      {children ? <div className="text-muted max-w-[520px] text-[13.5px] leading-relaxed">{children}</div> : null}
    </div>
  );
}

export function SectionTitle({ children, aside, id }: { children: React.ReactNode; aside?: React.ReactNode; id?: string }) {
  return (
    <div className="flex items-end justify-between gap-3 mb-3" id={id}>
      <h2 className="h2">{children}</h2>
      {aside}
    </div>
  );
}
