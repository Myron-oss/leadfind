// Типы и подписи Telegram-моста для интерфейса. Без серверных импортов и секретов.

export type TgConnectionState =
  | "not_configured"
  | "not_authorized"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "flood_wait"
  | "session_revoked"
  | "stopped"
  | "error";

export interface TgLogin {
  available: boolean;
  step: "idle" | "code_sent" | "password_required";
  phoneMasked: string | null;
  codeType: string | null;
  expiresAt: string | null;
}

export type TgStatus =
  | { bridge: "offline" | "not_set_up"; connection: null; ai: null; login?: null }
  | {
      bridge: "online";
      connection: { state: TgConnectionState; reason: string | null; since: string | null; retryAt: string | null; account: { id: number; firstName: string; username: string | null } | null };
      ai: { configured: boolean };
      login: TgLogin | null;
    };

export type TgDialogState =
  | "idle"
  | "generating"
  | "draft_ready"
  | "draft_written"
  | "draft_conflict"
  | "draft_user_edited"
  | "stale"
  | "sent_ai_draft"
  | "user_replied"
  | "error";

export interface TgDialog {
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
  state: TgDialogState;
  stateReason: string | null;
  stateAt: string;
  retryAt: string | null;
}

export interface TgDraft {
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
}

export interface TgMessage {
  id: number;
  direction: "in" | "out";
  text: string;
  hasMedia: boolean;
  date: string;
  editedAt: string | null;
}

export interface ClientTelegramView {
  status: TgStatus;
  dialog: TgDialog | null;
  draft: TgDraft | null;
  messages: TgMessage[];
}

export interface TgCandidate {
  peerId: number;
  title: string;
  username: string | null;
  lastMessageAt: string | null;
  boundBusinessId: number | null;
}

export interface TelegramOverview {
  status: TgStatus;
  dialogs: { businessId: number; state: TgDialogState; stateReason: string | null; aiEnabled: boolean; awaitingReply: boolean; openUrl: string }[];
}

/** Короткая подпись подключения + что сделать. */
export function connectionLabel(status: TgStatus | null): { label: string; hint?: string; ok: boolean; busy?: boolean } {
  if (!status) return { label: "Проверяем…", ok: false, busy: true };
  if (status.bridge === "not_set_up") return { label: "Мост не установлен", hint: "Установите и запустите telegram-bridge — инструкция в telegram-bridge/README.md", ok: false };
  if (status.bridge !== "online") return { label: "Мост не запущен", hint: "Запустите: telegram-bridge/bin/bridge start", ok: false };
  const c = status.connection;
  switch (c.state) {
    case "connected":
      return { label: c.account?.firstName ? `Подключён: ${c.account.firstName}` : "Подключён", ok: true };
    case "connecting":
      return { label: "Подключение…", ok: false, busy: true };
    case "reconnecting":
      return { label: "Переподключение…", hint: "Мост повторит попытку сам", ok: false, busy: true };
    case "not_configured":
      return { label: "Не настроен", hint: "Укажите TG_API_ID и TG_API_HASH в telegram-bridge/.env", ok: false };
    case "not_authorized":
      return { label: "Аккаунт не подключён", hint: "Подключите аккаунт: Настройки → Интеграции → «Подключить Telegram»", ok: false };
    case "session_revoked":
      return { label: "Сессия отозвана", hint: "Telegram завершил сеанс моста. Войдите заново: Настройки → Интеграции", ok: false };
    case "flood_wait":
      return { label: "Пауза по требованию Telegram", hint: c.retryAt ? `Продолжим после ${new Date(c.retryAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}` : undefined, ok: false, busy: true };
    case "stopped":
      return { label: "Мост остановлен", ok: false };
    default:
      return { label: "Ошибка подключения", hint: "Проверьте журнал моста", ok: false };
  }
}

