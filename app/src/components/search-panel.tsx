"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Check, Lock, Play, Plus, Square, X } from "lucide-react";
import { api, ApiError, fmtNum, storageGet, storageSet, type RunView, type SystemStatus } from "@/lib/client";
import type { Settings } from "@/lib/types";
import { isExcludedSearchLocation, UKRAINE_ROUTE_CITIES } from "@/lib/search-geography";
import { useModalBehavior } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

// Параметры поиска — панель справа. На широком экране она стоит рядом с результатами
// (не модальная), на узком — модальный лист с фокус-ловушкой. Сервер — источник
// валидации; рейтинг/отзывы уходят в criteria и фиксируются в snapshot запуска.

const SUGGESTED = ["кофейни", "салоны красоты", "барбершопы", "автомойки", "СТО", "детейлинг", "фитнес-студии", "пекарни"];
const RATING_OPTIONS = [0, 3, 3.5, 3.8, 3.9, 4, 4.2, 4.3, 4.5, 4.7];
const EASE_DRAWER = [0.32, 0.72, 0, 1] as const;
const DOCK_QUERY = "(min-width: 1100px)";

function subscribeDocked(cb: () => void) {
  const mq = window.matchMedia(DOCK_QUERY);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}
export function usePanelDocked() {
  return useSyncExternalStore(subscribeDocked, () => window.matchMedia(DOCK_QUERY).matches, () => true);
}

interface FormState {
  country: "ua" | "other";
  city: string;
  cats: string[];
  limit: number;
  minRating: number;
  minReviews: number;
}

type FieldErrors = Partial<Record<"city" | "cats" | "limit" | "minRating" | "minReviews" | "form", string>>;

const STORAGE_KEY = "lf-form-v2";

/** Строка city для API: страна отдельного поля не имеет. */
export function requestCity(form: Pick<FormState, "country" | "city">) {
  const city = form.city.trim();
  if (form.country === "ua") return city || "Украина";
  return city;
}

