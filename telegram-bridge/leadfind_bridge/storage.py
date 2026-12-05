"""Устойчивое локальное хранилище моста (SQLite, WAL).

Хранит: привязки диалогов (allowlist), ограниченную историю сообщений выбранных
диалогов, черновики моста, попытки генерации и журнал событий с курсором.
Отдельный файл от базы парсера: мост и парсер не делят данные и блокировки.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

from .models import AccountInfo, PeerRef, TgMessage, iso, text_hash, utcnow

SCHEMA_VERSION = 4
MAX_TEXT = 4096

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dialogs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  peer_id INTEGER NOT NULL,
  access_hash INTEGER NOT NULL,
  business_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  username TEXT,
  ai_enabled INTEGER NOT NULL DEFAULT 0,
  consent_confirmed_at TEXT,
  rev INTEGER NOT NULL DEFAULT 0,
  last_message_id INTEGER NOT NULL DEFAULT 0,
  last_incoming_id INTEGER NOT NULL DEFAULT 0,
  last_outgoing_id INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT,
  state TEXT NOT NULL DEFAULT 'idle',
  state_reason TEXT,
  state_at TEXT NOT NULL,
  retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, peer_id),
  UNIQUE(account_id, business_id)
);
CREATE TABLE IF NOT EXISTS messages(
  dialog_id INTEGER NOT NULL REFERENCES dialogs(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  text TEXT NOT NULL,
  has_media INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL,
  edit_date TEXT,
  stored_at TEXT NOT NULL,
  PRIMARY KEY(dialog_id, message_id)
);
CREATE TABLE IF NOT EXISTS drafts(
  dialog_id INTEGER PRIMARY KEY REFERENCES dialogs(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  based_on_rev INTEGER NOT NULL,
  based_on_incoming_id INTEGER NOT NULL,
  generation_id INTEGER,
  source TEXT NOT NULL,
  written_hash TEXT,
  written_at TEXT,
  conflict_draft_hash TEXT,
  sent_message_id INTEGER,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS generations(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dialog_id INTEGER NOT NULL REFERENCES dialogs(id) ON DELETE CASCADE,
  idem_key TEXT NOT NULL UNIQUE,
  based_on_rev INTEGER NOT NULL,
  last_incoming_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  idem_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  account_id INTEGER,
  dialog_id INTEGER,
  business_id INTEGER,
  message_id INTEGER,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS draft_ops(
  op_id TEXT PRIMARY KEY,
  dialog_id INTEGER NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_dialog ON messages(dialog_id, message_id DESC);
CREATE INDEX IF NOT EXISTS events_by_time ON events(created_at);
CREATE INDEX IF NOT EXISTS generations_by_dialog ON generations(dialog_id, id DESC);
"""

