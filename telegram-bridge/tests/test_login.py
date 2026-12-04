"""Вход в Telegram с сайта: номер → код → 2FA, без терминала. Только фейковый Telegram."""

from __future__ import annotations

import asyncio
import logging
import time

import pytest
from fastapi.testclient import TestClient
from telethon import errors as tg_errors

from leadfind_bridge.api import create_app
from leadfind_bridge.login import normalize_login_phone

from .fakes import FakeGateway
from .test_api_and_safety import AUTH, BASE, TOKEN
from .test_service import make_service, wait_state

PHONE = "+380 44 123 45 67"
DIGITS = "380441234567"


def wait_http_state(client: TestClient, state: str, timeout: float = 3.0) -> dict:
    end = time.monotonic() + timeout
    while True:
        body = client.get("/v1/status", headers=AUTH).json()
        if body["connection"]["state"] == state:
            return body
        if time.monotonic() > end:
            raise AssertionError(f"{body['connection']['state']} != {state}")
        time.sleep(0.01)


def client_for(tmp_path, gw: FakeGateway):
    svc, store, _ = make_service(tmp_path, gw)
    return TestClient(create_app(svc, TOKEN), base_url=BASE), svc, store


def test_phone_must_be_international():
    assert normalize_login_phone(PHONE) == "+" + DIGITS
    assert normalize_login_phone("00380441234567") == "+" + DIGITS
    with pytest.raises(Exception) as e:
        normalize_login_phone("044 123 45 67")
    assert getattr(e.value, "code", "") == "phone_needs_country_code"


def test_web_login_connects_without_terminal(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    gw = FakeGateway()
    gw.authorized = False
    client, svc, store = client_for(tmp_path, gw)
    with client:
        st = wait_http_state(client, "not_authorized")
        assert st["login"]["available"] is True and st["login"]["step"] == "idle"

        r = client.post("/v1/account/login/start", json={"phone": PHONE}, headers=AUTH)
        assert r.status_code == 200
        login = r.json()["login"]
        assert login["step"] == "code_sent" and login["phoneMasked"].endswith("67") and login["codeType"] == "app"
        assert DIGITS not in r.text and "hash-" not in r.text

        r = client.post("/v1/account/login/code", json={"code": "00000"}, headers=AUTH)
        assert r.status_code == 400 and r.json()["error"]["code"] == "code_invalid"
        assert client.get("/v1/status", headers=AUTH).json()["login"]["step"] == "code_sent"  # можно ввести ещё раз

        r = client.post("/v1/account/login/code", json={"code": "12 345"}, headers=AUTH)
        assert r.status_code == 200 and r.json()["login"]["step"] == "idle"
        st = wait_http_state(client, "connected")
        assert st["login"]["available"] is False
        r = client.post("/v1/account/login/start", json={"phone": PHONE}, headers=AUTH)
        assert r.status_code == 409 and r.json()["error"]["code"] == "already_connected"
    assert "send_code" in gw.auth_calls
    logged = caplog.text
    assert DIGITS not in logged and "12345" not in logged and "hash-" not in logged
    types = [r["type"] for r in store._all("SELECT type FROM events")]
    assert "account_login" in types


def test_web_login_with_two_step_password(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    gw = FakeGateway()
    gw.authorized = False
    gw.login_password = "очень-секретно-42"
    client, svc, _ = client_for(tmp_path, gw)
    with client:
        wait_http_state(client, "not_authorized")
        client.post("/v1/account/login/start", json={"phone": PHONE}, headers=AUTH)
        r = client.post("/v1/account/login/code", json={"code": "12345"}, headers=AUTH)
        assert r.json()["login"]["step"] == "password_required"
        r = client.post("/v1/account/login/password", json={"password": "неверный"}, headers=AUTH)
        assert r.status_code == 400 and r.json()["error"]["code"] == "password_invalid"
        r = client.post("/v1/account/login/password", json={"password": "очень-секретно-42"}, headers=AUTH)
        assert r.status_code == 200 and "очень-секретно-42" not in r.text
        wait_http_state(client, "connected")
    assert "очень-секретно-42" not in caplog.text and "неверный" not in caplog.text


def test_too_many_wrong_codes_reset_login(tmp_path):
    gw = FakeGateway()
    gw.authorized = False
    client, *_ = client_for(tmp_path, gw)
    with client:
        wait_http_state(client, "not_authorized")
        client.post("/v1/account/login/start", json={"phone": PHONE}, headers=AUTH)
        for _ in range(5):
            r = client.post("/v1/account/login/code", json={"code": "99999"}, headers=AUTH)
            assert r.json()["error"]["code"] == "code_invalid"
        assert client.get("/v1/status", headers=AUTH).json()["login"]["step"] == "idle"
        r = client.post("/v1/account/login/code", json={"code": "12345"}, headers=AUTH)
        assert r.status_code == 409 and r.json()["error"]["code"] == "login_not_started"


def test_flood_wait_on_send_code_is_reported(tmp_path):
    gw = FakeGateway()
    gw.authorized = False
    gw.send_code_errors = [tg_errors.FloodWaitError(request=None, capture=120)]
    client, *_ = client_for(tmp_path, gw)
    with client:
        wait_http_state(client, "not_authorized")
        r = client.post("/v1/account/login/start", json={"phone": PHONE}, headers=AUTH)
        assert r.status_code == 429 and r.json()["error"]["retryAfter"] == 120
        assert gw.auth_calls == ["send_code"]  # без повторов


def test_revoked_session_relogin_keeps_old_file_aside(tmp_path):
    gw = FakeGateway()
    gw.run_errors = [tg_errors.AuthKeyUnregisteredError(request=None)]

    async def go():
        svc, store, _ = make_service(tmp_path, gw)
        session = svc._session_file()
        session.parent.mkdir(parents=True, exist_ok=True)
        session.write_text("old-key")
        await svc.start()
        await wait_state(svc, "session_revoked")
        gw.authorized = False
        await svc.login.start(PHONE)
        assert not session.exists()  # отозванный ключ не используется
        backups = list(session.parent.glob("telegram.session.revoked-*"))
        assert len(backups) == 1 and backups[0].read_text() == "old-key"
        await svc.login.code("12345")
        await wait_state(svc, "connected")
        await svc.stop()

    asyncio.run(go())


def test_login_after_logout_restarts_connection(tmp_path):
    gw = FakeGateway()

    async def go():
        svc, store, _ = make_service(tmp_path, gw)
        await svc.start()
        await wait_state(svc, "connected")
        await svc.log_out(purge=False)
        assert svc.status.state == "not_authorized" and svc.login.view()["available"]
        gw.authorized = False
        await svc.login.start(PHONE)
        await svc.login.code("12345")
        await wait_state(svc, "connected")
        await svc.stop()

    asyncio.run(go())


@pytest.mark.parametrize("path", ["/v1/account/login/start", "/v1/account/login/code", "/v1/account/login/password", "/v1/account/login/cancel"])
def test_login_routes_require_token_and_reject_browser(tmp_path, path):
    gw = FakeGateway()
    client, *_ = client_for(tmp_path, gw)
    assert client.post(path).status_code == 401
    assert client.post(path, headers={**AUTH, "origin": "http://evil.example"}).status_code == 403


def test_validation_error_does_not_echo_password(tmp_path):
    gw = FakeGateway()
    client, *_ = client_for(tmp_path, gw)
    r = client.post("/v1/account/login/password", json={"password": "x" * 300}, headers=AUTH)
    assert r.status_code == 400 and "xxxx" not in r.text
