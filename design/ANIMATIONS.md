# Реальные фоны и интерактивные эффекты

Не использовать screenshots как подложку работающего приложения. Нужны SVG/Canvas/Three/Motion-компоненты с реальным движением там, где оно предусмотрено исходником.

## Floating Paths — только Главная

Исходная/ранняя адаптация: component-references/floating-paths.adapted-current.tsx.txt. Визуальная геометрия — reference-images/floating-paths-exact.png и approved/home.png. Сохранять 36 линий и их оригинальные cubic paths для position=-1. Цвет серый на чёрном, часть отдельных линий видна в нижней правой области; не превращать их в плотную волнообразную ленту через весь экран.

Оригинальное движение: initial pathLength 0.3 и opacity 0.6; pathLength → 1; opacity [0.3,0.6,0.3]; pathOffset [0,1,0]; linear, повтор бесконечный, длительность 20–30 секунд. Вместо Math.random в render — стабильная по индексу/seed длительность. SVG декоративный, pointer-events:none, aria-hidden. Состояние SSR/первого client render одинаково, даже если reduced-motion определяется на клиенте. Обёртка не должна перезапускать анимацию каждые 2 секунды от polling состояния worker.

## Dot Pattern — Парсер и Клиенты

component-references/dot-pattern.typed-reference.tsx.txt — типизированная адаптация пользовательского SVG. width/height=24, x/y=0, cx=1, cy=1, cr=1 в его demo; defaults компонента cy=0.5, cr=0.5. Светлые нейтральные серые точки с низкой opacity и мягкой radial-mask. Каждый instance имеет useId, без повторяющегося глобального id circle. На рабочем фоне #0B0B0D.

Это статичный декоративный паттерн по исходному компоненту; применять бесконечную анимацию мерцания к нему не нужно. Drawer и карточки при этом имеют интерактивные переходы.

## TopologyField — AI-менеджер

Исходник: component-references/topology-field.reference.txt; выделенный код raw-reference и синтаксически исправленный syntax-fixed лежат рядом. В исходном TSX есть вложенные JS-template backticks внутри topologySource; raw содержит 24 синтаксических ошибки. В syntax-fixed устранено экранирование внутренних backticks, проверено 0 parse errors. Это только синтаксическая адаптация исходника: финальному приложению по-прежнему нужна нормальная интеграция эффекта.

Тёмный фон #070707; canvas сети из 120 белых узлов. Расположение Fibonacci-подобное на сфере: phi=acos(-1+2*i/120), theta=sqrt(120*PI)*phi; x=cos(theta)*sin(phi), y=sin(theta)*sin(phi), z=cos(phi). Соединять точки при расстоянии <0.45. Яркость связи (1-dist/0.45)*0.8, общий line opacity 0.65; node opacity пульсирует 0.4–1, их базовый размер 1–2.5 плюс pulse*1.8. Светлые линии тонкие, без цветного glow.

Исходная камера Perspective60°, z650, radius380 desktop/200 mobile, centerX desktop width*0.2 от центра canvas, centerY=-height*0.05. Сфера справа за чатом; на узком экране уменьшить/приглушить так, чтобы не ухудшить читаемость. Rotation x=0.2; исходное frame-time y+=0.0018/frame, z+=0.0006/frame перевести в elapsed time (эквивалент около 0.108 и 0.036 rad/sec при 60fps), а не зависеть от FPS дисплея.

Только canvas-фон; не переносить Nexus Architecture, Expand vs Refine, TB/s и узлы-карточки чужой страницы. Заменить CDN Three.js на нормальную npm-зависимость либо извлечь эквивалентный renderer, не сохраняя сторонний лендинг в iframe. Иконки/шрифты с CDN для canvas не нужны. Стабильные seeded параметры узлов вместо рандома на каждом render. DPR ≤2, bounds/resize, cleanup renderer/materials/geometries, пауза в скрытой вкладке, обработка unavailable WebGL как реальный fallback (чёрный фон), reduced-motion статичен.

## HandoffBeam — нижний край composer

component-references/handoff-beam.reference.txt и выделенный raw TSX. Политика palette='mono', radius32, reach22. Статичный screenshot не доказывает движение. Фазы idle/listening/thinking/speaking плавно смешиваются spring (stiffness64,damping16,mass1), прозрачность и форма меняются без скачка. Движение в узкой полосе вдоль нижней кромки, не оранжевая звуковая диаграмма во весь экран.

В пользовательском комплекте отсутствуют семь модулей handoff-beam-utils: palette, tone, loop, canvas, spring, random, a11y. Реализовать их с настоящим поведением и полными типами; не оставить пустые hooks/константы, не удалить эффект и не замаскировать импорт any. Ожидаемые экспорты перечислены в COMPONENT_NOTES.md.

Использовать useReducedMotion из motion/react, а не устанавливать второй motion-runtime. Во время текущего отложенного AI этапа нет фальшивого «Думает…» по таймеру или якобы речи: доступные состояния отражают настоящий фокус/ввод, а не вымышленные ответы. Audio analyser не подключать без отдельного требования микрофона; декоративный idle допустим. На будущем реальном запросе thinking должен определяться настоящим request lifecycle.

## Dock и Pearl

Док — адаптация component-references/dock.reference.txt: вертикальная компоновка с реальной маршрутизацией, active translateX, не просто hover-effect. Пример читает getComputedStyle в render и не содержит use-client: исправить под Next SSR, лучше использовать CSS variables напрямую. Цветной верхний glow/брендинг Dali не переносить.

Pearl — component-references/pearl-button.reference.txt. В существующем снимке есть адаптированные pearl-button.tsx и CSS module: можно использовать как основу. Ссылки должны оставаться ссылками (Next Link/anchor), действия — button type=button. Никакого button внутри anchor. Стили однократно в CSS module, не глобальный style на каждый instance. Focus ring не удалять. Сохранить states disabled/pressed/hover и reduced-motion; не делать transition:all.

## Исторический Bloom Field

Изначально был mesh-градиент из #191919, #FAFAFA, #8A8A8A, #4A4A4A, seed174074637, зерно34. Центры: (66.94,46.43),(34.69,66.31),(48.93,19.32),(80.23,87.54)%; fade extents76.1,71.2,47.75,41.1%. Анимация использовала ph=t*1.00,amt0.42, постоянные per-blob phases: dx=(sin(ph*0.55+p)-sin(p))*14*amt, dy=(sin(ph*0.43+p2)-sin(p2))*14*amt. Модуляция в начале нулевая; seed не анимируется, значения не округляются. Он не назначен активным фоном ни одному новому маршруту. Не возвращать его только потому, что он был в ранних изображениях.
