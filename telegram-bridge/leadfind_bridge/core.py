"""Ядро моста: приём сообщений, очередь с debounce, генерация и безопасная запись черновика.

Правила:
- обрабатываются только явно привязанные диалоги текущего аккаунта;
- внутри диалога всё последовательно (один worker и блокировка на диалог);
- контекст собирается только из сообщений этого диалога;
- результат AI применяется, только если переписка не изменилась (rev);
- черновик в Telegram перезаписывается автоматически, только если он пуст или
  это неизменённый черновик самого моста; иначе — конфликт, текст остаётся в приложении;
- отправки нет: «отправлено» фиксируется только по настоящему исходящему событию.
"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import timedelta
from typing import Any, Awaitable, Callable, Dict, List, Optional

from .ai_adapter import AiAdapter, AiError, AiNotConfigured, AiRequest
from .config import Settings
from .gateway import TelegramGateway
from .models import AccountInfo, DraftSnapshot, PeerRef, TgMessage, iso, text_hash, utcnow
from .storage import Store
from .tg_ops import FloodWaitTooLong, PermanentTelegramError, SessionInvalid, TelegramOps, TemporaryTelegramError

log = logging.getLogger("leadfind_bridge.core")

MAX_GENERATION_ATTEMPTS = 4
Sleep = Callable[[float], Awaitable[None]]

# Состояния диалога, которые видит приложение.
DIALOG_STATES = (
    "idle",
    "generating",  # ответ готовится
    "draft_ready",  # черновик готов (ещё не записан в Telegram)
    "draft_written",  # черновик записан в поле ввода Telegram
    "draft_conflict",  # в Telegram пользовательский текст — не перезаписываем
    "draft_user_edited",  # пользователь изменил черновик моста в Telegram
    "stale",  # результат устарел
    "sent_ai_draft",  # пользователь сам отправил текст черновика моста
    "user_replied",  # пользователь ответил своим текстом
    "error",
)


class BridgeCore:
    def __init__(
        self,
        store: Store,
        ai: AiAdapter,
        settings: Settings,
        *,
        gateway: Optional[TelegramGateway] = None,
        sleep: Sleep = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
        on_session_invalid: Optional[Callable[[str], None]] = None,
    ):
        self.store = store
        self.ai = ai
        self.settings = settings
        self.gateway = gateway
        self.sleep = sleep
        self.clock = clock
        self.online = False
        self.ops = TelegramOps(flood_wait_max_s=settings.flood_wait_max_s, sleep=sleep, on_session_invalid=on_session_invalid)
        self._locks: Dict[int, asyncio.Lock] = {}
        self._deadline: Dict[int, float] = {}
        self._first: Dict[int, float] = {}
        self._tasks: Dict[int, "asyncio.Task[None]"] = {}
        self._timers: Dict[int, "asyncio.Task[None]"] = {}
        self._sem_obj: Optional[asyncio.Semaphore] = None
        self._stopping = False

    # ── служебное ───────────────────────────────────────────────────────────

    @property
    def _sem(self) -> asyncio.Semaphore:
        # Примитивы asyncio создаются внутри работающего цикла (Python 3.9 привязывает их к циклу).
        if self._sem_obj is None:
            self._sem_obj = asyncio.Semaphore(self.settings.max_concurrent_ai)
        return self._sem_obj

    def lock(self, dialog_id: int) -> asyncio.Lock:
        lk = self._locks.get(dialog_id)
        if lk is None:
            lk = self._locks[dialog_id] = asyncio.Lock()
        return lk

    def _dialog(self, dialog_id: int) -> Optional[Dict[str, Any]]:
        return self.store.get_dialog(dialog_id, self.store.account_id)

    @staticmethod
    def needs_reply(d: Dict[str, Any]) -> bool:
        return bool(d["ai_enabled"]) and int(d["last_incoming_id"]) > int(d["last_outgoing_id"])

    @staticmethod
    def peer(d: Dict[str, Any]) -> PeerRef:
        return PeerRef(peer_id=int(d["peer_id"]), access_hash=int(d["access_hash"]))

    async def stop(self) -> None:
        self._stopping = True
        tasks = list(self._tasks.values()) + list(self._timers.values())
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        self._timers.clear()

    async def idle(self) -> None:
        """Для тестов: дождаться, пока все очереди диалогов опустеют."""
        while True:
            pending = [t for t in self._tasks.values() if not t.done()]
            if not pending:
                return
            await asyncio.gather(*pending, return_exceptions=True)

    # ── входящие события Telegram ───────────────────────────────────────────

    async def handle_message(self, msg: TgMessage, edited: bool) -> None:
        account_id = self.store.account_id
        dialog = self.store.dialog_by_peer(account_id, msg.peer_id)
        if dialog is None:
            return  # диалог не выбран пользователем — не сохраняем и не обрабатываем
        result = self.store.ingest_message(dialog, msg, edited=edited)
        if result.kind == "duplicate":
            return
        log.info("диалог %s: %s сообщение %s (%s, %s симв.)", dialog["id"], result.kind, msg.message_id, result.direction, len(msg.text or ""))
        if result.kind == "new" and result.direction == "out":
            self._on_outgoing(dialog, msg)
        fresh = self._dialog(dialog["id"])
        if fresh and self.needs_reply(fresh):
            self.schedule(fresh["id"])

    def _on_outgoing(self, dialog: Dict[str, Any], msg: TgMessage) -> None:
        """Исходящее сообщение пользователя: фиксируем факт отправки, но не отвечаем самим себе."""
        draft = self.store.draft(dialog["id"])
        sent_hash = text_hash(msg.text)
        if draft and draft["status"] in ("written", "user_edited") and draft["written_hash"] and sent_hash == draft["written_hash"]:
            self.store.mark_draft(dialog["id"], "sent", sent_message_id=msg.message_id)
            self.store.add_event(
                "ai_draft_sent_by_user",
                idem_key=f"sent:{dialog['id']}:{msg.message_id}",
                account_id=dialog["account_id"],
                dialog_id=dialog["id"],
                business_id=dialog["business_id"],
                message_id=msg.message_id,
            )
            self.store.set_state(dialog, "sent_ai_draft")
            return
        if draft and draft["status"] in ("ready", "written", "conflict", "user_edited"):
            self.store.mark_draft(dialog["id"], "superseded")
        self.store.add_event(
            "user_replied",
            idem_key=f"replied:{dialog['id']}:{msg.message_id}",
            account_id=dialog["account_id"],
            dialog_id=dialog["id"],
            business_id=dialog["business_id"],
            message_id=msg.message_id,
            data={"usedBridgeDraft": False},
        )
        self.store.set_state(dialog, "user_replied")

    async def handle_draft_update(self, peer_id: int, snap: DraftSnapshot) -> None:
        """Telegram сообщил об изменении черновика (другое устройство/клиент)."""
        dialog = self.store.dialog_by_peer(self.store.account_id, peer_id)
        if dialog is None:
            return
        draft = self.store.draft(dialog["id"])
        if not draft or draft["status"] != "written":
            return
        h = snap.hash
        if h is None or h in (draft["written_hash"], draft["text_hash"]):
            return  # пустой (например, после отправки) или наш собственный текст
        self.store.mark_draft(dialog["id"], "user_edited")
        self.store.set_state(dialog, "draft_user_edited")

    # ── очередь и debounce ──────────────────────────────────────────────────

    def schedule(self, dialog_id: int, delay_s: Optional[float] = None) -> None:
        if self._stopping:
            return
        now = self.clock()
        if delay_s is None:
            first = self._first.setdefault(dialog_id, now)
            self._deadline[dialog_id] = min(now + self.settings.debounce_ms / 1000, first + self.settings.debounce_max_ms / 1000)
        else:
            self._deadline[dialog_id] = now + delay_s
        task = self._tasks.get(dialog_id)
        if task is None or task.done():
            self._tasks[dialog_id] = asyncio.ensure_future(self._worker(dialog_id))

    def schedule_retry(self, dialog_id: int, delay_s: float) -> None:
        """Отложенный повтор (FloodWait, временная ошибка) без занятого worker."""
        if self._stopping:
            return
        old = self._timers.pop(dialog_id, None)
        if old:
            old.cancel()

        async def fire() -> None:
            await self.sleep(delay_s)
            self._timers.pop(dialog_id, None)
            self.schedule(dialog_id, 0)

        self._timers[dialog_id] = asyncio.ensure_future(fire())

    async def _worker(self, dialog_id: int) -> None:
        try:
            while not self._stopping and dialog_id in self._deadline:
                while True:
                    delay = self._deadline.get(dialog_id, 0) - self.clock()
                    if delay <= 0:
                        break
                    await self.sleep(delay)
                self._deadline.pop(dialog_id, None)
                self._first.pop(dialog_id, None)
                async with self._sem:
                    async with self.lock(dialog_id):
                        again = await self._process(dialog_id)
                if again and dialog_id not in self._deadline:
                    self._deadline[dialog_id] = self.clock()
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("worker диалога %s остановлен из-за ошибки", dialog_id)
            d = self._dialog(dialog_id)
            if d:
                self.store.set_state(d, "error", "internal_error")

    # ── генерация ───────────────────────────────────────────────────────────

    async def _process(self, dialog_id: int) -> bool:
        """Один шаг для диалога. True — нужно сразу повторить (переписка изменилась)."""
        d = self._dialog(dialog_id)
        if d is None or not self.needs_reply(d):
            return False

        gen = self.store.generation(dialog_id, d["rev"])
        if gen and gen["status"] in ("done", "skipped"):
            draft = self.store.draft(dialog_id)
            if draft and draft["status"] == "ready" and draft["based_on_rev"] == d["rev"]:
                await self.write_draft(d, draft, mode="if_safe")
            return False
        if gen and gen["status"] in ("error", "running"):
            if gen["error_code"] == "ai_not_configured" and not self.ai.configured:
                return False
            if gen["error_code"] != "ai_not_configured" and gen["attempts"] >= MAX_GENERATION_ATTEMPTS:
                return False

        gen = self.store.start_generation(d)
        self.store.set_state(d, "generating")
        ctx = self.store.context(dialog_id, self.settings.context_messages)
        trigger = [int(m["message_id"]) for m in ctx if m["direction"] == "in" and int(m["message_id"]) > int(d["last_outgoing_id"])]
        request = AiRequest(
            request_id=f"{d['account_id']}:{d['id']}:{d['rev']}",
            account_id=int(d["account_id"]),
            dialog_id=int(d["id"]),
            peer_id=int(d["peer_id"]),
            business_id=int(d["business_id"]),
            rev=int(d["rev"]),
            last_incoming_message_id=int(d["last_incoming_id"]),
            trigger_message_ids=trigger,
            settings_ref=self.settings.ai_settings_ref,
            messages=[
                {
                    "id": int(m["message_id"]),
                    "direction": m["direction"],
                    "text": m["text"],
                    "hasMedia": bool(m["has_media"]),
                    "date": m["date"],
                    "edited": m["edit_date"] is not None,
                }
                for m in ctx
            ],
        )
        try:
            result = await asyncio.wait_for(self.ai.generate(request), timeout=self.settings.ai_timeout_s + 5)
        except AiNotConfigured:
            self.store.finish_generation(gen["id"], "error", "ai_not_configured")
            self.store.set_state(d, "error", "ai_not_configured")
            return False
        except (AiError, asyncio.TimeoutError) as exc:
            code = exc.code if isinstance(exc, AiError) else "ai_timeout"
            temporary = exc.temporary if isinstance(exc, AiError) else True
            self.store.finish_generation(gen["id"], "error", code)
            if temporary and gen["attempts"] < MAX_GENERATION_ATTEMPTS:
                delay = min(5 * 2 ** gen["attempts"], 300)
                self.store.set_state(d, "error", code, iso(utcnow() + timedelta(seconds=delay)))
                self.schedule_retry(dialog_id, delay)
            else:
                self.store.set_state(d, "error", code)
            log.warning("диалог %s: AI вернул ошибку %s", dialog_id, code)
            return False

        cur = self._dialog(dialog_id)
        if cur is None:
            self.store.finish_generation(gen["id"], "stale", "dialog_not_allowed")
            return False
        if not cur["ai_enabled"]:
            self.store.finish_generation(gen["id"], "stale", "ai_disabled")
            self.store.set_state(cur, "stale", "ai_disabled")
            return False
        if cur["rev"] != d["rev"]:
            replied = int(cur["last_outgoing_id"]) > int(d["last_outgoing_id"])
            reason = "user_replied" if replied else "new_message"
            self.store.finish_generation(gen["id"], "stale", reason)
            self.store.add_event(
                "generation_stale", account_id=cur["account_id"], dialog_id=cur["id"], business_id=cur["business_id"], data={"reason": reason}
            )
            if self.needs_reply(cur):
                return True
            if not replied:
                # При ответе пользователя состояние уже выставлено по исходящему событию.
                self.store.set_state(cur, "stale", reason)
            return False

        if result.text is None:
            self.store.finish_generation(gen["id"], "skipped", (result.skip_reason or "skip")[:60])
            self.store.set_state(cur, "idle", "ai_skipped")
            return False

        draft = self.store.save_ready_draft(cur, result.text, int(cur["rev"]), int(gen["id"]), "ai")
        self.store.finish_generation(gen["id"], "done")
        self.store.add_event("draft_ready", account_id=cur["account_id"], dialog_id=cur["id"], business_id=cur["business_id"])
        self.store.set_state(cur, "draft_ready")
        await self.write_draft(cur, draft, mode="if_safe")
        return False

    # ── запись черновика ────────────────────────────────────────────────────

    async def write_draft(self, d: Dict[str, Any], draft: Dict[str, Any], *, mode: str, expected_hash: Optional[str] = None) -> Dict[str, Any]:
        """Записывает готовый текст в поле ввода диалога. Вызывать под self.lock(dialog_id).

        mode="if_safe": только поверх пустого черновика или неизменённого черновика моста.
        mode="replace": явное действие пользователя; текущий черновик должен совпадать
        с тем, что пользователь видел (expected_hash), иначе — конфликт.
        """
        dialog_id = int(d["id"])
        if self.gateway is None or not self.online:
            self.store.set_state(d, "draft_ready", "telegram_offline")
            return {"status": "pending", "reason": "telegram_offline"}

        cur = self._dialog(dialog_id)
        if cur is None:
            return {"status": "stale", "reason": "dialog_not_allowed"}
        if int(cur["rev"]) != int(draft["based_on_rev"]):
            return self._stale(cur, "history_changed")

        peer = self.peer(cur)
        try:
            current = await self.ops.call("read_draft", lambda: self.gateway.read_draft(peer))  # type: ignore[union-attr]
        except Exception as exc:  # noqa: BLE001
            return self._telegram_failure(cur, exc)

        cur = self._dialog(dialog_id)
        if cur is None:
            return {"status": "stale", "reason": "dialog_not_allowed"}
        if int(cur["rev"]) != int(draft["based_on_rev"]):
            return self._stale(cur, "history_changed")

        target = draft["text_hash"]
        cur_hash = current.hash
        if cur_hash == target:
            # Тот же текст уже в поле ввода — повторная операция ничего не меняет.
            self.store.mark_draft(dialog_id, "written", written_hash=target, written_at=iso(utcnow()))
            self.store.set_state(cur, "draft_written")
            return {"status": "written", "unchanged": True}

        safe = current.empty
        if not safe and mode == "if_safe":
            safe = bool(draft["written_hash"]) and cur_hash == draft["written_hash"]
        if not safe and mode == "replace":
            safe = expected_hash is not None and cur_hash == expected_hash
        if not safe:
            self.store.mark_draft(dialog_id, "conflict", conflict_draft_hash=cur_hash)
            self.store.add_event("draft_conflict", account_id=cur["account_id"], dialog_id=dialog_id, business_id=cur["business_id"])
            self.store.set_state(cur, "draft_conflict", "user_draft_present")
            return {"status": "conflict", "reason": "user_draft_present", "currentDraftHash": cur_hash}

        try:
            await self.ops.call("save_draft", lambda: self.gateway.save_draft(peer, draft["text"]))  # type: ignore[union-attr]
        except Exception as exc:  # noqa: BLE001
            return self._telegram_failure(cur, exc)
        self.store.mark_draft(dialog_id, "written", written_hash=target, written_at=iso(utcnow()))
        self.store.add_event("draft_written", account_id=cur["account_id"], dialog_id=dialog_id, business_id=cur["business_id"])

        # Проверка чтением. Это НЕ атомарная защита: другой клиент мог изменить
        # черновик между чтением, записью и проверкой.
        try:
            back = await self.ops.call("read_draft", lambda: self.gateway.read_draft(peer))  # type: ignore[union-attr]
        except Exception:  # noqa: BLE001
            back = None
        if back is not None and back.hash != target:
            self.store.mark_draft(dialog_id, "conflict", conflict_draft_hash=back.hash)
            self.store.set_state(cur, "draft_conflict", "changed_after_write")
            return {"status": "conflict", "reason": "changed_after_write", "currentDraftHash": back.hash}
        self.store.set_state(cur, "draft_written")
        return {"status": "written"}

    def _stale(self, d: Dict[str, Any], reason: str) -> Dict[str, Any]:
        self.store.mark_draft(int(d["id"]), "stale")
        if d["state"] not in ("user_replied", "sent_ai_draft"):
            self.store.set_state(d, "stale", reason)
        if self.needs_reply(d):
            self.schedule(int(d["id"]))
        return {"status": "stale", "reason": reason}

    def _telegram_failure(self, d: Dict[str, Any], exc: Exception) -> Dict[str, Any]:
        dialog_id = int(d["id"])
        if isinstance(exc, FloodWaitTooLong):
            retry_at = iso(utcnow() + timedelta(seconds=exc.seconds))
            self.store.set_state(d, "error", "flood_wait", retry_at)
            self.schedule_retry(dialog_id, exc.seconds + 1)
            return {"status": "error", "reason": "flood_wait", "retryAt": retry_at}
        if isinstance(exc, SessionInvalid):
            self.store.set_state(d, "error", "session_invalid")
            return {"status": "error", "reason": "session_invalid"}
        if isinstance(exc, TemporaryTelegramError):
            retry_at = iso(utcnow() + timedelta(seconds=60))
            self.store.set_state(d, "error", "telegram_unavailable", retry_at)
            self.schedule_retry(dialog_id, 60)
            return {"status": "error", "reason": "telegram_unavailable", "retryAt": retry_at}
        if isinstance(exc, PermanentTelegramError):
            self.store.set_state(d, "error", f"telegram_{exc.code}"[:80])
            return {"status": "error", "reason": "telegram_error", "code": exc.code}
        log.exception("неожиданная ошибка при работе с черновиком диалога %s", dialog_id)
        self.store.set_state(d, "error", "internal_error")
        return {"status": "error", "reason": "internal_error"}

    # ── операции внутреннего API ────────────────────────────────────────────

    async def submit_text(self, dialog_id: int, text: str, based_on_rev: int) -> Dict[str, Any]:
        """Готовый текст AI, переданный через API, — через те же проверки, что и собственная генерация."""
        async with self.lock(dialog_id):
            d = self._dialog(dialog_id)
            if d is None:
                return {"status": "not_found"}
            if not d["ai_enabled"]:
                return {"status": "rejected", "reason": "ai_disabled"}
            if int(d["rev"]) != based_on_rev:
                return {"status": "stale", "reason": "history_changed", "rev": int(d["rev"])}
            if not self.needs_reply(d):
                return {"status": "stale", "reason": "user_replied", "rev": int(d["rev"])}
            draft = self.store.save_ready_draft(d, text, based_on_rev, None, "api")
            self.store.add_event("draft_ready", account_id=d["account_id"], dialog_id=dialog_id, business_id=d["business_id"])
            self.store.set_state(d, "draft_ready")
            return await self.write_draft(d, draft, mode="if_safe")

    async def apply_suggestion(self, dialog_id: int, expected_hash: Optional[str]) -> Dict[str, Any]:
        """Явное действие пользователя: заменить черновик в Telegram сохранённым предложением."""
        async with self.lock(dialog_id):
            d = self._dialog(dialog_id)
            if d is None:
                return {"status": "not_found"}
            draft = self.store.draft(dialog_id)
            if not draft or draft["status"] not in ("conflict", "ready", "user_edited"):
                return {"status": "rejected", "reason": "no_suggestion"}
            if int(d["rev"]) != int(draft["based_on_rev"]):
                return self._stale(d, "history_changed")
            return await self.write_draft(d, draft, mode="replace", expected_hash=expected_hash)

    async def live_draft(self, dialog_id: int) -> Optional[DraftSnapshot]:
        d = self._dialog(dialog_id)
        if d is None or self.gateway is None or not self.online:
            return None
        return await self.ops.call("read_draft", lambda: self.gateway.read_draft(self.peer(d)))  # type: ignore[union-attr]

    # ── подключение и восстановление ────────────────────────────────────────

    async def on_connected(self, me: AccountInfo) -> None:
        """После (пере)подключения: догоняем пропущенные сообщения и продолжаем очереди."""
        self.store.set_account(me)
        for d in self.store.list_dialogs(me.id):
            try:
                msgs: List[TgMessage] = await self.ops.call(
                    "catch_up",
                    lambda d=d: self.gateway.fetch_history(self.peer(d), limit=100, min_id=int(d["last_message_id"])),  # type: ignore[union-attr]
                )
            except SessionInvalid:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("диалог %s: не удалось догнать историю (%s)", d["id"], type(exc).__name__)
                continue
            for m in msgs:
                await self.handle_message(m, False)
        self.resume_pending()

    def resume_pending(self) -> None:
        for d in self.store.list_dialogs(self.store.account_id):
            if self.needs_reply(d):
                self.schedule(int(d["id"]), 0)
