"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Loader2 } from "lucide-react";
import { api, ApiError, fmtNum, type DashboardView, type ProfileView } from "@/lib/client";
import { PearlButton } from "@/components/ui/pearl-button";
import { ShinyButton } from "@/components/ui/shiny-button";
import { LeadChart } from "@/components/lead-chart";
import { ErrorBox } from "./ui";
import { useStatus } from "./shell";
import { connectionLabel, type TgStatus } from "@/lib/telegram-view";

// Главная: приветствие, «Новый поиск», одна полоса трёх показателей и общий блок
// с графиком динамики лидов и последними событиями. Все числа — из /api/dashboard.

function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Kiev";
  } catch {
    return "Europe/Kiev";
  }
}

function relative(iso: string) {
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return "";
  const min = Math.round(diff / 60000);
  if (min < 1) return "только что";
  if (min < 60) return `${min} мин назад`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} ч назад`;
  return new Date(iso).toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
}

export function HomePage() {
  const { status } = useStatus();
  const router = useRouter();
  const [data, setData] = useState<DashboardView | null>(null);
  const [profile, setProfile] = useState<ProfileView | null>(null);
  const [tg, setTg] = useState<TgStatus | null>(null);
  useEffect(() => {
    const c = new AbortController();
    api<TgStatus>("/api/telegram/status", { signal: c.signal }).then(setTg).catch(() => setTg(null));
    return () => c.abort();
  }, []);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const controller = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    try {
      const d = await api<DashboardView>(`/api/dashboard?tz=${encodeURIComponent(timeZone())}`, { signal: next.signal });
      setData(d);
      setError(null);
    } catch (e) {
      if (next.signal.aborted) return;
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка сводки; состояние меняется после ответа API
    load();
    api<ProfileView>("/api/profile").then(setProfile).catch(() => setProfile({ displayName: "" }));
    return () => controller.current?.abort();
  }, [load]);

  // Обновлять сводку, когда меняется ход активного запуска (а не по таймеру на каждый рендер).
  const active = status?.activeRun ?? null;
  const revision = active ? `${active.id}:${active.status}:${active.counters.checked}` : "idle";
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (lastRevision.current === revision) return;
    lastRevision.current = revision;
    void load();
  }, [revision, load]);

  // Старые ссылки /#search вели на форму парсера.
  useEffect(() => {
    if (window.location.hash === "#search") router.replace("/parser?panel=open");
  }, [router]);

  const name = profile?.displayName.trim() ?? "";
  const s = data?.stats;

  // Под приветствием — только Telegram: подключён ли аккаунт, и переход к подключению.
  const tgConnected = tg?.bridge === "online" && tg.connection.state === "connected";
  const tgText = tg ? (tgConnected ? "Telegram подключён" : `Telegram: ${connectionLabel(tg).label.toLocaleLowerCase("ru")}`) : null;

  return (
    <div className="mx-auto flex w-full max-w-[1400px] flex-col pt-[clamp(8px,4vh,56px)]">
      <div className="mb-[clamp(28px,6vh,72px)] flex items-center justify-between gap-4">
        <span className="text-[17px] font-semibold tracking-[-0.01em]">Главная</span>
        <Link href="/settings#profile" className="link text-[13.5px] text-subtle">
          {name ? "Изменить имя" : "Указать имя"}
        </Link>
      </div>

      <section className="pl-[clamp(0px,4vw,72px)]">
        <h1 className="display text-[clamp(34px,5.4vw,72px)]">
          {name ? (
            <>
              <span className="text-[#9a9aa1]">Приветствую, </span>
              <span className="break-words">{name}.</span>
            </>
          ) : (
            <span>Приветствую.</span>
          )}
        </h1>
        {tgText ? (
          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-3">
            <p className="text-[clamp(16px,1.7vw,22px)] text-[#a2a2a9]" role="status">
              {tgText}
            </p>
            {!tgConnected ? (
              <ShinyButton
                href="/settings#integrations"
                label="Подключить Telegram"
                icon={<ArrowUpRight size={17} strokeWidth={2} aria-hidden />}
                className="!min-h-[44px] !px-5 !py-2.5 !text-[15px]"
              />
            ) : null}
          </div>
        ) : null}
        <div className="mt-7 flex flex-wrap items-center gap-3">
          {active ? (
            <PearlButton href={`/parser?run=${active.id}`} icon={<Loader2 size={18} className="animate-spin motion-reduce:animate-none" />}>
              {active.status === "waiting_user" ? `Нужно действие · #${active.id}` : `Идёт поиск · #${active.id}`}
            </PearlButton>
          ) : (
            <PearlButton href="/parser?panel=open" icon={<ArrowUpRight size={20} strokeWidth={2} />}>
              Новый поиск
            </PearlButton>
          )}
          <Link href="/analytics" className="btn btn-ghost">
            Аналитика
          </Link>
        </div>
      </section>

      {error ? <ErrorBox className="mt-8" message={error.message} action={error.action} onRetry={load} /> : null}

      <section aria-label="Показатели" className="surface-soft mt-10 grid grid-cols-1 divide-y divide-white/10 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {(
          [
            [s?.uniqueChecked, "Проверено бизнесов"],
            [s?.selected, "Отобрано без сайта"],
            [s?.manual, "Требуют проверки"],
          ] as [number | undefined, string][]
        ).map(([value, label]) => (
          <div key={label} className="flex flex-col items-center justify-center px-4 py-6 text-center sm:py-7">
            <div className="stat-value text-[clamp(34px,3.6vw,46px)]">{value == null ? "—" : fmtNum(value)}</div>
            <div className="mt-1.5 text-[15px] text-[#d4d4d8]">{label}</div>
          </div>
        ))}
      </section>

      <section className="surface-soft mt-9 grid grid-cols-1 gap-8 p-6 md:p-9 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] lg:gap-0">
        <LeadChart data={data} />
        <div className="lg:border-l lg:border-white/10 lg:pl-10">
          <h2 className="h2 text-[21px]">Последние события</h2>
          {data == null ? (
            <div className="mt-6 text-[14px] text-subtle">{error ? "Не удалось загрузить события" : "Загрузка…"}</div>
          ) : data.events.length === 0 ? (
            <div className="mt-6 text-[14px] leading-relaxed text-muted">
              Событий пока нет. Здесь появятся запуски поиска, подтверждения, статусы и заметки по лидам.
            </div>
          ) : (
            <ul className="mt-4 divide-y divide-white/10">
              {data.events.map((e) => (
                <li key={e.id}>
                  <Link href={e.href} className="group flex items-start gap-4 py-3.5">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[16px] font-semibold" title={e.title}>{e.title}</div>
                      <div className="mt-0.5 truncate text-[14px] text-[#b4b4bb]" title={e.detail}>{e.detail}</div>
                      <div className="mt-0.5 text-[12.5px] text-subtle">{relative(e.at)}</div>
                    </div>
                    <ArrowUpRight size={20} className="mt-1 shrink-0 text-[#c8c8ce] transition-transform duration-200 [transition-timing-function:var(--ease-out)] group-hover:translate-x-0.5 group-hover:-translate-y-0.5" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
