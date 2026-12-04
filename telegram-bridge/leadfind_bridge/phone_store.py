"""Хранилище проверок телефонов лидов (таблицы миграции v2 в bridge.db).

Все записи изолированы по подключённому аккаунту владельца (telegram_account_id):
результаты проверки и access_hash одного аккаунта никогда не читаются другим.

- phone_checks — кеш и очередь: один ряд на (аккаунт, номер E.164). pending=1 —
  задача в очереди; результат хранит конкретного пользователя (id + access_hash),
  срок годности и retry_after после FloodWait;
- lead_phones — телефон лида: исходная строка без изменений, E.164 отдельно,
  страна, флаги «включён в Telegram-обработку» и «готовить черновики»;
- lead_bindings — привязка бизнеса к аккаунту Telegram (отдельно для каждого
  бизнеса: филиалы с одним номером не объединяются);
- lead_binding_history — история изменений привязок;
- first_drafts — первые черновики; уникальность по
  аккаунт + бизнес + Telegram user id + версия предложения.

access_hash нужен только мосту для обращения к peer и наружу не отдаётся.
"""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any, Dict, List, Optional

from .models import ResolvedPhoneUser, iso, utcnow
from .storage import Store

CHECK_FIELDS_ALLOWED = {
    "status",
    "pending",
    "telegram_user_id",
    "access_hash",
    "username",
    "display_name",
    "error_code",
    "attempts",
    "requested_at",
    "checked_at",
    "expires_at",
    "retry_after",
}
FIRST_DRAFT_FIELDS_ALLOWED = {"status", "reason", "text", "text_hash", "attempts", "retry_at", "dialog_id", "binding_id"}
ACTIVE_BINDING = ("suggested", "confirmed")


