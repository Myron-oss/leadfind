"""Проверка телефонов лидов в Telegram: кеш → очередь → contacts.resolvePhone → привязка.

Поток: номер лида → нормализация (E.164, без угадывания страны) → свежий результат
из локальной БД (без вызова Telegram) → иначе задача в очереди → отдельный worker
вызывает contacts.resolvePhone не чаще одного раза в N ≥ 3 с на сессию аккаунта →
найденный пользователь предлагается как привязка к лиду. Подтверждает её только
пользователь. Отправки сообщений нет; найденный аккаунт ничего не отправляет.

Важные различия:
- resolved — Telegram вернул конкретного пользователя для номера;
- unresolved — через ЭТОТ аккаунт найти не удалось (приватность, нет регистрации —
  неизвестно, что именно). Это не «у номера нет Telegram»;
- rate_limited (FloodWait) и error — не результат поиска: не кешируются как
  отсутствие аккаунта, привязки не трогают;
- отсутствие username не означает отсутствия Telegram.

Проверяются только лиды, которые пользователь включил в Telegram-обработку.
HTTP только ставит задачу; вызовы Telegram выполняет очередь в фоне.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, Optional, Set, Tuple

from telethon import errors as tg_errors

from .config import Settings
from .models import ResolvedPhoneUser, iso, utcnow
from .phone_store import PhoneStore
from .phones import clean_region, normalize_phone
from .storage import Store
from .tg_ops import SESSION_ERRORS, TEMPORARY_ERRORS

log = logging.getLogger("leadfind_bridge.phones")

MIN_INTERVAL_S = 3  # нижняя граница интервала между вызовами resolvePhone для одной сессии
ERROR_RETRY_S = 60  # ручной повтор после ошибки — не раньше
IDLE_WAKE_S = 60
LOOKUP_SOURCE = "contacts.resolvePhone"
FINAL_STATUSES = ("resolved", "unresolved", "invalid_phone")
LEAD_STATUSES = ("not_checked", "queued", "resolved", "unresolved", "invalid_phone", "rate_limited", "error")
KEEP: Any = object()


class LeadError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra: Any):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra


def parse_ts(ts: Optional[str]) -> Optional[datetime]:
    if not ts:
        return None
    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def open_url(user_id: Optional[int], username: Optional[str]) -> Optional[str]:
    if username:
        return f"https://t.me/{username}"
    return f"tg://user?id={int(user_id)}" if user_id else None


class PhoneLookup:
    def __init__(
        self,
        store: Store,
        settings: Settings,
        core_getter: Callable[[], Any],
        *,
        now: Callable[[], datetime] = utcnow,
        sleep: Callable[[float], Any] = asyncio.sleep,
    ):
        self.store = store
        self.ps = PhoneStore(store)
        self.settings = settings
        self._core = core_getter
        self.now = now
        self.sleep = sleep
        self.first_drafts: Any = None  # FirstDrafts — задаётся сервисом
        self._wake_obj: Optional[asyncio.Event] = None
        self._stopping = False
        # Лиды, для которых пользователь явно запросил проверку (можно снова предложить удалённую привязку).
        self._explicit: Dict[Tuple[int, str], Set[int]] = {}

    # ── служебное ───────────────────────────────────────────────────────────

    @property
    def interval_s(self) -> float:
        return float(max(MIN_INTERVAL_S, self.settings.phone_check_interval_s))

    @property
    def _wake(self) -> asyncio.Event:
        if self._wake_obj is None:
            self._wake_obj = asyncio.Event()
        return self._wake_obj

    def wake(self) -> None:
        try:
            self._wake.set()
        except RuntimeError:  # вне цикла событий (тесты хранилища)
            pass

    def stop(self) -> None:
        self._stopping = True
        self.wake()

    @staticmethod
    def _pause_key(account_id: int) -> str:
        return f"phone_lookup_paused_until:{account_id}"

    @staticmethod
    def _last_call_key(account_id: int) -> str:
        return f"phone_lookup_last_call:{account_id}"

    def _event(self, type_: str, account_id: int, business_id: Optional[int], **data: Any) -> None:
        self.store.add_event(type_, account_id=account_id, business_id=business_id, data=data)

    # ── синхронизация телефона лида ─────────────────────────────────────────

    def sync_lead(
        self,
        account_id: int,
        business_id: int,
        *,
        phone_raw: Optional[str],
        region: Optional[str],
        region_source: Optional[str] = None,
        facts: Optional[Dict[str, Any]] = None,
        phone_override: Any = KEEP,
    ) -> Dict[str, Any]:
        """Сохраняет актуальный телефон лида. Изменение номера делает прежнюю привязку устаревшей."""
        lead = self.ps.lead(account_id, business_id)
        if phone_override is KEEP:
            override = lead["phone_override"] if lead else None
        else:
            override = (phone_override or "").strip() or None
        reg = clean_region(region)
        norm = normalize_phone(override or phone_raw, reg)
        fields: Dict[str, Any] = {
            "phone_raw": phone_raw,  # как в карточке бизнеса, без изменений
            "phone_override": override,
            "region": reg,
            "region_source": ((region_source or "")[:40] or None) if reg else None,
            "phone_e164": norm.e164,
            "phone_extension": norm.extension,
            "normalize_status": norm.status,
            "normalize_reason": norm.reason,
        }
        if facts is not None:
            fields["business_facts"] = json.dumps(facts, ensure_ascii=False, sort_keys=True)
        prev_e164 = lead["phone_e164"] if lead else None
        existed = lead is not None
        lead = self.ps.save_lead(account_id, business_id, fields, self.now())
        if existed and prev_e164 != lead["phone_e164"]:
            self._on_phone_changed(account_id, lead)
            lead = self.ps.lead(account_id, business_id)  # type: ignore[assignment]
        return lead  # type: ignore[return-value]

    def _on_phone_changed(self, account_id: int, lead: Dict[str, Any]) -> None:
        business_id = int(lead["business_id"])
        b = self.ps.active_binding(account_id, business_id)
        if b is not None:
            self.ps.transition(b, "stale", "phone_changed", reason="phone_changed", now=self.now())
        if self.first_drafts is not None:
            self.first_drafts.cancel(account_id, business_id, "phone_changed")
        if lead["drafts_enabled"]:
            self.ps.save_lead(account_id, business_id, {"drafts_enabled": 0}, self.now())
        self._event("lead_phone_changed", account_id, business_id, hadBinding=b is not None)
        if lead["telegram_enabled"] and lead["normalize_status"] == "ok":
            self._request(account_id, lead, force=False)

    # ── запрос проверки ─────────────────────────────────────────────────────

    def retry_allowed_at(self, check: Optional[Dict[str, Any]]) -> Optional[datetime]:
        """Когда разрешена ручная повторная проверка. None — уже в очереди или проверки не было."""
        if check is None or check["pending"]:
            return None
        if check["status"] == "rate_limited":
            return parse_ts(check["retry_after"])
        base = parse_ts(check["checked_at"]) or parse_ts(check["updated_at"])
        if base is None:
            return None
        if check["status"] == "error":
            return base + timedelta(seconds=ERROR_RETRY_S)
        return base + timedelta(seconds=self.settings.phone_recheck_min_s)

    def is_fresh(self, check: Optional[Dict[str, Any]]) -> bool:
        if check is None or check["pending"] or check["status"] not in FINAL_STATUSES:
            return False
        exp = parse_ts(check["expires_at"])
        return exp is not None and exp > self.now()

    def request_check(self, account_id: int, business_id: int, *, force: bool = False) -> Dict[str, Any]:
        """Действие пользователя «Проверить номер»: включает лида в Telegram-обработку и ставит задачу."""
        lead = self.ps.lead(account_id, business_id)
        if lead is None:
            raise LeadError(404, "lead_not_found", "Телефон лида ещё не синхронизирован")
        if lead["normalize_status"] != "ok":
            raise LeadError(422, "phone_needs_clarification", "Номер нужно уточнить перед проверкой", reason=lead["normalize_reason"])
        if not lead["telegram_enabled"]:
            lead = self.ps.save_lead(account_id, business_id, {"telegram_enabled": 1}, self.now())
            self._event("lead_telegram_enabled", account_id, business_id, enabled=True)
        self._explicit.setdefault((account_id, lead["phone_e164"]), set()).add(business_id)
        return self._request(account_id, lead, force=force)

    def _request(self, account_id: int, lead: Dict[str, Any], *, force: bool) -> Dict[str, Any]:
        e164 = lead["phone_e164"]
        now = self.now()
        row = self.ps.check(account_id, e164)
        if row is not None and row["pending"]:
            return row  # такой номер уже в очереди — запросы объединяются
        if row is not None:
            allowed = self.retry_allowed_at(row)
            if force:
                if allowed is not None and allowed > now:
                    raise LeadError(409, "recheck_too_early", "Повторная проверка будет доступна позже", retryAllowedAt=iso(allowed))
            elif self.is_fresh(row):
                self._apply_to_lead(account_id, lead, row, explicit=True)
                return row  # свежий результат из локальной БД — Telegram не вызывается
            elif row["status"] == "error" and allowed is not None and allowed > now:
                return row
        row = self.ps.queue_check(account_id, e164, now)
        self._event("phone_check_queued", account_id, int(lead["business_id"]))
        self.wake()
        return row

    # ── флаги и привязки (действия пользователя) ────────────────────────────

    def set_flags(
        self,
        account_id: int,
        business_id: int,
        *,
        telegram_enabled: Optional[bool] = None,
        drafts_enabled: Optional[bool] = None,
        phone_override: Any = KEEP,
    ) -> Dict[str, Any]:
        lead = self.ps.lead(account_id, business_id)
        if lead is None:
            raise LeadError(404, "lead_not_found", "Телефон лида ещё не синхронизирован")
        if phone_override is not KEEP:
            lead = self.sync_lead(
                account_id,
                business_id,
                phone_raw=lead["phone_raw"],
                region=lead["region"],
                region_source=lead["region_source"],
                phone_override=phone_override,
            )
        if telegram_enabled is False and lead["telegram_enabled"]:
            lead = self.ps.save_lead(account_id, business_id, {"telegram_enabled": 0, "drafts_enabled": 0}, self.now())
            self._dequeue_if_unused(account_id, lead["phone_e164"])
            if self.first_drafts is not None:
                self.first_drafts.cancel(account_id, business_id, "telegram_disabled")
            self._event("lead_telegram_enabled", account_id, business_id, enabled=False)
        elif telegram_enabled is True and not lead["telegram_enabled"]:
            if lead["normalize_status"] != "ok":
                raise LeadError(422, "phone_needs_clarification", "Номер нужно уточнить перед проверкой", reason=lead["normalize_reason"])
            lead = self.ps.save_lead(account_id, business_id, {"telegram_enabled": 1}, self.now())
            self._event("lead_telegram_enabled", account_id, business_id, enabled=True)
            self._request(account_id, lead, force=False)
        if drafts_enabled is True:
            b = self.ps.active_binding(account_id, business_id)
            if not lead["telegram_enabled"] or b is None or b["status"] != "confirmed":
                raise LeadError(409, "binding_not_confirmed", "Сначала подтвердите найденный аккаунт Telegram")
            if not lead["drafts_enabled"]:
                lead = self.ps.save_lead(account_id, business_id, {"drafts_enabled": 1}, self.now())
                self._event("lead_drafts_enabled", account_id, business_id, enabled=True)
            if self.first_drafts is not None:
                self.first_drafts.maybe_prepare(account_id, business_id, user_action=True)
        elif drafts_enabled is False and lead["drafts_enabled"]:
            lead = self.ps.save_lead(account_id, business_id, {"drafts_enabled": 0}, self.now())
            if self.first_drafts is not None:
                self.first_drafts.cancel(account_id, business_id, "drafts_disabled")
            self._event("lead_drafts_enabled", account_id, business_id, enabled=False)
        return lead

    def _dequeue_if_unused(self, account_id: int, e164: Optional[str]) -> None:
        """Снимает задачу, если номер больше не нужен ни одному включённому лиду (филиалы делят проверку)."""
        if not e164 or self.ps.leads_by_e164(account_id, e164):
            return
        row = self.ps.check(account_id, e164)
        if row is None or not row["pending"]:
            return
        if row["checked_at"] is None:
            self.store._db.execute("DELETE FROM phone_checks WHERE id = ?", (row["id"],))
        else:
            # Прежний результат сохраняется; FloodWait-пауза аккаунта при этом остаётся в силе.
            prev = "rate_limited" if row["status"] == "rate_limited" else "error"
            self.ps.update_check(row["id"], pending=0, status=prev, error_code=row["error_code"] or "dequeued")

    def confirm_binding(self, account_id: int, business_id: int, binding_id: int) -> Dict[str, Any]:
        b = self.ps.active_binding(account_id, business_id)
        if b is None or int(b["id"]) != binding_id:
            raise LeadError(409, "binding_changed", "Привязка изменилась — обновите карточку")
        if b["status"] != "confirmed":
            b = self.ps.transition(b, "confirmed", "confirmed", reason="user_confirmed", now=self.now())
            self._event("lead_binding_confirmed", account_id, business_id)
        if self.first_drafts is not None:
            self.first_drafts.maybe_prepare(account_id, business_id)
        return b

    def correct_binding(self, account_id: int, business_id: int, user: ResolvedPhoneUser) -> Dict[str, Any]:
        """Пользователь сам указал правильный диалог Telegram для лида."""
        lead = self.ps.lead(account_id, business_id)
        if lead is None:
            raise LeadError(404, "lead_not_found", "Телефон лида ещё не синхронизирован")
        b = self.ps.active_binding(account_id, business_id)
        if b is not None and int(b["telegram_user_id"]) == user.user_id:
            if b["status"] != "confirmed":
                b = self.ps.transition(b, "confirmed", "confirmed", reason="user_selected_same", now=self.now())
        else:
            if b is not None:
                self.ps.transition(b, "rejected", "corrected", reason="user_corrected", now=self.now())
                if self.first_drafts is not None:
                    self.first_drafts.cancel(account_id, business_id, "binding_corrected")
            b = self.ps.create_binding(
                account_id,
                business_id,
                user,
                match_source="manual_dialog",
                status="confirmed",
                phone_e164=lead["phone_e164"],
                check_id=None,
                event="corrected",
                reason="user_selected_dialog",
                now=self.now(),
            )
        self._event("lead_binding_confirmed", account_id, business_id, source="manual_dialog")
        if self.first_drafts is not None:
            self.first_drafts.maybe_prepare(account_id, business_id)
        return b

    def remove_binding(self, account_id: int, business_id: int) -> None:
        b = self.ps.active_binding(account_id, business_id)
        if b is None:
            raise LeadError(404, "binding_not_found", "Привязки нет")
        self.ps.transition(b, "removed", "removed", reason="user_removed", now=self.now())
        if self.first_drafts is not None:
            self.first_drafts.cancel(account_id, business_id, "binding_removed")
        lead = self.ps.lead(account_id, business_id)
        if lead and lead["drafts_enabled"]:
            self.ps.save_lead(account_id, business_id, {"drafts_enabled": 0}, self.now())
        self._event("lead_binding_removed", account_id, business_id)

    # ── применение результата к лидам ───────────────────────────────────────

    def _apply_to_lead(self, account_id: int, lead: Dict[str, Any], check: Dict[str, Any], *, explicit: bool) -> None:
        """Результат проверки номера → привязка этого бизнеса. Каждый бизнес — отдельно."""
        if not lead["telegram_enabled"] or lead["phone_e164"] != check["phone_e164"]:
            return
        business_id = int(lead["business_id"])
        b = self.ps.active_binding(account_id, business_id)
        if check["status"] == "resolved" and check["telegram_user_id"]:
            user = ResolvedPhoneUser(
                user_id=int(check["telegram_user_id"]),
                access_hash=int(check["access_hash"]),
                display_name=check["display_name"] or "",
                username=check["username"],
            )
            if b is not None and int(b["telegram_user_id"]) == user.user_id:
                self.ps.refresh_binding_identity(b, user, int(check["id"]))
                return
            if b is not None and b["match_source"] == "manual_dialog" and b["status"] == "confirmed":
                return  # выбор пользователя не перекрывается результатом поиска
            if b is None and not explicit:
                last = self.ps.last_binding(account_id, business_id)
                if last is not None and last["status"] in ("removed", "rejected") and int(last["telegram_user_id"]) == user.user_id:
                    return  # пользователь уже отклонил этот аккаунт — без его запроса снова не предлагаем
            if b is not None:
                self.ps.transition(b, "stale", "lookup_changed", reason="lookup_changed", now=self.now())
                if self.first_drafts is not None:
                    self.first_drafts.cancel(account_id, business_id, "lookup_changed")
            self.ps.create_binding(
                account_id,
                business_id,
                user,
                match_source="phone_lookup",
                status="suggested",  # совпадение номера — не подтверждение владельца
                phone_e164=check["phone_e164"],
                check_id=int(check["id"]),
                event="suggested",
                reason="phone_match",
                now=self.now(),
            )
            self._event("lead_binding_suggested", account_id, business_id)
        elif check["status"] in ("unresolved", "invalid_phone"):
            if b is not None and b["status"] == "suggested" and b["match_source"] == "phone_lookup":
                self.ps.transition(b, "stale", "lookup_unresolved", reason=check["error_code"] or check["status"], now=self.now())
        # queued / rate_limited / error — не результат поиска: привязки не меняются.

    # ── очередь (worker) ────────────────────────────────────────────────────

    def _interval_wait(self, account_id: int) -> float:
        raw = self.store.meta(self._last_call_key(account_id))
        if not raw:
            return 0.0
        try:
            last = float(raw)
        except ValueError:
            return 0.0
        return max(0.0, last + self.interval_s - self.now().timestamp())

    async def run(self) -> None:
        self._stopping = False
        while not self._stopping:
            try:
                delay = await self.step()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("очередь проверки телефонов: ошибка шага")
                delay = 10.0
            if self._stopping:
                break
            await asyncio.sleep(0)
            if delay is None:
                delay = IDLE_WAKE_S
            if delay > 0:
                await self._wait(delay)

    async def _wait(self, seconds: float) -> None:
        ev = self._wake
        try:
            await asyncio.wait_for(ev.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass
        ev.clear()

    async def step(self) -> Optional[float]:
        """Обрабатывает не более одной задачи. Возвращает паузу до следующего шага (None — делать нечего)."""
        core = self._core()
        account_id = self.store.account_id
        gw = getattr(core, "gateway", None)
        if account_id is None or gw is None or not getattr(core, "online", False):
            return None
        now = self.now()
        paused = parse_ts(self.store.meta(self._pause_key(account_id)))
        if paused is not None and paused > now:
            return (paused - now).total_seconds()
        job = self.ps.next_job(account_id, now)
        if job is None:
            nxt = parse_ts(self.ps.next_retry_after(account_id))
            return max(1.0, (nxt - now).total_seconds()) if nxt else None
        wait = self._interval_wait(account_id)
        if wait > 0:
            await self.sleep(wait)
            return 0.0  # после паузы всё проверяется заново
        self.store.set_meta(self._last_call_key(account_id), repr(self.now().timestamp()))
        self.ps.update_check(int(job["id"]), attempts=int(job["attempts"]) + 1, now=self.now())
        log.info("проверка номера #%s через %s", job["id"], LOOKUP_SOURCE)
        try:
            user = await gw.resolve_phone(job["phone_e164"][1:])
        except tg_errors.FloodWaitError as exc:
            seconds = max(1, int(getattr(exc, "seconds", 0) or 0))
            until = self.now() + timedelta(seconds=seconds + 1)
            # FloodWait — не отрицательный результат: задача остаётся в очереди до retry_after.
            self.ps.update_check(int(job["id"]), status="rate_limited", pending=1, retry_after=iso(until), error_code="flood_wait", now=self.now())
            self.store.set_meta(self._pause_key(account_id), iso(until))  # type: ignore[arg-type]
            log.warning("FloodWait %ss на проверке номеров — пауза очереди", seconds)
            self._after_result(account_id, job)
            return float(seconds + 1)
        except SESSION_ERRORS as exc:
            self.ps.update_check(int(job["id"]), status="error", pending=1, error_code="session_invalid", now=self.now())
            ops = getattr(core, "ops", None)
            if ops is not None and ops.on_session_invalid:
                ops.on_session_invalid(type(exc).__name__)
            return None
        except tg_errors.PhoneNumberInvalidError:
            self._record_final(job, "invalid_phone", "telegram_phone_invalid", None)
        except TEMPORARY_ERRORS as exc:
            self._record_error(job, "telegram_unavailable")
            log.info("проверка номера #%s: временная ошибка (%s)", job["id"], type(exc).__name__)
        except tg_errors.RPCError as exc:
            self._record_error(job, f"telegram_{type(exc).__name__}"[:80])
        except Exception:  # noqa: BLE001
            log.exception("проверка номера #%s: неожиданная ошибка", job["id"])
            self._record_error(job, "internal_error")
        else:
            if user is None:
                self._record_final(job, "unresolved", "not_returned_for_account", None)
            elif user.is_self:
                self._record_final(job, "unresolved", "own_account", None)
            elif user.is_bot:
                self._record_final(job, "unresolved", "bot_account", None)
            else:
                self._record_final(job, "resolved", None, user)
        self._after_result(account_id, job)
        return 0.0

    def _record_final(self, job: Dict[str, Any], status: str, code: Optional[str], user: Optional[ResolvedPhoneUser]) -> None:
        now = self.now()
        ttl_h = self.settings.phone_check_ttl_h if status == "resolved" else self.settings.phone_unresolved_ttl_h
        self.ps.update_check(
            int(job["id"]),
            status=status,
            pending=0,
            telegram_user_id=user.user_id if user else None,
            access_hash=user.access_hash if user else None,
            username=user.username if user else None,
            display_name=(user.display_name or "")[:200] if user else None,
            error_code=code,
            checked_at=iso(now),
            expires_at=iso(now + timedelta(hours=ttl_h)),
            retry_after=None,
            now=now,
        )

    def _record_error(self, job: Dict[str, Any], code: str) -> None:
        # Ошибка — не результат поиска: прежние данные пользователя не стираются, срок годности не ставится.
        now = self.now()
        self.ps.update_check(int(job["id"]), status="error", pending=0, error_code=code, checked_at=iso(now), expires_at=None, now=now)

    def _after_result(self, account_id: int, job: Dict[str, Any]) -> None:
        check = self.ps.check_by_id(int(job["id"]))
        if check is None:
            return
        explicit = self._explicit.pop((account_id, check["phone_e164"]), set()) if not check["pending"] else set()
        for lead in self.ps.leads_by_e164(account_id, check["phone_e164"]):
            self._apply_to_lead(account_id, lead, check, explicit=int(lead["business_id"]) in explicit)
            self._event("phone_check", account_id, int(lead["business_id"]), status=check["status"])

    # ── представление для API (без access_hash) ─────────────────────────────

    def lead_status(self, lead: Optional[Dict[str, Any]], check: Optional[Dict[str, Any]]) -> str:
        if lead is None:
            return "not_checked"
        if lead["normalize_status"] != "ok":
            return "invalid_phone"
        if not lead["telegram_enabled"] or check is None:
            return "not_checked"
        if check["pending"]:
            return "rate_limited" if check["status"] == "rate_limited" else "queued"
        return str(check["status"])

    def check_view(self, check: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if check is None:
            return None
        exp = parse_ts(check["expires_at"])
        allowed = self.retry_allowed_at(check)
        resolved = check["status"] == "resolved" and check["telegram_user_id"]
        return {
            "status": check["status"],
            "queued": bool(check["pending"]),
            "source": check["source"],
            "checkedAt": check["checked_at"],
            "expiresAt": check["expires_at"],
            "expired": bool(exp is not None and exp <= self.now()),
            "retryAfter": check["retry_after"],
            "retryAllowedAt": iso(allowed) if allowed else None,
            "errorCode": check["error_code"],
            "profile": (
                {
                    "telegramUserId": int(check["telegram_user_id"]),
                    "username": check["username"],
                    "displayName": check["display_name"],
                    "openUrl": open_url(check["telegram_user_id"], check["username"]),
                }
                if resolved
                else None
            ),
        }

    @staticmethod
    def binding_view(b: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if b is None:
            return None
        return {
            "id": b["id"],
            "status": b["status"],
            "matchSource": b["match_source"],
            "telegramUserId": b["telegram_user_id"],
            "username": b["username"],
            "displayName": b["display_name"],
            "openUrl": open_url(b["telegram_user_id"], b["username"]),
            "phoneE164": b["phone_e164"],
            # Совпадение номера показывает только результат поиска. Владелец бизнеса
            # не считается подтверждённым, пока пользователь сам не подтвердил привязку.
            "confirmedByUser": b["status"] == "confirmed",
            "createdAt": b["created_at"],
            "confirmedAt": b["confirmed_at"],
            "endedAt": b["ended_at"],
            "endReason": b["end_reason"],
        }

    def lead_view(self, account_id: int, business_id: int) -> Dict[str, Any]:
        lead = self.ps.lead(account_id, business_id)
        check = self.ps.check(account_id, lead["phone_e164"]) if lead and lead["normalize_status"] == "ok" else None
        active = self.ps.active_binding(account_id, business_id)
        last = active or self.ps.last_binding(account_id, business_id)
        fd = self.first_drafts.view(account_id, business_id) if self.first_drafts is not None else None
        return {
            "businessId": business_id,
            "status": self.lead_status(lead, check),
            "phone": (
                {
                    "raw": lead["phone_raw"],
                    "override": lead["phone_override"],
                    "e164": lead["phone_e164"],
                    "extension": lead["phone_extension"],
                    "region": lead["region"],
                    "regionSource": lead["region_source"],
                    "status": lead["normalize_status"],
                    "reason": lead["normalize_reason"],
                }
                if lead
                else None
            ),
            "telegramEnabled": bool(lead and lead["telegram_enabled"]),
            "draftsEnabled": bool(lead and lead["drafts_enabled"]),
            "check": self.check_view(check) if lead and lead["telegram_enabled"] else None,
            "binding": self.binding_view(active),
            "previousBinding": self.binding_view(last) if active is None and last is not None else None,
            "canEnableDrafts": bool(lead and lead["telegram_enabled"] and active is not None and active["status"] == "confirmed"),
            "firstDraft": fd,
        }

    def history_view(self, account_id: int, business_id: int) -> Dict[str, Any]:
        rows = self.ps.history(account_id, business_id)
        return {
            "items": [
                {
                    "bindingId": r["binding_id"],
                    "event": r["event"],
                    "fromStatus": r["from_status"],
                    "toStatus": r["to_status"],
                    "reason": r["reason"],
                    "at": r["at"],
                    "telegramUserId": r["telegram_user_id"],
                    "matchSource": r["match_source"],
                    "displayName": r["display_name"],
                    "username": r["username"],
                }
                for r in rows
            ]
        }