# Миграции схемы. Каждая выполняется один раз в своей транзакции; версия в meta.
# Существующие таблицы v1 не меняются — новые данные лежат в отдельных таблицах.
MIGRATIONS: Dict[int, str] = {
    5: """
CREATE INDEX mon_source_feed ON mon_messages(account_id, username, seq);
CREATE INDEX mon_message_expiry ON mon_messages(account_id, published_at);
CREATE INDEX mon_member_chat ON mon_sources(account_id, chat_id) WHERE enabled=1 AND mode='member';
-- UNIQUE(account_id, seq) уже создаёт тот же индекс для общего потока.
DROP INDEX IF EXISTS mon_feed;
""",
    4: """
ALTER TABLE mon_sources ADD COLUMN participants_count INTEGER;
ALTER TABLE mon_sources ADD COLUMN history_ready INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mon_sources ADD COLUMN history_synced_at REAL NOT NULL DEFAULT 0;
ALTER TABLE mon_sources ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
UPDATE mon_sources SET checked_at=0;
""",
    3: """
CREATE TABLE mon_config(
  account_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
  stream_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  window_hours INTEGER NOT NULL DEFAULT 72, seq INTEGER NOT NULL DEFAULT 0,
  resolve_day TEXT NOT NULL DEFAULT '', resolve_count INTEGER NOT NULL DEFAULT 0,
  last_resolve REAL NOT NULL DEFAULT 0, last_history REAL NOT NULL DEFAULT 0,
  retry_at REAL NOT NULL DEFAULT 0
);
CREATE TABLE mon_sources(
  account_id INTEGER NOT NULL, username TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
  chat_id INTEGER, access_hash INTEGER, title TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'pending', reason TEXT, checked_at REAL NOT NULL DEFAULT 0,
  check_pending INTEGER NOT NULL DEFAULT 0,
  next_poll REAL NOT NULL DEFAULT 0, sync_id INTEGER NOT NULL DEFAULT 0,
  page_offset INTEGER NOT NULL DEFAULT 0, page_max INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id, username)
);
CREATE TABLE mon_messages(
  account_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
  seq INTEGER NOT NULL, username TEXT NOT NULL, text TEXT NOT NULL,
  published_at TEXT NOT NULL, edited_at TEXT, author_username TEXT, author_id TEXT, author_name TEXT,
  PRIMARY KEY(account_id, chat_id, message_id), UNIQUE(account_id, seq)
);
CREATE INDEX mon_feed ON mon_messages(account_id, seq);
""",
    # v2: проверка телефонов лидов через contacts.resolvePhone, привязки лид → аккаунт Telegram,
    # история привязок, первые черновики. Всё изолировано по подключённому аккаунту владельца.
    2: """
CREATE TABLE IF NOT EXISTS phone_checks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_account_id INTEGER NOT NULL,
  phone_e164 TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','resolved','unresolved','invalid_phone','rate_limited','error')),
  pending INTEGER NOT NULL DEFAULT 0,
  telegram_user_id INTEGER,
  access_hash INTEGER,
  username TEXT,
  display_name TEXT,
  source TEXT NOT NULL DEFAULT 'contacts.resolvePhone',
  error_code TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  requested_at TEXT,
  checked_at TEXT,
  expires_at TEXT,
  retry_after TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(telegram_account_id, phone_e164)
);
CREATE INDEX IF NOT EXISTS phone_checks_queue ON phone_checks(telegram_account_id, pending, requested_at);
CREATE TABLE IF NOT EXISTS lead_phones(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_account_id INTEGER NOT NULL,
  business_id INTEGER NOT NULL,
  phone_raw TEXT,
  phone_override TEXT,
  region TEXT,
  region_source TEXT,
  phone_e164 TEXT,
  phone_extension TEXT,
  normalize_status TEXT NOT NULL CHECK(normalize_status IN ('ok','missing','ambiguous','invalid')),
  normalize_reason TEXT,
  telegram_enabled INTEGER NOT NULL DEFAULT 0,
  drafts_enabled INTEGER NOT NULL DEFAULT 0,
  business_facts TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(telegram_account_id, business_id)
);
CREATE INDEX IF NOT EXISTS lead_phones_by_e164 ON lead_phones(telegram_account_id, phone_e164);
CREATE TABLE IF NOT EXISTS lead_bindings(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_account_id INTEGER NOT NULL,
  business_id INTEGER NOT NULL,
  telegram_user_id INTEGER NOT NULL,
  access_hash INTEGER NOT NULL,
  phone_e164 TEXT,
  check_id INTEGER,
  match_source TEXT NOT NULL CHECK(match_source IN ('phone_lookup','manual_dialog')),
  status TEXT NOT NULL CHECK(status IN ('suggested','confirmed','rejected','stale','removed')),
  display_name TEXT,
  username TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  confirmed_at TEXT,
  ended_at TEXT,
  end_reason TEXT
);
CREATE INDEX IF NOT EXISTS lead_bindings_by_business ON lead_bindings(telegram_account_id, business_id, id DESC);
CREATE TABLE IF NOT EXISTS lead_binding_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  binding_id INTEGER NOT NULL,
  telegram_account_id INTEGER NOT NULL,
  business_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lead_binding_history_by_business ON lead_binding_history(telegram_account_id, business_id, id DESC);
CREATE TABLE IF NOT EXISTS first_drafts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_account_id INTEGER NOT NULL,
  business_id INTEGER NOT NULL,
  telegram_user_id INTEGER NOT NULL,
  offer_version TEXT NOT NULL,
  binding_id INTEGER NOT NULL,
  dialog_id INTEGER,
  status TEXT NOT NULL,
  reason TEXT,
  text TEXT,
  text_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(telegram_account_id, business_id, telegram_user_id, offer_version)
);
""",
}


