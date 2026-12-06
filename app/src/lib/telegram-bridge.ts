import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { HttpError } from "./errors";
import { one } from "./db";

// Серверный адаптер к локальному telegram-bridge (Python, 127.0.0.1).
// Импортируется ТОЛЬКО из route handlers: токен моста не попадает в браузер,
// в NEXT_PUBLIC_* и клиентский bundle. Отправки сообщений здесь нет — мост
// умеет только записывать черновик в поле ввода диалога Telegram.

const DEFAULT_URL = "http://127.0.0.1:3101";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const START_HINT = "Запустите мост: telegram-bridge/bin/bridge start (Windows: telegram-bridge\\bin\\bridge.ps1 start)";
const TIMEOUT_HINT = "Мост работает, но Telegram отвечает медленно. Обновите страницу — шаг мог уже выполниться";

export function bridgeBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.LEADFIND_BRIDGE_URL?.trim() || DEFAULT_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(500, "LEADFIND_BRIDGE_URL задан неверно", "Укажите адрес вида http://127.0.0.1:3101");
  }
  // Токен отправляется только на этот компьютер.
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname) || url.username || url.password) {
    throw new HttpError(500, "Мост должен быть доступен только по http://127.0.0.1", "Исправьте LEADFIND_BRIDGE_URL в .env.local");
  }
  return url.origin;
}

export function bridgeToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env.LEADFIND_BRIDGE_TOKEN?.trim();
  if (fromEnv) return fromEnv.length >= 32 ? fromEnv : null;
  const dir = env.LEADFIND_BRIDGE_STATE_DIR?.trim() || path.join(os.homedir(), ".leadfind", "telegram-bridge");
  try {
    const token = fs.readFileSync(path.join(dir, "api-token"), "utf8").trim();
    return token.length >= 32 ? token : null;
  } catch {
    return null;
  }
}

const ERROR_TEXT: Record<string, [number, string, string?]> = {
  telegram_not_connected: [409, "Telegram-аккаунт не подключён", "Выполните вход: telegram-bridge/bin/bridge login, затем запустите мост"],
  session_revoked: [409, "Сессия Telegram отозвана", "Остановите мост, выполните вход заново (bridge login) и запустите его"],
  flood_wait: [429, "Telegram просит подождать перед следующим запросом", "Повторите позже — ограничение снимется само"],
  telegram_unavailable: [503, "Telegram временно недоступен", "Повторите через минуту"],
  telegram_error: [502, "Telegram отклонил запрос"],
  dialog_not_found: [404, "Диалог Telegram не привязан к клиенту"],
  peer_already_bound: [409, "Этот диалог уже привязан к другому клиенту"],
  business_already_bound: [409, "К клиенту уже привязан другой диалог", "Сначала отвяжите текущий диалог"],
  not_a_private_chat: [400, "Можно выбрать только личный диалог с человеком"],
  consent_required: [400, "Подтвердите согласие участников диалога на AI-обработку"],
  confirm_required: [400, "Нужно подтвердить отключение"],
  invalid_request: [400, "Некорректный запрос к мосту"],
  unauthorized: [503, "Токен моста не совпадает", "Перезапустите мост и приложение; не задавайте разные LEADFIND_BRIDGE_TOKEN"],
  // Проверка телефона лида
  lead_not_found: [404, "Телефон клиента ещё не передан мосту", "Обновите карточку"],
  phone_needs_clarification: [422, "Номер нужно уточнить", "Укажите номер в международном формате, например +380 44 123 45 67"],
  recheck_too_early: [409, "Повторная проверка пока недоступна", "Время, когда можно повторить, показано в карточке"],
  binding_not_confirmed: [409, "Сначала подтвердите найденный аккаунт Telegram"],
  binding_changed: [409, "Привязка изменилась", "Обновите карточку и повторите"],
  binding_not_found: [404, "Привязки к аккаунту Telegram нет"],
  // Вход в аккаунт с сайта
  not_configured: [409, "В мосте не заданы ключи приложения Telegram", "Впишите TG_API_ID и TG_API_HASH из my.telegram.org в telegram-bridge/.env и перезапустите мост"],
  already_connected: [409, "Telegram-аккаунт уже подключён"],
  login_unavailable: [409, "Мост сейчас подключается", "Повторите через несколько секунд"],
  login_not_started: [409, "Вход не начат или устарел", "Введите номер ещё раз"],
  phone_needs_country_code: [400, "Введите номер с кодом страны", "Например: +380 44 123 45 67"],
  phone_invalid: [400, "Telegram не принял этот номер", "Проверьте цифры и код страны"],
  phone_banned: [403, "Этот номер заблокирован в Telegram"],
  code_invalid: [400, "Неверный код", "Введите цифры из сообщения Telegram"],
  code_expired: [400, "Код устарел", "Запросите новый код"],
  password_invalid: [400, "Неверный пароль двухэтапной проверки"],
  api_id_invalid: [409, "Ключи приложения Telegram не подходят", "Проверьте TG_API_ID и TG_API_HASH в telegram-bridge/.env"],
  auth_restart: [409, "Telegram попросил начать вход заново", "Введите номер ещё раз"],
};

