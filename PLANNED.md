# План: `u2ai-shared` — общий пакет дома

## 0. Что найдено (факты, а не догадки)

### 0.1 `u2ai-shared` существует и пуст

`submodules/u2ai-shared/` — свой git-репозиторий, `@u2ai/shared@0.3.0-alpha`,
`package.json` с полным списком зависимостей. Но:

- **все 402 файла в `src/` — 0 байт**;
- все 15 файлов в `bin/` — 0 байт;
- все 21 файл в `test/` — 0 байт;
- `src/index.js` — 0 байт;
- `README.md` — две строки, `README.RU.md` — пуст, `PLANNED.md` — пуст.

То есть это **каркас-заготовка**, а не работающий код. Спецификация задачи лежит
в `Shared-API.txt` (это ровно тот текст, который прислал пользователь).

Ненулевые каталоги `src/engine/access` и `src/engine/state` — незакоммиченные
заготовки: это перенос структуры `src/access` и `src/state` из пакета в
`src/engine/`, начатый вручную.

### 0.2 Дублирование в доме — 154 файла

Из 860 непустых `.js` в 7 пакетах дома **706 уникальны по содержимому**,
154 — точные копии. Из них копии по 6 пакетов (полный дом):

| Модуль | Вариантов | Где отличается |
|---|---|---|
| `shared/code-libraries.js` | 1 | — идентичен везде |
| `shared/code-cache.js` | 1 | — идентичен везде |
| `shared/code-math.js` | 1 | — идентичен везде |
| `shared/code-pixels.js` | 1 | — идентичен везде |
| `shared/code-colors.js` | 1 | — идентичен везде |
| `shared/code-formats.js` | 1 | — идентичен везде |
| `shared/code-vfs.js` | 1 | — идентичен везде |
| `shared/formats.js` | 1 | — идентичен везде |
| `shared/model-format.js` | 1 | — идентичен везде |
| `shared/worker.js` | 1 | — идентичен везде |
| `shared/child-log.js` | 1 | — идентичен везде |
| `shared/tools.js` | 1 | — идентичен везде |
| `access/ramdisk.js` | 1 | — идентичен везде |
| `agent/code-repair.js` | 1 | — идентичен везде |
| `agent/code-span.js` | 1 | — идентичен везде |
| `shared/code-mode.js` | 5 | путь к ramdisk, имя воркера, глубина, формулы бюджета |
| `shared/protocol.js` | 2 | сервер держит в `src/shared/house/`, тело то же |
| `shared/shared.js` | 3 | `u2ai-subagent` — старая версия без имён регионов |
| `access/facility.js` | 2 | `u2ai-subagent` — своя реализация на примитивах |
| `shared/house.js` | 2 | webdev строже проверяет контракт |

### 0.3 Как дублирование устроено сейчас

Три sync-скрипта в `u2ai-webdev/scripts/`:

- `sync-code-mode.mjs` — копирует модули Code Mode **из владельца `u2ai-subagent`**
  в остальные пакеты, применяя текстовые подстановки (путь ramdisk, имя воркера,
  глубина, формула бюджета). Правило: **подстановка, чьей строки нет в исходнике —
  ошибка, `exit 1`**, копия не делается.
- `sync-access.mjs` — копирует `src/access/*` **из владельца `u2ai-webdev`**,
  сохраняя заголовок копии (`@usedBy` у каждого пакета свой), тело — из владельца.
- `sync-shared.mjs` — копирует `shared/shared.js` **из владельца `u2ai-subagent`**
  в `u2ai-images` и `u2ai-webdev`, тело побайтово, заголовок копии свой.

**Владельцы разные, и это источник проблем:** `u2ai-subagent` владеет Code Mode и
shared memory, `u2ai-webdev` — форматами и доступом. Пакет-владелец не тот, кто
пользуется модулем: `u2ai-subagent` не использует `shared/tools.js` и `shared/formats.js`
вовсе (в нём их нет), а `u2ai-webdev` не владеет Code Mode.

