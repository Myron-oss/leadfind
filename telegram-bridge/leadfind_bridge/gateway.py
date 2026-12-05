"""Шлюз к Telegram через Telethon (MTProto, пользовательский аккаунт).

Мост работает в режиме «только черновики». В этом модуле НЕТ операций отправки:
ни send_message/send_file/forward, ни Draft.send, ни отметок «прочитано» и
«печатает». Все «сырые» запросы проходят через _call(), который пропускает
только явный allowlist: чтение диалога с черновиком, сохранение черновика,
поиск пользователя по номеру, resolveUsername и чтение истории источников. contacts.importContacts
не используется: он изменяет адресную книгу пользователя.

Важно: MTProto-сессия имеет полный доступ к аккаунту. Ограничение «только
черновики» обеспечивает архитектура этого сервиса, а не разрешение Telegram.
"""

from __future__ import annotations

import abc
import logging
from typing import Any, Awaitable, Callable, Dict, List, Optional

from .models import AccountInfo, DialogCandidate, DraftSnapshot, PeerRef, ResolvedPhoneUser, TgMessage

log = logging.getLogger("leadfind_bridge.gateway")

MessageHandler = Callable[[TgMessage, bool], Awaitable[None]]
DraftHandler = Callable[[int, DraftSnapshot], Awaitable[None]]


class ForbiddenTelegramRequest(RuntimeError):
    """Попытка выполнить запрос вне allowlist (например, отправку)."""


class TelegramGateway(abc.ABC):
    """Минимальный интерфейс, который нужен мосту. Отправки в нём нет намеренно."""

    on_message: Optional[MessageHandler] = None
    on_draft: Optional[DraftHandler] = None
    on_monitor_message: Optional[Callable[..., Awaitable[None]]] = None
    monitor_chat_ids: set = set()

    def set_handlers(self, on_message: MessageHandler, on_draft: Optional[DraftHandler] = None) -> None:
        self.on_message = on_message
        self.on_draft = on_draft

    async def resolve_monitor_source(self, username: str) -> Dict[str, Any]:
        """Read-only resolve публичного канала/супергруппы. Интервал обеспечивает Monitor."""
        raise NotImplementedError

    async def fetch_monitor_history(self, source: Dict[str, Any], *, offset_id: int = 0, limit: int = 100) -> List[Dict[str, Any]]:
        """Одна страница истории без вступления и отметки прочтения."""
        raise NotImplementedError

    @abc.abstractmethod
    async def connect(self) -> None: ...

    @abc.abstractmethod
    async def is_authorized(self) -> bool: ...

    @abc.abstractmethod
    async def get_me(self) -> AccountInfo: ...

    @abc.abstractmethod
    async def run_until_disconnected(self) -> None: ...

    @abc.abstractmethod
    async def disconnect(self) -> None: ...

    @abc.abstractmethod
    async def list_private_dialogs(self, query: str, limit: int) -> List[DialogCandidate]: ...

    @abc.abstractmethod
    async def resolve_user(self, peer_id: int) -> "tuple[PeerRef, str, Optional[str]]": ...

    @abc.abstractmethod
    async def fetch_history(self, peer: PeerRef, limit: int, min_id: int = 0) -> List[TgMessage]: ...

    @abc.abstractmethod
    async def read_draft(self, peer: PeerRef) -> DraftSnapshot: ...

    @abc.abstractmethod
    async def save_draft(self, peer: PeerRef, text: str) -> None: ...

    @abc.abstractmethod
    async def log_out(self) -> bool: ...

    # ── вход в аккаунт (с сайта, в работающем мосте) ─────────────────────────

    @abc.abstractmethod
    async def auth_send_code(self, phone: str) -> Dict[str, Any]:
        """auth.sendCode. Возвращает {"phone_code_hash", "type", "timeout"}. FloodWait не пережидается."""

    @abc.abstractmethod
    async def auth_sign_in_code(self, phone: str, code: str, phone_code_hash: str) -> None:
        """Вход по коду. Включена 2FA — SessionPasswordNeededError."""

    @abc.abstractmethod
    async def auth_sign_in_password(self, password: str) -> None:
        """Вход по паролю двухэтапной проверки (SRP внутри Telethon)."""

    @abc.abstractmethod
    async def resolve_phone(self, phone_digits: str) -> Optional[ResolvedPhoneUser]:
        """contacts.resolvePhone. None — Telegram не вернул пользователя для номера через этот аккаунт.

        FloodWait и прочие ошибки пробрасываются как есть (без ожидания и повторов внутри).
        """