class StoreConflict(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class IngestResult:
    kind: str  # new | edit | duplicate
    rev: int
    direction: str


def _now() -> str:
    return iso(utcnow())  # type: ignore[return-value]


class Store:
    def __init__(self, path: Path):
        self.path = path
        self._db = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA foreign_keys=ON")
        self._db.execute("PRAGMA busy_timeout=5000")
        self._db.executescript(SCHEMA)
        self._migrate()
        try:
            path.chmod(0o600)
        except OSError:
            pass

    def close(self) -> None:
        self._db.close()

    def _migrate(self) -> None:
        """Применяет недостающие миграции. Новая база — это v1 (SCHEMA) + все миграции."""
        current = int(self.meta("schema_version") or 1)
        for version in sorted(MIGRATIONS):
            if version <= current:
                continue
            try:
                self._db.executescript(
                    "BEGIN IMMEDIATE;\n"
                    + MIGRATIONS[version]
                    + f"\nINSERT INTO meta(key, value) VALUES('schema_version', '{version}')"
                    " ON CONFLICT(key) DO UPDATE SET value = excluded.value;\nCOMMIT;"
                )
            except BaseException:
                if self._db.in_transaction:
                    self._db.execute("ROLLBACK")
                raise
            current = version
        if self.meta("schema_version") is None:
            self.set_meta("schema_version", str(current))

    @property
    def schema_version(self) -> int:
        return int(self.meta("schema_version") or 0)

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        self._db.execute("BEGIN IMMEDIATE")
        try:
            yield self._db
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        else:
            self._db.execute("COMMIT")

    def _one(self, sql: str, *params: Any) -> Optional[Dict[str, Any]]:
        row = self._db.execute(sql, params).fetchone()
        return dict(row) if row else None

    def _all(self, sql: str, *params: Any) -> List[Dict[str, Any]]:
        return [dict(r) for r in self._db.execute(sql, params).fetchall()]

    # ── meta / аккаунт ──────────────────────────────────────────────────────

    def meta(self, key: str) -> Optional[str]:
        row = self._one("SELECT value FROM meta WHERE key = ?", key)
        return row["value"] if row else None

    def set_meta(self, key: str, value: str) -> None:
        self._db.execute(
            "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )

    @property
    def account_id(self) -> Optional[int]:
        raw = self.meta("account_id")
        return int(raw) if raw else None

    def set_account(self, me: AccountInfo) -> bool:
        """Запоминает текущий аккаунт. True — если аккаунт сменился."""
        prev = self.account_id
        self.set_meta("account_id", str(me.id))
        if prev != me.id:
            self.add_event("account_changed", account_id=me.id, data={"previous": prev is not None})
            return True
        return False

    def clear_account(self) -> None:
        self._db.execute("DELETE FROM meta WHERE key = 'account_id'")

    # ── события ─────────────────────────────────────────────────────────────

    def add_event(
        self,
        type_: str,
        *,
        idem_key: Optional[str] = None,
        account_id: Optional[int] = None,
        dialog_id: Optional[int] = None,
        business_id: Optional[int] = None,
        message_id: Optional[int] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> bool:
        """Добавляет событие. False — событие с таким ключом уже было (дубликат)."""
        key = idem_key or f"{type_}:{secrets.token_hex(10)}"
        cur = self._db.execute(
            "INSERT OR IGNORE INTO events(idem_key, type, account_id, dialog_id, business_id, message_id, data, created_at)"
            " VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            (key, type_, account_id, dialog_id, business_id, message_id, json.dumps(data or {}, ensure_ascii=False), _now()),
        )
        return cur.rowcount == 1

    def events_after(self, after: int, limit: int, account_id: Optional[int]) -> List[Dict[str, Any]]:
        rows = self._all(
            "SELECT * FROM events WHERE seq > ? AND (account_id IS NULL OR account_id = ?) ORDER BY seq LIMIT ?",
            after,
            account_id if account_id is not None else -1,
            limit,
        )
        for r in rows:
            r["data"] = json.loads(r["data"] or "{}")
        return rows

    def last_event_seq(self) -> int:
        row = self._one("SELECT COALESCE(MAX(seq), 0) AS s FROM events")
        return int(row["s"]) if row else 0

    # ── диалоги (allowlist) ─────────────────────────────────────────────────

    def bind_dialog(self, account_id: int, peer: PeerRef, business_id: int, title: str, username: Optional[str]) -> Dict[str, Any]:
        now = _now()
        with self.tx() as db:
            by_peer = self._one("SELECT * FROM dialogs WHERE account_id = ? AND peer_id = ?", account_id, peer.peer_id)
            by_business = self._one("SELECT * FROM dialogs WHERE account_id = ? AND business_id = ?", account_id, business_id)
            if by_peer and by_peer["business_id"] != business_id:
                raise StoreConflict("peer_already_bound", "Этот диалог Telegram уже привязан к другому клиенту")
            if by_business and by_business["peer_id"] != peer.peer_id:
                raise StoreConflict("business_already_bound", "К этому клиенту уже привязан другой диалог Telegram")
            if by_peer:
                db.execute(
                    "UPDATE dialogs SET access_hash = ?, title = ?, username = ?, updated_at = ? WHERE id = ?",
                    (peer.access_hash, title[:200], username, now, by_peer["id"]),
                )
                dialog_id = by_peer["id"]
            else:
                cur = db.execute(
                    "INSERT INTO dialogs(account_id, peer_id, access_hash, business_id, title, username, state, state_at, created_at, updated_at)"
                    " VALUES(?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)",
                    (account_id, peer.peer_id, peer.access_hash, business_id, title[:200], username, now, now, now),
                )
                dialog_id = int(cur.lastrowid)
                self.add_event("dialog_bound", account_id=account_id, dialog_id=dialog_id, business_id=business_id)
        return self.get_dialog(dialog_id, account_id)  # type: ignore[return-value]

    def unbind_dialog(self, dialog_id: int, account_id: int) -> bool:
        d = self.get_dialog(dialog_id, account_id)
        if not d:
            return False
        with self.tx() as db:
            db.execute("DELETE FROM dialogs WHERE id = ?", (dialog_id,))
            self.add_event("dialog_unbound", account_id=account_id, dialog_id=dialog_id, business_id=d["business_id"])
        return True

    def get_dialog(self, dialog_id: int, account_id: Optional[int]) -> Optional[Dict[str, Any]]:
        if account_id is None:
            return None
        return self._one("SELECT * FROM dialogs WHERE id = ? AND account_id = ?", dialog_id, account_id)

    def dialog_by_peer(self, account_id: Optional[int], peer_id: int) -> Optional[Dict[str, Any]]:
        if account_id is None:
            return None
        return self._one("SELECT * FROM dialogs WHERE account_id = ? AND peer_id = ?", account_id, peer_id)

    def dialog_by_business(self, account_id: Optional[int], business_id: int) -> Optional[Dict[str, Any]]:
        if account_id is None:
            return None
        return self._one("SELECT * FROM dialogs WHERE account_id = ? AND business_id = ?", account_id, business_id)

    def list_dialogs(self, account_id: Optional[int]) -> List[Dict[str, Any]]:
        if account_id is None:
            return []
        return self._all("SELECT * FROM dialogs WHERE account_id = ? ORDER BY id", account_id)

    def set_ai_enabled(self, dialog_id: int, enabled: bool) -> None:
        now = _now()
        self._db.execute(
            "UPDATE dialogs SET ai_enabled = ?, consent_confirmed_at = CASE WHEN ? THEN ? ELSE consent_confirmed_at END, updated_at = ? WHERE id = ?",
            (1 if enabled else 0, 1 if enabled else 0, now, now, dialog_id),
        )

    def update_identity(self, dialog_id: int, title: str, username: Optional[str]) -> None:
        self._db.execute("UPDATE dialogs SET title = ?, username = ?, updated_at = ? WHERE id = ?", (title[:200], username, _now(), dialog_id))

    def set_state(self, dialog: Dict[str, Any], state: str, reason: Optional[str] = None, retry_at: Optional[str] = None) -> None:
        now = _now()
        self._db.execute(
            "UPDATE dialogs SET state = ?, state_reason = ?, state_at = ?, retry_at = ?, updated_at = ? WHERE id = ?",
            (state, reason, now, retry_at, now, dialog["id"]),
        )
        self.add_event(
            "dialog_state",
            account_id=dialog["account_id"],
            dialog_id=dialog["id"],
            business_id=dialog["business_id"],
            data={"state": state, "reason": reason},
        )

    # ── сообщения ───────────────────────────────────────────────────────────

    def ingest_message(self, dialog: Dict[str, Any], msg: TgMessage, *, edited: bool) -> IngestResult:
        """Сохраняет сообщение разрешённого диалога. Повтор того же события — duplicate."""
        direction = "out" if msg.out else "in"
        text = (msg.text or "")[:MAX_TEXT]
        now = _now()
        with self.tx() as db:
            existing = self._one("SELECT text, edit_date FROM messages WHERE dialog_id = ? AND message_id = ?", dialog["id"], msg.message_id)
            current = self._one("SELECT rev, last_message_id FROM dialogs WHERE id = ?", dialog["id"])
            if current is None:
                return IngestResult("duplicate", 0, direction)
            rev = int(current["rev"])
            if existing is None:
                if edited and msg.message_id <= int(current["last_message_id"]):
                    # Правка сообщения вне хранимой истории — на актуальный ответ не влияет.
                    return IngestResult("duplicate", rev, direction)
                db.execute(
                    "INSERT INTO messages(dialog_id, message_id, direction, text, has_media, date, edit_date, stored_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                    (dialog["id"], msg.message_id, direction, text, 1 if msg.has_media else 0, iso(msg.date), iso(msg.edit_date), now),
                )
                rev += 1
                db.execute(
                    "UPDATE dialogs SET rev = ?, last_message_id = MAX(last_message_id, ?),"
                    " last_incoming_id = CASE WHEN ? = 'in' THEN MAX(last_incoming_id, ?) ELSE last_incoming_id END,"
                    " last_outgoing_id = CASE WHEN ? = 'out' THEN MAX(last_outgoing_id, ?) ELSE last_outgoing_id END,"
                    " last_activity_at = ?, updated_at = ? WHERE id = ?",
                    (rev, msg.message_id, direction, msg.message_id, direction, msg.message_id, iso(msg.date), now, dialog["id"]),
                )
                self.add_event(
                    "message",
                    idem_key=f"msg:{dialog['id']}:{msg.message_id}",
                    account_id=dialog["account_id"],
                    dialog_id=dialog["id"],
                    business_id=dialog["business_id"],
                    message_id=msg.message_id,
                    data={"direction": direction, "length": len(text), "hasMedia": msg.has_media},
                )
                self._trim(dialog["id"])
                return IngestResult("new", rev, direction)
            if existing["text"] == text:
                return IngestResult("duplicate", rev, direction)
            db.execute(
                "UPDATE messages SET text = ?, edit_date = ? WHERE dialog_id = ? AND message_id = ?",
                (text, iso(msg.edit_date or utcnow()), dialog["id"], msg.message_id),
            )
            rev += 1
            db.execute("UPDATE dialogs SET rev = ?, updated_at = ? WHERE id = ?", (rev, now, dialog["id"]))
            self.add_event(
                "message_edited",
                idem_key=f"edit:{dialog['id']}:{msg.message_id}:{text_hash(text) or 'empty'}",
                account_id=dialog["account_id"],
                dialog_id=dialog["id"],
                business_id=dialog["business_id"],
                message_id=msg.message_id,
                data={"direction": direction, "length": len(text)},
            )
            return IngestResult("edit", rev, direction)

    _history_limit = 200

    def configure(self, *, history_limit: int) -> None:
        self._history_limit = history_limit

    def _trim(self, dialog_id: int) -> None:
        self._db.execute(
            "DELETE FROM messages WHERE dialog_id = ? AND message_id NOT IN"
            " (SELECT message_id FROM messages WHERE dialog_id = ? ORDER BY message_id DESC LIMIT ?)",
            (dialog_id, dialog_id, self._history_limit),
        )

    def context(self, dialog_id: int, limit: int) -> List[Dict[str, Any]]:
        rows = self._all(
            "SELECT message_id, direction, text, has_media, date, edit_date FROM messages WHERE dialog_id = ? ORDER BY message_id DESC LIMIT ?",
            dialog_id,
            limit,
        )
        rows.reverse()
        return rows

    def messages(self, dialog_id: int, limit: int, before_id: Optional[int]) -> List[Dict[str, Any]]:
        if before_id:
            rows = self._all(
                "SELECT message_id, direction, text, has_media, date, edit_date FROM messages WHERE dialog_id = ? AND message_id < ? ORDER BY message_id DESC LIMIT ?",
                dialog_id,
                before_id,
                limit,
            )
        else:
            rows = self._all(
                "SELECT message_id, direction, text, has_media, date, edit_date FROM messages WHERE dialog_id = ? ORDER BY message_id DESC LIMIT ?",
                dialog_id,
                limit,
            )
        rows.reverse()
        return rows

    def message(self, dialog_id: int, message_id: int) -> Optional[Dict[str, Any]]:
        return self._one("SELECT * FROM messages WHERE dialog_id = ? AND message_id = ?", dialog_id, message_id)

    # ── генерации ───────────────────────────────────────────────────────────

    def generation(self, dialog_id: int, rev: int) -> Optional[Dict[str, Any]]:
        return self._one("SELECT * FROM generations WHERE idem_key = ?", f"{dialog_id}:{rev}")

    def start_generation(self, dialog: Dict[str, Any]) -> Dict[str, Any]:
        key = f"{dialog['id']}:{dialog['rev']}"
        now = _now()
        self._db.execute(
            "INSERT INTO generations(dialog_id, idem_key, based_on_rev, last_incoming_id, status, attempts, created_at)"
            " VALUES(?, ?, ?, ?, 'running', 1, ?)"
            " ON CONFLICT(idem_key) DO UPDATE SET status = 'running', error_code = NULL, attempts = attempts + 1, finished_at = NULL",
            (dialog["id"], key, dialog["rev"], dialog["last_incoming_id"], now),
        )
        return self._one("SELECT * FROM generations WHERE idem_key = ?", key)  # type: ignore[return-value]

    def finish_generation(self, generation_id: int, status: str, error_code: Optional[str] = None) -> None:
        self._db.execute(
            "UPDATE generations SET status = ?, error_code = ?, finished_at = ? WHERE id = ?",
            (status, error_code, _now(), generation_id),
        )

    # ── черновики ───────────────────────────────────────────────────────────

    def draft(self, dialog_id: int) -> Optional[Dict[str, Any]]:
        return self._one("SELECT * FROM drafts WHERE dialog_id = ?", dialog_id)

    def save_ready_draft(self, dialog: Dict[str, Any], text: str, based_on_rev: int, generation_id: Optional[int], source: str) -> Dict[str, Any]:
        now = _now()
        h = text_hash(text)
        self._db.execute(
            "INSERT INTO drafts(dialog_id, status, text, text_hash, based_on_rev, based_on_incoming_id, generation_id, source, updated_at)"
            " VALUES(?, 'ready', ?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(dialog_id) DO UPDATE SET status = 'ready', text = excluded.text, text_hash = excluded.text_hash,"
            " based_on_rev = excluded.based_on_rev, based_on_incoming_id = excluded.based_on_incoming_id,"
            " generation_id = excluded.generation_id, source = excluded.source, conflict_draft_hash = NULL,"
            " sent_message_id = NULL, updated_at = excluded.updated_at",
            (dialog["id"], text[:MAX_TEXT], h, based_on_rev, dialog["last_incoming_id"], generation_id, source, now),
        )
        return self.draft(dialog["id"])  # type: ignore[return-value]

    def mark_draft(self, dialog_id: int, status: str, **fields: Any) -> None:
        allowed = {"written_hash", "written_at", "conflict_draft_hash", "sent_message_id"}
        sets = ["status = ?", "updated_at = ?"]
        params: List[Any] = [status, _now()]
        for k, v in fields.items():
            if k not in allowed:
                raise ValueError(k)
            sets.append(f"{k} = ?")
            params.append(v)
        params.append(dialog_id)
        self._db.execute(f"UPDATE drafts SET {', '.join(sets)} WHERE dialog_id = ?", params)

    def draft_op(self, op_id: str) -> Optional[Dict[str, Any]]:
        row = self._one("SELECT result FROM draft_ops WHERE op_id = ?", op_id)
        return json.loads(row["result"]) if row else None

    def save_draft_op(self, op_id: str, dialog_id: int, result: Dict[str, Any]) -> None:
        self._db.execute(
            "INSERT OR IGNORE INTO draft_ops(op_id, dialog_id, result, created_at) VALUES(?, ?, ?, ?)",
            (op_id, dialog_id, json.dumps(result, ensure_ascii=False), _now()),
        )

    # ── обслуживание ────────────────────────────────────────────────────────

    def purge(self, retention_days: int, events_max_rows: int) -> Dict[str, int]:
        cutoff = iso(utcnow() - timedelta(days=retention_days))
        with self.tx() as db:
            m = db.execute("DELETE FROM messages WHERE date < ?", (cutoff,)).rowcount
            e = db.execute("DELETE FROM events WHERE created_at < ?", (cutoff,)).rowcount
            e += db.execute(
                "DELETE FROM events WHERE seq <= (SELECT COALESCE(MAX(seq), 0) FROM events) - ?",
                (events_max_rows,),
            ).rowcount
            g = db.execute("DELETE FROM generations WHERE created_at < ? AND status <> 'running'", (cutoff,)).rowcount
            o = db.execute("DELETE FROM draft_ops WHERE created_at < ?", (cutoff,)).rowcount
            # Устаревшие результаты проверки телефонов (не в очереди). Привязки хранят свои данные.
            p = db.execute(
                "DELETE FROM phone_checks WHERE pending = 0 AND COALESCE(expires_at, checked_at, updated_at) < ?", (cutoff,)
            ).rowcount
        return {"messages": m, "events": e, "generations": g, "draftOps": o, "phoneChecks": p}

    def purge_all_conversations(self) -> None:
        """Удаляет все привязки, историю и черновики (по явному запросу при отключении)."""
        with self.tx() as db:
            db.execute("DELETE FROM dialogs")
            db.execute("DELETE FROM draft_ops")
            for table in ("phone_checks", "lead_phones", "lead_bindings", "lead_binding_history", "first_drafts", "mon_messages", "mon_sources", "mon_config"):
                db.execute(f"DELETE FROM {table}")
