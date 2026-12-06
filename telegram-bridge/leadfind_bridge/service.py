"""Жизненный цикл подключения к Telegram: connect, reconnect с backoff, FloodWait,
отозванная сессия, корректная остановка и обслуживание хранилища."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Callable, Dict, Optional

from telethon import errors as tg_errors

from .ai_adapter import AiAdapter
from .config import Settings
from .core import BridgeCore
from .first_draft import FirstDrafts
from .gateway import TelegramGateway
from .login import WebLogin
from .monitor import Monitor
from .models import AccountInfo, iso, utcnow
from .phone_lookup import PhoneLookup
from .storage import Store
from .tg_ops import SESSION_ERRORS, SessionInvalid

log = logging.getLogger("leadfind_bridge.service")

HEALTH_CHECK_S = 300
MAINTENANCE_S = 3600
BACKOFF_MAX_S = 300

# Состояния подключения, которые видит приложение.
CONNECTION_STATES = (
    "not_configured",  # нет TG_API_ID/TG_API_HASH
    "not_authorized",  # аккаунт не подключён — нужен вход через CLI
    "connecting",
    "connected",
    "reconnecting",
    "flood_wait",
    "session_revoked",  # сессия отозвана в Telegram — нужен повторный вход
    "stopped",
    "error",
)


@dataclass
class ConnectionStatus:
    state: str = "stopped"
    reason: Optional[str] = None
    since: Optional[str] = None
    retry_at: Optional[str] = None


class BridgeService:
    def __init__(
        self,
        settings: Settings,
        store: Store,
        ai: AiAdapter,
        gateway_factory: Callable[[], TelegramGateway],
        *,
        sleep: Callable[[float], Any] = asyncio.sleep,
    ):
        self.settings = settings
        self.store = store
        self.ai = ai
        self._factory = gateway_factory
        self._sleep = sleep
        self.gateway: Optional[TelegramGateway] = None
        self.account: Optional[AccountInfo] = None
        self.status = ConnectionStatus()
        self._stop_obj: Optional[asyncio.Event] = None
        self._session_invalid: Optional[str] = None
        self._task: Optional["asyncio.Task[None]"] = None
        self._aux: list = []
        self.core = BridgeCore(store, ai, settings, sleep=sleep, on_session_invalid=self._mark_session_invalid)
        self.store.configure(history_limit=settings.history_limit)
        # Проверка телефонов лидов и первые черновики. Работают в фоне; HTTP только ставит задачи.
        self.lookup = PhoneLookup(store, settings, lambda: self.core)
        self.first_drafts = FirstDrafts(store, self.lookup, settings, ai, lambda: self.core)
        self.lookup.first_drafts = self.first_drafts
        self.login = WebLogin(self)
        self.monitor = Monitor(store, self.core)
        self._auth_obj: Optional[asyncio.Event] = None

    @property
    def _stop(self) -> asyncio.Event:
        # Создаётся внутри цикла uvicorn: в Python 3.9 Event привязан к циклу создания.
        if self._stop_obj is None:
            self._stop_obj = asyncio.Event()
        return self._stop_obj

    @property
    def _auth_done(self) -> asyncio.Event:
        if self._auth_obj is None:
            self._auth_obj = asyncio.Event()
        return self._auth_obj

    async def _wait_auth_or_stop(self) -> bool:
        """Ждёт входа с сайта или остановки. True — вход выполнен, цикл подключения продолжается."""
        stop_t = asyncio.ensure_future(self._stop.wait())
        auth_t = asyncio.ensure_future(self._auth_done.wait())
        try:
            await asyncio.wait({stop_t, auth_t}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in (stop_t, auth_t):
                t.cancel()
        self._auth_done.clear()
        return not self._stop.is_set()

    # ── состояние ───────────────────────────────────────────────────────────

    def _set(self, state: str, reason: Optional[str] = None, retry_at: Optional[str] = None) -> None:
        if self.status.state != state or self.status.reason != reason:
            log.info("подключение: %s%s", state, f" ({reason})" if reason else "")
            self.store.add_event("connection_state", account_id=self.account.id if self.account else None, data={"state": state, "reason": reason})
        self.status = ConnectionStatus(state=state, reason=reason, since=iso(utcnow()), retry_at=retry_at)

    def _mark_session_invalid(self, code: str) -> None:
        self._session_invalid = code
        self.core.online = False
        gw = self.gateway
        if gw is not None:
            asyncio.ensure_future(self._safe_disconnect(gw))

    async def _safe_disconnect(self, gw: TelegramGateway) -> None:
        try:
            await gw.disconnect()
        except Exception:  # noqa: BLE001
            log.debug("ошибка при отключении", exc_info=True)

    async def _sleep_or_stop(self, seconds: float) -> None:
        try:
            await asyncio.wait_for(self._stop.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass

    def snapshot(self) -> Dict[str, Any]:
        return {
            "state": self.status.state,
            "reason": self.status.reason,
            "since": self.status.since,
            "retryAt": self.status.retry_at,
            "account": (
                {"id": self.account.id, "firstName": self.account.first_name, "username": self.account.username}
                if self.account and self.status.state == "connected"
                else None
            ),
        }

    # ── запуск/остановка ────────────────────────────────────────────────────

    async def start(self) -> None:
        self._stop.clear()
        self._task = asyncio.ensure_future(self._run())
        self._aux.append(asyncio.ensure_future(self._maintenance()))
        self._aux.append(asyncio.ensure_future(self.lookup.run()))
        self._aux.append(asyncio.ensure_future(self.monitor.run()))

    async def stop(self) -> None:
        self._stop.set()
        self.lookup.stop()
        await self.first_drafts.stop()
        await self.core.stop()
        for t in self._aux:
            t.cancel()
        if self.gateway is not None:
            await self._safe_disconnect(self.gateway)
        if self._task is not None:
            try:
                await asyncio.wait_for(self._task, timeout=10)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self._task.cancel()
        await asyncio.gather(*self._aux, return_exceptions=True)
        await self.ai.aclose()
        self.core.online = False
        self._set("stopped")

    async def _maintenance(self) -> None:
        while not self._stop.is_set():
            try:
                removed = self.store.purge(self.settings.retention_days, self.settings.events_max_rows)
                if any(removed.values()):
                    log.info("очистка по сроку хранения: %s", removed)
            except Exception:  # noqa: BLE001
                log.exception("ошибка обслуживания хранилища")
            await self._sleep_or_stop(MAINTENANCE_S)

    async def _health(self, gw: TelegramGateway) -> None:
        """Периодическая проверка сессии: отзыв сессии обнаруживается и без входящих событий."""
        while not self._stop.is_set():
            await self._sleep_or_stop(HEALTH_CHECK_S)
            if self._stop.is_set() or not self.core.online:
                return
            try:
                await self.core.ops.call("health", gw.get_me)
            except SessionInvalid:
                return
            except Exception as exc:  # noqa: BLE001
                log.info("проверка сессии не удалась (%s)", type(exc).__name__)

    async def _run(self) -> None:
        if not self.settings.telegram_configured:
            self._set("not_configured", "TG_API_ID/TG_API_HASH не заданы")
            return
        backoff = 1.0
        first = True
        while not self._stop.is_set():
            if self.gateway is None:
                self.gateway = self._factory()
                self.gateway.set_handlers(self.core.handle_message, self.core.handle_draft_update)
            gw = self.gateway
            self.core.gateway = gw
            gw.on_monitor_message = self.monitor.handle_message
            self._session_invalid = None
            self._set("connecting" if first else "reconnecting")
            first = False
            health: Optional["asyncio.Task[None]"] = None
            try:
                await gw.connect()
                if not await gw.is_authorized():
                    await self._safe_disconnect(gw)
                    self._set("not_authorized", "Подключите аккаунт: Настройки → Интеграции (или bridge login)")
                    if not await self._wait_auth_or_stop():
                        break
                    first = True
                    continue
                self.account = await gw.get_me()
                self.core.online = True
                self._set("connected")
                backoff = 1.0
                await self.core.on_connected(self.account)
                await self.monitor.on_connected()
                self.lookup.wake()  # очередь проверки телефонов продолжается после (пере)подключения
                self.first_drafts.resume(self.account.id)
                health = asyncio.ensure_future(self._health(gw))
                await gw.run_until_disconnected()
                self.core.online = False
                if self._session_invalid:
                    raise SessionInvalid(self._session_invalid)
                if self._stop.is_set():
                    break
                self._set("reconnecting", "disconnected")
            except (SessionInvalid,) + SESSION_ERRORS as exc:  # type: ignore[misc]
                self.core.online = False
                code = exc.code if isinstance(exc, SessionInvalid) else type(exc).__name__
                await self._safe_disconnect(gw)
                self._set("session_revoked", code)
                # Повторов нет: без нового входа (с сайта или bridge login) сессия не восстановится.
                if not await self._wait_auth_or_stop():
                    break
                first = True
                continue
            except tg_errors.FloodWaitError as exc:
                self.core.online = False
                seconds = int(getattr(exc, "seconds", 60) or 60)
                self._set("flood_wait", None, iso(utcnow() + timedelta(seconds=seconds)))
                await self._safe_disconnect(gw)
                await self._sleep_or_stop(seconds + 1)
            except (OSError, ConnectionError, asyncio.TimeoutError) as exc:
                self.core.online = False
                self._set("reconnecting", f"network:{type(exc).__name__}", iso(utcnow() + timedelta(seconds=backoff)))
                await self._safe_disconnect(gw)
                await self._sleep_or_stop(backoff)
                backoff = min(backoff * 2, BACKOFF_MAX_S)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self.core.online = False
                log.exception("неожиданная ошибка подключения")
                self._set("error", type(exc).__name__, iso(utcnow() + timedelta(seconds=backoff)))
                await self._safe_disconnect(gw)
                await self._sleep_or_stop(backoff)
                backoff = min(backoff * 2, BACKOFF_MAX_S)
            finally:
                if health is not None:
                    health.cancel()

    # ── вход с сайта ────────────────────────────────────────────────────────

    def _session_file(self):  # type: ignore[no-untyped-def]
        return self.settings.session_path.with_name(self.settings.session_path.name + ".session")

    async def prepare_login_gateway(self) -> TelegramGateway:
        """Новый клиент для входа. Отозванная сессия сохраняется рядом и не используется."""
        old = self.gateway
        if old is not None:
            await self._safe_disconnect(old)
        if self.status.state == "session_revoked":
            f = self._session_file()
            if f.exists():
                backup = f.with_name(f.name + ".revoked-" + utcnow().strftime("%Y%m%d-%H%M%S"))
                f.rename(backup)
                backup.chmod(0o600)
            journal = f.with_name(f.name + "-journal")
            if journal.exists():
                journal.unlink()
        gw = self._factory()
        gw.set_handlers(self.core.handle_message, self.core.handle_draft_update)
        self.gateway = gw
        self.core.gateway = gw
        await gw.connect()
        return gw

    async def login_succeeded(self) -> None:
        """Вход выполнен: цикл подключения продолжает работу (или запускается заново после logout)."""
        gw = self.gateway
        if gw is not None:
            await self._safe_disconnect(gw)
        f = self._session_file()
        if f.exists():
            f.chmod(0o600)
        self.store.add_event("account_login", data={"via": "web"})
        if self._task is None or self._task.done():
            self._stop.clear()
            self.first_drafts.restart()
            self._task = asyncio.ensure_future(self._run())
            self._aux = [t for t in self._aux if not t.done()]
            self._aux.append(asyncio.ensure_future(self._maintenance()))
            self._aux.append(asyncio.ensure_future(self.lookup.run()))
        else:
            self._auth_done.set()

    # ── отключение аккаунта ─────────────────────────────────────────────────

    async def log_out(self, purge: bool) -> Dict[str, Any]:
        """Явное действие пользователя: отзыв текущей сессии (auth.logOut)."""
        revoked = False
        gw = self.gateway
        self._stop.set()  # цикл подключения не должен переподключаться во время выхода
        self.lookup.stop()
        await self.first_drafts.stop()
        await self.core.stop()
        self.core = BridgeCore(self.store, self.ai, self.settings, sleep=self._sleep, on_session_invalid=self._mark_session_invalid)
        if gw is not None:
            try:
                revoked = bool(await asyncio.wait_for(gw.log_out(), timeout=20))
            except Exception as exc:  # noqa: BLE001
                log.warning("не удалось отозвать сессию через Telegram (%s)", type(exc).__name__)
        # Дождаться выхода цикла подключения: иначе следующий вход с сайта может
        # застать его «ещё живым» и не перезапустить (гонка видна на Windows).
        task = self._task
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=5)
            except Exception:  # noqa: BLE001 — таймаут или ошибка цикла не мешают выходу
                pass
        # Файл сессии удаляем в любом случае: локально мост больше не сможет войти.
        for suffix in (".session", ".session-journal"):
            p = self.settings.session_path.with_name(self.settings.session_path.name + suffix)
            if p.exists():
                p.unlink()
        self.store.clear_account()
        if purge:
            self.store.purge_all_conversations()
        self.store.add_event("account_logged_out", data={"revoked": revoked, "purged": purge})
        self.account = None
        self.login.reset()
        self._set("not_authorized", "Аккаунт отключён. Подключить снова: Настройки → Интеграции")
        return {"revoked": revoked, "purged": purge}
