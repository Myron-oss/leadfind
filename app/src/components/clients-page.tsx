"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, ChevronRight, Search, Send, Star, Trash2, Users, X } from "lucide-react";
import { api, ApiError, fmtDate, fmtNum, type BusinessDetail, type ClientRow, type ClientStatus, type ClientsView } from "@/lib/client";
import { LEAD_STATUS_LABEL, type LeadStatus } from "@/lib/types";
import { allSocialLinks } from "@/lib/social-links";
import { Dialog } from "@/components/ui/dialog";
import { LeadWork } from "./business-modal";
import { TelegramPanel } from "./telegram-panel";
import { TelegramPhonePanel } from "./telegram-phone-panel";
import { DIALOG_STATE_LABEL, PHONE_STATUS_LABEL, type PhoneListItem, type TelegramOverview } from "@/lib/telegram-view";
import { Empty, ErrorBox, Monogram } from "./ui";
import { cn } from "@/lib/utils";

// Клиенты — бизнесы, с которыми вы начали работу (статус лида выставлен вручную).
// Аватарки бизнеса в данных нет — монограмма. Переписка — из привязанного диалога
// Telegram через локальный мост (только черновики, отправляете вы сами).

type Tab = "all" | ClientStatus;
const TABS: [Tab, string][] = [
  ["all", "Все"],
  ["contacted", "Связались"],
  ["discussion", "Обсуждение"],
  ["deal", "Сделка"],
  ["rejected", "Отказ"],
];

function plural(n: number, one: string, few: string, many: string) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function lastEventText(row: ClientRow) {
  const e = row.lastEvent;
  if (!e) return row.note.trim() ? row.note.trim() : "Событий пока нет";
  if (e.type === "status") return `Статус: ${LEAD_STATUS_LABEL[e.fromValue as LeadStatus] ?? e.fromValue} → ${LEAD_STATUS_LABEL[e.toValue as LeadStatus] ?? e.toValue} · ${fmtDate(e.createdAt, false)}`;
  return `Заметка изменена · ${fmtDate(e.createdAt, false)}${row.note.trim() ? ` — ${row.note.trim()}` : ""}`;
}

