# HANDOFF — LEADFIND (перенос macOS → Windows)

> **Обновление 2026-12-06 (Windows):** перенос выполнен. Проект работает в `C:\Users\DESKTOP\Desktop\парсер апка`.
> Блокеры моста из раздела 4 закрыты (lock через msvcrt, PID через OpenProcess, `stop` через `POST /v1/bridge/shutdown`,
> `telegram-bridge\bin\bridge.ps1`). Тесты: vitest 648/648, pytest 132/132, typecheck/lint/build чистые.
> Telegram подключён с сайта, сбор заявок идёт (IPv4, `TG_USE_IPV6=false`).
> Запуск одной командой: `start-leadfind.cmd` в корне (ярлык LEADFIND на рабочем столе) — мост и приложение в отдельных окнах.
> Git: `C:\Program Files\Git\cmd\git.exe` (может не быть в PATH), remote по HTTPS.
> Нюанс: файлы, скопированные с Mac, иногда нельзя перезаписать (EPERM), но можно удалить и создать заново.
> Изменения моста на Mac-логике не перепроверены.

Состояние на 2026-12-06. Читать первым в новой сессии. Подробности — в `app/README.md` и `telegram-bridge/README.md` (они актуальны); `docs/TELEGRAM_LEADS_PLAN.md` устарел.

---

## 1. Суть проекта и стек

**LEADFIND** — локальное приложение для поиска клиентов на разработку (сайты, боты, мини-аппы):

1. **Парсер локальных бизнесов** — ищет в Google Maps через видимый Chrome бизнесы **без сайта**, проверяет соцсети, складывает лиды в карточки.
2. **Telegram-заявки** — мониторит публичные TG-каналы/супергруппы, отбирает сообщения-заказы на разработку правилами (без AI), сам ищет и отбирает источники.
3. **Клиенты + Telegram-мост** — CRM-список и переписка из привязанного TG-диалога; ответ кладётся **черновиком** в поле ввода Telegram, отправляет человек.
4. **AI-менеджер** — только оболочка/анкета, AI **не подключён**.

Всё работает на `127.0.0.1`. Репозиторий: https://github.com/Myron-oss/leadfind (публичный, ветка `main`).

### Процессы

| Процесс | Где | Стек | Порт |
|---|---|---|---|
| web (Next.js) | `app/` | Next.js 16.4 App Router, React 19.3, TypeScript, Tailwind 4, motion, three.js | 3000 |
| worker | `app/worker/index.ts` через `app/scripts/worker-supervisor.mjs` | Node ≥ 22.13, `node:sqlite` (WAL), playwright-core → системный Chrome | — |
| telegram-bridge | `telegram-bridge/` | Python 3.9+, Telethon 1.46, FastAPI + uvicorn, SQLite | 3101 |

`npm run dev` (из `app/`) поднимает web + worker через `concurrently`. Мост запускается отдельно и независимо. Web ↔ мост: серверный адаптер `app/src/lib/telegram-bridge.ts`, Bearer-токен из `~/.leadfind/telegram-bridge/api-token`; браузеру токен не отдаётся. Worker синхронизируется с мостом каждые 5 с (TG-заявки).

### Директории

```
app/                  — приложение (единственное, что запускается)
  src/app/            — страницы: / parser clients ai-manager settings analytics; api/*
  src/app/api/tg-leads/  — API Telegram-заявок (новое, не закоммичено)
  src/components/     — страницы-компоненты; tg-leads-page / tg-lead-card / tg-settings-panel — новые
  src/lib/            — парсер, проверки, SQLite (db.ts — схема+миграции), runner, browser/
  src/lib/tg-leads/   — classify (отбор заказов), discovery (поиск источников), quality (автоотбор),
                        repo, settings, sources, worker (синк с мостом), retire-percentages
  src/proxy.ts        — loopback/Origin guard для API
  worker/             — фоновый worker (env.ts грузит .env.local первым)
  scripts/            — worker-supervisor.mjs, db-backup/restore, benchmark-tg-db.ts
  tests/              — vitest, 26 файлов / 647 тестов, SQLite в памяти
  data/               — leadfind.db (+ backups/) — НЕ в git
telegram-bridge/
  leadfind_bridge/    — __main__ (CLI), gateway (Telethon), core, service, api (FastAPI),
                        storage (SQLite, миграции v1..v5), monitor.py (сбор из каналов — новое),
                        phone_lookup / phone_store / phones, first_draft, ai_adapter, login
  bin/bridge          — sh-обёртка (install/login/start/stop/status/logout/test)
  tests/              — pytest, 123 теста
parser-source/        — неизменяемый снимок исходного парсера (эталон, не трогать)
design/               — утверждённые макеты (approved/*.png), DESIGN_SPEC.md, ANIMATIONS.md
docs/                 — ARCHITECTURE_AND_API, PARSER_GUIDE, ACCEPTANCE и т.п.
PROMPT.md             — исходное ТЗ на app/
_handoff/             — zip исходного пакета (в .gitignore)
```

