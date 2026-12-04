"""Поведение ядра: allowlist, дубликаты, изоляция контекста, защита черновика, устаревание."""

from __future__ import annotations

import asyncio
import logging

from leadfind_bridge.ai_adapter import AiError, UnconfiguredAiAdapter
from leadfind_bridge.core import BridgeCore
from leadfind_bridge.models import AccountInfo, DraftSnapshot, text_hash
from leadfind_bridge.storage import Store

from .fakes import FakeAi, FakeGateway, msg, settings, with_text

PEER_A = 501
PEER_B = 502


def make(tmp_path, ai=None, **kw):
    s = settings(tmp_path, **kw)
    store = Store(s.db_path)
    gw = FakeGateway()
    gw.add_user(PEER_A, "Кофейня А", "cafe_a")
    gw.add_user(PEER_B, "Пекарня Б", None)
    core = BridgeCore(store, ai or FakeAi(), s, gateway=gw)
    core.online = True
    store.set_account(gw.me)
    return store, gw, core


def bind(store, gw, peer, business_id, ai=True):
    ref, title, username = gw.users[peer]
    d = store.bind_dialog(gw.me.id, ref, business_id, title, username)
    if ai:
        store.set_ai_enabled(d["id"], True)
    return store.get_dialog(d["id"], gw.me.id)


def run(coro):
    return asyncio.run(coro)