export function ClientsPage() {
  const [tab, setTab] = useState<Tab>("all");
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const [rows, setRows] = useState<ClientRow[] | null>(null);
  const [view, setView] = useState<ClientsView | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const deleting = useRef(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [tg, setTg] = useState<Map<number, TgRowState>>(new Map());
  const [phones, setPhones] = useState<Map<number, PhoneListItem>>(new Map());
  const reqId = useRef(0);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  const load = useCallback(
    async (cursor: string | null) => {
      const id = ++reqId.current;
      controller.current?.abort();
      const next = new AbortController();
      controller.current = next;
      const sp = new URLSearchParams({ limit: "50" });
      if (tab !== "all") sp.set("status", tab);
      if (qDebounced) sp.set("q", qDebounced);
      if (cursor) sp.set("cursor", cursor);
      if (cursor) setLoadingMore(true);
      try {
        const r = await api<ClientsView>(`/api/clients?${sp}`, { signal: next.signal });
        if (id !== reqId.current) return;
        setView(r);
        setRows((prev) => (cursor && prev ? [...prev, ...r.items.filter((x) => !prev.some((p) => p.id === x.id))] : r.items));
        setNextCursor(r.nextCursor);
        setError(null);
      } catch (e) {
        if (id !== reqId.current || next.signal.aborted) return;
        setError({ message: (e as ApiError).message, action: (e as ApiError).action });
      } finally {
        if (id === reqId.current) setLoadingMore(false);
      }
    },
    [tab, qDebounced],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- новая выборка при смене фильтра
    setRows(null);
    void load(null);
    return () => controller.current?.abort();
  }, [load, revision]);

  const deleteClient = async (row: ClientRow) => {
    if (deleting.current) return;
    deleting.current = true;
    setDeletingId(row.id);
    setError(null);
    try {
      // Сохраняет идентификаторы и базовую информацию в отметке исключения.
      await api(`/api/businesses/${row.id}/exclude`, { method: "POST" });
      ++reqId.current;
      controller.current?.abort();
      setRows(prev => prev?.filter(client => client.id !== row.id) ?? null);
      setOpenId(current => current === row.id ? null : current);
      // Эффект использует актуальный фильтр, даже если его сменили во время удаления.
      setRevision(value => value + 1);
    } catch (e) {
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    } finally {
      deleting.current = false;
      setDeletingId(null);
    }
  };

  // Состояния привязанных диалогов Telegram. Мост может быть не запущен — тогда просто без меток.
  const idsKey = rows ? rows.slice(0, 100).map((r) => r.id).join(",") : "";
  const loadTg = useCallback(async () => {
    try {
      const r = await api<TelegramOverview>("/api/telegram/overview");
      setTg(new Map(r.dialogs.map((d) => [d.businessId, d])));
    } catch {
      setTg(new Map());
    }
    // Состояние проверки телефонов видимых клиентов (из кеша моста; Telegram при этом не вызывается).
    if (!idsKey) return;
    try {
      const r = await api<{ items: PhoneListItem[] }>(`/api/telegram/phones?ids=${idsKey}`);
      setPhones(new Map(r.items.map((x) => [x.businessId, x])));
    } catch {
      setPhones(new Map());
    }
  }, [idsKey]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- метки Telegram для списка
    void loadTg();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void loadTg();
    }, 15000);
    return () => clearInterval(t);
  }, [loadTg]);

  const total = view?.total ?? 0;
  const nothingAtAll = view != null && total === 0;

  return (
    <div className="mx-auto w-full max-w-[1140px] pt-[clamp(8px,4vh,56px)]">
      <header>
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
          <h1 className="display text-[clamp(36px,4.6vw,60px)]">Клиенты</h1>
          {view ? (
            <span className="text-[17px] text-[#c4c4ca]">
              {fmtNum(total)} {plural(total, "клиент", "клиента", "клиентов")}
            </span>
          ) : null}
        </div>
        <p className="mt-2 max-w-[640px] text-[16.5px] text-[#b4b4bb]">Бизнесы, с которыми вы начали работу. Переписка — из диалогов Telegram, которые вы привязали к клиенту.</p>
      </header>

      <div className="mt-7 flex flex-col gap-3 md:flex-row md:items-center">
        <div className="relative md:w-[440px]">
          <Search size={19} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted" aria-hidden />
          <input type="search" name="q" autoComplete="off" className="input !h-[50px] !rounded-full !pl-12" placeholder="Найти клиента…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск клиента по названию" enterKeyHint="search" />
        </div>
        <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 md:pb-0" role="tablist" aria-label="Статус клиента">
          {TABS.map(([k, l]) => {
            const n = k === "all" ? view?.total : view?.counts[k];
            return (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className={cn("chip shrink-0 !min-h-[44px] !px-5 !text-[15px]", tab !== k && "!border-transparent !bg-transparent")} onClick={() => setTab(k)}>
                {l}
                {n != null ? <span className="tnum text-[13px] opacity-60">{n}</span> : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-6">
        {error ? <ErrorBox message={error.message} action={error.action} onRetry={() => load(null)} /> : null}
        {rows == null && !error ? (
          <div className="card-matte p-8 text-center text-[14px] text-subtle" aria-busy="true">
            Загрузка…
          </div>
        ) : nothingAtAll ? (
          <Empty
            title="Клиентов пока нет"
            icon={<Users size={26} aria-hidden />}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Link href="/parser" className="btn btn-primary">
                  Открыть парсер
                </Link>
                <Link href="/analytics" className="btn btn-ghost">
                  База лидов
                </Link>
              </div>
            }
          >
            Клиент появляется здесь, когда в карточке лида вы ставите статус «Связались», «Обсуждение», «Сделка» или «Отказ». Ручное подтверждение лида само по себе клиентом его не делает.
          </Empty>
        ) : rows && rows.length === 0 ? (
          <div className="card-matte p-8 text-center text-[14.5px] text-muted">По выбранному фильтру клиентов нет.</div>
        ) : rows ? (
          <ul className="card-matte overflow-hidden !rounded-[30px] p-2 sm:p-4" aria-label="Список клиентов">
            {rows.map((row, i) => (
              <ClientRowItem key={row.id} row={row} tg={tg.get(row.id) ?? null} phone={phones.get(row.id) ?? null} index={i} onOpen={setOpenId} onDelete={deleteClient} deleting={deletingId === row.id} deleteBusy={deletingId != null} last={i === rows.length - 1} />
            ))}
          </ul>
        ) : null}
        {rows?.length ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 px-2 text-[14px] text-muted">
            <span>
              Показано {rows.length} из {tab === "all" ? total : view?.counts[tab] ?? rows.length}
            </span>
            {nextCursor ? (
              <button type="button" className="btn btn-ghost btn-sm" disabled={loadingMore} onClick={() => load(nextCursor)}>
                {loadingMore ? "Загрузка…" : "Показать ещё"} <ChevronRight size={15} aria-hidden />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <ClientModal id={openId} onClose={() => { setOpenId(null); void loadTg(); }} onChanged={() => load(null)} />
    </div>
  );
}

type TgRowState = TelegramOverview["dialogs"][number];

function ClientRowItem({ row, tg, phone, index, onOpen, onDelete, deleting, deleteBusy, last }: { row: ClientRow; tg: TgRowState | null; phone: PhoneListItem | null; index: number; onOpen: (id: number) => void; onDelete: (row: ClientRow) => Promise<void>; deleting: boolean; deleteBusy: boolean; last: boolean }) {
  const tgLabel = tg && (tg.aiEnabled || tg.state !== "idle") ? DIALOG_STATE_LABEL[tg.state] : tg ? "Диалог привязан" : null;
  const phoneLabel = phone ? (phone.status === "resolved" && phone.bindingStatus === "suggested" ? "Аккаунт найден · подтвердите" : PHONE_STATUS_LABEL[phone.status]) : null;
  const link = tg?.openUrl ?? phone?.openUrl ?? row.telegramUrl;
  return (
    <li className={cn("row-enter relative flex items-center gap-4 rounded-[22px] px-3 py-4 transition-colors hover:bg-white/[0.025] sm:gap-6 sm:px-5", !last && "after:absolute after:inset-x-5 after:bottom-0 after:h-px after:bg-white/10")} style={{ animationDelay: `${Math.min(index, 8) * 35}ms` }}>
      <button type="button" onClick={() => onOpen(row.id)} className="flex min-w-0 flex-1 items-center gap-4 text-left sm:gap-6" aria-label={`Открыть клиента: ${row.name}`}>
        <Monogram name={row.name} size={68} className="max-sm:!size-12 max-sm:!text-[20px] rounded-[18px]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[19px] font-bold tracking-[-0.015em] sm:text-[22px]" title={row.name}>{row.name}</span>
          <span className="block truncate text-[15px] text-[#bcbcc3]" title={`${row.category} · ${row.city}`}>
            {row.category} · {row.city}
            {/* На узком экране отдельного тега статуса нет — статус в строке. */}
            <span className="md:hidden"> · {LEAD_STATUS_LABEL[row.leadStatus]}{tgLabel ? ` · ${tgLabel}` : phoneLabel ? ` · ${phoneLabel}` : ""}</span>
          </span>
          <span className="block truncate text-[14.5px] text-[#d4d4d8]" title={lastEventText(row)}>{lastEventText(row)}</span>
        </span>
      </button>
      {phoneLabel && !tgLabel ? (
        <span className={cn("tag !min-h-[34px] !px-4 !text-[14px] max-lg:!hidden", (phone?.status === "invalid_phone" || phone?.status === "error") && "tag-alert", (phone?.status === "not_checked" || phone?.status === "unresolved") && "tag-soft")}>
          {phone?.status === "queued" ? <span className="dot pulse-dot" style={{ background: "#f4f4f5" }} aria-hidden /> : null}
          {phoneLabel}
        </span>
      ) : null}
      {tgLabel ? (
        <span className={cn("tag !min-h-[34px] !px-4 !text-[14px] max-lg:!hidden", (tg?.state === "error" || tg?.state === "draft_conflict") && "tag-alert", tg?.state === "idle" && "tag-soft")}>
          {tg?.state === "generating" ? <span className="dot pulse-dot" style={{ background: "#f4f4f5" }} aria-hidden /> : null}
          {tgLabel}
        </span>
      ) : null}
      {/* .tag задаёт display вне слоя utilities, поэтому скрываем через !hidden. */}
      <span className="tag !min-h-[34px] !px-4 !text-[14px] max-md:!hidden">{LEAD_STATUS_LABEL[row.leadStatus]}</span>
      {link ? (
        <a href={link} target="_blank" rel="noopener noreferrer nofollow" className="icon-tile shrink-0" aria-label={tg ? `Открыть диалог в Telegram: ${row.name}` : `Открыть публичный Telegram: ${row.name}`}>
          <Send size={20} aria-hidden className="-translate-x-px translate-y-px" />
        </a>
      ) : null}
      <button type="button" className="btn btn-danger btn-sm min-h-11 shrink-0" disabled={deleteBusy} onClick={() => void onDelete(row)} aria-label={`Удалить клиента: ${row.name}`} title="Удалить клиента, сохранив запрет на повторный отбор">
        <Trash2 size={16} aria-hidden /> {deleting ? "Удаление…" : "Удалить"}
      </button>
      <button type="button" onClick={() => onOpen(row.id)} className="hidden size-11 shrink-0 place-items-center rounded-full text-[#d4d4d8] sm:grid" aria-label={`Подробнее: ${row.name}`} tabIndex={-1}>
        <ChevronRight size={24} aria-hidden />
      </button>
    </li>
  );
}

function ClientModal({ id, onClose, onChanged }: { id: number | null; onClose: () => void; onChanged: () => void }) {
  const dirty = useRef(false);
  const titleId = useId();
  const requestClose = useCallback(() => {
    if (dirty.current && !window.confirm("Есть несохранённая заметка. Закрыть без сохранения?")) return;
    dirty.current = false;
    onClose();
  }, [onClose]);
  const onDirtyChange = useCallback((v: boolean) => {
    dirty.current = v;
  }, []);
  return (
    <Dialog open={id != null} onRequestClose={requestClose} labelledBy={titleId} className="max-w-[1000px]">
      {id != null ? <ClientBody key={id} id={id} titleId={titleId} onClose={requestClose} onChanged={onChanged} onDirtyChange={onDirtyChange} /> : null}
    </Dialog>
  );
}

function ClientBody({ id, titleId, onClose, onChanged, onDirtyChange }: { id: number; titleId: string; onClose: () => void; onChanged: () => void; onDirtyChange: (v: boolean) => void }) {
  const [b, setB] = useState<BusinessDetail | null>(null);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [dialogUrl, setDialogUrl] = useState<string | null>(null);
  const alive = useRef(true);
  const load = useCallback(async () => {
    try {
      const d = await api<BusinessDetail>(`/api/businesses/${id}`);
      if (alive.current && d.id === id) {
        setB(d);
        setError(null);
      }
    } catch (e) {
      if (alive.current) setError({ message: (e as ApiError).message, action: (e as ApiError).action });
    }
  }, [id]);
  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка карточки клиента
    load();
    return () => {
      alive.current = false;
      onDirtyChange(false);
    };
  }, [load, onDirtyChange]);
  const mutations = {
    busy,
    acquire: () => {
      if (locked.current) return false;
      locked.current = true;
      setBusy(true);
      return true;
    },
    release: () => {
      locked.current = false;
      if (alive.current) setBusy(false);
    },
  };
  const telegram = (() => {
    const item = b?.latestItem;
    if (!item) return null;
    return allSocialLinks(item.social, item.websiteEvidence?.socialLinks).find((x) => x.network === "Telegram")?.url ?? null;
  })();

  return (
    <div className="relative p-5 sm:p-8 md:p-10">
      <button type="button" className="btn btn-ghost btn-icon absolute right-4 top-4 !border-transparent !bg-transparent sm:right-6 sm:top-6" onClick={onClose} aria-label="Закрыть">
        <X size={22} aria-hidden />
      </button>
      {error ? <ErrorBox message={error.message} action={error.action} onRetry={load} className="mr-12" /> : null}
      {!b && !error ? (
        <p id={titleId} className="py-10 text-[15px] text-subtle">
          Загрузка…
        </p>
      ) : null}
      {b ? (
        <div className="flex flex-col">
          <header className="flex flex-col gap-5 pr-12 sm:flex-row sm:items-start">
            <Monogram name={b.name} size={96} className="rounded-[24px]" />
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="font-[family-name:var(--font-display)] text-[clamp(26px,3vw,36px)] font-bold leading-[1.1] tracking-[-0.025em] [overflow-wrap:anywhere]">
                {b.name ?? "Данные Google удалены по сроку хранения"}
              </h2>
              <div className="mt-1 text-[16px] text-[#c4c4ca]">
                {b.category} · {b.city}
              </div>
              <div className="mt-1 inline-flex items-center gap-1.5 text-[15px] text-[#c4c4ca]">
                <Star size={15} className="fill-current" aria-hidden /> Google {b.rating != null ? fmtNum(b.rating, 1) : "—"} · {b.reviewsCount != null ? `${fmtNum(b.reviewsCount)} отзывов` : "отзывы неизвестны"}
              </div>
            </div>
            <span className="tag shrink-0 self-start !min-h-[36px] !px-5 !text-[15px]">{LEAD_STATUS_LABEL[b.leadStatus]}</span>
          </header>

          <div className="divider my-6" />
          <TelegramPhonePanel businessId={b.id} />

          <div className="divider my-6" />
          <TelegramPanel businessId={b.id} onOpenUrl={setDialogUrl} />

          <div className="divider my-6" />
          <LeadWork key={b.id} b={b} mutations={mutations} onDirtyChange={onDirtyChange} onSaved={(d) => { if (d.id === id) { setB(d); onChanged(); } }} />

          <div className="divider my-6" />
          <footer className="flex flex-col-reverse gap-4 sm:flex-row sm:items-center sm:justify-between">
            <Link href={`/parser?business=${b.id}`} className="link inline-flex items-center gap-2 text-[16px]">
              Карточка бизнеса <ArrowUpRight size={18} aria-hidden />
            </Link>
            {dialogUrl ? (
              <div className="flex flex-col items-stretch gap-1.5 sm:items-end">
                <a href={dialogUrl} target="_blank" rel="noopener noreferrer nofollow" className="btn btn-ghost h-[52px] px-6 text-[16px]">
                  <Send size={19} aria-hidden /> Открыть в Telegram <ArrowUpRight size={17} aria-hidden />
                </a>
                <span className="text-center text-[12.5px] text-subtle">Откроется привязанный диалог</span>
              </div>
            ) : telegram ? (
              <div className="flex flex-col items-stretch gap-1.5 sm:items-end">
                <a href={telegram} target="_blank" rel="noopener noreferrer nofollow" className="btn btn-ghost h-[52px] px-6 text-[16px]">
                  <Send size={19} aria-hidden /> Открыть в Telegram <ArrowUpRight size={17} aria-hidden />
                </a>
                <span className="text-center text-[12.5px] text-subtle">Откроется публичная ссылка бизнеса — диалог не привязан</span>
              </div>
            ) : (
              <span className="text-[13.5px] text-subtle">Telegram бизнеса не найден</span>
            )}
          </footer>
        </div>
      ) : null}
    </div>
  );
}
