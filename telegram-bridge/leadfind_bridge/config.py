"""Настройки моста из окружения и telegram-bridge/.env.

Секреты (api_hash, токен API, токен AI) берутся только из окружения или файлов
состояния с правами 0600 и никогда не логируются.
"""

from __future__ import annotations

import ipaddress
import os
import secrets
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_STATE_DIR = Path.home() / ".leadfind" / "telegram-bridge"
DEFAULT_PORT = 3101


class ConfigError(ValueError):
    """Ошибка конфигурации — сообщение без секретов."""


def load_env_file() -> None:
    """Читает telegram-bridge/.env, не перекрывая уже заданное окружение."""
    env_path = PACKAGE_ROOT / ".env"
    if env_path.is_file():
        from dotenv import load_dotenv

        load_dotenv(env_path, override=False)


def _int_env(name: str, default: int, lo: int, hi: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} должно быть целым числом") from exc
    if not lo <= value <= hi:
        raise ConfigError(f"{name} должно быть в диапазоне {lo}…{hi}")
    return value


def is_loopback_host(host: str) -> bool:
    host = host.strip("[]").lower()
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_ai_url(url: str) -> str:
    """AI-адрес: https для внешних хостов, http — только loopback."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ConfigError("LEADFIND_AI_DRAFT_URL должен быть абсолютным http(s) URL")
    if parsed.username or parsed.password:
        raise ConfigError("LEADFIND_AI_DRAFT_URL не должен содержать логин и пароль")
    if parsed.scheme == "http" and not is_loopback_host(parsed.hostname):
        raise ConfigError("Для внешнего AI-сервиса нужен https; http допустим только для 127.0.0.1/localhost")
    return url


@dataclass(frozen=True)
class Settings:
    state_dir: Path
    host: str = "127.0.0.1"
    port: int = DEFAULT_PORT
    api_id: Optional[int] = None
    api_hash: Optional[str] = field(default=None, repr=False)
    api_token: str = field(default="", repr=False)
    ai_url: Optional[str] = None
    ai_token: Optional[str] = field(default=None, repr=False)
    ai_settings_ref: Optional[str] = None
    ai_timeout_s: int = 60
    debounce_ms: int = 2500
    debounce_max_ms: int = 15000
    context_messages: int = 30
    history_limit: int = 200
    bootstrap_messages: int = 50
    retention_days: int = 30
    events_max_rows: int = 50000
    max_concurrent_ai: int = 2
    flood_wait_max_s: int = 300
    use_ipv6: bool = False
    # Проверка телефонов лидов (contacts.resolvePhone)
    ai_offer_version: Optional[str] = None
    phone_check_ttl_h: int = 168  # срок годности результата «найден»
    phone_unresolved_ttl_h: int = 24  # срок годности «не удалось найти» / «Telegram отклонил номер»
    phone_check_interval_s: int = 3  # минимальный интервал между вызовами для одной сессии (не меньше 3 с)
    phone_recheck_min_s: int = 3600  # ручная повторная проверка не раньше, чем через столько после прошлой

    @property
    def offer_version(self) -> str:
        """Версия предложения владельца для идемпотентности первого черновика."""
        return self.ai_offer_version or self.ai_settings_ref or "default"

    @property
    def session_path(self) -> Path:
        # Telethon добавляет расширение .session сам.
        return self.state_dir / "session" / "telegram"

    @property
    def db_path(self) -> Path:
        return self.state_dir / "bridge.db"

    @property
    def token_path(self) -> Path:
        return self.state_dir / "api-token"

    @property
    def lock_path(self) -> Path:
        return self.state_dir / "bridge.lock"

    @property
    def pid_path(self) -> Path:
        return self.state_dir / "bridge.pid"

    @property
    def telegram_configured(self) -> bool:
        return bool(self.api_id and self.api_hash)

    @property
    def ai_configured(self) -> bool:
        return bool(self.ai_url)


def ensure_private_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, stat.S_IRWXU)


def write_private_file(path: Path, content: str) -> None:
    ensure_private_dir(path.parent)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(content)
    os.chmod(path, 0o600)


def ensure_api_token(token_path: Path) -> str:
    """Токен внутреннего API: из окружения или из файла 0600 (создаётся один раз)."""
    env_token = os.environ.get("LEADFIND_BRIDGE_TOKEN", "").strip()
    if env_token:
        if len(env_token) < 32:
            raise ConfigError("LEADFIND_BRIDGE_TOKEN слишком короткий (нужно ≥ 32 символов)")
        return env_token
    if token_path.is_file():
        token = token_path.read_text(encoding="utf-8").strip()
        if len(token) >= 32:
            os.chmod(token_path, 0o600)
            return token
    token = secrets.token_urlsafe(48)
    write_private_file(token_path, token + "\n")
    return token


def load_settings(*, create_token: bool = True) -> Settings:
    load_env_file()
    state_raw = os.environ.get("LEADFIND_BRIDGE_STATE_DIR", "").strip()
    state_dir = Path(state_raw).expanduser() if state_raw else DEFAULT_STATE_DIR
    if not state_dir.is_absolute():
        raise ConfigError("LEADFIND_BRIDGE_STATE_DIR должен быть абсолютным путём")
    ensure_private_dir(state_dir)
    ensure_private_dir(state_dir / "session")

    host = os.environ.get("LEADFIND_BRIDGE_HOST", "127.0.0.1").strip() or "127.0.0.1"
    if host not in ("127.0.0.1", "::1"):
        raise ConfigError("Мост слушает только 127.0.0.1 (или ::1)")

    api_id_raw = os.environ.get("TG_API_ID", "").strip()
    api_id: Optional[int] = None
    if api_id_raw:
        if not api_id_raw.isdigit():
            raise ConfigError("TG_API_ID должен быть числом из my.telegram.org")
        api_id = int(api_id_raw)
    api_hash = os.environ.get("TG_API_HASH", "").strip() or None
    if api_hash is not None and (len(api_hash) != 32 or any(c not in "0123456789abcdef" for c in api_hash.lower())):
        raise ConfigError("TG_API_HASH должен быть 32-символьной hex-строкой из my.telegram.org")

    ai_url = os.environ.get("LEADFIND_AI_DRAFT_URL", "").strip() or None
    if ai_url:
        validate_ai_url(ai_url)

    token = ensure_api_token(state_dir / "api-token") if create_token else ""

    return Settings(
        state_dir=state_dir,
        host=host,
        port=_int_env("LEADFIND_BRIDGE_PORT", DEFAULT_PORT, 1024, 65535),
        api_id=api_id,
        api_hash=api_hash,
        api_token=token,
        ai_url=ai_url,
        ai_token=os.environ.get("LEADFIND_AI_DRAFT_TOKEN", "").strip() or None,
        ai_settings_ref=os.environ.get("LEADFIND_AI_SETTINGS_REF", "").strip() or None,
        ai_timeout_s=_int_env("LEADFIND_AI_TIMEOUT_S", 60, 5, 300),
        debounce_ms=_int_env("LEADFIND_BRIDGE_DEBOUNCE_MS", 2500, 200, 60000),
        debounce_max_ms=_int_env("LEADFIND_BRIDGE_DEBOUNCE_MAX_MS", 15000, 1000, 120000),
        context_messages=_int_env("LEADFIND_BRIDGE_CONTEXT_MESSAGES", 30, 1, 200),
        history_limit=_int_env("LEADFIND_BRIDGE_HISTORY_LIMIT", 200, 20, 2000),
        bootstrap_messages=_int_env("LEADFIND_BRIDGE_BOOTSTRAP_MESSAGES", 50, 0, 200),
        retention_days=_int_env("LEADFIND_BRIDGE_RETENTION_DAYS", 30, 1, 365),
        use_ipv6=os.environ.get("TG_USE_IPV6", "").strip().lower() in ("1", "true", "yes"),
        ai_offer_version=(os.environ.get("LEADFIND_AI_OFFER_VERSION", "").strip()[:80] or None),
        phone_check_ttl_h=_int_env("LEADFIND_PHONE_CHECK_TTL_HOURS", 168, 1, 2160),
        phone_unresolved_ttl_h=_int_env("LEADFIND_PHONE_UNRESOLVED_TTL_HOURS", 24, 1, 720),
        phone_check_interval_s=_int_env("LEADFIND_PHONE_CHECK_INTERVAL_S", 3, 3, 600),
        phone_recheck_min_s=_int_env("LEADFIND_PHONE_RECHECK_MIN_S", 3600, 60, 86400),
    )
