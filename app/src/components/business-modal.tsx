"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, Ban, Check, ChevronDown, Copy, Globe, History, QrCode, Sparkles, Star, X } from "lucide-react";
import { api, ApiError, fmtDate, fmtNum, type BusinessDetail, type BusinessItem } from "@/lib/client";
import { selectSummaryProfile } from "@/lib/social-summary";
import { allSocialLinks, socialProfileUrl } from "@/lib/social-links";
import { pickMenu } from "@/lib/card-fields";
import { LEAD_STATUS_LABEL, LINK_KIND_LABEL, VERDICT_LABEL, type LeadStatus, type SocialProfile } from "@/lib/types";
import { Dialog } from "@/components/ui/dialog";
import { PearlButton } from "@/components/ui/pearl-button";
import { ErrorBox, Monogram, OutcomeBadge, SocialIcon } from "./ui";
import { cn } from "@/lib/utils";

// Карточка бизнеса: одно широкое тёмное полупрозрачное окно поверх списка.
// Данные — BusinessDetail.latestItem (последняя значимая проверка, не skipped).
// Заметки, статус, подтверждение/исключение и история сохранены из прежней карточки.

const EXT = { target: "_blank", rel: "noopener noreferrer nofollow" } as const;

function short(text: string, max: number) {
  // По кодовым точкам: эмодзи и суррогатные пары не разрезаются пополам.
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length > max ? chars.slice(0, max - 1).join("").trimEnd() + "…" : chars.join("");
}

