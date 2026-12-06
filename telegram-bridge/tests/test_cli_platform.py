"""CLI: кроссплатформенная блокировка, проверка PID и мягкая остановка через API."""

from __future__ import annotations

import os
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient

from leadfind_bridge import __main__ as cli
from leadfind_bridge.api import create_app
from leadfind_bridge.service import BridgeService
from leadfind_bridge.storage import Store

from .fakes import FakeAi, FakeGateway, settings

TOKEN = "t" * 48
BASE = "http://127.0.0.1:3101"
AUTH = {"authorization": f"Bearer {TOKEN}"}


def test_main_module_has_no_posix_only_import():
    # fcntl нет на Windows: модуль должен импортироваться везде.
    src = (cli.__file__ and open(cli.__file__, encoding="utf-8").read()) or ""
    assert "\nimport fcntl" not in src


def test_lock_is_exclusive(tmp_path):
    s = settings(tmp_path)
    first = cli.acquire_lock(s)
    try:
        # Вторая попытка из другого процесса должна получить отказ.
        code = (
            "import sys\n"
            "from leadfind_bridge import __main__ as cli\n"
            f"fh = open({str(s.lock_path)!r}, 'a+', encoding='utf-8')\n"
            "try:\n    cli._lock_file(fh)\nexcept OSError:\n    sys.exit(7)\nsys.exit(0)\n"
        )
        res = subprocess.run([sys.executable, "-c", code], cwd=os.path.dirname(os.path.dirname(cli.__file__)))
        assert res.returncode == 7
    finally:
        first.close()
    again = cli.acquire_lock(s)
    again.close()


def test_pid_alive_does_not_kill():
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        assert cli._pid_alive(child.pid) is True
        assert cli._pid_alive(child.pid) is True
        assert child.poll() is None  # процесс не завершён проверкой
    finally:
        child.kill()
        child.wait()
    assert cli._pid_alive(child.pid) is False


def test_pid_alive_rejects_bad_pid():
    assert cli._pid_alive(0) is False
    assert cli._pid_alive(-1) is False


def test_running_pid_ignores_stale_file(tmp_path):
    s = settings(tmp_path)
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()
    s.pid_path.write_text(str(child.pid))
    assert cli._running_pid(s) is None
    s.pid_path.write_text(str(os.getpid()))
    assert cli._running_pid(s) == os.getpid()


def _client(tmp_path, request_shutdown=None):
    s = settings(tmp_path)
    svc = BridgeService(s, Store(s.db_path), FakeAi(), lambda: FakeGateway())
    return TestClient(create_app(svc, TOKEN, manage_lifecycle=False, request_shutdown=request_shutdown), base_url=BASE)


def test_shutdown_endpoint_requires_token(tmp_path):
    calls = []
    client = _client(tmp_path, lambda: calls.append(1))
    assert client.post("/v1/bridge/shutdown").status_code == 401
    assert calls == []


def test_shutdown_endpoint_requests_stop(tmp_path):
    calls = []
    client = _client(tmp_path, lambda: calls.append(1))
    res = client.post("/v1/bridge/shutdown", headers=AUTH)
    assert res.status_code == 202
    assert calls == [1]


def test_shutdown_endpoint_unavailable_without_hook(tmp_path):
    assert _client(tmp_path).post("/v1/bridge/shutdown", headers=AUTH).status_code == 501


@pytest.mark.skipif(sys.platform != "win32", reason="Windows-only путь остановки")
def test_stop_on_windows_never_sends_signal(tmp_path, monkeypatch):
    s = settings(tmp_path)
    s.pid_path.write_text(str(os.getpid()))
    monkeypatch.setattr(cli, "_request_shutdown", lambda _s: False)
    monkeypatch.setattr(cli.os, "kill", lambda *a: pytest.fail("os.kill на Windows убивает процесс"))
    assert cli.cmd_stop(s) == 1
