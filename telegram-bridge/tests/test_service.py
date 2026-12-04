"""Надёжность: reconnect с backoff, FloodWait, отозванная сессия, остановка."""

from __future__ import annotations

import asyncio
from typing import List

from telethon import errors as tg_errors

from leadfind_bridge.service import BridgeService
from leadfind_bridge.storage import Store

from .fakes import FakeAi, FakeGateway, msg, settings

PEER = 501


def make_service(tmp_path, gw: FakeGateway, ai=None):
    s = settings(tmp_path)
    store = Store(s.db_path)
    svc = BridgeService(s, store, ai or FakeAi(), lambda: gw)
    waits: List[float] = []

    async def fast_wait(seconds: float) -> None:
        if seconds >= 3600:  # цикл обслуживания хранилища — не ускоряем
            await asyncio.sleep(3600)
            return
        waits.append(seconds)
        await asyncio.sleep(0)

    svc._sleep_or_stop = fast_wait  # type: ignore[assignment]
    return svc, store, waits


async def wait_state(svc: BridgeService, state: str, timeout: float = 3.0) -> None:
    loop = asyncio.get_event_loop()
    end = loop.time() + timeout
    while svc.status.state != state:
        if loop.time() > end:
            raise AssertionError(f"state {svc.status.state!r} != {state!r}")
        await asyncio.sleep(0.005)


def states(store: Store) -> List[str]:
    import json

    rows = store._all("SELECT data FROM events WHERE type = 'connection_state' ORDER BY seq")
    return [json.loads(r["data"])["state"] for r in rows]


def test_reconnect_with_exponential_backoff(tmp_path):
    gw = FakeGateway()
    gw.connect_errors = [ConnectionError("down"), OSError("net"), ConnectionError("down")]

    async def go():
        svc, store, waits = make_service(tmp_path, gw)
        await svc.start()
        await wait_state(svc, "connected")
        await svc.stop()
        return store, waits

    store, waits = asyncio.run(go())
    assert waits[:3] == [1.0, 2.0, 4.0]
    seq = states(store)
    assert seq[0] == "connecting" and "reconnecting" in seq and seq[-2:] == ["connected", "stopped"]


def test_flood_wait_on_connect_is_waited_not_bypassed(tmp_path):
    gw = FakeGateway()
    gw.connect_errors = [tg_errors.FloodWaitError(request=None, capture=42)]

    async def go():
        svc, store, waits = make_service(tmp_path, gw)
        await svc.start()
        await wait_state(svc, "connected")
        await svc.stop()
        return store, waits

    store, waits = asyncio.run(go())
    assert waits[0] == 43
    assert "flood_wait" in states(store)
    assert gw.calls.count("connect") == 2


def test_revoked_session_stops_reconnecting(tmp_path):
    gw = FakeGateway()
    gw.run_errors = [tg_errors.AuthKeyUnregisteredError(request=None)]

    async def go():
        svc, store, _ = make_service(tmp_path, gw)
        await svc.start()
        await wait_state(svc, "session_revoked")
        await asyncio.sleep(0.05)
        connects = gw.calls.count("connect")
        await svc.stop()
        return svc, connects

    svc, connects = asyncio.run(go())
    assert connects == 1  # без нового входа повторных подключений нет
    assert svc.core.online is False


def test_revocation_detected_during_draft_operation(tmp_path):
    gw = FakeGateway()
    gw.add_user(PEER)
    gw.read_errors = [tg_errors.SessionRevokedError(request=None)]

    async def go():
        svc, store, _ = make_service(tmp_path, gw)
        await svc.start()
        await wait_state(svc, "connected")
        ref, title, username = gw.users[PEER]
        d = store.bind_dialog(gw.me.id, ref, 11, title, username)
        store.set_ai_enabled(d["id"], True)
        await svc.core.handle_message(msg(PEER, 1, "Вопрос"), False)
        await svc.core.idle()
        await wait_state(svc, "session_revoked")
        dialog = store.get_dialog(d["id"], gw.me.id)
        await svc.stop()
        return dialog

    dialog = asyncio.run(go())
    assert gw.saved == []
    assert (dialog["state"], dialog["state_reason"]) == ("error", "session_invalid")