Известная поломка этого механизма уже записана в память дома:
`gotchas/code-mode-sync-overwrites-package-differences.md` — синк тихо возвращал
`cap / 8` к дому `cap / 6.4`, потому что формула разницы не была записана в скрипт.

### 0.4 Прецедент настоящей зависимости уже есть

`u2ai-webdev`, `u2ai-server`, `u2ai-images` уже зависят от `@u2ai/subagent`
(`file:../u2ai-subagent`) и импортируют `import { runSubAgent } from '@u2ai/subagent'`.
`u2ai-shared/package.json` уже объявляет `@u2ai/subagent: file:../u2ai-subagent`.

В `node_modules` каждого пакета `@u2ai/subagent` — **junction** на соседний каталог
(на Windows: `mklink /J`), то есть связь живая, без копий.

**Вывод:** «настоящая зависимость» в этом доме — уже проверенная практика, а не
эксперимент.

### 0.5 Что уже есть в `u2ai-shared` по структуре

`src/` содержит 402 пустых файла в каталогах `access/`, `agent/`, `api/`, `cli/`,
`config/`, `engine/`, `image/`, `interface/`, `modes/`, `state/`, `tui/`, `utils/`.
Это **проект структуры** — он покрывает ровно те concerns, что перечислены в
`Shared-API.txt`: `interface/{client,server,transport}` — протоколы, `engine/ramdisk` —
RAM-FS/SAB, `engine/virtual` — OPFS/IDB/SQL, `access/adapters` — мосты FS/CLI
(node, ssh, vscode, virtual, mem, ram, shared, wasm, remote, ide, acp, bridge),
`access/code` — Code Mode, `config/models` — профили моделей, `utils/budget.js` —
бюджеты и токены, `tui/` — терминальный интерфейс.

То есть **структура уже продумана** — не хватает наполнения.

## 1. Решение

**Гибрид: настоящая зависимость + sync как fallback** (выбрано пользователем).

- `@u2ai/shared` — **источник истины**. Пакеты дома объявляют
  `"@u2ai/shared": "file:../u2ai-shared"` и импортируют `@u2ai/shared/*`.
- `scripts/sync-shared.mjs` в `u2ai-shared` — **страховка**: копирует тело
  модулей в пакеты, которые ещё не перешли на зависимость, и **падает**, если
  в копии появилась разница, не записанная в скрипте. Это тот же закон, что
  сейчас: молчаливое расхождение хуже незавершённого синка.

**Объём этого захода: ядро дублирования + тесты** (выбрано пользователем).

## 2. Что переносится в `u2ai-shared` (шаг 1)

Только то, что сегодня **идентично во всём доме** или отличается лишь путями,
которые скрипт и так умеет подставлять. Это ядро, а не весь `Shared-API.txt`.

### 2.1 Модули Code Mode (владелец сегодня — `u2ai-subagent`)

Переносятся в `u2ai-shared/src/code/`:

| Модуль | Файл | Экспорты |
|---|---|---|
| `code-mode.js` | песочница, spec, запуск воркера | `CODE_MODE_VERSION`, `CODE_MODE_LIMITS`, `CodeModeError`, `createCodeModeSpec`, `normalizeCodeMode`, `runCodeMode`, `runCodeModeWorker`, `codeModeMain`, `startCodeModeWorker`, `codeModeEntry`, `CODE_MODE_TOOL` |
| `code-libraries.js` | мост к библиотекам и фасадам | `LIBRARY_NAMES`, `FACADE_LIBRARIES`, мост |
| `code-cache.js` | кеш программ в памяти | `createCodeCache`, `codeCacheKey`, `codeCacheStats` |
| `code-math.js` | фасад плоских данных: математика | |
| `code-pixels.js` | фасад плоских данных: пиксели | |
| `code-colors.js` | фасад плоских данных: цвета | |
| `code-formats.js` | фасад плоских данных: форматы | |
| `code-vfs.js` | виртуальная ФС (`node:vfs`) | |

### 2.2 Память и протокол дома

