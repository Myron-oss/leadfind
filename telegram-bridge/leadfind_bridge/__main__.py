"""CLI моста: serve | login | stop | status | logout | token-path.

    python -m leadfind_bridge login    — интерактивный вход (код и 2FA не сохраняются)
    python -m leadfind_bridge serve    — запуск API и прослушивания выбранных диалогов
    python -m leadfind_bridge stop     — корректная остановка запущенного моста
    python -m leadfind_bridge status   — состояние подключения
    python -m leadfind_bridge logout   — отключить аккаунт и отозвать сессию
"""

from __future__ import annotations

import argparse
import asyncio
import getpass
import json
import os
import signal
import sys
import time
from pathlib import Path
from typing import IO, Optional

from .config import ConfigError, Settings, load_settings, write_private_file


class AlreadyRunning(Exception):
    pass


def acquire_lock(settings: Settings) -> IO[str]:
    """Один процесс на сессию Telegram: мост и вход не работают одновременно."""
    fh = open(settings.lock_path, "a+", encoding="utf-8")
    try:
        _lock_file(fh)
    except OSError as exc:
        fh.close()
        raise AlreadyRunning() from exc
    os.chmod(settings.lock_path, 0o600)
    return fh


def _lock_file(fh: IO[str]) -> None:
    """Неблокирующая эксклюзивная блокировка; OSError — файл уже занят.

    Снимается автоматически при закрытии файла или завершении процесса.
    """
    if sys.platform == "win32":
        import msvcrt

        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def _pid_alive(pid: int) -> bool:
    """Жив ли процесс. На Windows без os.kill: там он завершает процесс."""
    if pid <= 0:
        return False
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            # ERROR_ACCESS_DENIED: процесс есть, но чужой.
            return ctypes.get_last_error() == 5
        try:
            code = wintypes.DWORD()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _secrets(settings: Settings):  # type: ignore[no-untyped-def]
    return [settings.api_token, settings.api_hash or "", settings.ai_token or ""]


def cmd_serve(settings: Settings) -> int:
    import uvicorn

    from .ai_adapter import build_ai_adapter
    from .api import create_app
    from .gateway import TelethonGateway
    from .logging_setup import setup_logging
    from .service import BridgeService
    from .storage import Store

    try:
        lock = acquire_lock(settings)
    except AlreadyRunning:
        print("Мост уже запущен (или идёт вход). Остановите его: python -m leadfind_bridge stop", file=sys.stderr)
        return 1
    setup_logging(_secrets(settings))
    write_private_file(settings.pid_path, str(os.getpid()))
    store = Store(settings.db_path)

    def factory():  # type: ignore[no-untyped-def]
        assert settings.api_id and settings.api_hash
        return TelethonGateway(str(settings.session_path), settings.api_id, settings.api_hash, use_ipv6=settings.use_ipv6)

    service = BridgeService(settings, store, build_ai_adapter(settings.ai_url, settings.ai_token, settings.ai_timeout_s), factory)
    def cleanup() -> None:
        # Вызывается при завершении lifespan: uvicorn после остановки повторно
        # поднимает SIGTERM/SIGINT, и код после run() может не выполниться.
        store.close()
        try:
            settings.pid_path.unlink()
        except FileNotFoundError:
            pass

    server: Optional["uvicorn.Server"] = None

    def request_shutdown() -> None:
        if server is not None:
            server.should_exit = True

    app = create_app(service, settings.api_token, on_shutdown=cleanup, request_shutdown=request_shutdown)
    config = uvicorn.Config(
        app, host=settings.host, port=settings.port, log_level="warning", access_log=False, lifespan="on", server_header=False, date_header=False
    )
    server = uvicorn.Server(config)
    try:
        server.run()
    finally:
        lock.close()
    return 0


async def _login(settings: Settings) -> int:
    from telethon import TelegramClient

    assert settings.api_id and settings.api_hash
    client = TelegramClient(str(settings.session_path), settings.api_id, settings.api_hash, device_model="LEADFIND Telegram Bridge", use_ipv6=settings.use_ipv6)
    await client.connect()
    try:
        if await client.is_user_authorized():
            me = await client.get_me()
            print(f"Аккаунт уже подключён: {me.first_name or 'без имени'}. Для смены аккаунта сначала выполните logout.")
            return 0
        print("Вход в Telegram для LEADFIND. Код и пароль 2FA не сохраняются и не выводятся.")
        await client.start(
            phone=lambda: input("Номер телефона в международном формате: ").strip(),
            code_callback=lambda: getpass.getpass("Код из Telegram (ввод скрыт): ").strip(),
            password=lambda: getpass.getpass("Пароль двухэтапной проверки (ввод скрыт): "),
            max_attempts=3,
        )
        me = await client.get_me()
        print(f"Готово: подключён аккаунт {me.first_name or 'без имени'}. Теперь запустите мост: python -m leadfind_bridge serve")
        return 0
    finally:
        await client.disconnect()
        session_file = Path(str(settings.session_path) + ".session")
        if session_file.exists():
            os.chmod(session_file, 0o600)


def cmd_login(settings: Settings) -> int:
    if not settings.telegram_configured:
        print("Задайте TG_API_ID и TG_API_HASH в telegram-bridge/.env (значения с https://my.telegram.org → API development tools).", file=sys.stderr)
        return 2
    try:
        lock = acquire_lock(settings)
    except AlreadyRunning:
        print("Мост запущен. Сначала остановите его: python -m leadfind_bridge stop", file=sys.stderr)
        return 1
    try:
        return asyncio.run(_login(settings))
    except KeyboardInterrupt:
        print("\nВход прерван.")
        return 130
    except Exception as exc:  # noqa: BLE001
        print(f"Вход не выполнен: {type(exc).__name__}", file=sys.stderr)
        return 1
    finally:
        lock.close()