const REASON: Record<string, string> = {
  ai_not_configured: "AI ещё не подключён — черновик не готовится",
  flood_wait: "Telegram попросил подождать — повторим автоматически",
  telegram_unavailable: "Telegram временно недоступен — повторим автоматически",
  telegram_offline: "Telegram не подключён — запишем, когда соединение восстановится",
  session_invalid: "Сессия Telegram недействительна — нужен повторный вход",
  internal_error: "Внутренняя ошибка моста — подробности в журнале",
  ai_timeout: "AI не ответил вовремя — повторим",
  ai_unreachable: "AI-сервис недоступен — повторим",
  new_message: "Пришло новое сообщение — готовим ответ заново",
  user_replied: "Вы уже ответили",
  history_changed: "Переписка изменилась",
  ai_disabled: "AI для диалога выключен",
  user_draft_present: "В поле ввода Telegram ваш текст — мы его не трогали",
  changed_after_write: "Черновик в Telegram изменился сразу после записи",
};

export function reasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (REASON[reason]) return REASON[reason];
  if (reason.startsWith("ai_http_")) return `AI-сервис ответил ошибкой ${reason.slice(8)}`;
  if (reason.startsWith("telegram_")) return "Telegram отклонил операцию";
  return null;
}

/** Состояние диалога: важно не путать «записан в Telegram» и «отправлено». */
export const DIALOG_STATE_LABEL: Record<TgDialogState, string> = {
  idle: "Ожидание",
  generating: "Ответ готовится",
  draft_ready: "Черновик готов",
  draft_written: "Черновик в Telegram",
  draft_conflict: "Конфликт черновика",
  draft_user_edited: "Черновик изменён вами",
  stale: "Результат устарел",
  sent_ai_draft: "Вы отправили черновик",
  user_replied: "Вы ответили сами",
  error: "Ошибка",
};

// ── Проверка телефона лида в Telegram ───────────────────────────────────────

export type PhoneLookupStatus = "not_checked" | "queued" | "resolved" | "unresolved" | "invalid_phone" | "rate_limited" | "error";

/** Подписи состояний. «Не удалось определить» ≠ «у номера нет Telegram». */
export const PHONE_STATUS_LABEL: Record<PhoneLookupStatus, string> = {
  not_checked: "Telegram не проверен",
  queued: "Проверка в очереди",
  resolved: "Аккаунт найден",
  unresolved: "Не удалось определить",
  error: "Не удалось определить",
  invalid_phone: "Нужно уточнить номер",
  rate_limited: "Проверка отложена",
};

export type BindingStatus = "suggested" | "confirmed" | "rejected" | "stale" | "removed";

export interface LeadBinding {
  id: number;
  status: BindingStatus;
  matchSource: "phone_lookup" | "manual_dialog";
  telegramUserId: number;
  username: string | null;
  displayName: string | null;
  openUrl: string | null;
  phoneE164: string | null;
  confirmedByUser: boolean;
  createdAt: string;
  confirmedAt: string | null;
  endedAt: string | null;
  endReason: string | null;
}

export type FirstDraftStatus =
  | "queued"
  | "generating"
  | "ready"
  | "pending"
  | "written"
  | "conflict"
  | "skipped"
  | "stale"
  | "cancelled"
  | "blocked"
  | "error"
  | "sent"
  | "user_edited"
  | "superseded";

export interface LeadPhoneView {
  businessId: number;
  status: PhoneLookupStatus;
  phone: {
    raw: string | null;
    override: string | null;
    e164: string | null;
    extension: string | null;
    region: string | null;
    regionSource: string | null;
    status: "ok" | "missing" | "ambiguous" | "invalid";
    reason: string | null;
  } | null;
  telegramEnabled: boolean;
  draftsEnabled: boolean;
  check: {
    status: string;
    queued: boolean;
    source: string;
    checkedAt: string | null;
    expiresAt: string | null;
    expired: boolean;
    retryAfter: string | null;
    retryAllowedAt: string | null;
    errorCode: string | null;
    profile: { telegramUserId: number; username: string | null; displayName: string | null; openUrl: string | null } | null;
  } | null;
  binding: LeadBinding | null;
  previousBinding: LeadBinding | null;
  canEnableDrafts: boolean;
  firstDraft: { id: number; status: FirstDraftStatus; reason: string | null; text: string | null; offerVersion: string; retryAt: string | null; updatedAt: string } | null;
}

export interface ClientPhoneView {
  status: TgStatus;
  lead: LeadPhoneView | null;
}

export interface PhoneListItem {
  businessId: number;
  status: PhoneLookupStatus;
  bindingStatus: BindingStatus | null;
  openUrl: string | null;
}

