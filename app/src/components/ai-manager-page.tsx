"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, MessageCircle, Sparkles } from "lucide-react";
import { api, type BusinessDetail } from "@/lib/client";
import { HandoffBeam, type BeamPhase } from "@/components/ui/handoff-beam";
import { cn } from "@/lib/utils";

// AI-менеджер: готовая оболочка вкладки. AI ещё не подключён — сетевых AI-запросов,
// автоответов и фиктивной переписки нет. Вопросы анкеты показаны как превью;
// подсветка поля отражает только настоящий фокус и набор текста.

const QUESTIONS = [
  { title: "Чем занимается ваш бизнес?", hint: "Кратко опишите, что вы предлагаете клиентам.", example: "Например: создаём сайты и QR-меню для кафе.", placeholder: "Кратко опишите свой бизнес…" },
  { title: "Кто ваши клиенты?", hint: "Какие бизнесы и в каких городах вам интересны.", example: "Например: кофейни и пекарни в Киеве без своего сайта.", placeholder: "Опишите аудиторию…" },
  { title: "Что вы предлагаете и на каких условиях?", hint: "Цена, сроки, что входит в работу.", example: "Например: одностраничный сайт с меню за 5 дней.", placeholder: "Опишите предложение…" },
  { title: "Каким тоном общаться?", hint: "Как AI-менеджер должен звучать в переписке.", example: "Например: коротко, дружелюбно, без навязчивых продаж.", placeholder: "Опишите тон…" },
  { title: "Когда передавать диалог вам?", hint: "В какой момент подключаетесь вы лично.", example: "Например: когда клиент спрашивает цену или готов созвониться.", placeholder: "Опишите момент передачи…" },
];