function host(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function plural(n: number, one: string, few: string, many: string) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

export function verdictTag(verdict: string | null | undefined) {
  if (verdict === "not_found") return "Сайт не найден";
  if (verdict === "found") return "Сайт найден";
  if (verdict === "insufficient") return "Нужна ручная проверка";
  return "Сайт не проверен";
}

export function BusinessModal({ id, onClose, onChanged }: { id: number | null; onClose: () => void; onChanged?: () => void }) {
  const dirtyRef = useRef(false);
  const requestClose = useCallback(() => {
    if (dirtyRef.current && !window.confirm("Есть несохранённая заметка. Закрыть карточку без сохранения?")) return;
    dirtyRef.current = false;
    onClose();
  }, [onClose]);
  const onDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);
  const titleId = useId();

  useEffect(() => {
    if (id == null) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [id]);

  return (
    <Dialog open={id != null} onRequestClose={requestClose} labelledBy={titleId}>
      {id != null ? <ModalBody key={id} id={id} titleId={titleId} onClose={requestClose} onChanged={onChanged} onDirtyChange={onDirtyChange} /> : null}
    </Dialog>
  );
}

export interface MutationControl {
  busy: boolean;
  acquire: () => boolean;
  release: () => void;
}

function ModalBody({ id, titleId, onClose, onChanged, onDirtyChange }: { id: number; titleId: string; onClose: () => void; onChanged?: () => void; onDirtyChange: (dirty: boolean) => void }) {
  const [b, setB] = useState<BusinessDetail | null>(null);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const locked = useRef(false);
  const [mutating, setMutating] = useState(false);
  const acquire = useCallback(() => {
    if (locked.current) return false;
    locked.current = true;
    setMutating(true);
    return true;
  }, []);
  const release = useCallback(() => {
    locked.current = false;
    if (mounted.current) setMutating(false);
  }, []);
  const mutations = { busy: mutating, acquire, release };

  const load = useCallback(async () => {
    const current = ++request.current;
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    try {
      const detail = await api<BusinessDetail>(`/api/businesses/${id}`, { signal: next.signal });
      // Ответ по устаревшему запросу или чужому id не перезаписывает открытую карточку.
      if (!mounted.current || current !== request.current || detail.id !== id) return;
      setB(detail);
      setError(null);
    } catch (e) {
      if (!mounted.current || current !== request.current || next.signal.aborted) return;
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  }, [id]);

  useEffect(() => {
    mounted.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка карточки; состояние меняется после ответа API
    load();
    return () => {
      mounted.current = false;
      controller.current?.abort();
      onDirtyChange(false);
    };
  }, [load, onDirtyChange]);

  const saved = (detail: BusinessDetail) => {
    if (!mounted.current || detail.id !== id) return;
    setB(detail);
    onChanged?.();
  };

  const latest = b?.latestItem ?? b?.items.find((i) => i.outcome !== "skipped") ?? b?.items[0] ?? null;
  const decision = b?.decisions[0];
  const effective = decision ? "confirmed" : latest?.outcome === "error" ? "manual" : latest?.outcome;
  const menu = pickMenu(latest?.websiteEvidence?.menus);

  return (
    <div className="relative max-h-none p-5 sm:p-8 md:p-10">
      <button type="button" className="btn btn-ghost btn-icon absolute right-4 top-4 z-10 !border-transparent !bg-transparent sm:right-6 sm:top-6" onClick={onClose} aria-label="Закрыть карточку">
        <X size={22} aria-hidden />
      </button>

      {error ? <ErrorBox message={error.message} action={error.action} onRetry={load} className="mr-12" /> : null}
      {!b && !error ? (
        <div className="flex h-40 items-center gap-4" aria-busy="true">
          <span className="size-[72px] animate-pulse rounded-[20px] bg-white/[0.06] motion-reduce:animate-none" />
          <div className="flex flex-col gap-2">
            <span id={titleId} className="text-[15px] text-subtle">
              Загрузка карточки…
            </span>
          </div>
        </div>
      ) : null}

      {b ? (
        <div className="flex flex-col">
          {/* Шапка бизнеса */}
          <header className="flex flex-col gap-5 pr-12 sm:flex-row sm:items-start">
            <Monogram name={b.name} size={76} className="rounded-[22px] text-[32px]" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 id={titleId} className="font-[family-name:var(--font-display)] text-[clamp(24px,3vw,34px)] font-bold leading-[1.1] tracking-[-0.025em] [overflow-wrap:anywhere]">
                  {b.name ?? "Данные Google удалены по сроку хранения"}
                </h2>
                {effective ? <OutcomeBadge outcome={effective} manualOverride={!!decision} /> : null}
              </div>
              <div className="mt-1 text-[15.5px] text-[#c4c4ca] [overflow-wrap:anywhere]">
                {b.category} · {b.city}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <span className="tag">{verdictTag(latest?.websiteVerdict)}</span>
                {menu ? (
                  <span className="tag">
                    <QrCode size={15} aria-hidden /> Есть {menu.kind === "pdf_menu" ? "PDF-меню" : "QR-меню"}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-4 sm:flex-col sm:items-end sm:gap-0 sm:border-l sm:border-white/10 sm:pl-8">
              <div className="flex items-center gap-2 text-[30px] font-bold tracking-[-0.02em]">
                <Star size={24} className="fill-current" aria-hidden />
                <span className="tnum">{b.rating != null ? fmtNum(b.rating, 1) : "—"}</span>
              </div>
              <div className="text-[15px] text-[#c4c4ca]">
                {b.reviewsCount != null ? `${fmtNum(b.reviewsCount)} ${plural(b.reviewsCount, "отзыв", "отзыва", "отзывов")}` : "отзывы неизвестны"}
              </div>
            </div>
          </header>

          <Contacts b={b} />

          <div className="divider my-6" />
          <SummarySection item={latest} />
          <div className="divider my-6" />
          <WebsiteSection b={b} item={latest} menu={menu} />
          <div className="divider my-6" />

          {/* Встроенное действие AI: честный статус, без имитации передачи. */}
          <section className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3.5">
              <Sparkles size={26} className="mt-1 shrink-0" aria-hidden />
              <div>
                <div className="text-[21px] font-bold tracking-[-0.015em]">AI sales manager</div>
                <div className="text-[14.5px] text-[#b4b4bb]">AI-менеджер ещё не подключён — диалог не начат</div>
              </div>
            </div>
            <Link href={`/ai-manager?business=${b.id}`} className="btn btn-primary h-[52px] px-6 text-[16px]">
              Передать AI-менеджеру <ArrowRight size={19} aria-hidden />
            </Link>
          </section>
          {latest ? <SourcesLine item={latest} /> : null}

          <div className="divider my-6" />
          <details className="group/leads" open>
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-[14px] py-1 [&::-webkit-details-marker]:hidden">
              <span className="h2">Работа с лидом</span>
              <ChevronDown size={20} className="text-muted transition-transform duration-200 group-open/leads:rotate-180" aria-hidden />
            </summary>
            <div className="mt-4 flex flex-col gap-6">
              <LeadWork key={b.id} b={b} onSaved={saved} onDirtyChange={onDirtyChange} mutations={mutations} />
              <ManualDecision
                b={b}
                onSaved={saved}
                mutations={mutations}
                onExcluded={() => {
                  onDirtyChange(false);
                  onChanged?.();
                  onClose();
                }}
              />
              <HistoryBlock
                b={b}
                onItems={(items, nextItemsCursor) => {
                  if (!mounted.current) return;
                  setB((prev) => (prev && prev.id === id ? { ...prev, items: [...prev.items, ...items.filter((item) => !prev.items.some((x) => x.id === item.id))], nextItemsCursor } : prev));
                }}
              />
            </div>
          </details>
        </div>
      ) : null}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [result, setResult] = useState<"copied" | "error" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <button
      type="button"
      className="inline-grid size-8 place-items-center rounded-full text-muted transition-colors hover:text-text"
      aria-label={result === "copied" ? "Скопировано" : result === "error" ? "Не удалось скопировать" : "Скопировать телефон"}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setResult("copied");
        } catch {
          setResult("error");
        }
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setResult(null), 1600);
      }}
    >
      {result === "copied" ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
    </button>
  );
}

/** Адрес и телефон — строкой под шапкой, без отдельного блока «Контакты». */
function Contacts({ b }: { b: BusinessDetail }) {
  if (!b.address && !b.phone) return null;
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1 text-[14px] text-muted sm:pl-[96px]">
      {b.address ? <span className="[overflow-wrap:anywhere]">{b.address}</span> : null}
      {b.phone ? (
        <span className="inline-flex items-center gap-1 tnum">
          {b.phone}
          <CopyButton text={b.phone} />
        </span>
      ) : null}
    </div>
  );
}