### Состояние вне репозитория (на Mac, переносить вручную)

| Что | Путь на Mac | Нужно? |
|---|---|---|
| БД приложения (лиды, клиенты, TG-заявки, источники, исключения) | `app/data/leadfind.db` (~6 МБ, WAL) | да, через `npm run db:backup` |
| Локальные настройки app | `app/.env.local` | переписать пути |
| Ключи Telegram `TG_API_ID/TG_API_HASH` | `telegram-bridge/.env` | да |
| Сессия TG, база моста, токен API | `~/.leadfind/telegram-bridge/` (`session/telegram.session`, `bridge.db`, `api-token`) | сессию лучше заново (вход с сайта); `bridge.db` — по желанию |
| Профиль Chrome приложения (cookies IG/FB) | `~/.leadfind-app/browser-profile` | нет, проще заново |

---

## 2. Текущий статус

### Работает (закоммичено, `54a3952`)
- Новый UI по макетам: док слева, Главная, Парсер, Клиенты, AI-оболочка, Настройки, Аналитика.
- Парсер бизнесов без сайта: Google Maps в видимом Chrome, проверка сайта/соцсетей, QR/PDF-меню, CAPTCHA → «Нужно действие в Chrome» → «Продолжить». Поиск сайтов по умолчанию — Google в Chrome (DuckDuckGo только через `LEADFIND_WEB_SEARCH=duckduckgo`, у владельца стоит именно так). Лимит поиска расширен до 80 за запуск.
- Telegram-мост на реальном аккаунте: вход с сайта (Настройки → Интеграции, номер → код → 2FA), привязка диалога к клиенту, история, проверка телефонов лидов (`contacts.resolvePhone`).

### Сделано, но НЕ закоммичено и НЕ запушено (сделано в Codex 2026-12-04)
Всё из `git status`: `src/lib/tg-leads/`, `api/tg-leads/`, `tg-*` компоненты, `monitor.py`, миграции схем, тесты, удаление клиента.
- **Парсер → вкладки** «Локальные бизнесы» / «Telegram-заявки» (`/parser?tab=local|telegram`).
- Сбор из включённых источников идёт постоянно (переключателя нет), worker ↔ мост каждые 5 с.
- Классификатор без AI: `order / maybe / ad / vacancy / offtopic` (ru/uk/en). В базу попадают только явные `order` на **разработку** (сайты/лендинги, TG-боты, мини-аппы, скрипты, автоматизация, интеграции). Дизайн карточек/логотипов, предложения исполнителей («делаю лендинги»), реклама курсов, вакансии — отбрасываются.
- Карточка: «Лид» / «Спам», «Минус-чат», «Минус-пользователь», «Минус-слово».
- **Автоотбор источников**: поиск через Chrome (или Brave API при `LEADFIND_TG_SEARCH_API=brave` + ключ), испытательный срок 24 онлайн-часа, пороги в параметрах (аудитория ≥ 500, ≥ 3 уникальных заказа, свежесть ≤ 72 ч и т.д.). Слабые → `state=excluded` с причиной, повторно не добавляются. **Процентные пороги удалены** по требованию.
- Клиенты: кнопка «Удалить»; в базе остаётся минимальная запись, чтобы бизнес снова не попал в отбор.
- Оптимизация БД TG (индексы, без повторных записей, транзакции пакетами), бенчмарк `scripts/benchmark-tg-db.ts`.
- Мост: схема до v5, `monitor.py` (режимы `member` и `public_not_member` ≤ 10 опрашиваемых), курсоры, статистика для автоотбора.

### Проверено 2026-12-06 на Mac
- `npx vitest run` — 647/647 ✅
- `bin/bridge test` — 123/123 ✅
- `tsc --noEmit` — без ошибок ✅
- По словам Codex: lint чистый, сбор на реальном аккаунте онлайн. `npm run build` и визуальная проверка вкладок TG в браузере после последних правок мной не перепроверялись.

### Не сделано / открыто
- **Уведомления о новых заявках** («присылать мне») — не реализованы, канал (Telegram или приложение) не выбран.
- AI-генерация черновиков — ждёт `LEADFIND_AI_DRAFT_URL` (отдельный проект «AI sales manager»).
- Мост для других пользователей: нужны встроенные `api_id/hash` и автозапуск моста вместе с приложением (вход с сайта уже есть).
- Чтение публичных каналов без вступления, FloodWait и догрузка после переподключения на живом аккаунте проверены не полностью.
- Сеть: у владельца провайдер то блокировал IPv4 Telegram (тогда `TG_USE_IPV6=1`), то IPv6 был недоступен — сейчас `TG_USE_IPV6=false`. На новом ПК проверить заново.

