"""Простые структуры данных, общие для шлюза Telegram, хранилища и оркестратора."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: Optional[datetime]) -> Optional[str]:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def normalize_text(text: Optional[str]) -> str:
    """Нормализация для сравнения черновиков: переводы строк и крайние пробелы."""
    if not text:
        return ""
    return text.replace("\r\n", "\n").replace("\r", "\n").strip()


def text_hash(text: Optional[str]) -> Optional[str]:
    norm = normalize_text(text)
    if not norm:
        return None
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class AccountInfo:
    id: int
    first_name: str = ""
    username: Optional[str] = None


@dataclass(frozen=True)
class PeerRef:
    """Стабильная ссылка на пользователя Telegram: id + access_hash (не username)."""

    peer_id: int
    access_hash: int


@dataclass(frozen=True)
class DialogCandidate:
    peer_id: int
    title: str
    username: Optional[str]
    last_message_at: Optional[datetime]


@dataclass(frozen=True)
class TgMessage:
    peer_id: int
    message_id: int
    out: bool
    text: str
    date: datetime
    edit_date: Optional[datetime] = None
    has_media: bool = False


@dataclass(frozen=True)
class DraftSnapshot:
    text: str
    date: Optional[datetime] = None

    @property
    def hash(self) -> Optional[str]:
        return text_hash(self.text)

    @property
    def empty(self) -> bool:
        return not normalize_text(self.text)


@dataclass(frozen=True)
class ResolvedPhoneUser:
    """Результат contacts.resolvePhone: конкретный пользователь, которого Telegram вернул для номера."""

    user_id: int
    access_hash: int  # секрет разрешения peer: хранится только в мосте
    display_name: str
    username: Optional[str] = None
    is_self: bool = False
    is_bot: bool = False