class TelethonGateway(TelegramGateway):
    def __init__(self, session_path: str, api_id: int, api_hash: str, *, flood_sleep_threshold: int = 60, use_ipv6: bool = False):
        # Импорт внутри, чтобы тесты логики не зависели от сети и Telethon.
        from telethon import TelegramClient, events
        from telethon.tl import functions, types

        self._functions = functions
        self._types = types
        self._allowed_requests = (
            functions.messages.GetPeerDialogsRequest,
            functions.messages.SaveDraftRequest,
            functions.contacts.ResolvePhoneRequest,
            functions.contacts.ResolveUsernameRequest,
            functions.messages.GetHistoryRequest,
            functions.channels.GetFullChannelRequest,
        )
        self.client = TelegramClient(
            session_path,
            api_id,
            api_hash,
            catch_up=True,
            use_ipv6=use_ipv6,
            auto_reconnect=True,
            connection_retries=5,
            retry_delay=2,
            request_retries=3,
            flood_sleep_threshold=flood_sleep_threshold,
            device_model="LEADFIND Telegram Bridge",
            app_version="leadfind-bridge 0.1",
            base_logger="telethon",
        )
        self._me_id: Optional[int] = None
        self.client.add_event_handler(self._handle_new, events.NewMessage(func=lambda e: e.is_private))
        self.client.add_event_handler(self._handle_edit, events.MessageEdited(func=lambda e: e.is_private))
        self.client.add_event_handler(self._handle_monitor, events.NewMessage(func=lambda e: not e.is_private))
        self.client.add_event_handler(self._handle_monitor, events.MessageEdited(func=lambda e: not e.is_private))
        self.client.add_event_handler(self._handle_raw, events.Raw(types.UpdateDraftMessage))

    # ── allowlist «сырых» запросов ──────────────────────────────────────────

    async def _call(self, request, *, flood_sleep_threshold=None):  # type: ignore[no-untyped-def]
        if not isinstance(request, self._allowed_requests):
            raise ForbiddenTelegramRequest(type(request).__name__)
        return await self.client(request, flood_sleep_threshold=flood_sleep_threshold)

    def _input_peer(self, peer: PeerRef):  # type: ignore[no-untyped-def]
        return self._types.InputPeerUser(user_id=peer.peer_id, access_hash=peer.access_hash)

    # ── события ─────────────────────────────────────────────────────────────

    def _convert(self, msg) -> Optional[TgMessage]:  # type: ignore[no-untyped-def]
        from telethon import utils

        peer = getattr(msg, "peer_id", None)
        if not isinstance(peer, self._types.PeerUser):
            return None
        peer_id = utils.get_peer_id(peer)
        if self._me_id is not None and peer_id == self._me_id:
            return None  # «Избранное» не обрабатываем
        return TgMessage(
            peer_id=peer_id,
            message_id=int(msg.id),
            out=bool(msg.out),
            text=msg.message or "",
            date=msg.date,
            edit_date=getattr(msg, "edit_date", None),
            has_media=msg.media is not None,
        )

    async def _dispatch(self, msg, edited: bool) -> None:  # type: ignore[no-untyped-def]
        try:
            converted = self._convert(msg)
            if converted is not None and self.on_message is not None:
                await self.on_message(converted, edited)
        except Exception:  # noqa: BLE001 — обработчик не должен ронять клиент
            log.exception("ошибка обработки события Telegram (msg_id=%s)", getattr(msg, "id", "?"))

    async def _handle_new(self, event) -> None:  # type: ignore[no-untyped-def]
        await self._dispatch(event.message, False)

    async def _handle_edit(self, event) -> None:  # type: ignore[no-untyped-def]
        await self._dispatch(event.message, True)

    def _monitor_convert(self, msg, users=None):  # type: ignore[no-untyped-def]
        from telethon import utils

        if not isinstance(getattr(msg, "peer_id", None), self._types.PeerChannel):
            return None
        # Только настоящий отправитель-пользователь. Подпись и пересланный автор не являются контактом.
        sender = getattr(msg, "sender", None)
        from_peer = getattr(msg, "from_id", None)
        if users and isinstance(from_peer, self._types.PeerUser):
            sender = next((u for u in users if u.id == from_peer.user_id), sender)
        user_sender = isinstance(from_peer, self._types.PeerUser) and not bool(getattr(msg, 'post', False))
        author = sender.username if user_sender and isinstance(sender, self._types.User) else None
        author_id = str(from_peer.user_id) if user_sender else None
        author_name = utils.get_display_name(sender) if author_id and isinstance(sender, self._types.User) else None
        return {"chatId": utils.get_peer_id(msg.peer_id), "messageId": int(msg.id), "text": getattr(msg, 'message', '') or "",
                "date": msg.date, "editDate": getattr(msg, "edit_date", None), "authorUsername": author,
                "authorId": author_id, "authorName": author_name}

    async def _handle_monitor(self, event) -> None:  # type: ignore[no-untyped-def]
        if event.chat_id not in self.monitor_chat_ids or self.on_monitor_message is None:
            return
        try:
            msg = self._monitor_convert(event.message)
            if msg is not None:
                await self.on_monitor_message(msg, bool(msg['editDate']))
        except Exception:
            log.exception("ошибка монитора Telegram (без текста сообщения)")

    async def resolve_monitor_source(self, username):  # type: ignore[no-untyped-def]
        from telethon import utils

        res = await self._call(self._functions.contacts.ResolveUsernameRequest(username=username), flood_sleep_threshold=0)
        peer = getattr(res, "peer", None)
        if not isinstance(peer, self._types.PeerChannel):
            raise ValueError("not_a_channel_or_supergroup")
        channel = next((c for c in res.chats if c.id == peer.channel_id), None)
        if not isinstance(channel, self._types.Channel) or channel.access_hash is None or channel.min:
            raise ValueError("channel_unavailable")
        count = getattr(channel, 'participants_count', None)
        if count is None:
            from telethon import errors
            try:
                full = await self._call(self._functions.channels.GetFullChannelRequest(
                    channel=self._types.InputChannel(channel.id, channel.access_hash)), flood_sleep_threshold=0)
                count = getattr(full.full_chat, 'participants_count', None)
            except (errors.ChatAdminRequiredError, errors.ChannelPrivateError):
                pass  # Неизвестный размер — это не ноль участников. История проверяется отдельно.
        return {"chatId": utils.get_peer_id(peer), "accessHash": channel.access_hash, "title": channel.title,
                "participantsCount": count,
                "mode": "public_not_member" if channel.left else "member"}

    async def fetch_monitor_history(self, source, *, offset_id=0, limit=100):  # type: ignore[no-untyped-def]
        # InputPeerChannel исключает неявный resolveUsername внутри convenience API.
        channel_id = -int(source['chat_id']) - 1000000000000
        peer = self._types.InputPeerChannel(channel_id, int(source['access_hash']))
        res = await self._call(self._functions.messages.GetHistoryRequest(
            peer=peer, offset_id=offset_id, offset_date=None, add_offset=0,
            limit=limit, max_id=0, min_id=0, hash=0), flood_sleep_threshold=0)
        return [m for m in (self._monitor_convert(x, getattr(res, 'users', [])) for x in res.messages if isinstance(x, (self._types.Message, self._types.MessageService))) if m]

    async def _handle_raw(self, update) -> None:  # type: ignore[no-untyped-def]
        try:
            peer = update.peer
            if not isinstance(peer, self._types.PeerUser) or self.on_draft is None:
                return
            if getattr(update, "top_msg_id", None) or getattr(update, "saved_peer_id", None):
                return
            draft = update.draft
            snap = DraftSnapshot(text=getattr(draft, "message", "") or "", date=getattr(draft, "date", None))
            await self.on_draft(peer.user_id, snap)
        except Exception:  # noqa: BLE001
            log.exception("ошибка обработки обновления черновика")

    # ── соединение ──────────────────────────────────────────────────────────

    async def connect(self) -> None:
        await self.client.connect()

    async def is_authorized(self) -> bool:
        return await self.client.is_user_authorized()

    async def get_me(self) -> AccountInfo:
        me = await self.client.get_me()
        self._me_id = int(me.id)
        return AccountInfo(id=int(me.id), first_name=me.first_name or "", username=me.username)

    async def run_until_disconnected(self) -> None:
        await self.client.run_until_disconnected()

    async def disconnect(self) -> None:
        if self.client.is_connected():
            await self.client.disconnect()

    # ── чтение ──────────────────────────────────────────────────────────────

    async def list_private_dialogs(self, query: str, limit: int) -> List[DialogCandidate]:
        from telethon import utils

        q = query.strip().lower()
        out: List[DialogCandidate] = []
        async for d in self.client.iter_dialogs(limit=300, ignore_migrated=True):
            ent = d.entity
            if not isinstance(ent, self._types.User) or ent.bot or ent.is_self or ent.deleted or ent.support:
                continue
            title = utils.get_display_name(ent) or "Без имени"
            if q and q not in title.lower() and q not in (ent.username or "").lower():
                continue
            out.append(DialogCandidate(peer_id=int(ent.id), title=title, username=ent.username, last_message_at=d.date))
            if len(out) >= limit:
                break
        return out

    async def resolve_user(self, peer_id: int):  # type: ignore[no-untyped-def]
        from telethon import utils

        entity = await self.client.get_entity(self._types.PeerUser(peer_id))
        if not isinstance(entity, self._types.User) or entity.bot or entity.is_self:
            raise ValueError("not_a_private_user")
        if entity.access_hash is None:
            raise ValueError("no_access_hash")
        return (
            PeerRef(peer_id=int(entity.id), access_hash=int(entity.access_hash)),
            utils.get_display_name(entity) or "Без имени",
            entity.username,
        )

    async def fetch_history(self, peer: PeerRef, limit: int, min_id: int = 0) -> List[TgMessage]:
        msgs = await self.client.get_messages(self._input_peer(peer), limit=limit, min_id=min_id)
        out: List[TgMessage] = []
        for m in msgs:
            if isinstance(m, self._types.Message):
                c = self._convert(m)
                if c is not None:
                    out.append(c)
        out.sort(key=lambda x: x.message_id)
        return out

    async def read_draft(self, peer: PeerRef) -> DraftSnapshot:
        res = await self._call(
            self._functions.messages.GetPeerDialogsRequest(peers=[self._types.InputDialogPeer(peer=self._input_peer(peer))])
        )
        dialogs = getattr(res, "dialogs", None) or []
        if not dialogs:
            return DraftSnapshot(text="")
        draft = dialogs[0].draft
        if isinstance(draft, self._types.DraftMessage):
            return DraftSnapshot(text=draft.message or "", date=draft.date)
        return DraftSnapshot(text="", date=getattr(draft, "date", None))

    # ── запись черновика (единственная изменяющая операция с перепиской) ────

    async def save_draft(self, peer: PeerRef, text: str) -> None:
        await self._call(self._functions.messages.SaveDraftRequest(peer=self._input_peer(peer), message=text))

    # ── вход в аккаунт ──────────────────────────────────────────────────────
    # Код и пароль не логируются и не сохраняются; сохраняется только сессия Telethon.

    async def _no_flood_sleep(self, coro_fn):  # type: ignore[no-untyped-def]
        prev = self.client.flood_sleep_threshold
        self.client.flood_sleep_threshold = 0  # FloodWait сразу наружу — HTTP не «зависает»
        try:
            return await coro_fn()
        finally:
            self.client.flood_sleep_threshold = prev

    async def auth_send_code(self, phone: str) -> Dict[str, Any]:
        res = await self._no_flood_sleep(lambda: self.client.send_code_request(phone))
        return {
            "phone_code_hash": res.phone_code_hash,
            "type": type(getattr(res, "type", None)).__name__,
            "timeout": getattr(res, "timeout", None),
        }

    async def auth_sign_in_code(self, phone: str, code: str, phone_code_hash: str) -> None:
        await self._no_flood_sleep(lambda: self.client.sign_in(phone=phone, code=code, phone_code_hash=phone_code_hash))

    async def auth_sign_in_password(self, password: str) -> None:
        await self._no_flood_sleep(lambda: self.client.sign_in(password=password))

    # ── поиск по номеру телефона (только чтение, адресная книга не меняется) ─

    async def resolve_phone(self, phone_digits: str) -> Optional[ResolvedPhoneUser]:
        from telethon import errors, utils

        if not phone_digits.isdigit():
            raise ValueError("phone_digits")
        try:
            # flood_sleep_threshold=0: FloodWait не пережидается внутри Telethon —
            # очередь сохраняет retry_after и откладывает проверку целиком.
            res = await self._call(self._functions.contacts.ResolvePhoneRequest(phone=phone_digits), flood_sleep_threshold=0)
        except errors.PhoneNotOccupiedError:
            return None
        peer = getattr(res, "peer", None)
        if not isinstance(peer, self._types.PeerUser):
            return None
        user = next((u for u in getattr(res, "users", []) or [] if int(getattr(u, "id", 0)) == int(peer.user_id)), None)
        if not isinstance(user, self._types.User) or user.access_hash is None:
            return None
        return ResolvedPhoneUser(
            user_id=int(user.id),
            access_hash=int(user.access_hash),
            display_name=utils.get_display_name(user) or "Без имени",
            username=user.username,
            is_self=bool(user.is_self),
            is_bot=bool(user.bot),
        )

    async def log_out(self) -> bool:
        """Отзывает текущую сессию (auth.logOut) и удаляет файл сессии."""
        if not self.client.is_connected():
            await self.client.connect()
        return bool(await self.client.log_out())
