"use client";

import { useEffect, useId, useRef, useState } from "react";
import { KeyRound, Send } from "lucide-react";
import { api, ApiError } from "@/lib/client";
import type { TgLogin } from "@/lib/telegram-view";

// Вход в Telegram-аккаунт прямо с сайта: номер → код → пароль 2FA (если включён).
// Данные уходят только на локальный мост (127.0.0.1) и нигде не сохраняются.
// Мост работает в режиме «только черновики» и сообщений не отправляет.

const CODE_WHERE: Record<string, string> = {
  app: "в приложение Telegram на другом вашем устройстве (чат «Telegram»)",
  sms: "по SMS",
  call: "звонком",
  email: "на почту, привязанную к аккаунту",
};

type Step = TgLogin["step"];

export function TelegramConnect({ login, revoked, onConnected }: { login: TgLogin; revoked: boolean; onConnected: () => void }) {
  const [step, setStep] = useState<Step>(login.step);
  const [masked, setMasked] = useState(login.phoneMasked);
  const [codeType, setCodeType] = useState(login.codeType);
  const [open, setOpen] = useState(login.step !== "idle");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const id = useId();

  useEffect(() => {
    if (open) fieldRef.current?.focus();
  }, [open, step]);

  async function send(payload: Record<string, string>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ login: TgLogin; connection: { state: string } }>("/api/telegram/login", { method: "POST", body: JSON.stringify(payload) });
      setStep(r.login.step);
      setMasked(r.login.phoneMasked);
      setCodeType(r.login.codeType);
      if (payload.step === "password") setPassword("");
      if (r.login.step === "idle" && payload.step !== "cancel") onConnected();
      if (payload.step === "cancel") setCode("");
    } catch (e) {
      setError({ message: (e as ApiError).message, action: (e as ApiError).action });
      if (payload.step === "password") setPassword("");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div className="flex flex-col gap-3 rounded-[20px] border border-white/12 bg-white/[0.03] p-5">
        <p className="text-[14.5px] leading-relaxed text-muted">
          {revoked
            ? "Telegram завершил сеанс моста. Войдите снова — старая сессия останется в резервной копии и больше не будет использоваться."
            : "Подключите свой Telegram, чтобы проверять номера клиентов и готовить черновики. Сообщения мост не отправляет — только кладёт текст в поле ввода."}
        </p>
        <button type="button" className="btn btn-primary self-start" onClick={() => setOpen(true)}>
          <Send size={17} aria-hidden className="-translate-x-px translate-y-px" /> {revoked ? "Войти в Telegram заново" : "Подключить Telegram"}
        </button>
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-3 rounded-[20px] border border-white/12 bg-white/[0.03] p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (step === "idle" && phone.trim()) void send({ step: "start", phone: phone.trim() });
        else if (step === "code_sent" && code.trim()) void send({ step: "code", code: code.trim() });
        else if (step === "password_required" && password) void send({ step: "password", password });
      }}
      aria-busy={busy}
    >
      {step === "idle" ? (
        <>
          <label htmlFor={`${id}-phone`} className="text-[15px] font-medium">
            Номер телефона вашего аккаунта Telegram
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              ref={fieldRef}
              id={`${id}-phone`}
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              className="input sm:max-w-[300px]"
              placeholder="+380 44 123 45 67"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              aria-invalid={!!error}
              aria-describedby={`${id}-note`}
            />
            <button type="submit" className="btn btn-primary" disabled={busy || !phone.trim()}>
              {busy ? "Отправляем…" : "Получить код"}
            </button>
          </div>
        </>
      ) : null}

      {step === "code_sent" ? (
        <>
          <label htmlFor={`${id}-code`} className="text-[15px] font-medium">
            Код из Telegram
          </label>
          <p className="-mt-1 text-[14px] text-muted">
            Отправили на {masked ?? "ваш номер"} {CODE_WHERE[codeType ?? "app"] ?? CODE_WHERE.app}.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              ref={fieldRef}
              id={`${id}-code`}
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              className="input tnum sm:max-w-[200px]"
              placeholder="12345"
              maxLength={16}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              aria-invalid={!!error}
            />
            <button type="submit" className="btn btn-primary" disabled={busy || code.replace(/\D/g, "").length < 3}>
              {busy ? "Проверяем…" : "Войти"}
            </button>
          </div>
        </>
      ) : null}

      {step === "password_required" ? (
        <>
          <label htmlFor={`${id}-pw`} className="inline-flex items-center gap-2 text-[15px] font-medium">
            <KeyRound size={16} aria-hidden /> Пароль двухэтапной проверки
          </label>
          <p className="-mt-1 text-[14px] text-muted">Он включён в вашем аккаунте. Это облачный пароль Telegram, не код из сообщения.</p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              ref={fieldRef}
              id={`${id}-pw`}
              type="password"
              autoComplete="current-password"
              className="input sm:max-w-[300px]"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={!!error}
            />
            <button type="submit" className="btn btn-primary" disabled={busy || !password}>
              {busy ? "Проверяем…" : "Войти"}
            </button>
          </div>
        </>
      ) : null}

      {error ? (
        <p className="text-[14px] text-danger" role="alert">
          {error.message}
          {error.action ? <span className="block text-muted">{error.action}</span> : null}
        </p>
      ) : null}

      <p id={`${id}-note`} className="text-[13px] leading-relaxed text-subtle">
        Номер, код и пароль уходят только в мост на этом компьютере и нигде не сохраняются. Сохраняется лишь сессия Telegram в папке моста (как у любого клиента Telegram) — храните компьютер под паролем.
      </p>

      <button
        type="button"
        className="link self-start text-[13.5px] text-subtle"
        disabled={busy}
        onClick={() => (step === "idle" ? setOpen(false) : void send({ step: "cancel" }))}
      >
        {step === "idle" ? "Отмена" : "Другой номер / отменить вход"}
      </button>
    </form>
  );
}
