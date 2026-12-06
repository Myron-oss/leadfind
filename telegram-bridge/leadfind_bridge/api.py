"""Внутреннее HTTP API моста (FastAPI) для серверной части Next.js.

- слушает только 127.0.0.1;
- каждый запрос требует Authorization: Bearer <LEADFIND_BRIDGE_TOKEN>;
- запросы из браузера (с заголовком Origin) отклоняются; CORS не включается;
- маршрута отправки сообщений нет.
"""

from __future__ import annotations

import hmac
import time
from typing import Any, Callable, Dict, List, Literal, Optional, Tuple

from fastapi import FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __version__
from .config import is_loopback_host
from .models import ResolvedPhoneUser, iso, utcnow
from .login import LoginError
from .phone_lookup import KEEP, LeadError
from .service import BridgeService
from .storage import StoreConflict
from .tg_ops import FloodWaitTooLong, PermanentTelegramError, SessionInvalid, TemporaryTelegramError


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra: Any):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra


def _err(status: int, code: str, message: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message, **extra}}, status_code=status, headers={"cache-control": "no-store"})


# ── модели запросов ────────────────────────────────────────────────────────


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class MonitorConfig(Strict):
    enabled: bool = False
    windowHours: int = Field(default=72, ge=1, le=720)
    sources: List[str] = Field(default_factory=list, max_length=500)


class BindBody(Strict):
    businessId: int = Field(gt=0)
    peerId: int = Field(gt=0)


class PatchDialogBody(Strict):
    aiEnabled: bool
    consentConfirmed: bool = False


class DraftBody(Strict):
    opId: str = Field(min_length=8, max_length=80, pattern=r"^[A-Za-z0-9_.:-]+$")
    text: Optional[str] = Field(default=None, min_length=1, max_length=4096)
    basedOnRev: Optional[int] = Field(default=None, ge=0)
    useSuggestion: bool = False
    expectedDraftHash: Optional[str] = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class LogoutBody(Strict):
    confirm: str
    purge: bool = False


class LoginStartBody(Strict):
    phone: str = Field(min_length=5, max_length=32)


class LoginCodeBody(Strict):
    code: str = Field(min_length=3, max_length=16)


class LoginPasswordBody(Strict):
    # Пароль 2FA: только в памяти на время запроса, не логируется и не сохраняется.
    password: str = Field(min_length=1, max_length=256, repr=False)


class BusinessFacts(Strict):
    """Фактические данные карточки бизнеса для первого сообщения (без домыслов)."""

    name: Optional[str] = Field(default=None, max_length=300)
    category: Optional[str] = Field(default=None, max_length=200)
    city: Optional[str] = Field(default=None, max_length=200)
    address: Optional[str] = Field(default=None, max_length=500)
    website: Optional[str] = Field(default=None, max_length=500)
    rating: Optional[float] = Field(default=None, ge=0, le=5)
    reviewsCount: Optional[int] = Field(default=None, ge=0)
    mapsUrl: Optional[str] = Field(default=None, max_length=1000)


class LeadSync(Strict):
    businessId: int = Field(gt=0)
    phoneRaw: Optional[str] = Field(default=None, max_length=64)
    region: Optional[str] = Field(default=None, pattern=r"^[A-Z]{2}$")
    regionSource: Optional[str] = Field(default=None, max_length=40)
    facts: Optional[BusinessFacts] = None


class LeadsSyncBody(Strict):
    items: List[LeadSync] = Field(max_length=200)


class CheckBody(Strict):
    lead: LeadSync
    force: bool = False


class LeadPatchBody(Strict):
    telegramEnabled: Optional[bool] = None
    draftsEnabled: Optional[bool] = None
    phoneOverride: Optional[str] = Field(default=None, max_length=64)


class BindingBody(Strict):
    op: Literal["confirm", "correct"]
    bindingId: Optional[int] = Field(default=None, gt=0)
    peerId: Optional[int] = Field(default=None, gt=0)


# ── сериализация ───────────────────────────────────────────────────────────


def open_url(d: Dict[str, Any]) -> str:
    if d.get("username"):
        return f"https://t.me/{d['username']}"
    return f"tg://user?id={int(d['peer_id'])}"


