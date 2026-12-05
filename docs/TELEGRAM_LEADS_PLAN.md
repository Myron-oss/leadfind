# Telegram-заявки — план реализации (черновик, код ещё не написан)

Статус на 2026-12-04: изучены репозиторий, `app/` и `telegram-bridge/`; проверена документация Telegram. Изменений в коде нет. Тесты моста до изменений: 93 passed.

## Что выяснено

- Мост (`telegram-bridge/`, Python 3.9, Telethon) — единственная сессия Telegram. Личные чаты: `gateway.py` (события только `is_private`), `core.py`, `service.py` (reconnect/backoff/FloodWait/отзыв сессии), `api.py` (Bearer, только 127.0.0.1, без Origin), `storage.py` (SQLite, миграции `MIGRATIONS`, сейчас v2).
- «Сырые» запросы проходят allowlist `TelethonGateway._call`; тест `test_api_and_safety.py` запрещает отправку (AST + allowlist).
- Веб-поиск парсера — Google/DuckDuckGo в видимом окне Chrome (`src/lib/browser/local.ts`, `WebSearchAdapter`), CAPTCHA → `ActionRequiredError`, без обхода.
- Worker (`app/worker/index.ts`) — фоновый процесс с lease; `npm run dev` поднимает web + worker.
- Уведомлений в приложении нет → переключатели уведомлений и тихих часов не добавлять.
- AI-генерации нет (AI-менеджер — оболочка) → кнопки «подготовить ответ» не делать.

## Документация Telegram (core.telegram.org, проверено)

- API Terms 1.5: запрещено использовать данные Telegram для обучения/дообучения AI. 1.4: никаких действий без ведома пользователя.
- Реальные обновления каналов/супергрупп гарантированы только участнику. Пассивный опрос неучастника — через getChannelDifference, не более 10 каналов одновременно.
- `messages.getHistory`: `CHANNEL_PRIVATE` («вы не вступили»). Чтение публичного канала без вступления нужно проверить на живом аккаунте.
- `contacts.resolveUsername`: ошибки USERNAME_INVALID / USERNAME_NOT_OCCUPIED, лимиты проявляются как FLOOD_WAIT_X. Нужен строгий троттлинг и кеш.
- `contacts.search` — глобальный поиск: не использовать для фонового обхода.

## Архитектура

1. **Мост — сборщик** (новый `monitor.py`, миграция v3: `mon_config`, `mon_sources`, `mon_messages`):
   - отдельный обработчик `NewMessage`/`MessageEdited` для `not is_private`, только для включённых источников; личные диалоги не затрагиваются;
   - источник проверяется через `ResolveUsernameRequest` (добавить в allowlist; троттлинг ≥10 с и суточный лимит): `member` → события в реальном времени + догон `get_messages(min_id)` после переподключения; `public_not_member` → опрос getHistory не более 10 источников, интервал ≥5 мин, ≥3 с между вызовами; `CHANNEL_PRIVATE`, `invalid` или `not_occupied` → «Источник недоступен» с причиной. Не вступать в чаты, ничего не отправлять;
   - сообщения старше окна актуальности не сохраняются; ключ — `(chat_id, message_id)`, правка обновляет запись; курсор `seq`;
   - API: `PUT /v1/monitor/config`, `GET /v1/monitor/status`, `GET /v1/monitor/messages?after=`, `POST /v1/monitor/sources/{username}/check`;
   - автор: username только у отправителя-пользователя; у поста канала — «Контакт автора не указан».
2. **Worker приложения — обработчик:** отдельный `setInterval` (не блокируется запусками парсера). Синхронизирует конфигурацию, забирает сообщения по курсору, классифицирует обычным кодом и сохраняет в `tg_leads`. Плюс поиск источников по расписанию, когда парсер простаивает, и очистка по сроку хранения.
3. **Таблицы app:** `tg_sources` (UNIQUE username; state: candidate/enabled/paused/excluded; review: needs_review/orders/ads; где найден: запрос, URL, движок), `tg_leads` (UNIQUE chat_id+message_id; status: new/saved/in_work/hidden; «устарела» вычисляется по published_at + окно для `new`), `tg_lead_marks` (отметки против повторного добавления после удаления), `tg_discovery_runs`, `tg_search_log` (суточный лимит). Настройки — `app_meta['tg_settings']` с zod-валидацией.
4. **Классификатор** `src/lib/tg-leads/classify.ts`: order / maybe / ad / vacancy / offtopic, тип проекта, бюджет, сроки и регион только при явном упоминании; ru/uk/en; ключевые слова и исключения из настроек.
5. **Поиск источников:** запросы из услуг × языков × регионов; существующий `WebSearchAdapter` (Chrome) или отдельный адаптер внешнего API только через env (`LEADFIND_TG_SEARCH_API` + ключ). Канонизация t.me / telegram.me / t.me/s / @name (инвайт-ссылки пропускать), дедуп, исключённые не возвращаются, оценка по title/snippet и og-тегам `https://t.me/<name>` через `safeFetch`. Целевой размер базы — предел.
6. **UI:** вкладки `?tab=local|telegram` в `parser-page.tsx`; карточка по образцу `business-card.tsx`, модалка на `ui/dialog.tsx`, фильтры `Segmented`, боковая панель настроек по образцу `search-panel.tsx`, диалог источников с действиями «Включить», «Приостановить», «Исключить». Текст — только текстовым узлом (без HTML).
7. **Тесты:** pytest (монитор на FakeGateway: дубли, правки, догон, FloodWait, недоступность, нет отправки и вступления в allowlist); vitest (классификатор, канонизация, дедуп и правки, истечение срока и сохранность «В работе», лимит запросов, валидация настроек).