function SummarySection({ item }: { item: BusinessItem | null }) {
  const profile = item ? selectSummaryProfile(item.social) : undefined;
  const posts = (profile?.recentPosts ?? []).slice(0, 3);
  return (
    <section>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="h2 text-[22px]">Из био и постов</h3>
        {profile ? (
          <a href={profile.url} {...EXT} className="link inline-flex items-center gap-1 text-[15px] text-[#dcdce0]">
            {profile.network} <ArrowUpRight size={16} aria-hidden />
          </a>
        ) : null}
      </div>
      {profile ? (
        <div className="mt-2 flex flex-col gap-2 text-[15px] leading-relaxed">
          <p className="[overflow-wrap:anywhere]">
            <b>Био:</b> {profile.bio?.trim() ? short(profile.bio, 150) : <span className="text-muted">не прочитано</span>}
          </p>
          <div className="text-[14px] text-[#b4b4bb]">{posts.length === 3 ? "Последние 3 поста" : `Доступно постов: ${posts.length} из 3`}</div>
          {posts.length ? (
            <ul className="flex list-disc flex-col gap-1 pl-6 marker:text-subtle">
              {posts.map((p, i) => (
                <li key={`${p.url}-${i}`} className="[overflow-wrap:anywhere]">
                  {p.caption.trim() ? short(p.caption, 65) : <span className="text-muted">без подписи</span>}
                  {p.publishedAt ? <span className="ml-2 text-[13px] text-subtle">{fmtDate(p.publishedAt, false)}</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[14px] text-muted">Тексты последних постов недоступны.</p>
          )}
          {profile.contentNote ? <p className="text-[13px] text-subtle">{profile.contentNote}</p> : null}
        </div>
      ) : (
        <p className="mt-2 text-[15px] text-muted">
          Описание не получено: нет доступного подтверждённого профиля с текстом. Ссылки на найденные соцсети — ниже.
        </p>
      )}
    </section>
  );
}

function profileDetail(p: SocialProfile) {
  if (!p.accessible) return `Профиль не открылся${p.note ? `: ${short(p.note, 80)}` : ""}. Это не доказывает отсутствие сайта`;
  if (p.ownership !== "confirmed") return "Принадлежность бизнесу не подтверждена — ссылки не использованы";
  if (p.links.length) return `Ссылок в профиле: ${p.links.length}`;
  return "Ссылка на сайт не указана";
}

function SourceRow({ icon, title, detail, href }: { icon: React.ReactNode; title: string; detail: string; href?: string | null }) {
  const body = (
    <>
      <span className="icon-tile shrink-0 !rounded-[13px]">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[17px] font-semibold leading-tight">{title}</span>
        <span className="block text-[14px] text-[#b4b4bb] [overflow-wrap:anywhere]">{detail}</span>
      </span>
      {href ? <ArrowUpRight size={20} className="shrink-0 text-[#c8c8ce]" aria-hidden /> : null}
    </>
  );
  return (
    <li>
      {href ? (
        <a href={href} {...EXT} className="flex items-center gap-4 rounded-[16px] px-2 py-3 transition-colors hover:bg-white/[0.03]">
          {body}
        </a>
      ) : (
        <div className="flex items-center gap-4 px-2 py-3">{body}</div>
      )}
    </li>
  );
}

function WebsiteSection({ b, item, menu }: { b: BusinessDetail; item: BusinessItem | null; menu: ReturnType<typeof pickMenu> }) {
  const ev = item?.websiteEvidence;
  const mapsCheck = item?.checks.find((c) => c.key === "maps_link");
  const profiles = item?.social ?? [];
  const opened = new Set(profiles.map((p) => socialProfileUrl(p.url) ?? p.url));
  const others = item ? allSocialLinks(profiles, ev?.socialLinks).filter((s) => !opened.has(s.url)) : [];
  const verdict = item?.websiteVerdict;
  const lead =
    verdict === "not_found"
      ? "Сайт не найден в проверенных источниках."
      : verdict === "found"
        ? "Сайт найден — бизнес не подходит под отбор."
        : verdict === "insufficient"
          ? "Недостаточно данных: проверка не завершена, нужна ручная проверка. Это не значит, что сайта нет."
          : "Проверка сайта не выполнялась.";
  return (
    <section>
      <h3 className="h2 text-[22px]">Проверка сайта</h3>
      <p className="mt-1 text-[15px] text-[#c4c4ca]">{lead}</p>
      <ul className="mt-3 divide-y divide-white/10 sm:px-4">
        <SourceRow
          icon={<SocialIcon network="Google Maps" />}
          title="Google Maps"
          detail={mapsCheck?.detail === "Сайт не указан в карточке" ? "Ссылка на сайт не указана" : mapsCheck?.detail ?? (b.mapsUrl ? "Карточка проверена" : "Ссылка на карточку недоступна")}
          href={b.mapsUrl}
        />
        {profiles.map((p, i) => (
          <SourceRow key={`p-${i}-${p.url}`} icon={<SocialIcon network={p.network} />} title={p.network} detail={profileDetail(p)} href={p.url} />
        ))}
        {ev?.confirmed?.map((site, i) => (
          <SourceRow key={`c-${i}-${site.url}`} icon={<Globe size={20} aria-hidden />} title={host(site.finalUrl ?? site.url)} detail={`${LINK_KIND_LABEL[site.kind]} · ${site.source}`} href={site.finalUrl ?? site.url} />
        ))}
        {ev?.ambiguous?.map((site, i) => (
          <SourceRow key={`a-${i}-${site.url}`} icon={<Globe size={20} aria-hidden />} title={host(site.finalUrl ?? site.url)} detail={`Похожая страница — принадлежность не подтверждена${site.note ? `. ${short(site.note, 90)}` : ""}`} href={site.finalUrl ?? site.url} />
        ))}
      </ul>
      {ev?.gaps?.length ? (
        <ul className="mt-2 flex flex-col gap-1 text-[13.5px] text-[#b4b4bb] sm:px-6">
          {ev.gaps.map((g, i) => (
            <li key={i}>— {g}</li>
          ))}
        </ul>
      ) : null}
      {others.length ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 sm:px-6">
          <span className="text-[13.5px] text-subtle">Ещё найдены:</span>
          {others.map((s) => (
            <a key={s.url} href={s.url} {...EXT} className="icon-tile !size-10" aria-label={`${s.network}: ${host(s.url)}`} title={s.url}>
              <SocialIcon network={s.network} size={18} />
            </a>
          ))}
        </div>
      ) : null}
      {menu ? (
        <div className="mt-4 flex flex-col gap-3 rounded-[20px] border border-white/12 bg-white/[0.025] p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-4">
            <span className="icon-tile shrink-0 !rounded-[13px]">
              <QrCode size={21} aria-hidden />
            </span>
            <div>
              <div className="text-[17px] font-semibold">{menu.kind === "pdf_menu" ? "PDF-меню найдено" : "QR-меню найдено"}</div>
              <div className="text-[13.5px] text-[#b4b4bb]">
                {menu.source} · {host(menu.url)}
              </div>
            </div>
          </div>
          <PearlButton size="sm" href={menu.url} target="_blank" rel="noopener noreferrer nofollow" icon={<ArrowUpRight size={16} />}>
            Открыть меню
          </PearlButton>
        </div>
      ) : null}
    </section>
  );
}

function SourcesLine({ item }: { item: BusinessItem }) {
  const sources = ["Google Maps", ...item.social.filter((p) => p.accessible).map((p) => p.network)];
  const unique = [...new Set(sources)];
  return <p className="mt-3 text-[13.5px] text-subtle">По данным {unique.join(", ")} · проверено {fmtDate(item.checkedAt)}</p>;
}

export function LeadWork({ b, onSaved, onDirtyChange, mutations }: { b: BusinessDetail; onSaved: (b: BusinessDetail) => void; onDirtyChange: (dirty: boolean) => void; mutations: MutationControl }) {
  const [note, setNote] = useState(b.note);
  const noteRef = useRef(note);
  const [saving, setSaving] = useState<"status" | "note" | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (flashTimer.current) clearTimeout(flashTimer.current);
    };
  }, []);
  useEffect(() => {
    onDirtyChange(note !== b.note);
  }, [note, b.note, onDirtyChange]);

  const patch = async (data: { leadStatus?: LeadStatus; note?: string }, what: "status" | "note") => {
    if (!mutations.acquire()) return;
    setSaving(what);
    setError(null);
    try {
      const nb = await api<BusinessDetail>(`/api/businesses/${b.id}`, { method: "PATCH", body: JSON.stringify(data) });
      if (!alive.current || nb.id !== b.id) return;
      if (what === "note") onDirtyChange(noteRef.current !== nb.note);
      onSaved(nb);
      setFlash(what === "status" ? "Статус сохранён" : "Заметка сохранена");
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), 1800);
    } catch (e) {
      if (alive.current) setError((e as ApiError).message);
    } finally {
      if (alive.current) setSaving(null);
      mutations.release();
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div>
        <div className="field-label" id={`status-${b.id}`}>
          Статус лида
        </div>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-labelledby={`status-${b.id}`}>
          {(Object.keys(LEAD_STATUS_LABEL) as LeadStatus[]).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={b.leadStatus === s}
              className="chip"
              disabled={mutations.busy}
              onClick={() => b.leadStatus !== s && patch({ leadStatus: s }, "status")}
            >
              {LEAD_STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        <p className="mt-2 text-[12.5px] text-subtle">«Связались», «Обсуждение», «Сделка» и «Отказ» переносят бизнес во вкладку «Клиенты».</p>
      </div>
      <div>
        <label className="field-label" htmlFor={`note-${b.id}`}>
          Заметка {b.noteUpdatedAt ? <span className="font-normal text-subtle">· изменена {fmtDate(b.noteUpdatedAt)}</span> : null}
        </label>
        <textarea
          id={`note-${b.id}`}
          className="input"
          value={note}
          maxLength={5000}
          placeholder="Например: владелец отвечает в Telegram после 12:00"
          onChange={(e) => {
            noteRef.current = e.target.value;
            setNote(e.target.value);
            onDirtyChange(e.target.value !== b.note);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && note !== b.note && !mutations.busy) {
              e.preventDefault();
              void patch({ note }, "note");
            }
          }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-ghost btn-sm" disabled={note === b.note || mutations.busy} onClick={() => patch({ note }, "note")}>
          {saving === "note" ? "Сохранение…" : "Сохранить заметку"}
        </button>
        <span className="min-h-5 text-[13px] text-[#dcdce0]" aria-live="polite">
          {flash}
        </span>
        {error ? <span className="text-[13px] text-danger">{error}</span> : null}
      </div>
    </div>
  );
}

function ManualDecision({ b, onSaved, onExcluded, mutations }: { b: BusinessDetail; onSaved: (b: BusinessDetail) => void; onExcluded: () => void; mutations: MutationControl }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"confirm" | "exclude" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const confirmed = b.decisions[0]?.decision === "confirm";
  const alive = useRef(true);
  const excludeBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const confirmLead = async () => {
    if (!mutations.acquire()) return;
    setBusy("confirm");
    setError(null);
    try {
      const detail = await api<BusinessDetail>(`/api/businesses/${b.id}/decision`, { method: "POST", body: JSON.stringify({ decision: "confirm" }) });
      if (alive.current && detail.id === b.id) onSaved(detail);
    } catch (e) {
      if (alive.current) setError((e as ApiError).message);
    } finally {
      if (alive.current) setBusy(null);
      mutations.release();
    }
  };

  const exclude = async () => {
    if (!mutations.acquire()) return;
    setBusy("exclude");
    setError(null);
    try {
      await api(`/api/businesses/${b.id}/exclude`, { method: "POST" });
      if (alive.current) onExcluded();
    } catch (e) {
      if (alive.current) setError((e as ApiError).message);
    } finally {
      if (alive.current) setBusy(null);
      mutations.release();
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="field-label !mb-0">Ручное решение</div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-ghost btn-sm" onClick={confirmLead} disabled={mutations.busy || confirmed}>
          <Check size={15} aria-hidden /> {confirmed ? "Подтверждён" : busy === "confirm" ? "Сохранение…" : "Подтвердить кандидата"}
        </button>
        <button ref={excludeBtn} type="button" className="btn btn-danger btn-sm" aria-expanded={confirming} onClick={() => setConfirming((v) => !v)} disabled={mutations.busy}>
          <Ban size={15} aria-hidden /> Исключить
        </button>
      </div>
      <p className="text-[12.5px] text-subtle">Подтверждённый лид больше не возвращается в автоматический отбор.</p>
      {confirming ? (
        <div
          role="alertdialog"
          aria-label="Подтверждение исключения"
          className="fade-in flex flex-col gap-3 rounded-[18px] border border-[rgb(240_163_154/0.4)] bg-[rgb(240_163_154/0.05)] p-4"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setConfirming(false);
              excludeBtn.current?.focus();
            }
          }}
        >
          <p className="text-[14px] leading-snug">
            <b>Исключить «{b.name ?? "бизнес"}»?</b> <span className="text-muted">История, статус и заметка будут удалены. Останется отметка, чтобы бизнес не попадал в следующие поиски.</span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn btn-danger btn-sm" onClick={exclude} disabled={mutations.busy} autoFocus>
              {busy === "exclude" ? "Исключение…" : "Исключить и удалить историю"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirming(false)} disabled={mutations.busy}>
              Отмена
            </button>
          </div>
        </div>
      ) : null}
      {error ? <span className="text-[13px] text-danger">{error}</span> : null}
      {b.decisions.length ? (
        <ul className="flex flex-col gap-1 text-[13px] text-subtle">
          {b.decisions.map((d) => (
            <li key={d.id}>
              <span className="tnum">{fmtDate(d.createdAt)}</span> · подтверждён вручную
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function HistoryBlock({ b, onItems }: { b: BusinessDetail; onItems: (items: BusinessItem[], cursor: number | null) => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      abort.current?.abort();
    };
  }, []);
  const more = async () => {
    if (!b.nextItemsCursor || loading) return;
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const detail = await api<BusinessDetail>(`/api/businesses/${b.id}?beforeItem=${b.nextItemsCursor}&limit=50`, { signal: controller.signal });
      if (alive.current && detail.id === b.id) onItems(detail.items, detail.nextItemsCursor ?? null);
    } catch (e) {
      if (alive.current && !controller.signal.aborted) setError((e as Error).message);
    } finally {
      if (alive.current) setLoading(false);
    }
  };
  const latestId = b.latestItem?.id ?? b.items.find((item) => item.outcome !== "skipped")?.id ?? b.items[0]?.id;
  const older = b.items.filter((item) => item.id !== latestId);
  return (
    <div>
      <div className="field-label">История</div>
      {!older.length && !b.events.length && !b.nextItemsCursor ? (
        <p className="text-[13.5px] text-subtle">Других проверок и изменений пока нет. Впервые найден {fmtDate(b.firstSeenAt)}.</p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-[13.5px] text-muted">
          {older.map((i) => (
            <li key={i.id} className="flex gap-2">
              <History size={14} className="mt-0.5 shrink-0 text-subtle" aria-hidden />
              <span>
                <span className="tnum text-subtle">{fmtDate(i.checkedAt)}</span> · запуск #{i.runId}:{" "}
                {i.outcome === "skipped" ? "пропущен (повтор)" : i.websiteVerdict ? VERDICT_LABEL[i.websiteVerdict] : "без итога по сайту"}
              </span>
            </li>
          ))}
          {b.events.map((e) => (
            <li key={`e${e.id}`} className="flex gap-2">
              <History size={14} className="mt-0.5 shrink-0 text-subtle" aria-hidden />
              <span>
                <span className="tnum text-subtle">{fmtDate(e.createdAt)}</span> ·{" "}
                {e.type === "status" ? `статус: ${LEAD_STATUS_LABEL[e.fromValue as LeadStatus] ?? e.fromValue} → ${LEAD_STATUS_LABEL[e.toValue as LeadStatus] ?? e.toValue}` : "заметка изменена"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {error ? <div className="mt-2 text-[13px] text-danger">{error}</div> : null}
      {b.nextItemsCursor ? (
        <button type="button" className={cn("btn btn-ghost btn-sm mt-3")} disabled={loading} onClick={more}>
          {loading ? "Загрузка…" : "Показать более ранние проверки"}
        </button>
      ) : null}
    </div>
  );
}