export function AiManagerPage() {
  const params = useSearchParams();
  const businessId = Number(params.get("business"));
  const validBusiness = Number.isSafeInteger(businessId) && businessId > 0 ? businessId : null;
  const [business, setBusiness] = useState<{ id: number; name: string } | null>(null);
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const energy = useRef({ value: 0, at: 0 });

  useEffect(() => {
    if (!validBusiness) return;
    const c = new AbortController();
    api<BusinessDetail>(`/api/businesses/${validBusiness}`, { signal: c.signal })
      .then((b) => setBusiness({ id: b.id, name: b.name ?? "Бизнес" }))
      .catch(() => setBusiness(null));
    return () => c.abort();
  }, [validBusiness]);

  // Уровень для луча — затухающая «энергия» реальных нажатий клавиш.
  const level = useMemo(
    () => () => {
      const e = energy.current;
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      const decayed = e.value * Math.exp(-(now - e.at) / 420);
      return decayed;
    },
    [],
  );
  const phase: BeamPhase = focused ? "listening" : "idle";
  const q = QUESTIONS[step];

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-60px)] w-full max-w-[1280px] flex-col">
      <div className="flex items-center justify-between gap-4 pt-1">
        <span className="text-[17px] font-semibold tracking-[-0.01em]">AI-менеджер</span>
        <span className="tag !min-h-[36px] !rounded-full !bg-black/40 !px-4 !text-[14px]" role="status">
          <span className="dot border border-[#a8a8b0]" aria-hidden="true" /> AI не подключён
        </span>
      </div>

      <div className="mx-auto mt-[clamp(28px,9vh,110px)] w-full max-w-[900px]">
        <h1 className="display text-center text-[clamp(30px,4.4vw,52px)]">Настроим вашего AI-менеджера</h1>
        <p className="mt-3 text-center text-[clamp(16px,1.6vw,21px)] text-[#b4b4bb]">Пять коротких вопросов о вашем бизнесе — когда подключим AI.</p>

        {business ? (
          <p className="mx-auto mt-5 w-fit max-w-full rounded-full border border-white/12 bg-black/40 px-4 py-2 text-center text-[14px] text-muted">
            Бизнес «<Link href={`/parser?business=${business.id}`} className="link text-text">{business.name}</Link>» — передача AI-менеджеру станет доступна после подключения.
          </p>
        ) : null}

        <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-3 px-1">
          <span className="text-[16px] text-[#d4d4d8]" aria-live="polite">
            Вопрос {step + 1} из {QUESTIONS.length}
          </span>
          <div className="flex items-center gap-2" role="tablist" aria-label="Вопросы анкеты">
            {QUESTIONS.map((item, i) => (
              <button
                key={item.title}
                type="button"
                role="tab"
                aria-selected={i === step}
                aria-label={`Вопрос ${i + 1}: ${item.title}`}
                onClick={() => setStep(i)}
                className="group grid h-8 w-11 place-items-center"
              >
                <span className={cn("block h-[5px] w-full rounded-full transition-[background-color,transform] duration-200", i === step ? "bg-white" : "bg-white/20 group-hover:bg-white/40")} />
              </button>
            ))}
          </div>
        </div>

        <div key={step} className="row-enter mt-8 flex gap-4 px-1">
          <span className="relative mt-0.5 inline-grid size-9 shrink-0 place-items-center" aria-hidden="true">
            <MessageCircle size={32} strokeWidth={1.7} />
            <Sparkles size={14} strokeWidth={2.2} className="absolute" />
          </span>
          <div className="min-w-0">
            <div className="text-[15px] text-[#c4c4ca]">Вопрос анкеты</div>
            <h2 className="mt-1 text-[clamp(21px,2.3vw,28px)] font-semibold tracking-[-0.02em]">{q.title}</h2>
            <p className="mt-1.5 text-[17px] text-[#d4d4d8]">{q.hint}</p>
            <p className="mt-2 text-[14.5px] text-subtle">{q.example}</p>
          </div>
        </div>

        <form
          className="mt-8"
          onSubmit={(e) => {
            e.preventDefault();
          }}
        >
          <HandoffBeam phase={phase} level={level} palette="mono" tone="dark" radius={40} reach={22} intensity={1.5} className="shadow-[0_18px_40px_-18px_rgb(0_0_0/0.9)]" phaseLabels={{ idle: "", listening: "", thinking: "", speaking: "" }}>
            <div className="flex min-h-[84px] items-center gap-3 rounded-[40px] border border-white/14 bg-[linear-gradient(180deg,rgb(52_52_57/0.82),rgb(28_28_31/0.82))] py-3 pl-5 pr-2.5 sm:pl-7 sm:pr-3 [backdrop-filter:blur(10px)] has-[textarea:focus-visible]:border-white/35">
              <label htmlFor="ai-draft" className="sr-only">
                {q.title}
              </label>
              <textarea
                id="ai-draft"
                rows={1}
                value={draft}
                placeholder={q.placeholder}
                maxLength={2000}
                aria-describedby="ai-composer-note"
                className="max-h-40 min-h-[28px] flex-1 resize-none bg-transparent focus-visible:outline-none text-[16px] sm:text-[18px] leading-relaxed text-text outline-none placeholder:text-[#a8a8b0]"
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onChange={(e) => {
                  setDraft(e.target.value);
                  const now = performance.now();
                  const prev = energy.current.value * Math.exp(-(now - energy.current.at) / 420);
                  energy.current = { value: Math.min(1, prev + 0.28), at: now };
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) e.preventDefault();
                }}
              />
              <button type="submit" disabled aria-label="Отправить — недоступно, AI не подключён" className="grid size-12 shrink-0 sm:size-14 place-items-center rounded-full bg-white/10 text-white disabled:cursor-not-allowed disabled:opacity-50">
                <ArrowUp size={24} aria-hidden />
              </button>
            </div>
          </HandoffBeam>
          <p id="ai-composer-note" className="mt-3 px-6 text-[14.5px] text-[#a8a8b0]">
            Отправка появится после подключения AI. Текст не сохраняется и никуда не отправляется.
          </p>
        </form>
      </div>
    </div>
  );
}
