"use client";

import { AlertTriangle, CircleDashed, Globe, MapPin, Send } from "lucide-react";
import type { EffectiveOutcome, WebsiteVerdict } from "@/lib/types";
import { OUTCOME_LABEL, VERDICT_LABEL } from "@/lib/types";
import { cn } from "@/lib/utils";

export function OutcomeBadge({ outcome, manualOverride }: { outcome: EffectiveOutcome; manualOverride?: boolean }) {
  return (
    <span className={`badge badge-${outcome === "confirmed" ? "selected" : outcome}`}>
      {OUTCOME_LABEL[outcome]}
      {manualOverride ? <span className="font-normal opacity-70">· вручную</span> : null}
    </span>
  );
}

export function VerdictText({ verdict }: { verdict: WebsiteVerdict | null }) {
  if (!verdict) return <span className="text-subtle">—</span>;
  return (
    <span className={cn("inline-flex items-center gap-1.5", verdict === "found" ? "text-muted" : "text-text")}>
      <span className="dot" style={{ background: verdict === "not_found" ? "#f4f4f5" : verdict === "found" ? "#6b6b72" : "transparent", border: verdict === "insufficient" ? "1px solid #a8a8b0" : undefined }} />
      {VERDICT_LABEL[verdict]}
    </span>
  );
}

export function Switch({ checked, onChange, label, id, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; id?: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" id={id} aria-checked={checked} aria-label={label} className="switch disabled:opacity-50" disabled={disabled} onClick={() => onChange(!checked)} />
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
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-full border border-white/12 bg-white/[0.03] p-1">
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
            className={cn(
              "h-9 min-w-11 rounded-full px-3.5 text-[13.5px] font-medium transition-[background-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-40",
              on ? "bg-white/90 text-[#0b0b0d]" : "text-muted hover:text-text",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function StatCard({ value, label, hint }: { value: React.ReactNode; label: string; hint?: string }) {
  return (
    <div className="stat">
      <div className="stat-value text-[clamp(28px,3.4vw,38px)]">{value}</div>
      <div className="stat-label mt-2">{label}</div>
      {hint ? <div className="mt-1 text-[12px] text-subtle">{hint}</div> : null}
    </div>
  );
}

export function ErrorBox({ message, action, onRetry, className }: { message: string; action?: string; onRetry?: () => void; className?: string }) {
  return (
    <div role="alert" className={cn("fade-in flex items-start gap-3 rounded-[20px] border border-[rgb(240_163_154/0.32)] bg-[rgb(240_163_154/0.05)] p-4", className)}>
      <AlertTriangle size={18} className="mt-0.5 shrink-0 text-danger" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="font-semibold">{message}</div>
        {action ? <div className="mt-1 text-[13.5px] text-muted">{action}</div> : null}
      </div>
      {onRetry ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry}>
          Повторить
        </button>
      ) : null}
    </div>
  );
}

export function Empty({ title, children, icon, action }: { title: string; children?: React.ReactNode; icon?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="fade-in flex flex-col items-center gap-3 rounded-[24px] border border-dashed border-white/12 bg-[rgb(17_17_19/0.7)] p-8 text-center md:p-12">
      <div className="text-muted">{icon ?? <CircleDashed size={26} aria-hidden />}</div>
      <div className="h2">{title}</div>
      {children ? <div className="max-w-[520px] text-[14px] leading-relaxed text-muted">{children}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

/** Монограмма вместо аватарки: реальной аватарки бизнеса в данных нет. */
export function Monogram({ name, size = 56, className }: { name: string | null | undefined; size?: number; className?: string }) {
  const letter = (name ?? "").trim().match(/[\p{L}\p{N}]/u)?.[0]?.toLocaleUpperCase("ru") ?? "•";
  return (
    <span
      aria-hidden="true"
      className={cn("inline-grid shrink-0 place-items-center rounded-[16px] border border-white/12 bg-[linear-gradient(180deg,#36363b,#1c1c20)] font-semibold text-[#f4f4f5] shadow-[inset_0_1px_0_rgb(255_255_255/0.1)]", className)}
      style={{ width: size, height: size, fontSize: size * 0.42 }}
    >
      {letter}
    </span>
  );
}

// ── Значки соцсетей (lucide 1.x не содержит брендовых иконок) ──

function InstagramGlyph(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.3" cy="6.7" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}
function FacebookGlyph(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" {...props}>
      <path d="M13.5 21v-7.5h2.6l.4-3h-3V8.6c0-.9.3-1.5 1.5-1.5h1.6V4.4c-.3 0-1.2-.1-2.3-.1-2.3 0-3.8 1.4-3.8 3.9v2.3H7.9v3h2.6V21h3z" />
    </svg>
  );
}
function TikTokGlyph(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M14 3v11.5a3.5 3.5 0 1 1-3.5-3.5" />
      <path d="M14 3c.4 2.6 2.1 4.3 5 4.6" />
    </svg>
  );
}
function YouTubeGlyph(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinejoin="round" {...props}>
      <rect x="2.5" y="5.5" width="19" height="13" rx="4" />
      <path d="m10 9.2 5 2.8-5 2.8z" fill="currentColor" />
    </svg>
  );
}

export function SocialIcon({ network, size = 20 }: { network: string; size?: number }) {
  const p = { width: size, height: size, "aria-hidden": true } as const;
  switch (network) {
    case "Instagram":
      return <InstagramGlyph {...p} />;
    case "Facebook":
      return <FacebookGlyph {...p} />;
    case "Telegram":
      return <Send size={size} strokeWidth={1.9} aria-hidden className="-translate-x-px translate-y-px" />;
    case "TikTok":
      return <TikTokGlyph {...p} />;
    case "YouTube":
      return <YouTubeGlyph {...p} />;
    case "Google Maps":
      return <MapPin size={size} strokeWidth={1.9} aria-hidden />;
    default:
      return <Globe size={size} strokeWidth={1.9} aria-hidden />;
  }
}

export function SectionTitle({ children, aside, id }: { children: React.ReactNode; aside?: React.ReactNode; id?: string }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-3" id={id}>
      <h2 className="h2">{children}</h2>
      {aside}
    </div>
  );
}
