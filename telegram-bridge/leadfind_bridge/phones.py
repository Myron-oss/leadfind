"""Нормализация телефонов лидов для проверки Telegram (phonenumbers).

Это ОТДЕЛЬНАЯ нормализация только для Telegram-проверки. Нормализация парсера
(app/src/lib/classify.ts → normPhone), по которой парсер распознаёт и
дедуплицирует бизнесы, здесь не используется и не меняется.

Правила:
- исходная строка телефона хранится без изменений, E.164 — отдельно;
- номер с «+» или «00» разбирается без угадывания страны;
- номер без международного кода разбирается только со страной из достоверных
  данных бизнеса (страна в адресе карточки); без неё — нужно уточнение;
- «+380» (или любая другая страна) автоматически не подставляется;
- добавочный номер выделяется отдельно и в Telegram не передаётся.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

import phonenumbers

# ISO 3166-1 alpha-2, как в данных бизнеса.
_REGION = re.compile(r"^[A-Z]{2}$")
# Явные пометки добавочного номера, которые phonenumbers может не распознать.
_EXT = re.compile(r"(?:,|;|\s)\s*(?:доб|вн|внутр|дод|ext|extension|x)\.?\s*[:#]?\s*(\d{1,7})\s*$", re.IGNORECASE)


@dataclass(frozen=True)
class NormalizedPhone:
    status: str  # ok | missing | ambiguous | invalid
    e164: Optional[str] = None
    extension: Optional[str] = None
    reason: Optional[str] = None
    region_used: Optional[str] = None

    @property
    def ok(self) -> bool:
        return self.status == "ok"

    @property
    def digits(self) -> Optional[str]:
        """Номер для contacts.resolvePhone: цифры E.164 без «+»."""
        return self.e164[1:] if self.e164 else None


def clean_region(region: Optional[str]) -> Optional[str]:
    if not region:
        return None
    r = region.strip().upper()
    return r if _REGION.match(r) and r in phonenumbers.SUPPORTED_REGIONS else None


def normalize_phone(raw: Optional[str], region: Optional[str]) -> NormalizedPhone:
    """Разбирает телефон лида. region — страна бизнеса из достоверных данных или None."""
    text = (raw or "").strip()
    if not re.search(r"\d", text):
        return NormalizedPhone("missing", reason="no_phone")
    if len(text) > 64:
        return NormalizedPhone("invalid", reason="too_long")

    extension: Optional[str] = None
    m = _EXT.search(text)
    if m:
        extension = m.group(1)
        text = text[: m.start()].strip()

    compact = re.sub(r"[\s().\-‐-―]", "", text)
    international = compact.startswith("+") or compact.startswith("00")
    if compact.startswith("00"):
        text = "+" + compact[2:]

    reg = clean_region(region)
    if not international and reg is None:
        # Без кода страны и без достоверной страны бизнеса — не угадываем.
        return NormalizedPhone("ambiguous", extension=extension, reason="country_unknown")

    try:
        num = phonenumbers.parse(text, None if international else reg)
    except phonenumbers.NumberParseException:
        return NormalizedPhone("invalid", extension=extension, reason="unparseable", region_used=None if international else reg)

    if num.extension and not extension:
        extension = num.extension
    if not phonenumbers.is_valid_number(num):
        reason = "not_valid_for_country" if not international else "not_valid"
        return NormalizedPhone("invalid", extension=extension, reason=reason, region_used=None if international else reg)

    num.extension = None
    e164 = phonenumbers.format_number(num, phonenumbers.PhoneNumberFormat.E164)
    return NormalizedPhone("ok", e164=e164, extension=extension, region_used=None if international else reg)