export async function bridgeRequest<T>(method: string, pathname: string, body?: unknown, timeoutMs = 10000): Promise<T> {
  const base = bridgeBaseUrl();
  const token = bridgeToken();
  if (!token) throw new HttpError(503, "Telegram-мост не настроен", START_HINT);
  let res: Response;
  try {
    res = await fetch(base + pathname, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // Таймаут — мост работает, но Telegram отвечает долго; запрос мог уже выполниться.
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new HttpError(504, "Telegram-мост не ответил вовремя", TIMEOUT_HINT);
    }
    throw new HttpError(503, "Telegram-мост не запущен", START_HINT);
  }
  const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  if (!res.ok) {
    const code = data?.error?.code ?? "";
    const known = ERROR_TEXT[code];
    if (known) throw new HttpError(known[0], known[1], known[2]);
    throw new HttpError(res.status >= 500 ? 502 : res.status, "Ошибка Telegram-моста", "Проверьте журнал моста");
  }
  return data as T;
}

// ── Типы ответов моста (контракт описан в telegram-bridge/README.md) ─────────

export type BridgeConnection = {
  state: "not_configured" | "not_authorized" | "connecting" | "connected" | "reconnecting" | "flood_wait" | "session_revoked" | "stopped" | "error";
  reason: string | null;
  since: string | null;
  retryAt: string | null;
  account: { id: number; firstName: string; username: string | null } | null;
};

export type BridgeLogin = {
  available: boolean;
  step: "idle" | "code_sent" | "password_required";
  phoneMasked: string | null;
  codeType: string | null;
  expiresAt: string | null;
};

export type TelegramStatus =
  | { bridge: "offline" | "not_set_up"; connection: null; ai: null; login?: null }
  | { bridge: "online"; connection: BridgeConnection; ai: { configured: boolean }; login: BridgeLogin | null };

export type BridgeDialog = {
  id: number;
  businessId: number;
  peerId: number;
  title: string;
  username: string | null;
  openUrl: string;
  aiEnabled: boolean;
  consentConfirmedAt: string | null;
  rev: number;
  awaitingReply: boolean;
  lastActivityAt: string | null;
  state: string;
  stateReason: string | null;
  stateAt: string;
  retryAt: string | null;
};

export type BridgeDraft = {
  status: "ready" | "written" | "conflict" | "user_edited" | "stale" | "sent" | "superseded";
  text: string;
  textHash: string;
  basedOnRev: number;
  isCurrent: boolean;
  source: "ai" | "api";
  writtenAt: string | null;
  conflictDraftHash: string | null;
  sentMessageId: number | null;
  updatedAt: string;
};

export type BridgeMessage = { id: number; direction: "in" | "out"; text: string; hasMedia: boolean; date: string; editedAt: string | null };

/** Статус для интерфейса. Никогда не бросает: недоступный мост — это реальное состояние. */
export async function getTelegramStatus(): Promise<TelegramStatus> {
  if (!bridgeToken()) return { bridge: "not_set_up", connection: null, ai: null };
  try {
    const s = await bridgeRequest<{ connection: BridgeConnection; ai: { configured: boolean }; login?: BridgeLogin }>("GET", "/v1/status", undefined, 4000);
    return { bridge: "online", connection: s.connection, ai: s.ai, login: s.login ?? null };
  } catch {
    return { bridge: "offline", connection: null, ai: null };
  }
}

function requireBusiness(id: number) {
  const b = one<{ id: number }>("SELECT id FROM businesses WHERE id = ?", id);
  if (!b) throw new HttpError(404, "Клиент не найден");
}

export async function clientTelegram(businessId: number) {
  requireBusiness(businessId);
  const status = await getTelegramStatus();
  if (status.bridge !== "online") return { status, dialog: null, draft: null, messages: [] as BridgeMessage[] };
  let found: { dialog: BridgeDialog; draft: BridgeDraft | null } | null = null;
  try {
    found = await bridgeRequest("GET", `/v1/dialogs/by-business/${businessId}`);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  }
  if (!found) return { status, dialog: null, draft: null, messages: [] as BridgeMessage[] };
  const messages = await bridgeRequest<{ items: BridgeMessage[] }>("GET", `/v1/dialogs/${found.dialog.id}/messages?limit=60`);
  return { status, dialog: found.dialog, draft: found.draft, messages: messages.items };
}

async function dialogIdFor(businessId: number): Promise<number> {
  requireBusiness(businessId);
  const found = await bridgeRequest<{ dialog: BridgeDialog }>("GET", `/v1/dialogs/by-business/${businessId}`);
  return found.dialog.id;
}