def dialog_view(d: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": d["id"],
        "businessId": d["business_id"],
        "peerId": d["peer_id"],
        "title": d["title"],
        "username": d["username"],
        "openUrl": open_url(d),
        "aiEnabled": bool(d["ai_enabled"]),
        "consentConfirmedAt": d["consent_confirmed_at"],
        "rev": d["rev"],
        "lastMessageId": d["last_message_id"],
        "lastIncomingId": d["last_incoming_id"],
        "lastOutgoingId": d["last_outgoing_id"],
        "awaitingReply": int(d["last_incoming_id"]) > int(d["last_outgoing_id"]),
        "lastActivityAt": d["last_activity_at"],
        "state": d["state"],
        "stateReason": d["state_reason"],
        "stateAt": d["state_at"],
        "retryAt": d["retry_at"],
    }


def draft_view(draft: Optional[Dict[str, Any]], dialog: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not draft:
        return None
    return {
        "status": draft["status"],
        "text": draft["text"],
        "textHash": draft["text_hash"],
        "basedOnRev": draft["based_on_rev"],
        "isCurrent": int(draft["based_on_rev"]) == int(dialog["rev"]),
        "source": draft["source"],
        "writtenAt": draft["written_at"],
        "conflictDraftHash": draft["conflict_draft_hash"],
        "sentMessageId": draft["sent_message_id"],
        "updatedAt": draft["updated_at"],
    }


def message_view(m: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": m["message_id"],
        "direction": m["direction"],
        "text": m["text"],
        "hasMedia": bool(m["has_media"]),
        "date": m["date"],
        "editedAt": m["edit_date"],
    }


def telegram_error(exc: Exception) -> ApiError:
    if isinstance(exc, FloodWaitTooLong):
        return ApiError(429, "flood_wait", "Telegram просит подождать перед следующим запросом", retryAfter=exc.seconds)
    if isinstance(exc, SessionInvalid):
        return ApiError(503, "session_revoked", "Сессия Telegram недействительна — нужен повторный вход")
    if isinstance(exc, TemporaryTelegramError):
        return ApiError(503, "telegram_unavailable", "Telegram временно недоступен")
    if isinstance(exc, PermanentTelegramError):
        return ApiError(502, "telegram_error", "Telegram отклонил запрос", telegramCode=exc.code)
    return ApiError(500, "internal_error", "Внутренняя ошибка моста")


# ── приложение ─────────────────────────────────────────────────────────────


def create_app(
    service: BridgeService,
    token: str,
    *,
    manage_lifecycle: bool = True,
    on_shutdown: Optional[Callable[[], None]] = None,
    request_shutdown: Optional[Callable[[], None]] = None,
) -> FastAPI:
    if len(token) < 32:
        raise ValueError("token too short")
    expected = f"Bearer {token}".encode("utf-8")
    candidates_cache: Dict[Tuple[str, int], Tuple[float, List[Dict[str, Any]]]] = {}

    async def lifespan(app: FastAPI):  # type: ignore[no-untyped-def]
        if manage_lifecycle:
            await service.start()
        try:
            yield
        finally:
            if manage_lifecycle:
                await service.stop()
            if on_shutdown is not None:
                on_shutdown()

    app = FastAPI(title="LEADFIND Telegram bridge", version=__version__, docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

    @app.middleware("http")
    async def guard(request: Request, call_next):  # type: ignore[no-untyped-def]
        host = request.headers.get("host", "")
        hostname = host.rsplit(":", 1)[0] if not host.startswith("[") else host.split("]")[0] + "]"
        if not hostname or not is_loopback_host(hostname):
            return _err(403, "forbidden_host", "Доступ только через 127.0.0.1")
        if request.headers.get("origin") is not None:
            return _err(403, "browser_request", "Запросы из браузера к мосту запрещены")
        supplied = request.headers.get("authorization", "").encode("utf-8")
        if not supplied or not hmac.compare_digest(supplied, expected):
            return _err(401, "unauthorized", "Нужен токен моста")
        response = await call_next(request)
        response.headers["cache-control"] = "no-store"
        return response

    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError):  # type: ignore[no-untyped-def]
        return _err(exc.status, exc.code, exc.message, **exc.extra)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError):  # type: ignore[no-untyped-def]
        first = exc.errors()[0] if exc.errors() else {}
        field = ".".join(str(x) for x in first.get("loc", [])[1:])
        return _err(400, "invalid_request", "Некорректные данные запроса", field=field)

    @app.exception_handler(StarletteHTTPException)
    async def _http(_: Request, exc: StarletteHTTPException):  # type: ignore[no-untyped-def]
        return _err(exc.status_code, "not_found" if exc.status_code == 404 else "http_error", "Маршрут не найден" if exc.status_code == 404 else str(exc.detail))

    def dialog_or_404(dialog_id: int) -> Dict[str, Any]:
        d = service.store.get_dialog(dialog_id, service.store.account_id)
        if d is None:
            raise ApiError(404, "dialog_not_found", "Диалог не привязан или принадлежит другому аккаунту")
        return d

    def require_online() -> None:
        if not service.core.online or service.gateway is None:
            raise ApiError(503, "telegram_not_connected", "Telegram-аккаунт не подключён", connection=service.snapshot())

    @app.get("/v1/status")
    async def status() -> Dict[str, Any]:
        account_id = service.store.account_id
        dialogs = service.store.list_dialogs(account_id) if service.status.state == "connected" else []
        return {
            "version": __version__,
            "mode": "draft_only",
            "connection": service.snapshot(),
            "login": service.login.view(),
            "ai": {"configured": service.ai.configured},
            "dialogs": {"bound": len(dialogs), "aiEnabled": sum(1 for d in dialogs if d["ai_enabled"])},
            "phoneLookup": {"pending": service.lookup.ps.pending_count(account_id) if account_id is not None else 0},
            "lastEventSeq": service.store.last_event_seq(),
            "serverTime": iso(utcnow()),
        }

    @app.put("/v1/monitor/config")
    async def monitor_config(body: MonitorConfig) -> Dict[str, Any]:
        if service.store.account_id is None:
            raise ApiError(503, "telegram_not_connected", "Telegram-аккаунт не подключён")
        try:
            service.monitor.configure(body.enabled, body.windowHours, body.sources)
        except ValueError:
            raise ApiError(400, "invalid_request", "Некорректные источники монитора") from None
        return service.monitor.status()

    @app.get("/v1/monitor/status")
    async def monitor_status() -> Dict[str, Any]:
        return {**service.monitor.status(), "connection": service.snapshot()}

    @app.get("/v1/monitor/messages")
    async def monitor_messages(after: int = Query(0, ge=0), limit: int = Query(100, ge=1, le=500), source: Optional[str] = Query(None, pattern=r"^[a-zA-Z][a-zA-Z0-9_]{3,31}$")) -> Dict[str, Any]:
        return service.monitor.messages(after, limit, source.lower() if source else None)

    @app.post("/v1/monitor/sources/{username}/check", status_code=202)
    async def monitor_check(username: str) -> Dict[str, Any]:
        if service.store.account_id is None:
            raise ApiError(503, "telegram_not_connected", "Telegram-аккаунт не подключён")
        try:
            service.monitor.request_check(username)
        except ValueError:
            raise ApiError(400, "invalid_request", "Некорректный username") from None
        return service.monitor.status()

    @app.get("/v1/telegram/dialogs")
    async def telegram_dialogs(q: str = Query("", max_length=64), limit: int = Query(20, ge=1, le=50)) -> Dict[str, Any]:
        """Кандидаты для привязки: только личные чаты с людьми. Сообщения не читаются."""
        require_online()
        key = (q.strip().lower(), limit)
        hit = candidates_cache.get(key)
        if hit and time.monotonic() - hit[0] < 30:
            items = hit[1]
        else:
            try:
                found = await service.core.ops.call("list_dialogs", lambda: service.gateway.list_private_dialogs(q, limit))  # type: ignore[union-attr]
            except Exception as exc:  # noqa: BLE001
                raise telegram_error(exc) from exc
            items = [{"peerId": c.peer_id, "title": c.title, "username": c.username, "lastMessageAt": iso(c.last_message_at)} for c in found]
            candidates_cache[key] = (time.monotonic(), items)
        bound = {d["peer_id"]: d["business_id"] for d in service.store.list_dialogs(service.store.account_id)}
        return {"items": [{**c, "boundBusinessId": bound.get(c["peerId"])} for c in items]}

    @app.get("/v1/dialogs")
    async def list_dialogs() -> Dict[str, Any]:
        return {"items": [dialog_view(d) for d in service.store.list_dialogs(service.store.account_id)]}

    @app.post("/v1/dialogs", status_code=201)
    async def bind(body: BindBody) -> Dict[str, Any]:
        require_online()
        account_id = service.store.account_id
        assert account_id is not None
        try:
            peer, title, username = await service.core.ops.call("resolve_user", lambda: service.gateway.resolve_user(body.peerId))  # type: ignore[union-attr]
        except ValueError as exc:
            raise ApiError(400, "not_a_private_chat", "Можно выбрать только личный диалог с человеком") from exc
        except Exception as exc:  # noqa: BLE001
            raise telegram_error(exc) from exc
        try:
            d = service.store.bind_dialog(account_id, peer, body.businessId, title, username)
        except StoreConflict as exc:
            raise ApiError(409, exc.code, exc.message) from exc
        # Начальная история для контекста. AI по умолчанию выключен — ответ не готовится.
        if service.settings.bootstrap_messages and int(d["last_message_id"]) == 0:
            try:
                msgs = await service.core.ops.call(
                    "bootstrap", lambda: service.gateway.fetch_history(peer, limit=service.settings.bootstrap_messages)  # type: ignore[union-attr]
                )
                for m in msgs:
                    service.store.ingest_message(d, m, edited=False)
            except Exception:  # noqa: BLE001
                pass  # история догонится при следующем подключении
        d = dialog_or_404(int(d["id"]))
        return {"dialog": dialog_view(d)}

    @app.get("/v1/dialogs/by-business/{business_id}")
    async def by_business(business_id: int) -> Dict[str, Any]:
        d = service.store.dialog_by_business(service.store.account_id, business_id)
        if d is None:
            raise ApiError(404, "dialog_not_found", "К клиенту не привязан диалог Telegram")
        return {"dialog": dialog_view(d), "draft": draft_view(service.store.draft(d["id"]), d)}

    @app.patch("/v1/dialogs/{dialog_id}")
    async def patch_dialog(dialog_id: int, body: PatchDialogBody) -> Dict[str, Any]:
        d = dialog_or_404(dialog_id)
        if body.aiEnabled and not body.consentConfirmed:
            raise ApiError(400, "consent_required", "Подтвердите, что участники диалога согласны на AI-обработку переписки")
        async with service.core.lock(dialog_id):
            service.store.set_ai_enabled(dialog_id, body.aiEnabled)
            service.store.add_event(
                "ai_toggled", account_id=d["account_id"], dialog_id=dialog_id, business_id=d["business_id"], data={"enabled": body.aiEnabled}
            )
        d = dialog_or_404(dialog_id)
        if body.aiEnabled and service.core.needs_reply(d):
            service.core.schedule(dialog_id, 0)
        return {"dialog": dialog_view(d)}

    @app.delete("/v1/dialogs/{dialog_id}")
    async def unbind(dialog_id: int) -> Dict[str, Any]:
        dialog_or_404(dialog_id)
        async with service.core.lock(dialog_id):
            service.store.unbind_dialog(dialog_id, service.store.account_id)  # type: ignore[arg-type]
        return {"ok": True}

    @app.get("/v1/dialogs/{dialog_id}/messages")
    async def messages(dialog_id: int, limit: int = Query(50, ge=1, le=200), beforeId: Optional[int] = Query(None, ge=1)) -> Dict[str, Any]:
        dialog_or_404(dialog_id)
        rows = service.store.messages(dialog_id, limit, beforeId)
        return {"items": [message_view(m) for m in rows], "nextBeforeId": rows[0]["message_id"] if len(rows) == limit else None}

    @app.get("/v1/dialogs/{dialog_id}/draft")
    async def get_draft(dialog_id: int, live: bool = False) -> Dict[str, Any]:
        d = dialog_or_404(dialog_id)
        out: Dict[str, Any] = {"draft": draft_view(service.store.draft(dialog_id), d), "telegramDraft": None}
        if live:
            require_online()
            try:
                snap = await service.core.live_draft(dialog_id)
            except Exception as exc:  # noqa: BLE001
                raise telegram_error(exc) from exc
            if snap is not None:
                draft = service.store.draft(dialog_id)
                out["telegramDraft"] = {
                    "empty": snap.empty,
                    "hash": snap.hash,
                    "isBridgeDraft": bool(draft and snap.hash and snap.hash == draft["written_hash"]),
                    "date": iso(snap.date),
                }
        return out

    @app.post("/v1/dialogs/{dialog_id}/draft")
    async def save_draft(dialog_id: int, body: DraftBody) -> Dict[str, Any]:
        dialog_or_404(dialog_id)
        previous = service.store.draft_op(body.opId)
        if previous is not None:
            return {**previous, "replayed": True}
        if body.useSuggestion == (body.text is not None):
            raise ApiError(400, "invalid_request", "Передайте либо text с basedOnRev, либо useSuggestion")
        if body.useSuggestion:
            result = await service.core.apply_suggestion(dialog_id, body.expectedDraftHash)
        else:
            if body.basedOnRev is None:
                raise ApiError(400, "invalid_request", "Нужен basedOnRev — версия переписки, на которую отвечал AI", field="basedOnRev")
            result = await service.core.submit_text(dialog_id, body.text or "", body.basedOnRev)
        if result.get("status") == "not_found":
            raise ApiError(404, "dialog_not_found", "Диалог не привязан")
        d = service.store.get_dialog(dialog_id, service.store.account_id)
        out = {"result": result, "dialog": dialog_view(d) if d else None, "draft": draft_view(service.store.draft(dialog_id), d) if d else None}
        service.store.save_draft_op(body.opId, dialog_id, out)
        return out

    @app.get("/v1/events")
    async def events(after: int = Query(0, ge=0), limit: int = Query(100, ge=1, le=500)) -> Dict[str, Any]:
        rows = service.store.events_after(after, limit, service.store.account_id)
        items = [
            {
                "seq": r["seq"],
                "type": r["type"],
                "dialogId": r["dialog_id"],
                "businessId": r["business_id"],
                "messageId": r["message_id"],
                "data": r["data"],
                "at": r["created_at"],
            }
            for r in rows
        ]
        return {"items": items, "nextCursor": items[-1]["seq"] if items else after}

    # ── проверка телефонов лидов ────────────────────────────────────────────
    # HTTP только синхронизирует данные и ставит задачи: вызовы Telegram выполняет очередь.
    # Ответы не содержат access_hash и других секретов peer.

    def require_account() -> int:
        account_id = service.store.account_id
        if account_id is None:
            raise ApiError(503, "telegram_not_connected", "Telegram-аккаунт не подключён", connection=service.snapshot())
        return account_id

    def sync_one(account_id: int, item: LeadSync) -> None:
        service.lookup.sync_lead(
            account_id,
            item.businessId,
            phone_raw=item.phoneRaw,
            region=item.region,
            region_source=item.regionSource,
            facts=item.facts.model_dump(exclude_none=True) if item.facts is not None else None,
        )

    def lead_call(fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except LeadError as exc:
            raise ApiError(exc.status, exc.code, exc.message, **exc.extra) from exc

    @app.post("/v1/leads/sync")
    async def leads_sync(body: LeadsSyncBody) -> Dict[str, Any]:
        account_id = require_account()
        items = []
        for item in body.items:
            sync_one(account_id, item)
            items.append(service.lookup.lead_view(account_id, item.businessId))
        return {"items": items}

    @app.get("/v1/leads/{business_id}")
    async def lead_get(business_id: int) -> Dict[str, Any]:
        account_id = require_account()
        return {"lead": service.lookup.lead_view(account_id, business_id)}

    @app.post("/v1/leads/{business_id}/check", status_code=202)
    async def lead_check(business_id: int, body: CheckBody) -> Dict[str, Any]:
        if body.lead.businessId != business_id:
            raise ApiError(400, "invalid_request", "businessId не совпадает с адресом", field="lead.businessId")
        account_id = require_account()
        sync_one(account_id, body.lead)
        lead_call(lambda: service.lookup.request_check(account_id, business_id, force=body.force))
        return {"lead": service.lookup.lead_view(account_id, business_id)}

    @app.patch("/v1/leads/{business_id}")
    async def lead_patch(business_id: int, body: LeadPatchBody) -> Dict[str, Any]:
        account_id = require_account()
        override = body.phoneOverride if "phoneOverride" in body.model_fields_set else KEEP
        lead_call(
            lambda: service.lookup.set_flags(
                account_id, business_id, telegram_enabled=body.telegramEnabled, drafts_enabled=body.draftsEnabled, phone_override=override
            )
        )
        return {"lead": service.lookup.lead_view(account_id, business_id)}

    @app.post("/v1/leads/{business_id}/binding")
    async def lead_binding(business_id: int, body: BindingBody) -> Dict[str, Any]:
        account_id = require_account()
        if body.op == "confirm":
            if body.bindingId is None:
                raise ApiError(400, "invalid_request", "Нужен bindingId", field="bindingId")
            binding_id = body.bindingId
            lead_call(lambda: service.lookup.confirm_binding(account_id, business_id, binding_id))
        else:
            if body.peerId is None:
                raise ApiError(400, "invalid_request", "Нужен peerId выбранного диалога", field="peerId")
            require_online()
            peer_id = body.peerId
            try:
                peer, title, username = await service.core.ops.call("resolve_user", lambda: service.gateway.resolve_user(peer_id))  # type: ignore[union-attr]
            except ValueError as exc:
                raise ApiError(400, "not_a_private_chat", "Можно выбрать только личный диалог с человеком") from exc
            except Exception as exc:  # noqa: BLE001
                raise telegram_error(exc) from exc
            user = ResolvedPhoneUser(user_id=peer.peer_id, access_hash=peer.access_hash, display_name=title, username=username)
            lead_call(lambda: service.lookup.correct_binding(account_id, business_id, user))
        return {"lead": service.lookup.lead_view(account_id, business_id)}

    @app.delete("/v1/leads/{business_id}/binding")
    async def lead_binding_delete(business_id: int) -> Dict[str, Any]:
        account_id = require_account()
        lead_call(lambda: service.lookup.remove_binding(account_id, business_id))
        return {"lead": service.lookup.lead_view(account_id, business_id)}

    @app.get("/v1/leads/{business_id}/binding/history")
    async def lead_binding_history(business_id: int) -> Dict[str, Any]:
        account_id = require_account()
        return service.lookup.history_view(account_id, business_id)

    # ── вход в аккаунт с сайта ──────────────────────────────────────────────
    # Номер, код и пароль не возвращаются и не логируются; наружу — только маска номера.

    async def login_call(fn: Callable[[], Any]) -> Dict[str, Any]:
        try:
            view = await fn()
        except LoginError as exc:
            raise ApiError(exc.status, exc.code, exc.message, **exc.extra) from None
        return {"login": view, "connection": service.snapshot()}

    @app.post("/v1/account/login/start")
    async def login_start(body: LoginStartBody) -> Dict[str, Any]:
        return await login_call(lambda: service.login.start(body.phone))

    @app.post("/v1/account/login/code")
    async def login_code(body: LoginCodeBody) -> Dict[str, Any]:
        return await login_call(lambda: service.login.code(body.code))

    @app.post("/v1/account/login/password")
    async def login_password(body: LoginPasswordBody) -> Dict[str, Any]:
        return await login_call(lambda: service.login.password(body.password))

    @app.post("/v1/account/login/cancel")
    async def login_cancel() -> Dict[str, Any]:
        return await login_call(service.login.cancel)

    @app.post("/v1/account/logout")
    async def logout(body: LogoutBody) -> Dict[str, Any]:
        if body.confirm != "LOG_OUT":
            raise ApiError(400, "confirm_required", "Подтвердите отключение: confirm = \"LOG_OUT\"")
        result = await service.log_out(purge=body.purge)
        return {"ok": True, **result, "connection": service.snapshot()}

    @app.post("/v1/bridge/shutdown", status_code=202)
    async def shutdown() -> Dict[str, Any]:
        # Мягкая остановка для `stop`: на Windows SIGTERM завершает процесс жёстко.
        if request_shutdown is None:
            raise ApiError(501, "shutdown_unavailable", "Остановка через API недоступна")
        request_shutdown()
        return {"ok": True}

    return app