def _running_pid(settings: Settings) -> Optional[int]:
    try:
        pid = int(settings.pid_path.read_text().strip())
    except (FileNotFoundError, ValueError):
        return None
    return pid if _pid_alive(pid) else None


def _request_shutdown(settings: Settings) -> bool:
    """Мягкая остановка через внутренний API (работает на всех ОС)."""
    try:
        res = _api(settings, "POST", "/v1/bridge/shutdown")
    except Exception:  # noqa: BLE001 — мост не отвечает
        return False
    return res.status_code == 202


def cmd_stop(settings: Settings) -> int:
    pid = _running_pid(settings)
    if pid is None:
        print("Мост не запущен.")
        return 0
    if not _request_shutdown(settings):
        if sys.platform == "win32":
            print(f"Мост не ответил на запрос остановки. Завершите процесс вручную: taskkill /PID {pid}", file=sys.stderr)
            return 1
        os.kill(pid, signal.SIGTERM)
    for _ in range(150):
        time.sleep(0.1)
        if _running_pid(settings) is None:
            print("Мост остановлен.")
            return 0
    print("Мост не остановился за 15 с. Проверьте процесс", pid, file=sys.stderr)
    return 1


def _api(settings: Settings, method: str, path: str, body: Optional[dict] = None):  # type: ignore[no-untyped-def]
    import httpx

    with httpx.Client(timeout=30, trust_env=False) as client:
        return client.request(
            method,
            f"http://127.0.0.1:{settings.port}{path}",
            headers={"authorization": f"Bearer {settings.api_token}"},
            json=body,
        )


def cmd_status(settings: Settings) -> int:
    import httpx

    try:
        res = _api(settings, "GET", "/v1/status")
    except httpx.TransportError:
        print("Мост не запущен (нет ответа на 127.0.0.1:%d)." % settings.port)
        return 3
    data = res.json()
    conn = data.get("connection", {})
    print(f"Подключение: {conn.get('state')}" + (f" — {conn.get('reason')}" if conn.get("reason") else ""))
    print(f"AI настроен: {'да' if data.get('ai', {}).get('configured') else 'нет (LEADFIND_AI_DRAFT_URL не задан)'}")
    print(f"Привязано диалогов: {data.get('dialogs', {}).get('bound', 0)}, с AI: {data.get('dialogs', {}).get('aiEnabled', 0)}")
    return 0


def cmd_logout(settings: Settings, purge: bool) -> int:
    import httpx

    answer = input("Отключить Telegram-аккаунт и отозвать сессию LEADFIND? Введите LOG_OUT для подтверждения: ").strip()
    if answer != "LOG_OUT":
        print("Отменено.")
        return 1
    try:
        res = _api(settings, "POST", "/v1/account/logout", {"confirm": "LOG_OUT", "purge": purge})
        print(json.dumps(res.json(), ensure_ascii=False))
        return 0 if res.status_code == 200 else 1
    except httpx.TransportError:
        pass
    # Мост не запущен — отзываем сессию напрямую.
    if not settings.telegram_configured:
        print("TG_API_ID/TG_API_HASH не заданы — нечего отключать.")
        return 2
    lock = acquire_lock(settings)
    try:
        from telethon import TelegramClient

        async def run() -> bool:
            client = TelegramClient(str(settings.session_path), settings.api_id, settings.api_hash, use_ipv6=settings.use_ipv6)  # type: ignore[arg-type]
            await client.connect()
            if not await client.is_user_authorized():
                await client.disconnect()
                return False
            return bool(await client.log_out())

        revoked = asyncio.run(run())
        session_file = Path(str(settings.session_path) + ".session")
        if session_file.exists():
            session_file.unlink()
        if purge:
            from .storage import Store

            store = Store(settings.db_path)
            store.clear_account()
            store.purge_all_conversations()
            store.close()
        print("Сессия отозвана." if revoked else "Активной сессии не было; локальный файл сессии удалён.")
        return 0
    finally:
        lock.close()


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(prog="leadfind_bridge", description="LEADFIND Telegram bridge (режим «только черновики»)")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="запустить мост")
    sub.add_parser("login", help="интерактивный вход в Telegram")
    sub.add_parser("stop", help="остановить запущенный мост")
    sub.add_parser("status", help="состояние моста")
    lo = sub.add_parser("logout", help="отключить аккаунт и отозвать сессию")
    lo.add_argument("--purge", action="store_true", help="удалить также привязки, историю и черновики моста")
    sub.add_parser("token-path", help="путь к файлу токена внутреннего API")
    args = parser.parse_args(argv)
    os.umask(0o077)  # файлы сессии, базы и журналов WAL — только для владельца
    try:
        settings = load_settings()
    except ConfigError as exc:
        print(f"Ошибка настроек: {exc}", file=sys.stderr)
        return 2
    if args.cmd == "serve":
        return cmd_serve(settings)
    if args.cmd == "login":
        return cmd_login(settings)
    if args.cmd == "stop":
        return cmd_stop(settings)
    if args.cmd == "status":
        return cmd_status(settings)
    if args.cmd == "logout":
        return cmd_logout(settings, args.purge)
    if args.cmd == "token-path":
        print(settings.token_path)
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
