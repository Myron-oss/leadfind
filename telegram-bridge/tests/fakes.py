"""Фейки ТОЛЬКО для тестов: Telegram-шлюз и AI. В рабочем режиме не используются."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from leadfind_bridge.ai_adapter import AiAdapter, AiRequest, AiResult
from leadfind_bridge.config import Settings
from leadfind_bridge.gateway import TelegramGateway
from leadfind_bridge.models import AccountInfo, DialogCandidate, DraftSnapshot, PeerRef, ResolvedPhoneUser, TgMessage

T0 = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)


def settings(tmp: Path, **kw: Any) -> Settings:
    base = dict(
        state_dir=tmp,
        api_id=1,
        api_hash="0" * 32,
        api_token="t" * 48,
        debounce_ms=40,
        debounce_max_ms=400,
        ai_timeout_s=5,
    )
    base.update(kw)
    return Settings(**base)  # type: ignore[arg-type]


def msg(peer: int, mid: int, text: str, out: bool = False, minutes: int = 0) -> TgMessage:
    return TgMessage(peer_id=peer, message_id=mid, out=out, text=text, date=T0 + timedelta(minutes=minutes or mid))


class FakeGateway(TelegramGateway):
    def __init__(self, me: AccountInfo = AccountInfo(id=1000, first_name="Owner")):
        self.me = me
        self.authorized = True
        self.users: Dict[int, tuple] = {}
        self.history: Dict[int, List[TgMessage]] = {}
        self.drafts: Dict[int, DraftSnapshot] = {}
        self.saved: List[tuple] = []
        self.calls: List[str] = []
        self.connect_errors: List[BaseException] = []
        self.run_errors: List[BaseException] = []
        self.read_errors: List[BaseException] = []
        self.save_errors: List[BaseException] = []
        self.after_read: Optional[Callable[[int], Any]] = None
        self.connected = False
        self._disc: Optional[asyncio.Event] = None
        self.logged_out = False
        # Поиск по номеру: цифры E.164 → пользователь. Неизвестный номер → None (как PHONE_NOT_OCCUPIED).
        self.phones: Dict[str, ResolvedPhoneUser] = {}
        self.phone_calls: List[str] = []
        self.phone_errors: List[BaseException] = []
        self.on_resolve: Optional[Callable[[str], Any]] = None
        # Вход с сайта: ожидаемый код и (если задан) пароль 2FA.
        self.login_code = "12345"
        self.login_password: Optional[str] = None
        self.auth_calls: List[str] = []
        self.send_code_errors: List[BaseException] = []

    def add_user(self, peer_id: int, title: str = "Клиент", username: Optional[str] = None) -> None:
        self.users[peer_id] = (PeerRef(peer_id, peer_id * 7 + 1), title, username)

    async def connect(self) -> None:
        self.calls.append("connect")
        if self.connect_errors:
            raise self.connect_errors.pop(0)
        self.connected = True
        self._disc = asyncio.Event()

    async def is_authorized(self) -> bool:
        return self.authorized

    async def get_me(self) -> AccountInfo:
        self.calls.append("get_me")
        return self.me

    async def run_until_disconnected(self) -> None:
        if self.run_errors:
            err = self.run_errors.pop(0)
            await asyncio.sleep(0.01)
            raise err
        if self._disc is None:
            self._disc = asyncio.Event()
        await self._disc.wait()

    async def disconnect(self) -> None:
        self.connected = False
        if self._disc is not None:
            self._disc.set()

    async def list_private_dialogs(self, query: str, limit: int) -> List[DialogCandidate]:
        return [DialogCandidate(p, t, u, None) for p, (_, t, u) in self.users.items()][:limit]

    async def resolve_user(self, peer_id: int):  # type: ignore[no-untyped-def]
        if peer_id not in self.users:
            raise ValueError("not_a_private_user")
        return self.users[peer_id]

    async def fetch_history(self, peer: PeerRef, limit: int, min_id: int = 0) -> List[TgMessage]:
        items = [m for m in self.history.get(peer.peer_id, []) if m.message_id > min_id]
        return sorted(items, key=lambda m: m.message_id)[-limit:]

    async def read_draft(self, peer: PeerRef) -> DraftSnapshot:
        self.calls.append("read_draft")
        if self.read_errors:
            raise self.read_errors.pop(0)
        snap = self.drafts.get(peer.peer_id, DraftSnapshot(""))
        if self.after_read:
            self.after_read(peer.peer_id)
        return snap

    async def save_draft(self, peer: PeerRef, text: str) -> None:
        self.calls.append("save_draft")
        if self.save_errors:
            raise self.save_errors.pop(0)
        self.saved.append((peer.peer_id, text))
        self.drafts[peer.peer_id] = DraftSnapshot(text)

    async def auth_send_code(self, phone: str) -> Dict[str, Any]:
        self.auth_calls.append("send_code")
        if self.send_code_errors:
            raise self.send_code_errors.pop(0)
        return {"phone_code_hash": "hash-" + phone[-4:], "type": "SentCodeTypeApp", "timeout": None}

    async def auth_sign_in_code(self, phone: str, code: str, phone_code_hash: str) -> None:
        from telethon import errors as tg_errors

        self.auth_calls.append("sign_in_code")
        if code != self.login_code or phone_code_hash != "hash-" + phone[-4:]:
            raise tg_errors.PhoneCodeInvalidError(request=None)
        if self.login_password is not None:
            raise tg_errors.SessionPasswordNeededError(request=None)
        self.authorized = True

    async def auth_sign_in_password(self, password: str) -> None:
        from telethon import errors as tg_errors

        self.auth_calls.append("sign_in_password")
        if password != self.login_password:
            raise tg_errors.PasswordHashInvalidError(request=None)
        self.authorized = True

    def add_phone_user(self, digits: str, user_id: int, title: str = "Клиент", username: Optional[str] = None, **kw: Any) -> ResolvedPhoneUser:
        u = ResolvedPhoneUser(user_id=user_id, access_hash=user_id * 7 + 1, display_name=title, username=username, **kw)
        self.phones[digits] = u
        if user_id not in self.users:
            self.users[user_id] = (PeerRef(user_id, user_id * 7 + 1), title, username)
        return u

    async def resolve_phone(self, phone_digits: str) -> Optional[ResolvedPhoneUser]:
        self.calls.append("resolve_phone")
        self.phone_calls.append(phone_digits)
        if self.on_resolve:
            res = self.on_resolve(phone_digits)
            if asyncio.iscoroutine(res):
                await res
        if self.phone_errors:
            raise self.phone_errors.pop(0)
        return self.phones.get(phone_digits)

    async def log_out(self) -> bool:
        self.logged_out = True
        await self.disconnect()
        return True


class FakeAi(AiAdapter):
    def __init__(self, reply: Callable[[AiRequest], Optional[str]] = lambda r: f"Ответ на #{r.last_incoming_message_id}", delay: float = 0.0):
        self.reply = reply
        self.delay = delay
        self.requests: List[AiRequest] = []
        self._started: Optional[asyncio.Event] = None
        self.release: Optional[asyncio.Event] = None
        self.errors: List[BaseException] = []

    @property
    def started(self) -> asyncio.Event:
        if self._started is None:
            self._started = asyncio.Event()
        return self._started

    async def generate(self, request: AiRequest) -> AiResult:
        self.requests.append(request)
        self.started.set()
        if self.release is not None:
            await self.release.wait()
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.errors:
            raise self.errors.pop(0)
        return AiResult(text=self.reply(request))


def with_text(m: TgMessage, text: str, edit_minutes: int = 1) -> TgMessage:
    return replace(m, text=text, edit_date=m.date + timedelta(minutes=edit_minutes))