| Модуль | Файл | Изменение |
|---|---|---|
| `shared.js` | `u2ai-shared/src/memory/shared.js` | берётся **лучшая** версия: с именами регионов (у `u2ai-subagent` их нет — это отстаревшая копия) |
| `protocol.js` | `u2ai-shared/src/memory/protocol.js` | тело одинаково везде; `u2ai-server` отличается только **раскладкой** каталога |
| `ramdisk.js` | `u2ai-shared/src/fs/ramdisk.js` | идентичен во всех 6 пакетах |
| `worker.js` | `u2ai-shared/src/memory/worker.js` | идентичен во всех 6 пакетах |

### 2.3 Форматы и общий каталог инструментов

| Модуль | Файл | Владелец сегодня |
|---|---|---|
| `formats.js` | `u2ai-shared/src/formats/formats.js` | `u2ai-webdev` |
| `model-format.js` | `u2ai-shared/src/formats/model-format.js` | `u2ai-webdev` |
| `tools.js` | `u2ai-shared/src/tools/catalog.js` | — идентичен везде |
| `child-log.js` | `u2ai-shared/src/utils/child-log.js` | — идентичен везде |
| `data-urls.js` | `u2ai-shared/src/media/data-urls.js` | `u2ai-server` (канон по `decisions/house-base64-rule.md`) |
| `house.js` | `u2ai-shared/src/house/house.js` | берётся версия `u2ai-webdev` (строже проверяет контракт) |
| `code-repair.js` | `u2ai-shared/src/code/code-repair.js` | — идентичен везде |
| `code-span.js` | `u2ai-shared/src/code/code-span.js` | — идентичен везде |

### 2.4 Профили моделей и бюджеты

`model/profiles.js` — 5 разных версий. Объединение:

- таблица `MODEL_PROFILES` — **союз** всех: `minimax/minimax-m4`,
  `minimax/minimax-m3.1-flash`, `google/gemini-4-hydrogen`,
  `moonshotai/kimi-k3.1-pro`, `deepseek/deepseek-v4.1-flash`,
  `openai/gpt-6.2-sol`, `openai/gpt-6.1-sol`, `openai/gpt-6.1-terra`,
  `openai/gpt-6-luna`, `family:gpt`, `openai/gpt-image-2.6-sunburst`;
- `snapEffort`, `snapQuality`, `contextBytes`, `maxOutputFor` (+ опция `readOnly`),
  `writeBudgetFor` (только webdev), `capEffort` (только measurer);
- `schemaChannel` из профиля — только webdev, но нужен всем.

**Важно:** `u2ai-images` держит **отдельный** набор — профили картинок
(`IMAGE_MODEL_PROFILES`, `minPixels`, `maxPixels`, `maxEdge`, `maxRatio`,
`GPT_IMAGE_RATIOS`, `SEEDREAM_RATIOS`, …). Это специализация, а не общее:
она **остаётся в `u2ai-images`**, но общий слой (`snapQuality`, `contextBytes`)
переиспользуется.

### 2.5 Что НЕ переносится в этом заходе

- **TUI** — лучшая версия (webdev, `render.js` 21 KB против 9 KB в остальных)
  переносится **отдельным шагом**: у TUI есть свой рендер и свои тесты, и он
  завязан на свой `worker-client`.
- **Слой API (OpenAI/APIMart)** — у каждого пакета своя специфика
  (`u2ai-images` — свой `client.js` на 105 KB с парсером-песочницей,
  `u2ai-server` — свой `decision.js`). Консолидация API — отдельный шаг,
  он требует слияния семантики, а не копирования.
- **Слой протоколов** (`interface/{client,server,transport}`) — в `u2ai-shared`
  он **пустой**, а реальные реализации есть только в `u2ai-server`
  (`client/`: fetch, http, mcp, proxy, stdio; `server/`: agent, http, mcp, publish,
  serve, stdio, u2ai, ws) и `u2ai-webdev`/`u2ai-images`/`u2ai-measurer`/`u2ai-decomposer`
  (там 5 и 2 файла — **пустые заглушки**). Актуальный ACP — в `src/acp/` трёх
  пакетов (идентичен байт-в-байт). Это отдельный шаг.