def test_short_flood_wait_in_save_draft_is_respected_and_retried(tmp_path):
    gw = FakeGateway()
    gw.add_user(PEER)
    gw.save_errors = [tg_errors.FloodWaitError(request=None, capture=3)]
    slept: List[float] = []

    async def go():
        svc, store, _ = make_service(tmp_path, gw)

        async def fake_sleep(s: float) -> None:
            slept.append(s)
            await asyncio.sleep(0)

        await svc.start()
        await wait_state(svc, "connected")
        svc.core.ops.sleep = fake_sleep
        ref, title, username = gw.users[PEER]
        d = store.bind_dialog(gw.me.id, ref, 11, title, username)
        store.set_ai_enabled(d["id"], True)
        await svc.core.handle_message(msg(PEER, 1, "Вопрос"), False)
        await svc.core.idle()
        await svc.stop()

    asyncio.run(go())
    assert slept == [4]
    assert gw.saved == [(PEER, "Ответ на #1")]


def test_long_flood_wait_defers_operation(tmp_path):
    gw = FakeGateway()
    gw.add_user(PEER)
    gw.save_errors = [tg_errors.FloodWaitError(request=None, capture=1000)]

    async def go():
        svc, store, _ = make_service(tmp_path, gw)
        await svc.start()
        await wait_state(svc, "connected")
        ref, title, username = gw.users[PEER]
        d = store.bind_dialog(gw.me.id, ref, 11, title, username)
        store.set_ai_enabled(d["id"], True)
        await svc.core.handle_message(msg(PEER, 1, "Вопрос"), False)
        await svc.core.idle()
        dialog = store.get_dialog(d["id"], gw.me.id)
        timers = len(svc.core._timers)
        await svc.stop()
        return dialog, timers

    dialog, timers = asyncio.run(go())
    assert gw.saved == []
    assert (dialog["state"], dialog["state_reason"]) == ("error", "flood_wait")
    assert dialog["retry_at"] is not None and timers == 1


def test_not_authorized_session_waits_for_login(tmp_path):
    gw = FakeGateway()
    gw.authorized = False

    async def go():
        svc, store, _ = make_service(tmp_path, gw)
        await svc.start()
        await wait_state(svc, "not_authorized")
        await svc.stop()
        return svc

    svc = asyncio.run(go())
    assert svc.status.state == "stopped"
    assert gw.connected is False


def test_stop_cancels_queues_and_disconnects(tmp_path):
    gw = FakeGateway()
    gw.add_user(PEER)
    ai = FakeAi()
    ai.release = None

    async def go():
        ai.release = asyncio.Event()  # генерация «зависла»
        svc, store, _ = make_service(tmp_path, gw, ai)
        await svc.start()
        await wait_state(svc, "connected")
        ref, title, username = gw.users[PEER]
        d = store.bind_dialog(gw.me.id, ref, 11, title, username)
        store.set_ai_enabled(d["id"], True)
        await svc.core.handle_message(msg(PEER, 1, "Вопрос"), False)
        await ai.started.wait()
        await asyncio.wait_for(svc.stop(), timeout=5)
        return svc

    svc = asyncio.run(go())
    assert svc.status.state == "stopped"
    assert gw.connected is False
    assert all(t.done() for t in svc.core._tasks.values())
    assert gw.saved == []


def test_logout_revokes_session_and_removes_file(tmp_path):
    gw = FakeGateway()

    async def go():
        svc, store, _ = make_service(tmp_path, gw)
        session_file = svc.settings.session_path.with_name("telegram.session")
        session_file.parent.mkdir(parents=True, exist_ok=True)
        session_file.write_text("x")
        await svc.start()
        await wait_state(svc, "connected")
        result = await svc.log_out(purge=True)
        state = svc.status.state
        await svc.stop()
        return result, state, session_file.exists(), store.account_id

    result, state, exists, account = asyncio.run(go())
    assert result == {"revoked": True, "purged": True}
    assert state == "not_authorized" and gw.logged_out and not exists and account is None