class PhoneStore:
    def __init__(self, store: Store):
        self.store = store

    @property
    def db(self):  # type: ignore[no-untyped-def]
        return self.store._db

    def _one(self, sql: str, *params: Any) -> Optional[Dict[str, Any]]:
        return self.store._one(sql, *params)

    def _all(self, sql: str, *params: Any) -> List[Dict[str, Any]]:
        return self.store._all(sql, *params)

    @staticmethod
    def _now(now: Optional[datetime] = None) -> str:
        return iso(now or utcnow())  # type: ignore[return-value]

    # ── телефоны лидов ──────────────────────────────────────────────────────

    def lead(self, account_id: int, business_id: int) -> Optional[Dict[str, Any]]:
        return self._one("SELECT * FROM lead_phones WHERE telegram_account_id = ? AND business_id = ?", account_id, business_id)

    def leads_by_e164(self, account_id: int, e164: str, *, enabled_only: bool = True) -> List[Dict[str, Any]]:
        sql = "SELECT * FROM lead_phones WHERE telegram_account_id = ? AND phone_e164 = ?"
        if enabled_only:
            sql += " AND telegram_enabled = 1"
        return self._all(sql + " ORDER BY business_id", account_id, e164)

    def save_lead(self, account_id: int, business_id: int, fields: Dict[str, Any], now: Optional[datetime] = None) -> Dict[str, Any]:
        """Создаёт или обновляет телефон лида. Пишет только если что-то изменилось."""
        ts = self._now(now)
        cur = self.lead(account_id, business_id)
        if cur is None:
            row = {
                "phone_raw": None,
                "phone_override": None,
                "region": None,
                "region_source": None,
                "phone_e164": None,
                "phone_extension": None,
                "normalize_status": "missing",
                "normalize_reason": None,
                "telegram_enabled": 0,
                "drafts_enabled": 0,
                "business_facts": "{}",
            }
            row.update(fields)
            cols = ", ".join(row)
            marks = ", ".join("?" for _ in row)
            self.db.execute(
                f"INSERT INTO lead_phones(telegram_account_id, business_id, {cols}, created_at, updated_at) VALUES(?, ?, {marks}, ?, ?)",
                (account_id, business_id, *row.values(), ts, ts),
            )
        else:
            changed = {k: v for k, v in fields.items() if cur.get(k) != v}
            if changed:
                sets = ", ".join(f"{k} = ?" for k in changed)
                self.db.execute(
                    f"UPDATE lead_phones SET {sets}, updated_at = ? WHERE id = ?",
                    (*changed.values(), ts, cur["id"]),
                )
        return self.lead(account_id, business_id)  # type: ignore[return-value]

    @staticmethod
    def facts(lead: Dict[str, Any]) -> Dict[str, Any]:
        try:
            data = json.loads(lead.get("business_facts") or "{}")
        except ValueError:
            return {}
        return data if isinstance(data, dict) else {}

    # ── кеш и очередь проверок ──────────────────────────────────────────────

    def check(self, account_id: int, e164: Optional[str]) -> Optional[Dict[str, Any]]:
        if not e164:
            return None
        return self._one("SELECT * FROM phone_checks WHERE telegram_account_id = ? AND phone_e164 = ?", account_id, e164)

    def check_by_id(self, check_id: int) -> Optional[Dict[str, Any]]:
        return self._one("SELECT * FROM phone_checks WHERE id = ?", check_id)

    def queue_check(self, account_id: int, e164: str, now: Optional[datetime] = None) -> Dict[str, Any]:
        """Ставит номер в очередь. Повторный запрос того же номера не создаёт второй задачи."""
        ts = self._now(now)
        self.db.execute(
            "INSERT INTO phone_checks(telegram_account_id, phone_e164, status, pending, requested_at, created_at, updated_at)"
            " VALUES(?, ?, 'queued', 1, ?, ?, ?)"
            " ON CONFLICT(telegram_account_id, phone_e164) DO UPDATE SET"
            "   status = CASE WHEN phone_checks.pending = 1 THEN phone_checks.status ELSE 'queued' END,"
            "   requested_at = CASE WHEN phone_checks.pending = 1 THEN phone_checks.requested_at ELSE excluded.requested_at END,"
            "   pending = 1, updated_at = excluded.updated_at",
            (account_id, e164, ts, ts, ts),
        )
        return self.check(account_id, e164)  # type: ignore[return-value]

    def update_check(self, check_id: int, now: Optional[datetime] = None, **fields: Any) -> None:
        bad = set(fields) - CHECK_FIELDS_ALLOWED
        if bad:
            raise ValueError(", ".join(sorted(bad)))
        sets = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(f"UPDATE phone_checks SET {sets}, updated_at = ? WHERE id = ?", (*fields.values(), self._now(now), check_id))

    def next_job(self, account_id: int, now: datetime) -> Optional[Dict[str, Any]]:
        return self._one(
            "SELECT * FROM phone_checks WHERE telegram_account_id = ? AND pending = 1"
            " AND (retry_after IS NULL OR retry_after <= ?) ORDER BY requested_at, id LIMIT 1",
            account_id,
            iso(now),
        )

    def next_retry_after(self, account_id: int) -> Optional[str]:
        row = self._one(
            "SELECT MIN(retry_after) AS r FROM phone_checks WHERE telegram_account_id = ? AND pending = 1 AND retry_after IS NOT NULL",
            account_id,
        )
        return row["r"] if row else None

    def pending_count(self, account_id: int) -> int:
        row = self._one("SELECT COUNT(*) AS n FROM phone_checks WHERE telegram_account_id = ? AND pending = 1", account_id)
        return int(row["n"]) if row else 0

    # ── привязки ────────────────────────────────────────────────────────────

    def binding(self, account_id: int, binding_id: int) -> Optional[Dict[str, Any]]:
        return self._one("SELECT * FROM lead_bindings WHERE id = ? AND telegram_account_id = ?", binding_id, account_id)

    def active_binding(self, account_id: int, business_id: int) -> Optional[Dict[str, Any]]:
        return self._one(
            "SELECT * FROM lead_bindings WHERE telegram_account_id = ? AND business_id = ? AND status IN ('suggested','confirmed')"
            " ORDER BY id DESC LIMIT 1",
            account_id,
            business_id,
        )

    def last_binding(self, account_id: int, business_id: int) -> Optional[Dict[str, Any]]:
        return self._one(
            "SELECT * FROM lead_bindings WHERE telegram_account_id = ? AND business_id = ? ORDER BY id DESC LIMIT 1", account_id, business_id
        )

    def _history(self, b: Dict[str, Any], event: str, from_status: Optional[str], to_status: str, reason: Optional[str], ts: str) -> None:
        self.db.execute(
            "INSERT INTO lead_binding_history(binding_id, telegram_account_id, business_id, event, from_status, to_status, reason, at)"
            " VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            (b["id"], b["telegram_account_id"], b["business_id"], event, from_status, to_status, reason, ts),
        )

    def create_binding(
        self,
        account_id: int,
        business_id: int,
        user: ResolvedPhoneUser,
        *,
        match_source: str,
        status: str,
        phone_e164: Optional[str],
        check_id: Optional[int],
        event: str,
        reason: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        """Новая активная привязка. Прежняя активная (если есть) должна быть завершена вызывающим."""
        ts = self._now(now)
        with self.store.tx() as db:
            cur = db.execute(
                "INSERT INTO lead_bindings(telegram_account_id, business_id, telegram_user_id, access_hash, phone_e164, check_id,"
                " match_source, status, display_name, username, created_at, updated_at, confirmed_at)"
                " VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    account_id,
                    business_id,
                    user.user_id,
                    user.access_hash,
                    phone_e164,
                    check_id,
                    match_source,
                    status,
                    (user.display_name or "")[:200],
                    user.username,
                    ts,
                    ts,
                    ts if status == "confirmed" else None,
                ),
            )
            b = self._one("SELECT * FROM lead_bindings WHERE id = ?", int(cur.lastrowid))
            assert b is not None
            self._history(b, event, None, status, reason, ts)
        return b

    def transition(self, b: Dict[str, Any], to_status: str, event: str, reason: Optional[str] = None, now: Optional[datetime] = None) -> Dict[str, Any]:
        ts = self._now(now)
        ended = to_status in ("rejected", "stale", "removed")
        with self.store.tx() as db:
            db.execute(
                "UPDATE lead_bindings SET status = ?, updated_at = ?,"
                " confirmed_at = CASE WHEN ? = 'confirmed' THEN ? ELSE confirmed_at END,"
                " ended_at = CASE WHEN ? THEN ? ELSE ended_at END,"
                " end_reason = CASE WHEN ? THEN ? ELSE end_reason END WHERE id = ?",
                (to_status, ts, to_status, ts, 1 if ended else 0, ts, 1 if ended else 0, reason, b["id"]),
            )
            self._history(b, event, b["status"], to_status, reason, ts)
        return self._one("SELECT * FROM lead_bindings WHERE id = ?", b["id"])  # type: ignore[return-value]

    def refresh_binding_identity(self, b: Dict[str, Any], user: ResolvedPhoneUser, check_id: Optional[int]) -> None:
        self.db.execute(
            "UPDATE lead_bindings SET display_name = ?, username = ?, access_hash = ?, check_id = COALESCE(?, check_id), updated_at = ? WHERE id = ?",
            ((user.display_name or "")[:200], user.username, user.access_hash, check_id, self._now(), b["id"]),
        )

    def history(self, account_id: int, business_id: int, limit: int = 50) -> List[Dict[str, Any]]:
        return self._all(
            "SELECT h.*, b.telegram_user_id, b.match_source, b.display_name, b.username FROM lead_binding_history h"
            " JOIN lead_bindings b ON b.id = h.binding_id"
            " WHERE h.telegram_account_id = ? AND h.business_id = ? ORDER BY h.id DESC LIMIT ?",
            account_id,
            business_id,
            limit,
        )

    # ── первые черновики ────────────────────────────────────────────────────

    def first_draft(self, draft_id: int) -> Optional[Dict[str, Any]]:
        return self._one("SELECT * FROM first_drafts WHERE id = ?", draft_id)

    def latest_first_draft(self, account_id: int, business_id: int) -> Optional[Dict[str, Any]]:
        return self._one(
            "SELECT * FROM first_drafts WHERE telegram_account_id = ? AND business_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
            account_id,
            business_id,
        )

    def ensure_first_draft(self, account_id: int, business_id: int, telegram_user_id: int, offer_version: str, binding_id: int) -> Dict[str, Any]:
        """Идемпотентно: один первый черновик на аккаунт + бизнес + пользователь + версию предложения."""
        ts = self._now()
        self.db.execute(
            "INSERT OR IGNORE INTO first_drafts(telegram_account_id, business_id, telegram_user_id, offer_version, binding_id, status, created_at, updated_at)"
            " VALUES(?, ?, ?, ?, ?, 'queued', ?, ?)",
            (account_id, business_id, telegram_user_id, offer_version, binding_id, ts, ts),
        )
        return self._one(  # type: ignore[return-value]
            "SELECT * FROM first_drafts WHERE telegram_account_id = ? AND business_id = ? AND telegram_user_id = ? AND offer_version = ?",
            account_id,
            business_id,
            telegram_user_id,
            offer_version,
        )

    def update_first_draft(self, draft_id: int, **fields: Any) -> Dict[str, Any]:
        bad = set(fields) - FIRST_DRAFT_FIELDS_ALLOWED
        if bad:
            raise ValueError(", ".join(sorted(bad)))
        sets = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(f"UPDATE first_drafts SET {sets}, updated_at = ? WHERE id = ?", (*fields.values(), self._now(), draft_id))
        return self.first_draft(draft_id)  # type: ignore[return-value]

    def first_drafts_with_status(self, account_id: int, statuses: tuple) -> List[Dict[str, Any]]:
        marks = ",".join("?" for _ in statuses)
        return self._all(f"SELECT * FROM first_drafts WHERE telegram_account_id = ? AND status IN ({marks}) ORDER BY id", account_id, *statuses)

    def first_drafts_for_business(self, account_id: int, business_id: int, statuses: tuple) -> List[Dict[str, Any]]:
        marks = ",".join("?" for _ in statuses)
        return self._all(
            f"SELECT * FROM first_drafts WHERE telegram_account_id = ? AND business_id = ? AND status IN ({marks}) ORDER BY id",
            account_id,
            business_id,
            *statuses,
        )