---

## 3. Принятые решения и правила

**Жёсткие границы**
- **Мост никогда не отправляет сообщения.** Нет `send_message/forward/Draft.send`, отметок «прочитано», рассылок. Сырые MTProto-вызовы — только через allowlist в `TelethonGateway._call` (getPeerDialogs, saveDraft, resolvePhone, resolveUsername, getHistory, getFullChannel). Тест `test_api_and_safety.py` это проверяет AST-ом — не ломать.
- Мост не вступает в чаты и ничего в них не пишет; `contacts.importContacts` не используется.
- **Telegram-заявки не идут в AI-менеджер** — он работает только с локальными бизнесами (`businesses`); заявки живут в `tg_leads`.
- Данные Telegram нельзя использовать для обучения AI (ToS Telegram API, п. 1.5).
- Нет фейковых данных: пустые/неподключённые состояния показываются честно; «Демо»-данные из макетов в UI не переносить. Автоматического решения CAPTCHA нет.
- `parser-source/` — эталон, не редактировать.

**Архитектура**
- Всё локально, сервер только на `127.0.0.1`; API принимает loopback-хост, изменяющие запросы — только same-origin (`src/proxy.ts`). Сетевые запросы парсера — через `safe-fetch` (SSRF-защита). Клиентский код не импортирует `node:sqlite`, fs, Playwright, секреты.
- Классификация заказов — эвристики, без AI и без новых зависимостей.
- Один worker, одна база, один профиль Chrome: две копии на одной базе не запускать (есть worker-lease).
- Миграции схем только вперёд, с сохранением лидов/заметок/запретов (`app/src/lib/db.ts`, `telegram-bridge/leadfind_bridge/storage.py → MIGRATIONS`).
- Ручные решения пользователя (включить/пауза/исключить источник) приоритетнее автоотбора.

**Код**
- `app/AGENTS.md`: Next.js 16 отличается от обучающих данных — перед правками читать `app/node_modules/next/dist/docs/`.
- Перед завершением: `npm run typecheck`, `npm run lint`, `npm test` (+ `npm run build` для крупных изменений) и `bin/bridge test`.
- Тесты — только на SQLite в памяти и фейковых ответах моста; реальные аккаунты в тестах не трогать.
- Секреты (`.env`, `.env.local`, `*.session`, `app/data/`) — никогда в git.
- UI-тексты по-русски, просто и честно; кнопки «глагол + объект».

**Работа с ассистентом (пожелания владельца)**
- Дизайн-скиллы (emil-design-eng, animate и т.д.) грузить **только** когда пользователь явно просит («используй все скилы для дизайна») — экономия токенов.
- Если пользователь говорит «ничего не меняй» / «сейчас ничего не делай, скажи как понял» — только читать и отвечать.
- Тексты ответов — по-русски, коротко.

---

## 4. Нюансы под Windows

### Блокеры (мост на Windows сейчас НЕ запустится)
1. **`telegram-bridge/leadfind_bridge/__main__.py` импортирует `fcntl`** (строка 14, блокировка в `acquire_lock`) — на Windows модуля нет → `ModuleNotFoundError` при любой команде. Нужно: `msvcrt.locking` на Windows / `fcntl.flock` на POSIX.
2. **`_running_pid` использует `os.kill(pid, 0)`** (строка ~146). На Windows `os.kill` с сигналом 0 вызывает `TerminateProcess` — **`stop`/`status` убьют мост**, а для несуществующего PID летит `OSError`, а не `ProcessLookupError`. Нужна проверка через `OpenProcess`/`tasklist` или `psutil`-подобная логика без новых зависимостей (ctypes).
3. **`cmd_stop` шлёт `SIGTERM`** — на Windows это жёсткое завершение без graceful shutdown (сессия Telethon/SQLite не закрываются). Лучше: остановка через внутренний HTTP-эндпоинт моста или `CTRL_BREAK_EVENT`.
4. **`telegram-bridge/bin/bridge` — POSIX sh** и использует `.venv/bin/python`. На Windows venv кладёт интерпретатор в `.venv\Scripts\python.exe`. Нужен `bin/bridge.ps1` (или `.cmd`) с теми же командами. Пока — вручную:
   ```powershell
   cd telegram-bridge
   py -3 -m venv .venv
   .venv\Scripts\python -m pip install -r requirements-dev.txt
   copy .env.example .env   # вписать TG_API_ID / TG_API_HASH
   .venv\Scripts\python -m leadfind_bridge serve
   .venv\Scripts\python -m pytest -q
   ```

