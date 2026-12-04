"""Первый черновик для лида, найденного по номеру телефона.

Условия (все одновременно): лид включён в Telegram-обработку, привязка к аккаунту
Telegram подтверждена пользователем, пользователь включил режим черновиков.

Что делается:
1. диалог с найденным пользователем добавляется в allowlist моста (как при ручной
   привязке) — дальше работают те же защиты, что и для ответов;
2. если в диалоге уже есть сообщения, первый черновик не готовится (это не первое
   обращение, а продолжение переписки) — история не выдумывается;
3. существующий AI получает фактические данные бизнеса и версию предложения
   владельца (purpose = first_message), текст сохраняется в first_drafts;
4. запись — тем же BridgeCore.write_draft: только в пустое поле ввода или поверх
   неизменённого черновика моста; пользовательский текст не перезаписывается.

Идемпотентность: аккаунт + бизнес + Telegram user id + версия предложения.
Повторное открытие карточки, перезапуск и повторная проверка номера не создают
второй первый черновик. Отправки нет: текст остаётся в поле ввода Telegram.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import timedelta
from typing import Any, Callable, Dict, Optional, Tuple

from .ai_adapter import AiAdapter, AiError, AiNotConfigured, AiRequest
from .config import Settings
from .models import PeerRef, iso, text_hash, utcnow
from .phone_lookup import PhoneLookup, parse_ts
from .storage import Store, StoreConflict
from .tg_ops import FloodWaitTooLong, SessionInvalid, TemporaryTelegramError

log = logging.getLogger("leadfind_bridge.first_draft")

MAX_ATTEMPTS = 4
RESUMABLE = ("queued", "pending", "generating", "error", "blocked")
CANCELLABLE = ("queued", "pending", "generating", "error", "blocked")
SHOW_TEXT = ("ready", "pending", "written", "conflict", "stale", "sent", "user_edited", "superseded")


class FirstDrafts:
    def __init__(
        self,
        store: Store,
        lookup: PhoneLookup,
        settings: Settings,
        ai: AiAdapter,
        core_getter: Callable[[], Any],
        *,
        sleep: Callable[[float], Any] = asyncio.sleep,
    ):
        self.store = store
        self.lookup = lookup
        self.ps = lookup.ps
        self.settings = settings
        self.ai = ai
        self._core = core_getter
        self.sleep = sleep
        self._tasks: Dict[int, "asyncio.Task[None]"] = {}
        self._timers: Dict[int, "asyncio.Task[None]"] = {}
        self._stopping = False

    # ── запуск ──────────────────────────────────────────────────────────────

    def maybe_prepare(self, account_id: int, business_id: int, *, user_action: bool = False) -> Optional[Dict[str, Any]]:
        lead = self.ps.lead(account_id, business_id)
        b = self.ps.active_binding(account_id, business_id)
        if not (lead and lead["telegram_enabled"] and lead["drafts_enabled"] and b and b["status"] == "confirmed"):
            return None
        row = self.ps.ensure_first_draft(account_id, business_id, int(b["telegram_user_id"]), self.settings.offer_version, int(b["id"]))
        if row["status"] not in RESUMABLE + ("cancelled",):
            return row  # уже готов/записан/пропущен — второй первый черновик не создаётся
        if int(row["binding_id"]) != int(b["id"]):
            row = self.ps.update_first_draft(int(row["id"]), binding_id=int(b["id"]))
        if row["status"] == "error" and int(row["attempts"]) >= MAX_ATTEMPTS:
            if not user_action:
                return row
            row = self.ps.update_first_draft(int(row["id"]), attempts=0)
        if row["status"] == "cancelled":
            row = self.ps.update_first_draft(int(row["id"]), status="queued", reason=None)
        self._schedule(int(row["id"]))
        return row

    def resume(self, account_id: int) -> None:
        """После (пере)подключения: продолжить незавершённые первые черновики."""
        now = utcnow()
        for row in self.ps.first_drafts_with_status(account_id, RESUMABLE):
            if row["status"] == "error" and int(row["attempts"]) >= MAX_ATTEMPTS:
                continue
            at = parse_ts(row["retry_at"])
            self._schedule(int(row["id"]), max(0.0, (at - now).total_seconds()) if at else 0.0)

    def cancel(self, account_id: int, business_id: int, reason: str) -> None:
        """Отмена незавершённых черновиков. Идущая генерация будет отброшена проверкой актуальности."""
        for row in self.ps.first_drafts_for_business(account_id, business_id, CANCELLABLE):
            timer = self._timers.pop(int(row["id"]), None)
            if timer is not None:
                timer.cancel()
            self.ps.update_first_draft(int(row["id"]), status="cancelled", reason=reason, retry_at=None)

    def _schedule(self, draft_id: int, delay: float = 0.0) -> None:
        if self._stopping:
            return
        if delay > 0:
            old = self._timers.pop(draft_id, None)
            if old is not None:
                old.cancel()

            async def fire() -> None:
                await self.sleep(delay)
                self._timers.pop(draft_id, None)
                self._schedule(draft_id)

            self._timers[draft_id] = asyncio.ensure_future(fire())
            return
        t = self._tasks.get(draft_id)
        if t is not None and not t.done():
            return
        self._tasks[draft_id] = asyncio.ensure_future(self._run(draft_id))

    async def _run(self, draft_id: int) -> None:
        try:
            await self._process(draft_id)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("первый черновик #%s: внутренняя ошибка", draft_id)
            self.ps.update_first_draft(draft_id, status="error", reason="internal_error", attempts=MAX_ATTEMPTS)

    async def stop(self) -> None:
        self._stopping = True
        tasks = list(self._tasks.values()) + list(self._timers.values())
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        self._timers.clear()

    def restart(self) -> None:
        """После повторного входа (logout → вход с сайта) задачи снова разрешены."""
        self._stopping = False

    async def idle(self) -> None:
        """Для тестов: дождаться завершения запущенных задач."""
        while True:
            pending = [t for t in self._tasks.values() if not t.done()]
            if not pending:
                return
            await asyncio.gather(*pending, return_exceptions=True)

    # ── обработка ───────────────────────────────────────────────────────────

    def _valid(self, row: Dict[str, Any]) -> Tuple[bool, Optional[str]]:
        account_id, business_id = int(row["telegram_account_id"]), int(row["business_id"])
        if self.store.account_id != account_id:
            return False, "account_changed"
        lead = self.ps.lead(account_id, business_id)
        b = self.ps.active_binding(account_id, business_id)
        if lead is None or not lead["telegram_enabled"]:
            return False, "telegram_disabled"
        if not lead["drafts_enabled"]:
            return False, "drafts_disabled"
        if b is None or b["status"] != "confirmed":
            return False, "binding_not_confirmed"
        if int(b["telegram_user_id"]) != int(row["telegram_user_id"]):
            return False, "binding_changed"
        if row["offer_version"] != self.settings.offer_version:
            return False, "offer_changed"
        return True, None

    def _set(self, draft_id: int, status: str, reason: Optional[str] = None, **fields: Any) -> Dict[str, Any]:
        return self.ps.update_first_draft(draft_id, status=status, reason=reason, **fields)

    async def _process(self, draft_id: int) -> None:
        row = self.ps.first_draft(draft_id)
        if row is None or row["status"] not in RESUMABLE:
            return
        ok, why = self._valid(row)
        if not ok:
            self._set(draft_id, "cancelled", why)
            return
        core = self._core()
        gw = core.gateway
        if gw is None or not core.online:
            self._set(draft_id, "pending", "telegram_offline")
            return
        account_id, business_id = int(row["telegram_account_id"]), int(row["business_id"])
        b = self.ps.active_binding(account_id, business_id)
        assert b is not None
        peer = PeerRef(peer_id=int(b["telegram_user_id"]), access_hash=int(b["access_hash"]))

        d = self.store.dialog_by_business(account_id, business_id)
        if d is not None and int(d["peer_id"]) != peer.peer_id:
            self._set(draft_id, "blocked", "business_has_other_dialog")
            return
        if d is None:
            if self.store.dialog_by_peer(account_id, peer.peer_id) is not None:
                # Тот же человек уже привязан к другому бизнесу (например, филиалу) — не объединяем.
                self._set(draft_id, "blocked", "peer_bound_to_other_business")
                return
            try:
                d = self.store.bind_dialog(account_id, peer, business_id, b["display_name"] or "Без имени", b["username"])
            except StoreConflict as exc:
                self._set(draft_id, "blocked", exc.code)
                return
        row = self._set(draft_id, "queued", None, dialog_id=int(d["id"]))

        if row["text"]:
            await self._write_existing(row, int(d["id"]))
            return

        if int(d["last_message_id"]) == 0:
            try:
                msgs = await core.ops.call(
                    "first_draft_history", lambda: gw.fetch_history(peer, limit=max(1, self.settings.bootstrap_messages or 20))
                )
            except Exception as exc:  # noqa: BLE001
                self._telegram_problem(draft_id, exc)
                return
            for m in msgs:
                self.store.ingest_message(d, m, edited=False)
            d = self.store.get_dialog(int(d["id"]), account_id)
            if d is None:
                self._set(draft_id, "cancelled", "dialog_not_allowed")
                return
        if int(d["last_message_id"]) > 0:
            self._set(draft_id, "skipped", "dialog_has_history")
            return

        async with core._sem:
            async with core.lock(int(d["id"])):
                await self._generate(draft_id, int(d["id"]), peer)

    async def _generate(self, draft_id: int, dialog_id: int, peer: PeerRef) -> None:
        core = self._core()
        row = self.ps.first_draft(draft_id)
        assert row is not None
        account_id, business_id = int(row["telegram_account_id"]), int(row["business_id"])
        d = self.store.get_dialog(dialog_id, account_id)
        if d is None:
            self._set(draft_id, "cancelled", "dialog_not_allowed")
            return
        if int(d["last_message_id"]) > 0:
            self._set(draft_id, "skipped", "dialog_has_history")
            return
        ok, why = self._valid(row)
        if not ok:
            self._set(draft_id, "cancelled", why)
            return
        rev0 = int(d["rev"])
        attempts = int(row["attempts"]) + 1
        self._set(draft_id, "generating", None, attempts=attempts, retry_at=None)
        lead = self.ps.lead(account_id, business_id) or {}
        request = AiRequest(
            request_id=f"first:{account_id}:{business_id}:{row['telegram_user_id']}:{row['offer_version']}",
            account_id=account_id,
            dialog_id=dialog_id,
            peer_id=peer.peer_id,
            business_id=business_id,
            rev=rev0,
            last_incoming_message_id=0,
            trigger_message_ids=[],
            messages=[],  # первое обращение: истории нет и она не выдумывается
            settings_ref=self.settings.ai_settings_ref,
            purpose="first_message",
            business=self.ps.facts(lead) if lead else {},
            offer_version=row["offer_version"],
        )
        try:
            result = await asyncio.wait_for(self.ai.generate(request), timeout=self.settings.ai_timeout_s + 5)
        except AiNotConfigured:
            self._set(draft_id, "error", "ai_not_configured", attempts=MAX_ATTEMPTS)
            return
        except (AiError, asyncio.TimeoutError) as exc:
            code = exc.code if isinstance(exc, AiError) else "ai_timeout"
            temporary = exc.temporary if isinstance(exc, AiError) else True
            if temporary and attempts < MAX_ATTEMPTS:
                delay = min(5 * 2**attempts, 300)
                self._set(draft_id, "error", code, retry_at=iso(utcnow() + timedelta(seconds=delay)))
                self._schedule(draft_id, delay)
            else:
                self._set(draft_id, "error", code, attempts=MAX_ATTEMPTS)
            return

        # Актуальность после генерации: привязка, режим, версия предложения, переписка.
        row = self.ps.first_draft(draft_id)
        assert row is not None
        ok, why = self._valid(row)
        if not ok:
            self._set(draft_id, "cancelled", why)
            return
        cur = self.store.get_dialog(dialog_id, account_id)
        if cur is None:
            self._set(draft_id, "cancelled", "dialog_not_allowed")
            return
        if int(cur["rev"]) != rev0 or int(cur["last_message_id"]) > 0:
            reason = "user_replied" if int(cur["last_outgoing_id"]) > 0 else "new_message"
            self._set(draft_id, "stale", reason)
            self.store.add_event("generation_stale", account_id=account_id, dialog_id=dialog_id, business_id=business_id, data={"reason": reason, "firstMessage": True})
            return
        if result.text is None:
            self._set(draft_id, "skipped", "ai_skipped")
            return
        row = self._set(draft_id, "ready", None, text=result.text, text_hash=text_hash(result.text))
        draft = self.store.save_ready_draft(cur, result.text, rev0, None, "first_message")
        self.store.add_event("draft_ready", account_id=account_id, dialog_id=dialog_id, business_id=business_id, data={"firstMessage": True})
        res = await core.write_draft(cur, draft, mode="if_safe")
        self._apply_write(draft_id, res)

    async def _write_existing(self, row: Dict[str, Any], dialog_id: int) -> None:
        """Текст уже получен (например, Telegram был недоступен) — только запись, без повторной генерации."""
        core = self._core()
        draft_id = int(row["id"])
        account_id = int(row["telegram_account_id"])
        async with core.lock(dialog_id):
            cur = self.store.get_dialog(dialog_id, account_id)
            draft = self.store.draft(dialog_id)
            if cur is None:
                self._set(draft_id, "cancelled", "dialog_not_allowed")
                return
            if (
                draft is None
                or draft["source"] != "first_message"
                or draft["text_hash"] != row["text_hash"]
                or int(draft["based_on_rev"]) != int(cur["rev"])
                or int(cur["last_message_id"]) > 0
            ):
                self._set(draft_id, "stale", "history_changed")
                return
            if draft["status"] == "written":
                self._set(draft_id, "written")
                return
            res = await core.write_draft(cur, draft, mode="if_safe")
            self._apply_write(draft_id, res)

    def _apply_write(self, draft_id: int, res: Dict[str, Any]) -> None:
        status = res.get("status")
        reason = res.get("reason")
        if status == "written":
            self._set(draft_id, "written")
        elif status == "conflict":
            self._set(draft_id, "conflict", reason)  # в поле ввода текст пользователя — его не трогаем
        elif status == "pending":
            self._set(draft_id, "pending", reason)
        elif status == "stale":
            self._set(draft_id, "stale", reason)
        else:
            retry_at = res.get("retryAt")
            if retry_at:
                self._set(draft_id, "pending", reason, retry_at=retry_at)
                at = parse_ts(retry_at)
                self._schedule(draft_id, max(1.0, (at - utcnow()).total_seconds()) if at else 60.0)
            else:
                self._set(draft_id, "error", reason or "telegram_error", attempts=MAX_ATTEMPTS)

    def _telegram_problem(self, draft_id: int, exc: Exception) -> None:
        if isinstance(exc, FloodWaitTooLong):
            retry_at = utcnow() + timedelta(seconds=exc.seconds + 1)
            self._set(draft_id, "pending", "flood_wait", retry_at=iso(retry_at))
            self._schedule(draft_id, exc.seconds + 1)
        elif isinstance(exc, SessionInvalid):
            self._set(draft_id, "pending", "session_invalid")
        elif isinstance(exc, TemporaryTelegramError):
            self._set(draft_id, "pending", "telegram_unavailable", retry_at=iso(utcnow() + timedelta(seconds=60)))
            self._schedule(draft_id, 60)
        else:
            log.warning("первый черновик #%s: Telegram отклонил чтение истории (%s)", draft_id, type(exc).__name__)
            self._set(draft_id, "error", "telegram_error", attempts=MAX_ATTEMPTS)

    # ── представление ───────────────────────────────────────────────────────

    def view(self, account_id: int, business_id: int) -> Optional[Dict[str, Any]]:
        row = self.ps.latest_first_draft(account_id, business_id)
        if row is None:
            return None
        status = row["status"]
        if status == "written" and row["dialog_id"]:
            dr = self.store.draft(int(row["dialog_id"]))
            if dr and dr["source"] == "first_message" and dr["text_hash"] == row["text_hash"] and dr["status"] in ("sent", "user_edited", "superseded"):
                status = dr["status"]  # отправили вы сами / изменили / ответили своим текстом
        return {
            "id": row["id"],
            "status": status,
            "reason": row["reason"],
            "text": row["text"] if status in SHOW_TEXT else None,
            "offerVersion": row["offer_version"],
            "telegramUserId": row["telegram_user_id"],
            "retryAt": row["retry_at"],
            "updatedAt": row["updated_at"],
        }
