"""Проверка телефонов лидов: нормализация, кеш, очередь, привязки, первый черновик.

Только фейки Telegram и AI (tests/fakes.py): реальные номера не проверяются,
контакты не импортируются, реальные черновики не меняются.
"""

from __future__ import annotations

import ast
import asyncio
import json
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from telethon import errors as tg_errors

from leadfind_bridge.api import create_app
from leadfind_bridge.core import BridgeCore
from leadfind_bridge.first_draft import FirstDrafts
from leadfind_bridge.models import DraftSnapshot, PeerRef, TgMessage
from leadfind_bridge.phone_lookup import LeadError, PhoneLookup
from leadfind_bridge.phones import normalize_phone
from leadfind_bridge.service import BridgeService
from leadfind_bridge.storage import MIGRATIONS, SCHEMA, Store

from .fakes import FakeAi, FakeGateway, msg, settings
from .test_api_and_safety import AUTH, BASE, PKG, TOKEN

# Вымышленные номера в допустимых диапазонах (Telegram не вызывается).
PHONE = "380441234567"
PHONE2 = "380442345678"
FACTS = {"name": "Кофейня на Подоле", "category": "Кофейня", "city": "Київ", "address": "вул. Сагайдачного, 1, Київ, Україна"}


class Clock:
    def __init__(self) -> None:
        self.t = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
        self.sleeps: list = []

    def now(self) -> datetime:
        return self.t

    async def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.t += timedelta(seconds=seconds)

    def advance(self, seconds: float) -> None:
        self.t += timedelta(seconds=seconds)


class Env:
    def __init__(self, tmp_path, ai=None, **kw):
        self.settings = settings(tmp_path, **kw)
        self.store = Store(self.settings.db_path)
        self.gw = FakeGateway()
        self.clock = Clock()
        self.ai = ai or FakeAi(reply=lambda r: f"Здравствуйте! Пишу по поводу «{(r.business or {}).get('name', '')}»")
        self.core = BridgeCore(self.store, self.ai, self.settings, gateway=self.gw)
        self.core.online = True
        self.store.set_account(self.gw.me)
        self.lookup = PhoneLookup(self.store, self.settings, lambda: self.core, now=self.clock.now, sleep=self.clock.sleep)
        self.fd = FirstDrafts(self.store, self.lookup, self.settings, self.ai, lambda: self.core)
        self.lookup.first_drafts = self.fd

    @property
    def acct(self) -> int:
        return self.gw.me.id

    def sync(self, biz: int, phone: str, region="UA", facts=FACTS):
        return self.lookup.sync_lead(self.acct, biz, phone_raw=phone, region=region, region_source="address", facts=facts)

    def view(self, biz: int):
        return self.lookup.lead_view(self.acct, biz)

    async def drain(self):
        """Выполнить очередь до конца (интервалы — по фейковым часам)."""
        for _ in range(50):
            delay = await self.lookup.step()
            if delay is None:
                return
            if delay > 0 and not self.lookup.ps.next_job(self.acct, self.clock.now()):
                return


def run(coro):
    return asyncio.run(coro)


# ── 1. нормализация ────────────────────────────────────────────────────────