def test_unbound_dialog_is_ignored_completely(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        await core.handle_message(msg(999, 1, "Привет, это личный чат"), False)
        await core.idle()
        return store, gw, core

    store, gw, core = run(go())
    assert store._all("SELECT * FROM messages") == []
    assert [e for e in store.events_after(0, 100, gw.me.id) if e["type"] == "message"] == []
    assert core.ai.requests == []  # type: ignore[attr-defined]
    assert gw.saved == []


def test_bound_dialog_without_ai_keeps_history_but_does_not_generate(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        bind(store, gw, PEER_A, 11, ai=False)
        await core.handle_message(msg(PEER_A, 1, "Здравствуйте"), False)
        await core.idle()
        return store, gw, core

    store, gw, core = run(go())
    assert len(store._all("SELECT * FROM messages")) == 1
    assert core.ai.requests == []  # type: ignore[attr-defined]
    assert gw.saved == []


def test_incoming_message_produces_draft_in_telegram_input(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        d = bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, "Сколько стоит сайт?"), False)
        await core.idle()
        return store, gw, core, d

    store, gw, core, d = run(go())
    assert gw.saved == [(PEER_A, "Ответ на #1")]
    dialog = store.get_dialog(d["id"], gw.me.id)
    assert dialog["state"] == "draft_written"
    draft = store.draft(d["id"])
    assert draft["status"] == "written" and draft["written_hash"] == text_hash("Ответ на #1")


def test_debounce_merges_burst_into_single_generation(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        bind(store, gw, PEER_A, 11)
        for i in range(1, 4):
            await core.handle_message(msg(PEER_A, i, f"часть {i}"), False)
            await asyncio.sleep(0.01)
        await core.idle()
        return core, gw

    core, gw = run(go())
    assert len(core.ai.requests) == 1  # type: ignore[attr-defined]
    req = core.ai.requests[0]  # type: ignore[attr-defined]
    assert req.trigger_message_ids == [1, 2, 3]
    assert len(gw.saved) == 1


def test_duplicate_event_does_not_regenerate(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        d = bind(store, gw, PEER_A, 11)
        m = msg(PEER_A, 1, "Сколько стоит?")
        await core.handle_message(m, False)
        await core.idle()
        await core.handle_message(m, False)  # повтор того же события (reconnect/catch-up)
        await core.handle_message(m, True)  # «правка» без изменения текста
        await core.idle()
        core.resume_pending()  # имитация перезапуска очереди
        await core.idle()
        return store, gw, core, d

    store, gw, core, d = run(go())
    assert len(core.ai.requests) == 1  # type: ignore[attr-defined]
    assert len(gw.saved) == 1
    assert len([e for e in store.events_after(0, 100, gw.me.id) if e["type"] == "message"]) == 1


def test_restart_does_not_regenerate_same_answer(tmp_path):
    async def first():
        store, gw, core = make(tmp_path)
        bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.idle()
        store.close()
        return gw

    gw = run(first())

    async def second():
        s = settings(tmp_path)
        store = Store(s.db_path)
        ai = FakeAi()
        core = BridgeCore(store, ai, s, gateway=gw)
        core.online = True
        await core.on_connected(gw.me)
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.idle()
        return ai

    ai = run(second())
    assert ai.requests == []
    assert len(gw.saved) == 1


def test_contexts_of_dialogs_and_accounts_do_not_mix(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        bind(store, gw, PEER_A, 11)
        bind(store, gw, PEER_B, 12)
        await core.handle_message(msg(PEER_A, 1, "А: меню"), False)
        await core.handle_message(msg(PEER_B, 1, "Б: доставка"), False)
        await core.idle()
        # Другой аккаунт с тем же peer_id не видит историю первого.
        other = AccountInfo(id=2000, first_name="Other")
        store.set_account(other)
        gw.me = other
        await core.handle_message(msg(PEER_A, 2, "чужой аккаунт"), False)
        await core.idle()
        return store, core

    store, core = run(go())
    reqs = {r.peer_id: r for r in core.ai.requests}  # type: ignore[attr-defined]
    assert len(core.ai.requests) == 2  # type: ignore[attr-defined]
    assert [m["text"] for m in reqs[PEER_A].messages] == ["А: меню"]
    assert [m["text"] for m in reqs[PEER_B].messages] == ["Б: доставка"]
    assert reqs[PEER_A].business_id == 11 and reqs[PEER_B].business_id == 12
    assert store.list_dialogs(2000) == []
    assert len(store._all("SELECT * FROM messages")) == 2


def test_user_draft_is_never_overwritten(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        d = bind(store, gw, PEER_A, 11)
        gw.drafts[PEER_A] = DraftSnapshot("Мой собственный ответ, не трогать")
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.idle()
        return store, gw, d

    store, gw, d = run(go())
    assert gw.saved == []
    assert gw.drafts[PEER_A].text == "Мой собственный ответ, не трогать"
    assert store.get_dialog(d["id"], gw.me.id)["state"] == "draft_conflict"
    draft = store.draft(d["id"])
    assert draft["status"] == "conflict" and draft["text"] == "Ответ на #1"  # предложение сохранено в приложении


def test_own_unchanged_draft_may_be_updated_but_edited_one_is_protected(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        d = bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, "Вопрос 1"), False)
        await core.idle()
        await core.handle_message(msg(PEER_A, 2, "Вопрос 2"), False)
        await core.idle()
        updated = list(gw.saved)
        # Пользователь дописал черновик моста в Telegram.
        gw.drafts[PEER_A] = DraftSnapshot("Ответ на #2 — и ещё моя правка")
        await core.handle_message(msg(PEER_A, 3, "Вопрос 3"), False)
        await core.idle()
        return store, gw, d, updated

    store, gw, d, updated = run(go())
    assert updated == [(PEER_A, "Ответ на #1"), (PEER_A, "Ответ на #2")]
    assert gw.saved == updated  # третий ответ не записан поверх правки пользователя
    assert gw.drafts[PEER_A].text == "Ответ на #2 — и ещё моя правка"
    assert store.draft(d["id"])["status"] == "conflict"


def test_explicit_replace_requires_seen_draft_hash(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        d = bind(store, gw, PEER_A, 11)
        gw.drafts[PEER_A] = DraftSnapshot("черновик пользователя")
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.idle()
        wrong = await core.apply_suggestion(d["id"], text_hash("другой текст"))
        ok = await core.apply_suggestion(d["id"], text_hash("черновик пользователя"))
        return gw, wrong, ok

    gw, wrong, ok = run(go())
    assert wrong["status"] == "conflict"
    assert ok["status"] == "written"
    assert gw.saved == [(PEER_A, "Ответ на #1")]


def test_new_message_during_generation_makes_result_stale(tmp_path):
    async def go():
        ai = FakeAi()
        ai.release = asyncio.Event()
        store, gw, core = make(tmp_path, ai=ai)
        d = bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await ai.started.wait()
        await core.handle_message(msg(PEER_A, 2, "И ещё вопрос"), False)
        ai.release.set()
        await core.idle()
        return store, gw, ai, d

    store, gw, ai, d = run(go())
    assert len(ai.requests) == 2
    assert [m["text"] for m in ai.requests[1].messages] == ["Вопрос", "И ещё вопрос"]
    assert gw.saved == [(PEER_A, "Ответ на #2")]  # устаревший ответ не записан
    gens = store._all("SELECT status, error_code FROM generations ORDER BY id")
    assert gens[0] == {"status": "stale", "error_code": "new_message"}


def test_manual_reply_during_generation_cancels_draft(tmp_path):
    async def go():
        ai = FakeAi()
        ai.release = asyncio.Event()
        store, gw, core = make(tmp_path, ai=ai)
        d = bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await ai.started.wait()
        await core.handle_message(msg(PEER_A, 2, "Ответил сам", out=True), False)
        ai.release.set()
        await core.idle()
        return store, gw, ai, d

    store, gw, ai, d = run(go())
    assert len(ai.requests) == 1  # на собственное сообщение ответ не готовится
    assert gw.saved == []
    assert store.get_dialog(d["id"], gw.me.id)["state"] == "user_replied"


def test_new_message_between_draft_read_and_write_is_detected(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        d = bind(store, gw, PEER_A, 11)
        injected = {"done": False}

        def after_read(peer):
            if not injected["done"]:
                injected["done"] = True
                store.ingest_message(store.get_dialog(d["id"], gw.me.id), msg(PEER_A, 2, "ещё"), edited=False)

        gw.after_read = after_read
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.idle()
        return gw

    gw = run(go())
    assert gw.saved[0] == (PEER_A, "Ответ на #2")


def test_sent_detection_distinguishes_ai_draft_from_own_text(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        a = bind(store, gw, PEER_A, 11)
        b = bind(store, gw, PEER_B, 12)
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.handle_message(msg(PEER_B, 1, "Вопрос"), False)
        await core.idle()
        await core.handle_message(msg(PEER_A, 2, "Ответ на #1", out=True), False)
        await core.handle_message(msg(PEER_B, 2, "Совсем другой текст", out=True), False)
        await core.idle()
        return store, gw, a, b

    store, gw, a, b = run(go())
    assert store.get_dialog(a["id"], gw.me.id)["state"] == "sent_ai_draft"
    assert store.draft(a["id"])["status"] == "sent"
    assert store.get_dialog(b["id"], gw.me.id)["state"] == "user_replied"
    assert store.draft(b["id"])["status"] == "superseded"
    types = [e["type"] for e in store.events_after(0, 200, gw.me.id)]
    assert types.count("ai_draft_sent_by_user") == 1 and types.count("user_replied") == 1


def test_edit_of_incoming_message_triggers_fresh_answer(tmp_path):
    async def go():
        store, gw, core = make(tmp_path)
        bind(store, gw, PEER_A, 11)
        m = msg(PEER_A, 1, "Сколько стоит?")
        await core.handle_message(m, False)
        await core.idle()
        await core.handle_message(with_text(m, "Сколько стоит и какие сроки?"), True)
        await core.idle()
        return core, gw

    core, gw = run(go())
    assert len(core.ai.requests) == 2  # type: ignore[attr-defined]
    assert core.ai.requests[1].messages[-1]["text"] == "Сколько стоит и какие сроки?"  # type: ignore[attr-defined]
    assert gw.saved[-1] == (PEER_A, "Ответ на #1")  # неизменённый черновик моста обновлён


def test_ai_not_configured_is_reported_without_fake_answer(tmp_path):
    async def go():
        store, gw, core = make(tmp_path, ai=UnconfiguredAiAdapter())
        d = bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.idle()
        core.resume_pending()
        await core.idle()
        return store, gw, d

    store, gw, d = run(go())
    dialog = store.get_dialog(d["id"], gw.me.id)
    assert (dialog["state"], dialog["state_reason"]) == ("error", "ai_not_configured")
    assert gw.saved == [] and store.draft(d["id"]) is None


def test_temporary_ai_error_is_retried_with_limit(tmp_path):
    async def go():
        ai = FakeAi()
        ai.errors = [AiError("ai_http_503", temporary=True)]
        store, gw, core = make(tmp_path, ai=ai)

        async def fast_sleep(_s):
            await asyncio.sleep(0)

        core.sleep = fast_sleep  # type: ignore[assignment]
        bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, "Вопрос"), False)
        await core.idle()
        for _ in range(20):
            await asyncio.sleep(0.01)
            await core.idle()
        return gw, ai

    gw, ai = run(go())
    assert len(ai.requests) == 2
    assert gw.saved == [(PEER_A, "Ответ на #1")]


def test_message_text_is_not_logged(tmp_path, caplog):
    secret_text = "Мой домашний адрес Крещатик 1, кв 2"

    async def go():
        store, gw, core = make(tmp_path)
        bind(store, gw, PEER_A, 11)
        await core.handle_message(msg(PEER_A, 1, secret_text), False)
        await core.idle()

    with caplog.at_level(logging.DEBUG):
        run(go())
    assert secret_text not in caplog.text
    assert "Ответ на #1" not in caplog.text


def test_retention_purges_old_data(tmp_path):
    store, gw, _ = make(tmp_path)
    d = bind(store, gw, PEER_A, 11)
    store.ingest_message(d, msg(PEER_A, 1, "старое"), edited=False)
    store._db.execute("UPDATE messages SET date = '2020-01-01T00:00:00Z'")
    store._db.execute("UPDATE events SET created_at = '2020-01-01T00:00:00Z'")
    removed = store.purge(30, 50000)
    assert removed["messages"] == 1 and removed["events"] >= 1
    assert store._all("SELECT * FROM messages") == []


def test_history_is_bounded(tmp_path):
    store, gw, _ = make(tmp_path)
    store.configure(history_limit=20)
    d = bind(store, gw, PEER_A, 11, ai=False)
    for i in range(1, 51):
        store.ingest_message(store.get_dialog(d["id"], gw.me.id), msg(PEER_A, i, f"m{i}"), edited=False)
    rows = store._all("SELECT message_id FROM messages ORDER BY message_id")
    assert len(rows) == 20 and rows[0]["message_id"] == 31
