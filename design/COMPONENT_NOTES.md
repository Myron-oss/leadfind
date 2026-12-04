# Аудит пользовательских компонентов

Все файлы .txt — референсы, а не готовые зависимости приложения. Перед импортом переносить только нужный компонент в app/src/components/ui и проверять его под текущий Next/React.

| Референс | Что брать | Что исправить/не переносить |
| --- | --- | --- |
| floating-paths.adapted-current.tsx.txt | Геометрия и движение 36 paths | Согласовать композицию с точным screenshot, pausing visibility, стабильные transitions |
| dot-pattern.typed-reference.tsx.txt | SVG pattern/useId | Не дублировать глобальные ids, neutral low-opacity, use-client для boundary |
| pearl-button.reference.txt | Чёрный перламутровый материал | Семантика link/button, доступный focus, CSS module вместо global style на каждый instance |
| dock.reference.txt | Капсула и иконки | Вертикальная компоновка, настоящий active route, SSR-safe, без чужого сайта и голубого glow |
| clients-avatar.reference.txt | Аватарка/название/краткая информация | Это не команда делать сетку сотрудников, не нужно импортировать Base UI Separator только ради примера |
| handoff-beam.reference.txt | Canvas bottom-edge effect и composer | Семь отсутствующих helper-файлов; заменить framer-motion на motion/react; mono palette |
| topology-field.reference.txt | Сфера из узлов/связей | Raw TSX синтаксически некорректен; есть syntax-fixed копия. Удалить CDN и чужой HTML при native-интеграции |

## Необходимые экспорты HandoffBeam helpers

- palette.ts: type BjorkTone ('light'/'dark'), BJORK_PALETTE с text/accent для обеих тем.
- tone.ts: useBjorkTone(tone?) с SSR-safe определением темы.
- loop.ts: useVisibleLoop(ref, frame(dtSeconds), {fpsCap}), реальный rAF, IntersectionObserver/document.visibilityState, cleanup, без скачка времени после resume.
- canvas.ts: useElementSize(ref) с ResizeObserver, width/height, cleanup.
- spring.ts: SpringConfig, SpringState {x,v}, stepSpring(state,target,config,dt), реальная устойчиво интегрированная пружина.
- random.ts: valueNoise1D(seed) возвращает непрерывную плавно интерполированную функцию (t)=>number, не белый шум на каждом кадре.
- a11y.tsx: LiveRegion({message}) с aria-live/polite, скрытый визуально, не aria-hidden.

Не выдавать наличие этого перечня за наличие исходных helper-файлов. Их нет в переданном пользователем коде: агент реализации должен написать их и проверить фактическое движение. Не делать no-op версии ради успешного build.

## Тонкость окружения существующего worker

session.ts вычисляет export PROFILE_DIR при импорте, worker/index.ts вызывает process.loadEnvFile позже. Подтверждено локальным импортным аудитом: последующая загрузка .env.local уже не меняет PROFILE_DIR. Для нового приложения исправить загрузку env до импорта (например, существующий runtime поддерживает node --env-file-if-exists) или ленивое вычисление профиля; оба процесса должны видеть одинаковый путь. Исходник в parser-source сохранён как есть, workaround описан в PARSER_GUIDE.md.

## Что не является работой интеграции

Просто положить компонент в папку, нарисовать screenshot, оставить ошибки импорта, выключить canvas, заменить анимацию PNG или проигрывать фальшивый чат. Готовность проверяется сборкой, реальным browser UI, состояниями и cleanup.