def test_different_spellings_of_one_phone_give_one_check(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.gw.add_phone_user(PHONE, 777, "Ольга")
        for biz, raw in ((1, "044 123 45 67"), (2, "+380 (44) 123-45-67"), (3, "0038044 1234567"), (4, "+380441234567 доб. 12")):
            lead = env.sync(biz, raw)
            assert lead["phone_e164"] == "+380441234567"
            assert lead["phone_raw"] == raw  # исходная строка без изменений
            env.lookup.request_check(env.acct, biz)
        assert env.lookup.ps.pending_count(env.acct) == 1
        await env.drain()
        return env

    env = run(go())
    assert env.gw.phone_calls == [PHONE]  # одна проверка Telegram на все записи
    assert env.store._one("SELECT COUNT(*) AS n FROM phone_checks")["n"] == 1
    assert env.view(4)["phone"]["extension"] == "12"


def test_normalization_does_not_guess_country():
    assert normalize_phone("044 123 45 67", None).status == "ambiguous"
    assert normalize_phone("0441234567", None).e164 is None
    assert normalize_phone("044 123 45 67", "UA").e164 == "+380441234567"
    # Номер с кодом страны не зависит от страны бизнеса; +380 не подставляется к чужим номерам.
    assert normalize_phone("+48 22 123 45 67", "UA").e164 == "+48221234567"
    assert normalize_phone("22 123 45 67", "UA").status == "invalid"
    assert normalize_phone("", "UA").status == "missing"
    assert normalize_phone("+380441234567, доб. 7", None).extension == "7"


def test_ambiguous_phone_is_not_checked_with_guessed_country(tmp_path):
    async def go():
        env = Env(tmp_path)
        lead = env.sync(5, "044 123 45 67", region=None)
        assert lead["normalize_status"] == "ambiguous" and lead["phone_e164"] is None
        with pytest.raises(LeadError) as e:
            env.lookup.request_check(env.acct, 5)
        assert e.value.code == "phone_needs_clarification"
        await env.drain()
        return env

    env = run(go())
    assert env.gw.phone_calls == []
    assert env.store._one("SELECT COUNT(*) AS n FROM phone_checks")["n"] == 0
    assert env.view(5)["status"] == "invalid_phone"


def test_clarified_phone_override_keeps_original(tmp_path):
    env = Env(tmp_path)
    env.sync(5, "044 123 45 67", region=None)
    env.lookup.set_flags(env.acct, 5, phone_override="+380 44 123 45 67")
    v = env.view(5)
    assert v["phone"]["raw"] == "044 123 45 67" and v["phone"]["e164"] == "+380441234567" and v["status"] == "not_checked"


# ── 2. кеш ─────────────────────────────────────────────────────────────────


def test_fresh_cache_prevents_repeat_telegram_call(tmp_path):
    async def go():
        env = Env(tmp_path, phone_recheck_min_s=3600, phone_check_ttl_h=24)
        env.gw.add_phone_user(PHONE, 777, "Ольга")
        env.sync(1, "044 123 45 67")
        env.lookup.request_check(env.acct, 1)
        await env.drain()
        assert env.gw.phone_calls == [PHONE]
        # Повторный запрос, открытие карточки, другой лид с тем же номером — из кеша.
        env.lookup.request_check(env.acct, 1)
        env.sync(1, "044 123 45 67")
        env.sync(2, "+380441234567")
        env.lookup.request_check(env.acct, 2)
        await env.drain()
        assert env.gw.phone_calls == [PHONE]
        assert env.view(2)["status"] == "resolved" and env.view(2)["binding"]["status"] == "suggested"
        # Ручной повтор — только после допустимого срока.
        with pytest.raises(LeadError) as e:
            env.lookup.request_check(env.acct, 1, force=True)
        assert e.value.code == "recheck_too_early" and e.value.extra["retryAllowedAt"]
        env.clock.advance(3601)
        env.lookup.request_check(env.acct, 1, force=True)
        await env.drain()
        assert env.gw.phone_calls == [PHONE, PHONE]
        # Просроченный результат перепроверяется и без force.
        env.clock.advance(25 * 3600)
        env.lookup.request_check(env.acct, 1)
        await env.drain()
        assert len(env.gw.phone_calls) == 3

    run(go())


def test_cache_is_isolated_between_connected_accounts(tmp_path):
    from leadfind_bridge.models import AccountInfo

    async def go():
        env = Env(tmp_path)
        env.gw.add_phone_user(PHONE, 777, "Ольга")
        env.sync(1, "044 123 45 67")
        env.lookup.request_check(env.acct, 1)
        await env.drain()
        first_hash = env.store._one("SELECT access_hash FROM phone_checks")["access_hash"]
        # Другой подключённый аккаунт владельца: результаты и access_hash первого не видны.
        env.gw.me = AccountInfo(id=2000, first_name="Другой")
        env.store.set_account(env.gw.me)
        assert env.lookup.ps.check(2000, "+380441234567") is None
        assert env.lookup.ps.active_binding(2000, 1) is None
        env.sync(1, "044 123 45 67")
        assert env.view(1)["status"] == "not_checked" and env.view(1)["binding"] is None
        env.lookup.request_check(2000, 1)
        await env.drain()
        return env, first_hash

    env, first_hash = run(go())
    assert env.gw.phone_calls == [PHONE, PHONE]  # второй аккаунт проверяет сам
    rows = env.store._all("SELECT telegram_account_id, access_hash FROM phone_checks ORDER BY telegram_account_id")
    assert [r["telegram_account_id"] for r in rows] == [1000, 2000]
    assert rows[0]["access_hash"] == first_hash


# ── 3. статусы: unresolved / FloodWait / ошибки ────────────────────────────


def test_unresolved_floodwait_and_errors_are_not_no_telegram(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.sync(1, "044 123 45 67")
        env.lookup.request_check(env.acct, 1)
        await env.drain()  # фейк не знает номер → как PHONE_NOT_OCCUPIED
        v = env.view(1)
        assert v["status"] == "unresolved" and v["check"]["errorCode"] == "not_returned_for_account"
        assert v["check"]["expiresAt"] is not None

        env.sync(2, "+380442345678")
        env.gw.phone_errors = [tg_errors.FloodWaitError(request=None, capture=30)]
        env.lookup.request_check(env.acct, 2)
        env.clock.advance(3)  # интервал между вызовами
        await env.lookup.step()
        v = env.view(2)
        assert v["status"] == "rate_limited" and v["check"]["retryAfter"] and v["check"]["expiresAt"] is None
        assert v["binding"] is None

        env.clock.advance(40)
        await env.drain()  # после retry_after отложенная проверка выполняется
        assert env.view(2)["status"] == "unresolved"

        env.sync(3, "+380443456789")
        env.gw.phone_errors = [ConnectionError("network")]
        env.lookup.request_check(env.acct, 3)
        env.clock.advance(3)
        await env.drain()
        v = env.view(3)
        assert v["status"] == "error" and v["check"]["errorCode"] == "telegram_unavailable" and v["check"]["expiresAt"] is None
        return env

    env = run(go())
    statuses = {r["status"] for r in env.store._all("SELECT status FROM phone_checks")}
    assert statuses <= {"unresolved", "rate_limited", "error", "resolved", "queued"}
    src = "\n".join(p.read_text(encoding="utf-8") for p in PKG.rglob("*.py"))
    assert "no_telegram" not in src and "not_registered" not in src


def test_error_after_success_keeps_binding(tmp_path):
    async def go():
        env = Env(tmp_path, phone_recheck_min_s=60)
        env.gw.add_phone_user(PHONE, 777, "Ольга", username=None)
        env.sync(1, "044 123 45 67")
        env.lookup.request_check(env.acct, 1)
        await env.drain()
        b = env.view(1)["binding"]
        assert b["status"] == "suggested" and b["username"] is None  # без username — всё равно найден
        env.lookup.confirm_binding(env.acct, 1, b["id"])
        env.clock.advance(61)
        env.gw.phone_errors = [tg_errors.FloodWaitError(request=None, capture=5)]
        env.lookup.request_check(env.acct, 1, force=True)
        await env.lookup.step()
        return env

    env = run(go())
    v = env.view(1)
    assert v["status"] == "rate_limited" and v["binding"]["status"] == "confirmed"


# ── 4. очередь: интервал, retry_after, перезапуск ──────────────────────────


def test_interval_between_calls_and_retry_after(tmp_path):
    async def go():
        env = Env(tmp_path, phone_check_interval_s=3)
        call_times = []
        env.gw.on_resolve = lambda d: call_times.append(env.clock.now())
        for biz, raw in ((1, "+380441234567"), (2, "+380442345678"), (3, "+380443456789")):
            env.sync(biz, raw)
            env.lookup.request_check(env.acct, biz)
        await env.lookup.step()
        await env.lookup.step()  # слишком рано: ждёт интервал, вызова нет
        assert len(call_times) == 1 and env.clock.sleeps == [3.0]
        await env.lookup.step()
        assert len(call_times) == 2
        assert (call_times[1] - call_times[0]).total_seconds() >= 3

        # FloodWait: retry_after сохраняется, очередь аккаунта на паузе до этого времени.
        env.gw.phone_errors = [tg_errors.FloodWaitError(request=None, capture=20)]
        await env.drain()
        assert len(call_times) == 3
        row = env.lookup.ps.check(env.acct, "+380443456789")
        assert row["status"] == "rate_limited" and row["pending"] == 1
        retry_after = datetime.fromisoformat(row["retry_after"].replace("Z", "+00:00"))
        env.clock.advance(10)
        delay = await env.lookup.step()
        assert len(call_times) == 3 and delay and delay > 0
        env.clock.t = retry_after + timedelta(seconds=1)
        await env.drain()
        assert len(call_times) == 4 and call_times[3] >= retry_after

    run(go())


def test_concurrent_requests_for_one_number_are_merged(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.gw.add_phone_user(PHONE, 777)
        env.sync(1, "+380441234567")
        env.sync(2, "044 123 45 67")
        env.lookup.request_check(env.acct, 1)

        async def during_call(_digits):
            # Пока идёт вызов, приходят ещё запросы того же номера.
            env.lookup.request_check(env.acct, 1)
            env.lookup.request_check(env.acct, 2)

        env.gw.on_resolve = during_call
        await env.drain()
        return env

    env = run(go())
    assert env.gw.phone_calls == [PHONE]
    assert env.view(1)["status"] == "resolved" and env.view(2)["status"] == "resolved"


def test_queue_survives_restart(tmp_path):
    env = Env(tmp_path)
    env.gw.add_phone_user(PHONE, 777)
    env.sync(1, "+380441234567")
    env.lookup.request_check(env.acct, 1)
    env.store.close()

    store = Store(env.settings.db_path)
    core = BridgeCore(store, FakeAi(), env.settings, gateway=env.gw)
    core.online = True
    lookup = PhoneLookup(store, env.settings, lambda: core, now=env.clock.now, sleep=env.clock.sleep)
    assert lookup.ps.pending_count(env.acct) == 1
    run(lookup.step())
    assert env.gw.phone_calls == [PHONE]
    assert lookup.lead_view(env.acct, 1)["status"] == "resolved"


def test_queue_waits_while_offline(tmp_path):
    env = Env(tmp_path)
    env.core.online = False
    env.sync(1, "+380441234567")
    env.lookup.request_check(env.acct, 1)
    assert run(env.lookup.step()) is None
    assert env.gw.phone_calls == [] and env.view(1)["status"] == "queued"


# ── 5. филиалы, изменение телефона, история ───────────────────────────────


def test_branches_with_one_phone_stay_separate_businesses(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.gw.add_phone_user(PHONE, 777, "Сеть кофеен")
        env.sync(10, "044 123 45 67")
        env.sync(11, "+380 44 123 45 67")
        env.lookup.request_check(env.acct, 10)
        env.lookup.request_check(env.acct, 11)
        await env.drain()
        b10, b11 = env.view(10)["binding"], env.view(11)["binding"]
        assert b10["id"] != b11["id"] and b10["telegramUserId"] == b11["telegramUserId"] == 777
        env.lookup.confirm_binding(env.acct, 10, b10["id"])
        assert env.view(11)["binding"]["status"] == "suggested"  # подтверждение одного не подтверждает другой
        env.lookup.confirm_binding(env.acct, 11, b11["id"])
        env.lookup.set_flags(env.acct, 10, drafts_enabled=True)
        await env.fd.idle()
        env.lookup.set_flags(env.acct, 11, drafts_enabled=True)
        await env.fd.idle()
        return env

    env = run(go())
    assert env.view(10)["firstDraft"]["status"] == "written"
    assert env.view(11)["firstDraft"]["status"] == "blocked"
    assert env.view(11)["firstDraft"]["reason"] == "peer_bound_to_other_business"
    assert len(env.gw.saved) == 1
    dialogs = env.store.list_dialogs(env.acct)
    assert [(d["business_id"], d["peer_id"]) for d in dialogs] == [(10, 777)]
    leads = env.store._all("SELECT business_id FROM lead_phones ORDER BY business_id")
    assert [r["business_id"] for r in leads] == [10, 11]


def test_phone_change_invalidates_binding_and_keeps_history(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.gw.add_phone_user(PHONE, 777, "Ольга")
        env.sync(1, "044 123 45 67")
        env.lookup.request_check(env.acct, 1)
        await env.drain()
        env.lookup.confirm_binding(env.acct, 1, env.view(1)["binding"]["id"])
        env.sync(1, "+380 44 123 45 67")  # то же число в другой записи — не изменение
        assert env.view(1)["binding"]["status"] == "confirmed"
        env.sync(1, "044 234 56 78")  # новый номер
        return env

    env = run(go())
    v = env.view(1)
    assert v["binding"] is None
    assert v["previousBinding"]["status"] == "stale" and v["previousBinding"]["endReason"] == "phone_changed"
    assert v["status"] == "queued"  # новый номер включённого лида ставится в очередь
    hist = env.lookup.history_view(env.acct, 1)["items"]
    assert [h["event"] for h in reversed(hist)] == ["suggested", "confirmed", "phone_changed"]


def test_correct_and_remove_binding(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.gw.add_phone_user(PHONE, 777, "Ольга")
        env.gw.add_user(888, "Настоящий владелец", "owner_real")
        env.sync(1, "044 123 45 67")
        env.lookup.request_check(env.acct, 1)
        await env.drain()
        from leadfind_bridge.models import ResolvedPhoneUser

        ref, title, username = env.gw.users[888]
        env.lookup.correct_binding(env.acct, 1, ResolvedPhoneUser(888, ref.access_hash, title, username))
        b = env.view(1)["binding"]
        assert b["status"] == "confirmed" and b["matchSource"] == "manual_dialog" and b["telegramUserId"] == 888
        env.lookup.remove_binding(env.acct, 1)
        return env

    env = run(go())
    assert env.view(1)["binding"] is None
    events = [h["event"] for h in reversed(env.lookup.history_view(env.acct, 1)["items"])]
    assert events == ["suggested", "corrected", "corrected", "removed"]


# ── 6. первый черновик ─────────────────────────────────────────────────────


async def confirmed(env, biz=1, phone=PHONE, user_id=777):
    env.gw.add_phone_user(phone, user_id, "Ольга", "olga_cafe")
    env.sync(biz, "+" + phone)
    env.lookup.request_check(env.acct, biz)
    await env.drain()
    env.lookup.confirm_binding(env.acct, biz, env.view(biz)["binding"]["id"])


def test_unconfirmed_binding_does_not_prepare_draft(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.gw.add_phone_user(PHONE, 777)
        env.sync(1, "+380441234567")
        env.lookup.request_check(env.acct, 1)
        await env.drain()
        assert env.view(1)["binding"]["status"] == "suggested"
        with pytest.raises(LeadError) as e:
            env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        assert e.value.code == "binding_not_confirmed"
        assert env.fd.maybe_prepare(env.acct, 1) is None
        await env.fd.idle()
        return env

    env = run(go())
    assert env.ai.requests == [] and env.gw.saved == []
    assert env.store.list_dialogs(env.acct) == []  # найденный аккаунт сам по себе ничего не запускает


def test_first_draft_written_once_with_business_facts(tmp_path):
    async def go():
        env = Env(tmp_path)
        await confirmed(env)
        env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        await env.fd.idle()
        # Повторное открытие карточки, повторная проверка, перезапуск worker — без второго черновика.
        env.sync(1, "+380441234567")
        env.lookup.request_check(env.acct, 1)
        env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        env.lookup.confirm_binding(env.acct, 1, env.view(1)["binding"]["id"])
        env.fd.resume(env.acct)
        await env.drain()
        await env.fd.idle()
        fd2 = FirstDrafts(env.store, env.lookup, env.settings, env.ai, lambda: env.core)
        env.lookup.first_drafts = fd2
        fd2.resume(env.acct)
        fd2.maybe_prepare(env.acct, 1, user_action=True)
        await fd2.idle()
        return env

    env = run(go())
    assert len(env.ai.requests) == 1 and len(env.gw.saved) == 1
    req = env.ai.requests[0]
    payload = req.to_payload()
    assert payload["purpose"] == "first_message" and payload["messages"] == [] and payload["business"]["name"] == FACTS["name"]
    assert payload["offer"]["version"] == env.settings.offer_version
    assert env.gw.saved[0] == (777, "Здравствуйте! Пишу по поводу «Кофейня на Подоле»")
    assert env.store._one("SELECT COUNT(*) AS n FROM first_drafts")["n"] == 1
    v = env.view(1)["firstDraft"]
    assert v["status"] == "written" and v["text"].startswith("Здравствуйте")
    d = env.store.dialog_by_business(env.acct, 1)
    assert d["ai_enabled"] == 0  # режим ответов на входящие не включается сам


def test_new_offer_version_is_a_new_first_draft_key(tmp_path):
    async def go():
        env = Env(tmp_path, ai_settings_ref="offer-v1")
        await confirmed(env)
        env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        await env.fd.idle()
        row = env.store._one("SELECT * FROM first_drafts")
        return env, row

    env, row = run(go())
    assert row["offer_version"] == "offer-v1" and row["status"] == "written"


def test_user_draft_in_telegram_is_protected(tmp_path):
    async def go():
        env = Env(tmp_path)
        await confirmed(env)
        env.gw.drafts[777] = DraftSnapshot("Мой собственный текст")
        env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        await env.fd.idle()
        return env

    env = run(go())
    assert env.gw.saved == []
    assert env.gw.drafts[777].text == "Мой собственный текст"
    v = env.view(1)["firstDraft"]
    assert v["status"] == "conflict" and v["reason"] == "user_draft_present" and v["text"]


def test_existing_conversation_is_not_a_first_message(tmp_path):
    async def go():
        env = Env(tmp_path)
        await confirmed(env)
        env.gw.history[777] = [msg(777, 1, "Мы уже общались", out=True)]
        env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        await env.fd.idle()
        return env

    env = run(go())
    assert env.ai.requests == [] and env.gw.saved == []
    assert env.view(1)["firstDraft"]["status"] == "skipped" and env.view(1)["firstDraft"]["reason"] == "dialog_has_history"


def test_stale_generation_is_discarded(tmp_path):
    async def go():
        env = Env(tmp_path)
        env.ai.release = asyncio.Event()
        await confirmed(env)
        env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        await env.ai.started.wait()
        env.lookup.set_flags(env.acct, 1, drafts_enabled=False)  # пользователь передумал во время генерации
        env.ai.release.set()
        await env.fd.idle()
        first = env.view(1)["firstDraft"]

        # Ручной ответ пользователя во время генерации — результат устарел.
        env2 = Env(tmp_path / "b")
        env2.ai.release = asyncio.Event()
        await confirmed(env2)
        env2.lookup.set_flags(env2.acct, 1, drafts_enabled=True)
        await env2.ai.started.wait()
        await env2.core.handle_message(TgMessage(peer_id=777, message_id=5, out=True, text="Добрый день!", date=datetime.now(timezone.utc)), False)
        env2.ai.release.set()
        await env2.fd.idle()
        return env, first, env2

    (tmp_path / "b").mkdir()
    env, first, env2 = run(go())
    assert first["status"] == "cancelled" and env.gw.saved == []
    assert env2.view(1)["firstDraft"]["status"] == "stale" and env2.view(1)["firstDraft"]["reason"] == "user_replied"
    assert env2.gw.saved == []


def test_ai_not_configured_is_honest(tmp_path):
    from leadfind_bridge.ai_adapter import UnconfiguredAiAdapter

    async def go():
        env = Env(tmp_path, ai=UnconfiguredAiAdapter())
        await confirmed(env)
        env.lookup.set_flags(env.acct, 1, drafts_enabled=True)
        await env.fd.idle()
        return env

    env = run(go())
    assert env.view(1)["firstDraft"]["status"] == "error" and env.view(1)["firstDraft"]["reason"] == "ai_not_configured"
    assert env.gw.saved == []


# ── 7. безопасность: нет отправки, нет импорта контактов, нет утечки access_hash ─


def test_no_sending_and_no_contact_import_in_bridge():
    forbidden = {
        "ImportContactsRequest",
        "AddContactRequest",
        "DeleteContactsRequest",
        "import_contacts",
        "send_message",
        "SendMessageRequest",
        "send",
    }
    found = []
    for path in PKG.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            name = node.attr if isinstance(node, ast.Attribute) else node.id if isinstance(node, ast.Name) else None
            if name in forbidden:
                found.append(f"{path.name}:{node.lineno}:{name}")
    assert found == []


def test_gateway_allows_resolve_phone_without_flood_sleep_and_blocks_import(tmp_path):
    from telethon.tl.functions.contacts import ImportContactsRequest, ResolvePhoneRequest
    from telethon.tl.types import InputPhoneContact
    from telethon.tl.types.contacts import ResolvedPeer
    from telethon.tl.types import PeerUser, User

    from leadfind_bridge.gateway import ForbiddenTelegramRequest, TelethonGateway

    seen = []

    async def fake_call(request, **kw):
        seen.append((type(request).__name__, kw.get("flood_sleep_threshold")))
        return ResolvedPeer(peer=PeerUser(777), chats=[], users=[User(id=777, access_hash=99, first_name="Ольга")])

    async def go():
        gw = TelethonGateway(str(tmp_path / "s"), 1, "0" * 32)
        gw.client = type("C", (), {"__call__": lambda self, r, **kw: fake_call(r, **kw)})()  # type: ignore[assignment]
        user = await gw.resolve_phone(PHONE)
        assert user.user_id == 777 and user.display_name == "Ольга" and user.username is None
        with pytest.raises(ForbiddenTelegramRequest):
            await gw._call(ImportContactsRequest(contacts=[InputPhoneContact(client_id=1, phone=PHONE, first_name="x", last_name="")]))

        return gw

    gw = asyncio.run(go())
    assert seen == [("ResolvePhoneRequest", 0)]
    assert ResolvePhoneRequest in gw._allowed_requests and ImportContactsRequest not in gw._allowed_requests


def make_client(tmp_path):
    s = settings(tmp_path)
    store = Store(s.db_path)
    gw = FakeGateway()
    svc = BridgeService(s, store, FakeAi(), lambda: gw)
    svc.gateway = gw
    svc.core.gateway = gw
    svc.core.online = True
    svc.account = gw.me
    svc.status.state = "connected"
    store.set_account(gw.me)
    return TestClient(create_app(svc, TOKEN, manage_lifecycle=False), base_url=BASE), svc, gw, store


LEAD_ROUTES = [
    ("POST", "/v1/leads/sync"),
    ("GET", "/v1/leads/1"),
    ("POST", "/v1/leads/1/check"),
    ("PATCH", "/v1/leads/1"),
    ("POST", "/v1/leads/1/binding"),
    ("DELETE", "/v1/leads/1/binding"),
    ("GET", "/v1/leads/1/binding/history"),
]


@pytest.mark.parametrize("method,path", LEAD_ROUTES)
def test_lead_routes_require_bridge_token(tmp_path, method, path):
    client, *_ = make_client(tmp_path)
    assert client.request(method, path).status_code == 401
    assert client.request(method, path, headers={**AUTH, "origin": "http://evil.example"}).status_code == 403


def test_http_only_queues_and_never_leaks_access_hash(tmp_path):
    client, svc, gw, store = make_client(tmp_path)
    gw.add_phone_user(PHONE, 777, "Ольга")
    lead = {"businessId": 1, "phoneRaw": "044 123 45 67", "region": "UA", "regionSource": "address", "facts": FACTS}
    r = client.post("/v1/leads/1/check", json={"lead": lead}, headers=AUTH)
    assert r.status_code == 202 and r.json()["lead"]["status"] == "queued"
    assert gw.phone_calls == []  # HTTP-запрос не вызывает Telegram — это делает очередь

    lookup = svc.lookup
    lookup.now = lambda: datetime.now(timezone.utc)
    run(lookup.step())
    r = client.post("/v1/leads/sync", json={"items": [lead]}, headers=AUTH)
    item = r.json()["items"][0]
    assert item["status"] == "resolved" and item["binding"]["status"] == "suggested"
    assert item["binding"]["confirmedByUser"] is False
    r = client.post("/v1/leads/1/binding", json={"op": "confirm", "bindingId": item["binding"]["id"]}, headers=AUTH)
    assert r.json()["lead"]["binding"]["status"] == "confirmed"
    access_hash = str(store._one("SELECT access_hash FROM phone_checks")["access_hash"])
    for path in ("/v1/leads/1", "/v1/leads/1/binding/history", "/v1/status"):
        body = client.get(path, headers=AUTH).text
        assert "access_hash" not in body and "accessHash" not in body and access_hash not in body

    r = client.patch("/v1/leads/1", json={"draftsEnabled": True, "send": True}, headers=AUTH)
    assert r.status_code == 400
    r = client.post("/v1/leads/2/check", json={"lead": {**lead, "businessId": 2, "region": None}}, headers=AUTH)
    assert r.status_code == 422 and r.json()["error"]["code"] == "phone_needs_clarification"


# ── 8. миграция ────────────────────────────────────────────────────────────


def test_migration_from_v1_keeps_existing_data(tmp_path):
    path = tmp_path / "bridge.db"
    db = sqlite3.connect(str(path))
    db.executescript(SCHEMA)
    db.execute("INSERT INTO meta(key, value) VALUES('schema_version', '1')")
    db.execute("INSERT INTO meta(key, value) VALUES('account_id', '1000')")
    db.execute(
        "INSERT INTO dialogs(account_id, peer_id, access_hash, business_id, state_at, created_at, updated_at) VALUES(1000, 501, 1, 7, 'x', 'x', 'x')"
    )
    db.commit()
    db.close()
    store = Store(path)
    assert store.schema_version == max(MIGRATIONS)
    assert store.dialog_by_business(1000, 7)["peer_id"] == 501
    tables = {r["name"] for r in store._all("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"phone_checks", "lead_phones", "lead_bindings", "lead_binding_history", "first_drafts"} <= tables
    store.close()
    assert Store(path).schema_version == max(MIGRATIONS)  # повторное открытие ничего не ломает
