# Карта исходника и контракты

## Путь данных

Новый UI → существующие /api/* → queries/settings → SQLite WAL → отдельный worker → runner → local browser adapters → Google Maps / поиск Google в Chrome / публичные соцсети / safe-fetch → checks/classify → сохранение результата → polling UI.

Никаких фоновых job в React useEffect, потери очереди при закрытии вкладки или подмены реального обхода API-макетом. Node runtime необходим для node:sqlite и установленного Chrome; это не edge/serverless worker.

## Файлы

| Путь внутри parser-source/ | Назначение |
| --- | --- |
| src/app/api/ | HTTP handlers; params в динамических маршрутах — Promise |
| src/proxy.ts | Loopback, Origin и sec-fetch-site защита API |
| src/lib/queries.ts | Запуски, статистика, курсорные списки, детали, ручные изменения |
| src/lib/settings.ts, types.ts | Zod Settings v2, defaults, общие типы |
| src/lib/db.ts | Схема/миграции, SQLite WAL, foreign keys, транзакции |
| src/lib/runner.ts | Очередь, контроль владения, этапы, лимит, stop/resume |
| src/lib/worker-lease.ts | Один живой владелец на БД |
| worker/index.ts | Цикл worker, heartbeat, maintenance, backup |
| scripts/worker-supervisor.mjs | Рестарты и корректная остановка worker |
| src/lib/browser/session.ts | Выделенный видимый Chrome, паузы, препятствия, профиль |
| src/lib/browser/local.ts, parse.ts | Извлечение Maps, выдачи поиска Google и профилей |
| src/lib/browser/social-content.ts | Посты/подписи и даты |
| src/lib/checks.ts, classify.ts, page-analysis.ts | Проверка сайта, принадлежность и решение |
| src/lib/social-links.ts, social-summary.ts | Все соцсети и выжимка из одного источника |
| src/lib/location.ts, search-geography.ts | Город из адреса, регион запроса и исключения |
| src/lib/repo.ts | Бизнесы, история, отметки, подтверждения и retention |
| src/lib/safe-fetch.ts | Ограниченные HTTP-запросы и SSRF-защита |
| src/lib/db-maintenance.ts | VACUUM INTO backup/restore и WAL maintenance |
| src/components/parser-page.tsx | Старый UI запуска/прогресса: источник поведения |
| src/components/business-drawer.tsx | Заметки, действия и история: не потерять при переносе |
| src/components/analytics-page.tsx | Курсоры, вкладки, фильтры, обновление данных |
| src/components/settings-page.tsx | Полная форма настроек и сохранение |
| src/lib/client.ts | Типы ответов UI, api helper и ошибки |
| tests/ | 444 исходных теста; fixtures только для тестов |

## Существующие endpoints

| Метод и URL | Контракт |
| --- | --- |
| GET /api/status | worker.online/heartbeatAt, browser.available/open/note, realReady, activeRun |
| GET /api/settings | settings, updatedAt |
| PUT /api/settings | Полный валидный Settings v2; неизвестные поля отбрасываются |
| GET /api/runs | runs, только реальные неархивные запуски |
| POST /api/runs | JSON city, categories[], limit; header idempotency-key; ответ id/reused |
| GET /api/runs/:id?after=N&potentialOnly=1 | run, items, nextSeq; nextSeq продвигается и по отфильтрованной истории |
| POST /api/runs/:id/stop | Остановка queued/running/waiting_user с текущей семантикой |
| POST /api/runs/:id/resume | Запрос продолжить только для waiting_user |
| GET /api/businesses | tab=selected/confirmed/manual/excluded, q/city/category/period, limit/cursor, pageOnly; items/excluded/stats/nextCursor |
| GET /api/businesses/:id | Детали, latestItem, items, nextItemsCursor, decisions, events |
| GET /api/businesses/:id?beforeItem=N&limit=50 | Следующая порция истории |
| PATCH /api/businesses/:id | note до 5000 символов и/или leadStatus |
| POST /api/businesses/:id/decision | Только decision=confirm, повтор не дублирует решение |
| POST /api/businesses/:id/exclude | Постоянная отметка исключения по текущей модели |
| POST /api/excluded/:id/dismiss | Скрыть просмотренное исключение, не снять запрет повторов |
| POST /api/excluded/:id/restore | Вернуть в поиск, сохраняя историю |

Ошибки — JSON error/action/field, со статусами 400/403/404/409/500 по условиям. Ответы динамические/no-store. Не подменяйте http-error успешным пустым массивом. Все mutations требуют same-origin/loopback.

## Ограничения, которые UI обязан учитывать

- RunItemView сейчас не содержит полного social/menu/avatar содержимого. Поля карточек нужно получать из реальной БД через совместимые серверные расширения или batch; их нет в ответе автоматически.
- BusinessRow содержит social и verdict, но не всю историю и WebsiteEvidence. Бизнес-модалка читает BusinessDetail.latestItem и items. Не вычислять актуальное решение по произвольной последней skipped-записи.
- Отдельных API /api/clients, /api/chat, /api/dashboard, Telegram auth и AI completion сейчас нет. Новая сводка может получить честный read-only endpoint, но его нужно реализовать, а не просто указать URL во frontend.
- Существующие leadStatus: new, manual_checked, contacted, discussion, deal, rejected. confirmed — итог ручного отбора, не факт переписки или сделки.
- Новую клиентскую выборку делайте серверно и прозрачно, не меняя смысл tab=confirmed/selected в старом API.
- realReady сейчас говорит о найденном Chrome; worker.online — отдельное поле. Нельзя по одному realReady объявлять worker работающим.
- Форма страны/города в макете не означает наличие поля country в createRun. Обработку областей/страны/исключений сохранять из исходника.
- Настройки репутации в drawer должны реально отражаться в snapshot. Обратносовместимое расширение API требует валидации, теста идемпотентности и правильного dedupe-key; либо используйте сохранение существующего Settings перед стартом.
- Нет готового avatarUrl и истории сообщений. Настоящие отсутствующие данные остаются отсутствующими; не извлекайте их из примеров макета.
- Аналитические счётчики должны пользоваться теми же ограничениями режима, архива и географии, что существующие queries. Не суммируйте результаты нескольких запусков как число уникальных бизнесов.

## Изменения, допустимые для переноса

Переорганизовать маршруты и UI; добавить серверные read-only агрегаты/поля для нового UI; аккуратно расширить nullable-схему/настройки приложения; исправить env-bootstrap worker; реализовать реальные анимационные компоненты. Все изменения должны сохранять текущие решения парсера и совместимость существующей базы.

Иначе нельзя молча переписать decision/classification, включить старые фильтры, стереть историю, изменить подбор городов или удалить тесты. Сначала воспроизведите дефект и зафиксируйте необходимый контракт.