export function SearchPanel({
  open,
  onClose,
  settings,
  settingsError,
  status,
  run,
  onStarted,
  onStop,
  stopping,
}: {
  open: boolean;
  onClose: () => void;
  settings: Settings | null;
  settingsError: string | null;
  status: SystemStatus | null;
  run: RunView | null;
  onStarted: (id: number) => void;
  onStop: () => void;
  stopping: boolean;
}) {
  const docked = usePanelDocked();
  const reduce = useReducedMotion();
  const panelRef = useRef<HTMLElement>(null);
  const mounted = useSyncExternalStore(() => () => {}, () => true, () => false);
  useModalBehavior(open && !docked, panelRef, onClose);

  const active = run && ["queued", "running", "stopping", "waiting_user"].includes(run.status) ? run : null;
  const otherActive = status?.activeRun && status.activeRun.id !== run?.id ? status.activeRun : null;

  if (!mounted) return null;
  return createPortal(
    <AnimatePresence>
      {open ? (
        <div key="search-panel" className={cn(!docked && "fixed inset-0 z-40")}>
          {!docked ? (
            <motion.div
              className="fixed inset-0 bg-black/55"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0, transition: { duration: 0.16 } }}
              transition={{ duration: 0.22 }}
              onClick={onClose}
              aria-hidden="true"
            />
          ) : null}
          <motion.aside
            ref={panelRef}
            role={docked ? "complementary" : "dialog"}
            aria-modal={docked ? undefined : true}
            aria-label="Параметры поиска"
            className="search-panel scroll-contain fixed bottom-0 right-0 top-0 z-40 flex w-[min(400px,100vw)] flex-col border-l border-white/8 bg-[#0f0f11]/96 pb-[max(20px,env(safe-area-inset-bottom))] pt-[max(20px,env(safe-area-inset-top))] shadow-[-30px_0_60px_-30px_rgb(0_0_0/0.9)] [backdrop-filter:blur(18px)]"
            initial={reduce ? { opacity: 0 } : { transform: "translateX(100%)" }}
            animate={reduce ? { opacity: 1 } : { transform: "translateX(0%)" }}
            exit={reduce ? { opacity: 0, transition: { duration: 0.12 } } : { transform: "translateX(100%)", transition: { duration: 0.22, ease: EASE_DRAWER } }}
            transition={{ duration: 0.3, ease: EASE_DRAWER }}
            onKeyDown={(e) => {
              if (docked && e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          >
            <div className="flex items-center justify-between gap-3 px-6 pb-4">
              <h2 className="font-[family-name:var(--font-display)] text-[25px] font-bold tracking-[-0.02em]">Параметры поиска</h2>
              <button type="button" className="btn btn-ghost btn-icon btn-sm !border-transparent !bg-transparent" onClick={onClose} aria-label="Закрыть параметры">
                <X size={22} aria-hidden />
              </button>
            </div>
            <div className="flex-1 px-6">
              {active ? (
                <ActiveRunSummary run={active} onStop={onStop} stopping={stopping} />
              ) : (
                <SearchForm settings={settings} settingsError={settingsError} status={status} otherActive={otherActive} onStarted={onStarted} />
              )}
            </div>
          </motion.aside>
        </div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}

function ActiveRunSummary({ run, onStop, stopping }: { run: RunView; onStop: () => void; stopping: boolean }) {
  const rows: [string, string][] = [
    ["Город / регион", run.city],
    ["Категории", run.categories.join(", ")],
    ["Рейтинг Google", `от ${fmtNum(run.settings.reputation.minRating, 1)}`],
    ["Отзывов", `от ${fmtNum(run.settings.reputation.minReviews)}`],
    ["Потенциальных клиентов", `до ${run.limit}`],
  ];
  return (
    <div className="flex flex-col gap-5">
      <p className="text-[14px] leading-relaxed text-muted">
        Идёт запуск #{run.id}. Ниже — параметры, зафиксированные при старте; изменение настроек на него не влияет.
      </p>
      <dl className="divide-y divide-white/8 rounded-[18px] border border-white/10">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4 px-4 py-3 text-[14px]">
            <dt className="shrink-0 text-muted">{k}</dt>
            <dd className="text-right [overflow-wrap:anywhere]">{v}</dd>
          </div>
        ))}
      </dl>
      <button type="button" className="btn btn-danger" onClick={onStop} disabled={stopping || run.status === "stopping"}>
        <Square size={14} aria-hidden /> {run.status === "stopping" ? "Останавливается…" : "Остановить поиск"}
      </button>
      <p className="text-[13px] text-subtle">Новый поиск можно начать после завершения или остановки текущего.</p>
    </div>
  );
}

function SearchForm({
  settings,
  settingsError,
  status,
  otherActive,
  onStarted,
}: {
  settings: Settings | null;
  settingsError: string | null;
  status: SystemStatus | null;
  otherActive: RunView | null;
  onStarted: (id: number) => void;
}) {
  const uid = useId();
  const maxLimit = settings?.limits.maxCandidatesPerRun ?? null;
  const [form, setForm] = useState<FormState | null>(null);
  const [custom, setCustom] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const submitLock = useRef(false);

  // Форма из сохранённого черновика; пороги — из реальных настроек, если не меняли.
  useEffect(() => {
    if (!settings || form) return;
    const saved = storageGet<Partial<FormState> & { cats?: string[] }>(STORAGE_KEY, {});
    const max = settings.limits.maxCandidatesPerRun;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- инициализация формы после загрузки настроек
    setForm({
      country: saved.country === "other" ? "other" : "ua",
      city: typeof saved.city === "string" ? saved.city : "",
      cats: Array.isArray(saved.cats) && saved.cats.length ? saved.cats.slice(0, 10) : ["кофейни"],
      // Прежний потолок был 40: сохранённые 40 и больше поднимаются до нового максимума (80).
      limit: Math.min(max, typeof saved.limit === "number" && saved.limit >= 1 && saved.limit < 40 ? saved.limit : max),
      minRating: typeof saved.minRating === "number" ? saved.minRating : settings.reputation.minRating,
      minReviews: typeof saved.minReviews === "number" ? saved.minReviews : settings.reputation.minReviews,
    });
  }, [settings, form]);

  useEffect(() => {
    if (form) storageSet(STORAGE_KEY, form);
  }, [form]);

  if (!form) {
    return settingsError ? (
      <p role="alert" className="text-[14px] text-danger">
        Не удалось загрузить настройки: {settingsError}
      </p>
    ) : (
      <p className="text-[14px] text-subtle">Загрузка настроек…</p>
    );
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => (f ? { ...f, [key]: value } : f));
    setErrors((e) => ({ ...e, [key === "cats" ? "cats" : key]: undefined, form: undefined }));
  };
  const toggleCat = (c: string) => set("cats", form.cats.includes(c) ? form.cats.filter((x) => x !== c) : [...form.cats, c].slice(0, 10));
  const addCustom = () => {
    const v = custom.trim().toLowerCase();
    if (v.length < 2 || v.length > 60) {
      setErrors((e) => ({ ...e, cats: "Категория — от 2 до 60 символов" }));
      return;
    }
    if (!form.cats.includes(v)) set("cats", [...form.cats, v].slice(0, 10));
    setCustom("");
  };

  const workerDown = status != null && !status.worker.online;
  const chromeMissing = status != null && !status.realReady;
  const blocked = chromeMissing || !!otherActive;

  const validate = (): FieldErrors => {
    const e: FieldErrors = {};
    const city = requestCity(form);
    if (city.length < 2) e.city = "Укажите город или регион";
    else if (city.length > 80) e.city = "Не длиннее 80 символов";
    else if (isExcludedSearchLocation({ city })) e.city = "Этот город исключён из поиска действующими правилами географии";
    if (!form.cats.length) e.cats = "Выберите хотя бы одну категорию";
    if (!Number.isInteger(form.limit) || form.limit < 1 || (maxLimit != null && form.limit > maxLimit)) e.limit = `От 1 до ${maxLimit ?? 80}`;
    if (!Number.isFinite(form.minRating) || form.minRating < 0 || form.minRating > 5) e.minRating = "Рейтинг — от 0 до 5";
    if (!Number.isInteger(form.minReviews) || form.minReviews < 0 || form.minReviews > 100000) e.minReviews = "Целое число от 0 до 100000";
    return e;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLock.current) return;
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length) return;
    submitLock.current = true;
    setSubmitting(true);
    try {
      const r = await api<{ id: number }>("/api/runs", {
        method: "POST",
        headers: { "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({
          city: requestCity(form),
          categories: form.cats,
          limit: form.limit,
          criteria: { minRating: Math.round(form.minRating * 10) / 10, minReviews: form.minReviews },
        }),
      });
      onStarted(r.id);
    } catch (err) {
      const ae = err as ApiError;
      const map: Record<string, keyof FieldErrors> = { city: "city", categories: "cats", limit: "limit", "criteria.minRating": "minRating", "criteria.minReviews": "minReviews" };
      const key = ae.field ? (map[ae.field] ?? (ae.field.startsWith("categories") ? "cats" : "form")) : "form";
      setErrors({ [key]: ae.action ? `${ae.message}. ${ae.action}` : ae.message });
    } finally {
      submitLock.current = false;
      setSubmitting(false);
    }
  };

  const ratingOptions = [...new Set([...RATING_OPTIONS, form.minRating])].sort((a, b) => a - b);
  const err = (key: keyof FieldErrors) =>
    errors[key] ? (
      <p id={`${uid}-${key}-err`} className="mt-1.5 text-[13px] text-danger">
        {errors[key]}
      </p>
    ) : null;
  const describe = (key: keyof FieldErrors, hint?: string) => [errors[key] ? `${uid}-${key}-err` : null, hint].filter(Boolean).join(" ") || undefined;

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div>
        <label className="field-label" htmlFor={`${uid}-country`}>
          Страна
        </label>
        <select id={`${uid}-country`} className="input" value={form.country} onChange={(e) => set("country", e.target.value === "other" ? "other" : "ua")}>
          <option value="ua">Украина</option>
          <option value="other">Другая страна</option>
        </select>
      </div>
      <div>
        <label className="field-label" htmlFor={`${uid}-city`}>
          Город / регион
        </label>
        <input
          id={`${uid}-city`}
          name="city"
          className="input"
          list={form.country === "ua" ? `${uid}-cities` : undefined}
          placeholder={form.country === "ua" ? "Вся страна или город, например Киев" : "Например, Варшава, Польша"}
          value={form.city}
          maxLength={80}
          autoComplete="address-level2"
          enterKeyHint="next"
          aria-invalid={!!errors.city}
          aria-describedby={describe("city", `${uid}-city-hint`)}
          onChange={(e) => set("city", e.target.value)}
        />
        <datalist id={`${uid}-cities`}>
          {UKRAINE_ROUTE_CITIES.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
        <p id={`${uid}-city-hint`} className="mt-1.5 text-[12.5px] leading-snug text-subtle">
          {form.country === "ua" && !form.city.trim()
            ? "Без города — ограниченный маршрут по 28 крупным городам; фактический охват покажем в результатах."
            : form.country === "ua"
              ? "Поиск только по указанному городу или области."
              : "Укажите город и страну одной строкой."}
        </p>
        {err("city")}
      </div>

      <div>
        <div className="field-label" id={`${uid}-cats`}>
          Категории <span className="font-normal text-subtle">· до 10</span>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-labelledby={`${uid}-cats`} aria-describedby={describe("cats")}>
          {[...new Set([...SUGGESTED, ...form.cats])].map((c) => (
            <button key={c} type="button" className="chip !min-h-[34px] max-w-full !px-3 text-left !text-[13px] [overflow-wrap:anywhere]" aria-pressed={form.cats.includes(c)} onClick={() => toggleCat(c)}>
              {form.cats.includes(c) ? <Check size={13} aria-hidden /> : null}
              {c}
            </button>
          ))}
        </div>
        <div className="mt-2 flex gap-2">
          <input
            className="input !h-[40px] flex-1 !rounded-full"
            name="custom-category"
            autoComplete="off"
            placeholder="Своя категория…"
            value={custom}
            maxLength={60}
            aria-label="Своя категория"
            enterKeyHint="done"
            onChange={(e) => setCustom(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addCustom();
              }
            }}
          />
          <button type="button" className="btn btn-ghost btn-icon !h-[40px] !w-[40px]" onClick={addCustom} aria-label="Добавить категорию">
            <Plus size={16} aria-hidden />
          </button>
        </div>
        {err("cats")}
      </div>

      <div className="divider my-1" />

      <div>
        <label className="field-label" htmlFor={`${uid}-rating`}>
          Рейтинг Google
        </label>
        <select id={`${uid}-rating`} className="input" value={String(form.minRating)} aria-invalid={!!errors.minRating} aria-describedby={describe("minRating")} onChange={(e) => set("minRating", Number(e.target.value))}>
          {ratingOptions.map((r) => (
            <option key={r} value={String(r)}>
              {r === 0 ? "Любой" : `От ${fmtNum(r, 1)}`}
            </option>
          ))}
        </select>
        {err("minRating")}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="field-label" htmlFor={`${uid}-reviews`}>
            Отзывов, от
          </label>
          <input
            id={`${uid}-reviews`}
            name="minReviews"
            autoComplete="off"
            className="input tnum"
            type="number"
            inputMode="numeric"
            min={0}
            max={100000}
            value={Number.isFinite(form.minReviews) ? form.minReviews : ""}
            aria-invalid={!!errors.minReviews}
            aria-describedby={describe("minReviews")}
            onChange={(e) => set("minReviews", e.target.value === "" ? Number.NaN : Number(e.target.value))}
          />
        </div>
        <div>
          <label className="field-label" htmlFor={`${uid}-limit`}>
            Бизнесов
          </label>
          <input
            id={`${uid}-limit`}
            name="limit"
            autoComplete="off"
            className="input tnum"
            type="number"
            inputMode="numeric"
            min={1}
            max={maxLimit ?? 200}
            value={Number.isFinite(form.limit) ? form.limit : ""}
            aria-invalid={!!errors.limit}
            aria-describedby={describe("limit", `${uid}-limit-hint`)}
            onChange={(e) => set("limit", e.target.value === "" ? Number.NaN : Number(e.target.value))}
          />
        </div>
      </div>
      {err("minReviews")}
      <p id={`${uid}-limit-hint`} className="-mt-2 text-[12.5px] text-subtle">
        Лимит — потенциальные клиенты, не все открытые карточки. Максимум {maxLimit ?? "—"}.
      </p>
      {err("limit")}

      <div className="divider my-1" />

      <ul className="flex flex-col gap-3" aria-label="Обязательные условия">
        <li className="flex items-start gap-3">
          <Lock size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
          <div>
            <div className="text-[15px] font-medium">Только без сайта</div>
            <div className="text-[12.5px] text-subtle">Всегда включено: отбираем, только если сайт не найден после полной проверки.</div>
          </div>
        </li>
        <li className="flex items-start gap-3">
          <Lock size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
          <div>
            <div className="text-[15px] font-medium">Проверка соцсетей</div>
            <div className="text-[12.5px] text-subtle">Часть цепочки: ссылки из профилей тоже проверяются. QR-меню отмечаем отдельно.</div>
          </div>
        </li>
      </ul>

      {workerDown ? (
        <p role="status" className="rounded-[14px] border border-white/12 p-3 text-[13px] text-muted">
          Worker не запущен — задание будет ждать в очереди. Запустите <code className="text-text">npm run dev</code>.
        </p>
      ) : null}
      {chromeMissing ? (
        <p role="alert" className="text-[13px] text-danger">
          Google Chrome не найден: {status?.browser.label}. Укажите путь в LEADFIND_BROWSER_PATH.
        </p>
      ) : null}
      {otherActive ? <p className="text-[13px] text-muted">Уже выполняется запуск #{otherActive.id}.</p> : null}
      {errors.form ? (
        <p role="alert" className="text-[13.5px] text-danger">
          {errors.form}
        </p>
      ) : null}

      <button type="submit" className="btn btn-primary mt-1 h-[56px] justify-between rounded-[20px] px-6 text-[17px] font-semibold" disabled={submitting || blocked}>
        {submitting ? "Запуск…" : "Запустить поиск"}
        {submitting ? <Play size={18} aria-hidden className="opacity-0" /> : <ArrowRight size={21} aria-hidden />}
      </button>
      <p className="-mt-1 text-center text-[13px] text-subtle">Проверим Maps, ссылки из соцсетей и веб-поиск</p>
    </form>
  );
}
