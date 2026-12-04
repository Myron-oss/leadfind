"""API: токен, браузерные запросы, контракты. Безопасность: в мосте нет отправки сообщений."""

from __future__ import annotations

import ast
import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from leadfind_bridge.api import create_app
from leadfind_bridge.gateway import ForbiddenTelegramRequest, TelethonGateway
from leadfind_bridge.service import BridgeService
from leadfind_bridge.storage import Store

from .fakes import FakeAi, FakeGateway, msg, settings

TOKEN = "t" * 48
BASE = "http://127.0.0.1:3101"
PKG = Path(__file__).resolve().parent.parent / "leadfind_bridge"


def make_client(tmp_path, ai=None):
    s = settings(tmp_path)
    store = Store(s.db_path)
    gw = FakeGateway()
    gw.add_user(501, "Кофейня", "cafe")
    svc = BridgeService(s, store, ai or FakeAi(), lambda: gw)
    svc.gateway = gw
    svc.core.gateway = gw
    svc.core.online = True
    svc.account = gw.me
    svc.status.state = "connected"
    store.set_account(gw.me)
    app = create_app(svc, TOKEN, manage_lifecycle=False)
    return TestClient(app, base_url=BASE), svc, gw, store


AUTH = {"authorization": f"Bearer {TOKEN}"}
ROUTES = [
    ("GET", "/v1/status"),
    ("GET", "/v1/telegram/dialogs"),
    ("GET", "/v1/dialogs"),
    ("POST", "/v1/dialogs"),
    ("GET", "/v1/dialogs/by-business/1"),
    ("PATCH", "/v1/dialogs/1"),
    ("DELETE", "/v1/dialogs/1"),
    ("GET", "/v1/dialogs/1/messages"),
    ("GET", "/v1/dialogs/1/draft"),
    ("POST", "/v1/dialogs/1/draft"),
    ("GET", "/v1/events"),
    ("POST", "/v1/account/logout"),
]


@pytest.mark.parametrize("method,path", ROUTES)
def test_api_requires_token(tmp_path, method, path):
    client, *_ = make_client(tmp_path)
    assert client.request(method, path).status_code == 401
    assert client.request(method, path, headers={"authorization": "Bearer " + "x" * 48}).status_code == 401
    assert client.request(method, path, headers={"authorization": TOKEN}).status_code == 401