### Мелочи
- `os.chmod(..., 0o600)` / `os.umask` на Windows почти ничего не делают — не падают, но файлы сессии не защищены правами. Папка `%USERPROFILE%\.leadfind\telegram-bridge` — хранить как пароль.
- `app/.env.local` содержит **абсолютные пути Mac** — переписать, например:
  ```dotenv
  LEADFIND_DB=C:\dev\leadfind\app\data\leadfind.db
  LEADFIND_BROWSER_PROFILE=C:\Users\<user>\.leadfind-app\browser-profile
  LEADFIND_WEB_SEARCH=duckduckgo
  ```
  Без `~`, без пустых значений.
- Chrome: в `app/src/lib/sources.ts` есть `C:\Program Files\...` и `(x86)`, но **нет пользовательской установки** `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`. Если Chrome там — задать `LEADFIND_BROWSER_PATH` или добавить путь в `CANDIDATES`.
- `app/scripts/worker-supervisor.mjs` и `worker/index.ts` полагаются на `SIGTERM/SIGINT`. На Windows `child.kill("SIGTERM")` — жёсткое завершение; Ctrl+C в консоли работает. Worker-lease (`process.kill(pid, 0)` в Node) на Windows корректен.
- `.claude/launch.json` вызывает `npm` — на Windows может понадобиться `npm.cmd`.
- **Путь проекта**: на Mac папка `парсер апка` (кириллица + пробел). На Windows лучше ASCII без пробелов, например `C:\dev\leadfind` (venv/pip и некоторые инструменты капризны к таким путям).
- **Окончания строк**: `.gitattributes` нет. Git for Windows по умолчанию конвертирует в CRLF → `bin/bridge` сломается в Git Bash. Добавить `.gitattributes` (`* text=auto eol=lf`) или `git config core.autocrlf input` до клона.
- Тесты на Windows ещё ни разу не запускались — возможны падения из-за путей `/` и прав файлов.
- npm-скрипты (`concurrently "..."`, `node --import tsx`) кроссплатформенны. Нужен Node ≥ 22.13 (`node:sqlite`), Python 3.9+ (`py -3`).

---

## 5. Следующие шаги

**На Mac, до переезда (иначе работа по TG-заявкам потеряется — её нет на GitHub):**
1. Закоммитить и запушить всё из `git status` (секретов там нет; `app/AGENTS.md` генерируется `next dev`).
2. Остановить мост и приложение, сделать `npm run db:backup` в `app/` и забрать проверенную копию БД.
3. Забрать `telegram-bridge/.env` (только `TG_API_ID/TG_API_HASH`, `TG_USE_IPV6`) и значения из `app/.env.local`. Передавать не через git.

**На Windows, первая сессия — по порядку:**
1. Клон в `C:\dev\leadfind`, `.gitattributes`/autocrlf, `cd app && npm ci`, `npm test`, `npm run typecheck` — убедиться, что app зелёный на Windows; починить падения тестов, если есть.
2. **Портировать мост на Windows** (раздел 4, блокеры 1–4): кроссплатформенный lock, проверка PID без `os.kill(pid, 0)`, мягкая остановка, `bin/bridge.ps1`. Добавить тесты, прогнать `pytest` на Windows и на Mac-логике (не ломать POSIX).
3. Восстановить БД: `npm run db:restore -- "<backup.db>" --to "data/leadfind.db"` (restore не перезаписывает существующий файл), прописать `.env.local`.
4. Запустить мост, войти в Telegram с сайта (Настройки → Интеграции), проверить IPv4/IPv6 (`TG_USE_IPV6`). Убедиться, что сбор TG-заявок идёт и источники на месте.
5. `npm run build` + визуальная проверка вкладки Парсер → Telegram-заявки (лента, источники, параметры; был баг «вкладка Источники при скролле уезжает вниз и пропадает» — проверить, что исправлен).

**Дальше по продукту (решает владелец):**
- уведомления о новых заказах (куда слать);
- автозапуск моста вместе с приложением + встроенные ключи для других пользователей;
- подключение AI-черновиков (`LEADFIND_AI_DRAFT_URL`);
- обновить или удалить устаревший `docs/TELEGRAM_LEADS_PLAN.md`.

### История чатов (на Mac, для справки)
- Claude Code: `~/.claude/projects/-Users-miron-Desktop-*/` — сессии 3–5 дек: мост, вход с сайта, GitHub, обзор TG-заявок.
- Codex: `~/.codex/sessions/2026/12/04/rollout-...01a2406b...jsonl` — «Спланировать Telegram-заявки»: вся реализация TG-заявок, автоотбор, удаление клиентов, аудит БД. Codex «Создать тёмный дашборд AI sales manager» — обсуждение фронта (итог — `design/`).
