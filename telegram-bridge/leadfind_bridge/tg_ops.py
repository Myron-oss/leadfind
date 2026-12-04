"""Вызовы Telegram с ограниченными повторами.

FloodWait не обходится: мост ждёт ровно столько, сколько требует Telegram, и
только если ожидание не превышает порог; иначе операция откладывается целиком.
Отозванная сессия не повторяется — о ней сообщается сервису.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Awaitable, Callable, Optional, TypeVar

from telethon import errors as tg_errors

log = logging.getLogger("leadfind_bridge.telegram")

T = TypeVar("T")
Sleep = Callable[[float], Awaitable[None]]

SESSION_ERRORS = (tg_errors.UnauthorizedError, tg_errors.AuthKeyError)
TEMPORARY_ERRORS = (tg_errors.ServerError, tg_errors.TimedOutError, ConnectionError, OSError, asyncio.TimeoutError)


class SessionInvalid(Exception):
    """Сессия отозвана/недействительна — нужен повторный вход."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class FloodWaitTooLong(Exception):
    def __init__(self, seconds: int):
        super().__init__(f"flood_wait_{seconds}")
        self.seconds = seconds


class TemporaryTelegramError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class PermanentTelegramError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class TelegramOps:
    def __init__(
        self,
        *,
        flood_wait_max_s: int = 300,
        attempts: int = 3,
        sleep: Sleep = asyncio.sleep,
        on_session_invalid: Optional[Callable[[str], None]] = None,
    ):
        self.flood_wait_max_s = flood_wait_max_s
        self.attempts = attempts
        self.sleep = sleep
        self.on_session_invalid = on_session_invalid

    async def call(self, op: str, fn: Callable[[], Awaitable[T]]) -> T:
        attempt = 0
        while True:
            attempt += 1
            try:
                return await fn()
            except tg_errors.FloodWaitError as exc:
                seconds = int(getattr(exc, "seconds", 0) or 0)
                if seconds > self.flood_wait_max_s or attempt >= self.attempts:
                    log.warning("FloodWait %ss на операции %s — операция отложена", seconds, op)
                    raise FloodWaitTooLong(seconds) from exc
                log.info("FloodWait %ss на операции %s — ждём", seconds, op)
                await self.sleep(seconds + 1)
            except SESSION_ERRORS as exc:
                code = type(exc).__name__
                log.warning("сессия Telegram недействительна (%s) на операции %s", code, op)
                if self.on_session_invalid:
                    self.on_session_invalid(code)
                raise SessionInvalid(code) from exc
            except TEMPORARY_ERRORS as exc:
                if attempt >= self.attempts:
                    raise TemporaryTelegramError(type(exc).__name__) from exc
                delay = min(2 ** attempt, 30)
                log.info("временная ошибка Telegram (%s) на %s, повтор через %ss", type(exc).__name__, op, delay)
                await self.sleep(delay)
            except tg_errors.RPCError as exc:
                raise PermanentTelegramError(type(exc).__name__) from exc
