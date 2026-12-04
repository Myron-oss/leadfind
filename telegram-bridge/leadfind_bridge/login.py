"""Вход в Telegram-аккаунт с сайта (в работающем мосте, без терминала).

Шаги: номер → код из Telegram → (если включена) пароль двухэтапной проверки.

- Номер, phone_code_hash, код и пароль хранятся только в памяти процесса на время
  входа (не дольше 10 минут), не пишутся в БД и в логи и не возвращаются в ответах:
  наружу уходит только маска номера.
- Вход доступен, только когда аккаунт не подключён или сессия отозвана.
  При отозванной сессии старый файл сессии сохраняется рядом с суффиксом
  .revoked-<время>, вход идёт с новым ключом.
- Попытки кода и пароля ограничены (5 + 5), FloodWait не обходится.
- После входа сохраняется только сессия Telethon (права 0600) — как при bridge login.
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, Dict, Optional

import phonenumbers
from telethon import errors as tg_errors

from .models import iso, utcnow
from .tg_ops import TEMPORARY_ERRORS

if TYPE_CHECKING:  # pragma: no cover
    from .service import BridgeService

log = logging.getLogger("leadfind_bridge.login")

LOGIN_STATES = ("not_authorized", "session_revoked")
CODE_TTL_S = 600
MAX_CODE_ATTEMPTS = 5
MAX_PASSWORD_ATTEMPTS = 5
CODE_TYPES = {
    "SentCodeTypeApp": "app",
    "SentCodeTypeSms": "sms",
    "SentCodeTypeCall": "call",
    "SentCodeTypeFlashCall": "call",
    "SentCodeTypeMissedCall": "call",
    "SentCodeTypeEmailCode": "email",
    "SentCodeTypeFragmentSms": "sms",
    "SentCodeTypeFirebaseSms": "sms",
}


class LoginError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra: Any):
        super().__init__(code)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra


def normalize_login_phone(raw: str) -> str:
    """Номер аккаунта для входа: только международный формат, страна не угадывается."""
    text = (raw or "").strip()
    compact = re.sub(r"[\s().\-]", "", text)
    if compact.startswith("00"):
        compact = "+" + compact[2:]
    if not compact.startswith("+"):
        raise LoginError(400, "phone_needs_country_code", "Введите номер с кодом страны, например +380 44 123 45 67")
    try:
        num = phonenumbers.parse(compact, None)
    except phonenumbers.NumberParseException as exc:
        raise LoginError(400, "phone_invalid", "Номер не распознан") from exc
    if not phonenumbers.is_possible_number(num):
        raise LoginError(400, "phone_invalid", "Такого номера не бывает — проверьте цифры")
    return phonenumbers.format_number(num, phonenumbers.PhoneNumberFormat.E164)


def mask_phone(e164: str) -> str:
    try:
        cc = str(phonenumbers.parse(e164, None).country_code)
    except phonenumbers.NumberParseException:
        cc = e164[1:3]
    return f"+{cc} ••• •• {e164[-2:]}"


@dataclass
class LoginState:
    step: str = "idle"  # idle | code_sent | password_required
    phone: Optional[str] = None
    phone_code_hash: Optional[str] = None
    code_type: Optional[str] = None
    expires_at: Optional[datetime] = None
    code_attempts: int = 0
    password_attempts: int = 0

    def __repr__(self) -> str:  # секреты не попадают в repr/логи
        return f"LoginState(step={self.step!r})"


class WebLogin:
    def __init__(self, service: "BridgeService"):
        self.svc = service
        self.state = LoginState()
        self._lock_obj: Optional[asyncio.Lock] = None

    @property
    def _lock(self) -> asyncio.Lock:
        if self._lock_obj is None:
            self._lock_obj = asyncio.Lock()
        return self._lock_obj

    def reset(self) -> None:
        self.state = LoginState()

    def _expired(self) -> bool:
        return self.state.expires_at is not None and self.state.expires_at <= utcnow()

    def available(self) -> bool:
        return self.svc.settings.telegram_configured and self.svc.status.state in LOGIN_STATES

    def view(self) -> Dict[str, Any]:
        if self.state.step != "idle" and (self._expired() or not self.available()):
            self.reset()
        st = self.state
        return {
            "available": self.available(),
            "step": st.step,
            "phoneMasked": mask_phone(st.phone) if st.phone else None,
            "codeType": st.code_type,
            "expiresAt": iso(st.expires_at),
        }

    def _require_available(self) -> None:
        if not self.svc.settings.telegram_configured:
            raise LoginError(409, "not_configured", "В telegram-bridge/.env не заданы TG_API_ID и TG_API_HASH")
        if self.svc.status.state == "connected":
            raise LoginError(409, "already_connected", "Telegram-аккаунт уже подключён")
        if self.svc.status.state not in LOGIN_STATES:
            raise LoginError(409, "login_unavailable", "Мост сейчас подключается — повторите через несколько секунд")

    def _gateway(self):  # type: ignore[no-untyped-def]
        gw = self.svc.gateway
        if gw is None:
            raise LoginError(409, "login_not_started", "Сначала введите номер")
        return gw

    def _map(self, exc: BaseException) -> LoginError:
        if isinstance(exc, LoginError):
            return exc
        if isinstance(exc, tg_errors.FloodWaitError):
            seconds = int(getattr(exc, "seconds", 0) or 0)
            return LoginError(429, "flood_wait", "Telegram просит подождать перед новой попыткой", retryAfter=seconds)
        if isinstance(exc, (tg_errors.PhoneNumberInvalidError, tg_errors.PhoneNumberUnoccupiedError)):
            return LoginError(400, "phone_invalid", "Telegram не нашёл аккаунт с этим номером")
        if isinstance(exc, tg_errors.PhoneNumberBannedError):
            return LoginError(403, "phone_banned", "Этот номер заблокирован в Telegram")
        if isinstance(exc, tg_errors.PhoneNumberFloodError):
            return LoginError(429, "flood_wait", "Слишком много попыток входа — подождите")
        if isinstance(exc, (tg_errors.PhoneCodeInvalidError, tg_errors.PhoneCodeEmptyError)):
            return LoginError(400, "code_invalid", "Неверный код")
        if isinstance(exc, tg_errors.PhoneCodeExpiredError):
            return LoginError(400, "code_expired", "Код устарел — запросите новый")
        if isinstance(exc, tg_errors.PasswordHashInvalidError):
            return LoginError(400, "password_invalid", "Неверный пароль двухэтапной проверки")
        if isinstance(exc, tg_errors.ApiIdInvalidError):
            return LoginError(409, "api_id_invalid", "TG_API_ID / TG_API_HASH не подходят — проверьте telegram-bridge/.env")
        if isinstance(exc, tg_errors.AuthRestartError):
            return LoginError(409, "auth_restart", "Telegram попросил начать вход заново")
        if isinstance(exc, TEMPORARY_ERRORS):
            return LoginError(503, "telegram_unavailable", "Telegram временно недоступен — повторите")
        if isinstance(exc, tg_errors.RPCError):
            return LoginError(502, "telegram_error", "Telegram отклонил вход", telegramCode=type(exc).__name__)
        log.exception("вход: неожиданная ошибка (%s)", type(exc).__name__)
        return LoginError(500, "internal_error", "Внутренняя ошибка моста")

    # ── шаги ────────────────────────────────────────────────────────────────

    async def start(self, phone_raw: str) -> Dict[str, Any]:
        phone = normalize_login_phone(phone_raw)
        async with self._lock:
            self._require_available()
            try:
                gw = await self.svc.prepare_login_gateway()
                sent = await gw.auth_send_code(phone)
            except Exception as exc:  # noqa: BLE001
                self.reset()
                raise self._map(exc) from None
            self.state = LoginState(
                step="code_sent",
                phone=phone,
                phone_code_hash=str(sent["phone_code_hash"]),
                code_type=CODE_TYPES.get(str(sent.get("type")), "app"),
                expires_at=utcnow() + timedelta(seconds=CODE_TTL_S),
            )
            log.info("вход с сайта: код запрошен (%s)", self.state.code_type)
            return self.view()

    async def code(self, code_raw: str) -> Dict[str, Any]:
        code = re.sub(r"\D", "", code_raw or "")
        if not 3 <= len(code) <= 8:
            raise LoginError(400, "code_invalid", "Код — это цифры из сообщения Telegram")
        async with self._lock:
            self._require_available()
            if self.state.step != "code_sent" or self._expired():
                self.reset()
                raise LoginError(409, "login_not_started", "Сначала запросите код")
            self.state.code_attempts += 1
            try:
                await self._gateway().auth_sign_in_code(self.state.phone, code, self.state.phone_code_hash)  # type: ignore[arg-type]
            except tg_errors.SessionPasswordNeededError:
                self.state.step = "password_required"
                self.state.expires_at = utcnow() + timedelta(seconds=CODE_TTL_S)
                log.info("вход с сайта: нужен пароль двухэтапной проверки")
                return self.view()
            except Exception as exc:  # noqa: BLE001
                err = self._map(exc)
                if err.code != "code_invalid" or self.state.code_attempts >= MAX_CODE_ATTEMPTS:
                    self.reset()
                raise err from None
            await self._finish()
            return self.view()

    async def password(self, password: str) -> Dict[str, Any]:
        if not password:
            raise LoginError(400, "password_invalid", "Введите пароль")
        async with self._lock:
            self._require_available()
            if self.state.step != "password_required" or self._expired():
                self.reset()
                raise LoginError(409, "login_not_started", "Сначала введите номер и код")
            self.state.password_attempts += 1
            try:
                await self._gateway().auth_sign_in_password(password)
            except Exception as exc:  # noqa: BLE001
                err = self._map(exc)
                if err.code != "password_invalid" or self.state.password_attempts >= MAX_PASSWORD_ATTEMPTS:
                    self.reset()
                raise err from None
            await self._finish()
            return self.view()

    async def cancel(self) -> Dict[str, Any]:
        async with self._lock:
            was = self.state.step
            self.reset()
            if was != "idle" and self.svc.gateway is not None and self.svc.status.state in LOGIN_STATES:
                await self.svc._safe_disconnect(self.svc.gateway)
            return self.view()

    async def _finish(self) -> None:
        self.reset()
        log.info("вход с сайта выполнен")
        await self.svc.login_succeeded()