export interface BindingHistoryItem {
  bindingId: number;
  event: string;
  fromStatus: string | null;
  toStatus: string;
  reason: string | null;
  at: string;
  telegramUserId: number;
  matchSource: "phone_lookup" | "manual_dialog";
  displayName: string | null;
  username: string | null;
}

const PHONE_REASON: Record<string, string> = {
  no_phone: "В карточке нет телефона.",
  country_unknown: "Номер без кода страны, а страны нет в адресе карточки.",
  unparseable: "Номер не распознан.",
  not_valid: "Такого номера нет в плане нумерации.",
  not_valid_for_country: "Номер не подходит для страны из адреса.",
  too_long: "Вместо номера слишком длинная строка.",
};

export function phoneReasonText(reason: string | null | undefined): string | null {
  return reason ? PHONE_REASON[reason] ?? null : null;
}

const CHECK_REASON: Record<string, string> = {
  not_returned_for_account: "Через ваш аккаунт найти не удалось. Это не значит, что у номера нет Telegram: человек мог скрыть поиск по номеру.",
  own_account: "Это номер вашего собственного аккаунта.",
  bot_account: "Номер принадлежит боту.",
  telegram_phone_invalid: "Telegram не принял этот номер — проверьте его.",
  telegram_unavailable: "Telegram был недоступен — повторите позже.",
  session_invalid: "Сессия Telegram недействительна — нужен повторный вход.",
  flood_wait: "Telegram попросил подождать — проверка продолжится сама.",
  internal_error: "Внутренняя ошибка моста — подробности в журнале.",
};

export function checkReasonText(code: string | null | undefined): string | null {
  if (!code) return null;
  if (CHECK_REASON[code]) return CHECK_REASON[code];
  if (code.startsWith("telegram_")) return "Telegram отклонил запрос — повторите позже.";
  return null;
}

export const BINDING_END_REASON: Record<string, string> = {
  phone_changed: "Телефон клиента изменился — прежняя привязка устарела",
  lookup_changed: "Повторная проверка вернула другой аккаунт",
  lookup_unresolved: "Повторная проверка не нашла аккаунт",
  user_corrected: "Вы указали другой диалог",
  user_removed: "Вы удалили привязку",
};

export const FIRST_DRAFT_LABEL: Record<FirstDraftStatus, string> = {
  queued: "Черновик в очереди",
  generating: "Черновик готовится…",
  ready: "Черновик готов",
  pending: "Запишем в Telegram, когда станет доступен",
  written: "Черновик в поле ввода Telegram — проверьте и отправьте сами",
  conflict: "В поле ввода Telegram ваш текст — мы его не трогали",
  skipped: "Первый черновик не нужен",
  stale: "Результат устарел",
  cancelled: "Подготовка отменена",
  blocked: "Черновик не создан",
  error: "Черновик не подготовлен",
  sent: "Вы отправили этот черновик",
  user_edited: "Вы изменили черновик в Telegram",
  superseded: "Вы ответили своим текстом",
};

const FIRST_DRAFT_REASON: Record<string, string> = {
  dialog_has_history: "С этим человеком уже есть переписка — это не первое обращение.",
  ai_skipped: "AI решил не предлагать текст.",
  ai_not_configured: "AI ещё не подключён к мосту.",
  peer_bound_to_other_business: "Этот аккаунт Telegram уже привязан к диалогу другого клиента (например, филиала).",
  business_has_other_dialog: "К клиенту уже привязан другой диалог Telegram.",
  user_draft_present: "Предложение сохранено здесь — его можно скопировать.",
  user_replied: "Вы уже написали в этот диалог сами.",
  new_message: "В диалоге появилось сообщение.",
  drafts_disabled: "Вы выключили подготовку черновиков.",
  phone_changed: "Телефон клиента изменился.",
  binding_removed: "Привязка удалена.",
  telegram_offline: "Telegram не подключён.",
  flood_wait: "Telegram попросил подождать — повторим автоматически.",
};

export function firstDraftReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (FIRST_DRAFT_REASON[reason]) return FIRST_DRAFT_REASON[reason];
  if (reason.startsWith("ai_http_") || reason === "ai_unreachable" || reason === "ai_timeout") return "AI-сервис не ответил — повторим автоматически.";
  return reasonText(reason);
}