- **`access/facility.js`** — у `u2ai-subagent` своя версия (300 строк расхождения),
  у остальных одинаковая. Объединение требует правки `u2ai-subagent`.
- **`u2ai-solver`** — без `package.json`, вне дома по факту.

## 3. Правила (по правилам работы дома)

1. Каждый шаг — отдельный коммит с сообщением `step-N: <что сделано>`.
2. Пуш не делаем.
3. Тексты CLI и README — на английском; сообщения валидации — на русском.
4. Стиль: JSDoc-карточка с `@file`, `@module`, `@purpose`, `@depends`, `@usedBy`,
   `@exports`, `@ai.tags`, `@ai.hint`; 4 пробела, одинарные кавычки.
5. **Любая разница пакета должна быть записана в sync-скрипт.** Молчаливая
   замена — не «мелочь».
6. Пакет-владелец — тот, кто **пользуется** модулем, а не тот, кто его родил.
   Это исправление нынешней путаницы.

## 4. Шаги

### Шаг 1 — каркас `u2ai-shared` под реальный код

- `package.json`: `exports` — по одному входу на concern; `bin` — пусто (нет
  своего CLI); `scripts`: `test`, `check`.
- `src/index.js` — barrel.
- Убрать **пустые** файлы из `src/`: они не код, а шум, и `check-syntax.mjs`
  на них ничего не скажет. Оставить только те, что наполняются.
- `README.md` / `README.RU.md` — что это за пакет и как им пользоваться.

### Шаг 2 — перенос ядра

- Перенести модули §2.1–§2.3 в `u2ai-shared/src/`.
- Переписать `@file`/`@module`/`@usedBy` под новый дом.
- `code-mode.js`: имя воркера и глубина — **параметры**, а не константы
  (сегодня это текстовые подстановки в sync-скрипте).

### Шаг 3 — переключение пакетов на зависимость

- В `package.json` каждого пакета: `"@u2ai/shared": "file:../u2ai-shared"`.
- `node_modules/@u2ai/shared` — junction на `../../u2ai-shared`.
- Импорты: `../shared/code-mode.js` → `@u2ai/shared/code-mode`.
- `u2ai-server`: его `src/shared/house/` — раскладка, а не код. Импорты
  `@u2ai/shared/*` едины для всех.

### Шаг 4 — sync-скрипт как страховка

- `u2ai-shared/scripts/sync-shared.mjs`: копирует тело модулей в пакеты,
  которые ещё на вендоринге; **падает** при незаписанной разнице.
- Убрать дублирующие `sync-code-mode.mjs` / `sync-access.mjs` / `sync-shared.mjs`
  из `u2ai-webdev` — после перехода они не нужны.

### Шаг 5 — тесты

- Перенести тесты модулей в `u2ai-shared/test/`.
- В пакетах дома — тесты на то, что осталось у них (тонкие проверки, что
  импорт из `@u2ai/shared` работает и даёт то же самое).

### Шаг 6 — профили моделей и бюджеты

- Объединённая таблица `MODEL_PROFILES` + `snapEffort`/`capEffort`/`snapQuality`/
  `contextBytes`/`maxOutputFor`/`writeBudgetFor`.
- Пакеты берут из `@u2ai/shared/model`.

## 5. Риски

| Риск | Что делаем |
|---|---|
| Пакет без `node_modules` не найдёт `@u2ai/shared` | junction, как у `@u2ai/subagent`; плюс sync как fallback |
| Формулы бюджета у `measurer`/`decomposer` затёрты | разницы записаны в sync-скрипт явными парами; скрипт падает, если строка не найдена |
| `code-mode.js` у разных пакетов отличается путём к воркеру | имя и глубина становятся **параметрами** запуска, а не константой модуля |
| Тесты домов падают на пути | тесты переезжают вместе с модулями; в пакетах — тонкие проверки импорта |
| `u2ai-shared` не в `node_modules` корня | корень (`@u2ai/universal-ai`) на них не ссылается — проверяем |