const bindSchema = z.object({ peerId: z.number().int().positive().safe() }).strict();
const patchSchema = z.object({ aiEnabled: z.boolean(), consentConfirmed: z.boolean().optional() }).strict();
const applySchema = z.object({
  expectedDraftHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  opId: z.string().regex(/^[A-Za-z0-9_.:-]{8,80}$/),
}).strict();
const disconnectSchema = z.object({ confirm: z.literal(true), purge: z.boolean().optional() }).strict();
const searchSchema = z.string().trim().max(64);

export async function bindClientDialog(businessId: number, input: unknown) {
  requireBusiness(businessId);
  const { peerId } = bindSchema.parse(input);
  return bridgeRequest<{ dialog: BridgeDialog }>("POST", "/v1/dialogs", { businessId, peerId }, 20000);
}

export async function patchClientDialog(businessId: number, input: unknown) {
  const data = patchSchema.parse(input);
  const id = await dialogIdFor(businessId);
  return bridgeRequest<{ dialog: BridgeDialog }>("PATCH", `/v1/dialogs/${id}`, { aiEnabled: data.aiEnabled, consentConfirmed: data.consentConfirmed ?? false });
}

export async function unbindClientDialog(businessId: number) {
  const id = await dialogIdFor(businessId);
  return bridgeRequest<{ ok: true }>("DELETE", `/v1/dialogs/${id}`);
}

/** Явное действие пользователя: записать сохранённое предложение AI вместо текущего черновика Telegram. */
export async function applySuggestion(businessId: number, input: unknown) {
  const data = applySchema.parse(input);
  const id = await dialogIdFor(businessId);
  return bridgeRequest<{ result: { status: string; reason?: string }; dialog: BridgeDialog | null; draft: BridgeDraft | null }>(
    "POST",
    `/v1/dialogs/${id}/draft`,
    { opId: data.opId, useSuggestion: true, expectedDraftHash: data.expectedDraftHash },
    20000,
  );
}

export async function liveDraft(businessId: number) {
  const id = await dialogIdFor(businessId);
  return bridgeRequest<{ telegramDraft: { empty: boolean; hash: string | null; isBridgeDraft: boolean } | null }>("GET", `/v1/dialogs/${id}/draft?live=true`);
}

export async function searchTelegramDialogs(q: string | null) {
  const query = searchSchema.parse(q ?? "");
  const sp = new URLSearchParams({ limit: "20" });
  if (query) sp.set("q", query);
  return bridgeRequest<{ items: { peerId: number; title: string; username: string | null; lastMessageAt: string | null; boundBusinessId: number | null }[] }>(
    "GET",
    `/v1/telegram/dialogs?${sp}`,
    undefined,
    20000,
  );
}

export async function telegramOverview() {
  const status = await getTelegramStatus();
  if (status.bridge !== "online" || status.connection.state !== "connected") return { status, dialogs: [] };
  const list = await bridgeRequest<{ items: BridgeDialog[] }>("GET", "/v1/dialogs");
  return {
    status,
    dialogs: list.items.map((d) => ({ businessId: d.businessId, state: d.state, stateReason: d.stateReason, aiEnabled: d.aiEnabled, awaitingReply: d.awaitingReply, openUrl: d.openUrl })),
  };
}

const loginSchema = z.discriminatedUnion("step", [
  z.object({ step: z.literal("start"), phone: z.string().trim().min(5, "Введите номер телефона").max(32, "Слишком длинный номер") }).strict(),
  z.object({ step: z.literal("code"), code: z.string().trim().min(3, "Введите код").max(16, "Слишком длинный код") }).strict(),
  z.object({ step: z.literal("password"), password: z.string().min(1, "Введите пароль").max(256, "Слишком длинный пароль") }).strict(),
  z.object({ step: z.literal("cancel") }).strict(),
]);

/**
 * Вход в Telegram-аккаунт с сайта: номер → код → пароль 2FA. Данные идут только
 * на локальный мост (127.0.0.1) и нигде не сохраняются; в ответе — маска номера.
 */
export async function telegramLogin(input: unknown) {
  const data = loginSchema.parse(input);
  type Out = { login: BridgeLogin; connection: BridgeConnection };
  switch (data.step) {
    case "start":
      return bridgeRequest<Out>("POST", "/v1/account/login/start", { phone: data.phone }, 60000);
    case "code":
      return bridgeRequest<Out>("POST", "/v1/account/login/code", { code: data.code }, 60000);
    case "password":
      return bridgeRequest<Out>("POST", "/v1/account/login/password", { password: data.password }, 60000);
    default:
      return bridgeRequest<Out>("POST", "/v1/account/login/cancel", {}, 10000);
  }
}

export async function disconnectTelegram(input: unknown) {
  const data = disconnectSchema.parse(input);
  return bridgeRequest<{ ok: true; revoked: boolean; purged: boolean }>("POST", "/v1/account/logout", { confirm: "LOG_OUT", purge: data.purge ?? false }, 30000);
}