def test_browser_and_foreign_host_requests_are_rejected(tmp_path):
    client, *_ = make_client(tmp_path)
    r = client.get("/v1/status", headers={**AUTH, "origin": "https://evil.example"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "browser_request"
    r = client.get("/v1/status", headers={**AUTH, "host": "evil.example:3101"})
    assert r.status_code == 403
    r = client.options("/v1/status", headers={"origin": "https://evil.example", "access-control-request-method": "GET"})
    assert "access-control-allow-origin" not in r.headers


def test_status_with_token(tmp_path):
    client, *_ = make_client(tmp_path)
    r = client.get("/v1/status", headers=AUTH)
    assert r.status_code == 200
    body = r.json()
    assert body["mode"] == "draft_only" and body["connection"]["state"] == "connected"
    assert r.headers["cache-control"] == "no-store"


def test_no_send_route_exists(tmp_path):
    client, *_ = make_client(tmp_path)
    paths = [getattr(r, "path", "") for r in client.app.routes]
    assert paths and not any("send" in p.lower() for p in paths)


def test_bind_consent_history_and_draft_contract(tmp_path):
    client, svc, gw, store = make_client(tmp_path)
    gw.history[501] = [msg(501, 1, "Здравствуйте"), msg(501, 2, "Есть вопрос", minutes=3)]
    r = client.post("/v1/dialogs", json={"businessId": 7, "peerId": 501}, headers=AUTH)
    assert r.status_code == 201, r.text
    dialog = r.json()["dialog"]
    assert dialog["aiEnabled"] is False and dialog["openUrl"] == "https://t.me/cafe" and dialog["rev"] == 2

    r = client.post("/v1/dialogs", json={"businessId": 8, "peerId": 501}, headers=AUTH)
    assert r.status_code == 409 and r.json()["error"]["code"] == "peer_already_bound"

    r = client.patch(f"/v1/dialogs/{dialog['id']}", json={"aiEnabled": True}, headers=AUTH)
    assert r.status_code == 400 and r.json()["error"]["code"] == "consent_required"

    r = client.get(f"/v1/dialogs/{dialog['id']}/messages", headers=AUTH)
    assert [m["text"] for m in r.json()["items"]] == ["Здравствуйте", "Есть вопрос"]

    # AI-текст, переданный через API, проходит те же проверки актуальности.
    store.set_ai_enabled(dialog["id"], True)
    r = client.post(f"/v1/dialogs/{dialog['id']}/draft", json={"opId": "op-stale-1", "text": "Ответ", "basedOnRev": 1}, headers=AUTH)
    assert r.json()["result"]["status"] == "stale"
    r = client.post(f"/v1/dialogs/{dialog['id']}/draft", json={"opId": "op-ok-0001", "text": "Ответ", "basedOnRev": 2}, headers=AUTH)
    assert r.json()["result"]["status"] == "written"
    assert gw.saved == [(501, "Ответ")]
    r = client.post(f"/v1/dialogs/{dialog['id']}/draft", json={"opId": "op-ok-0001", "text": "Ответ", "basedOnRev": 2}, headers=AUTH)
    assert r.json()["replayed"] is True and gw.saved == [(501, "Ответ")]  # повтор операции не пишет второй раз

    r = client.get("/v1/dialogs/by-business/7", headers=AUTH)
    assert r.json()["draft"]["status"] == "written" and r.json()["dialog"]["state"] == "draft_written"

    r = client.get("/v1/events?after=0&limit=500", headers=AUTH)
    seqs = [e["seq"] for e in r.json()["items"]]
    assert seqs == sorted(seqs) and r.json()["nextCursor"] == seqs[-1]
    r = client.get(f"/v1/events?after={seqs[-1]}", headers=AUTH)
    assert r.json()["items"] == []


def test_unknown_fields_and_bad_input_rejected(tmp_path):
    client, *_ = make_client(tmp_path)
    r = client.post("/v1/dialogs", json={"businessId": 7, "peerId": 501, "send": True}, headers=AUTH)
    assert r.status_code == 400
    r = client.post("/v1/account/logout", json={"confirm": "yes"}, headers=AUTH)
    assert r.status_code == 400 and r.json()["error"]["code"] == "confirm_required"


# ── отсутствие отправки ────────────────────────────────────────────────────

FORBIDDEN = {
    "send_message",
    "send_file",
    "send_read_acknowledge",
    "forward_messages",
    "send",
    "action",
    "SendMessageRequest",
    "SendMediaRequest",
    "SendMultiMediaRequest",
    "ForwardMessagesRequest",
    "SendScheduledMessagesRequest",
    "SetTypingRequest",
    "ReadHistoryRequest",
}


def test_bridge_source_has_no_send_operations():
    found = []
    for path in PKG.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            name = node.attr if isinstance(node, ast.Attribute) else node.id if isinstance(node, ast.Name) else None
            if name in FORBIDDEN:
                found.append(f"{path.name}:{node.lineno}:{name}")
    assert found == []


def test_telethon_gateway_allows_only_draft_requests(tmp_path):
    from telethon.tl.functions.messages import ForwardMessagesRequest, GetPeerDialogsRequest, SaveDraftRequest, SendMessageRequest
    from telethon.tl.types import InputPeerUser
    from telethon.tl.types.messages import PeerDialogs

    gw = TelethonGateway(str(tmp_path / "s"), 1, "0" * 32)
    seen = []

    async def fake_call(request):
        seen.append(type(request))
        if isinstance(request, GetPeerDialogsRequest):
            return PeerDialogs(dialogs=[], messages=[], chats=[], users=[], state=None)
        return True

    gw.client.__call__ = fake_call  # type: ignore[method-assign]
    gw.client = type("C", (), {"__call__": lambda self, r, **kw: fake_call(r)})()  # type: ignore[assignment]

    from leadfind_bridge.models import PeerRef

    async def go():
        await gw.save_draft(PeerRef(5, 6), "текст")
        await gw.read_draft(PeerRef(5, 6))
        peer = InputPeerUser(5, 6)
        with pytest.raises(ForbiddenTelegramRequest):
            await gw._call(SendMessageRequest(peer=peer, message="x"))
        with pytest.raises(ForbiddenTelegramRequest):
            await gw._call(ForwardMessagesRequest(from_peer=peer, id=[1], to_peer=peer))

    asyncio.run(go())
    assert seen == [SaveDraftRequest, GetPeerDialogsRequest]
    assert not any(hasattr(TelethonGateway, n) for n in ("send_message", "send_file", "forward_messages"))
