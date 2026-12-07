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

## 5. Шаги

### Шаг 1 — каркас `u2ai-shared` под реальный код — **сделан**

- `package.json`: `exports` — по одному входу на concern; `bin` — своя песочница
  Code Mode (`bin/ai-code-mode-worker.js`); `scripts`: `test`, `check`, `check:house`,
  `check:imports`, `check:paths`, `link`, `sync`.
- `src/index.js` — barrel, 197 экспортов, без коллизий имён.
- **402 пустых файла удалены**: пустой файл — не код, и `check-syntax.mjs` по нему
  ничего не скажет.
- `README.md` — что это за пакет и как им пользоваться.

### Шаг 2 — перенос ядра — **сделан**

Перенесено 22 модуля в `src/{code,memory,fs,formats,tools,house,media,utils}/`.

Две вещи изменились по дороге:

- **имя файла песочницы и глубина до корня пакета — теперь аргументы**, а не константы
  модуля. Раньше это были текстовые подстановки в sync-скрипте, и разница пакета могла
  потеряться молча (см. `gotchas/code-mode-sync-overwrites-package-differences.md`);
- **доступ передаётся в facility явно**: разделяющий пакет знает *вызовы* доступа, а
  пакет знает, как открываются файлы проекта.

`u2ai-subagent` сохранил свою `access/facility.js`: субагент работает на примитивах
`access/fs.js`, и его правила путей — его собственные.

### Шаг 3 — переключение пакетов на зависимость — **сделан**

- `"@u2ai/shared": "file:../u2ai-shared"` в манифестах всех шести пакетов;
- `node_modules/@u2ai/shared` — junction на соседний каталог (`scripts/link-packages.mjs`);
- импорты переписаны: `../shared/code-mode.js` → `@u2ai/shared/code-mode`;
- barrel'ы пакетов экспортируют общий пакет.

**Исключения, которые остались в пакетах** (и это правильно):

| Модуль | Почему остался |
|---|---|
| `agent/code-mode.js` | инструмент, заметка и **формула бюджета хода** пакета |
| `agent/tools.js` | инструменты пакета (общий каталог — в общем пакете) |
| `agent/worker.js` | воркер пакета и его инструменты |
| `agent/code-repair.js` | запрос починки делает агент пакета |
| `u2ai-server/src/shared/protocol.js` | это **не** протокол дома, а протокол шины сервера |
| `u2ai-subagent/src/access/facility.js` | субагент не открывает файлы сам |

### Шаг 4 — sync-скрипт как страховка — **сделан**

- `u2ai-shared/scripts/sync-shared.mjs` — страховка для пакета, который ещё не перешёл
  на зависимость; **падает** при незаписанной разнице.
- `u2ai-webdev/scripts/sync-{code-mode,access,shared}.mjs` — **удалены**: модулями владеет
  общий пакет, и синк живёт рядом с ними.
- `u2ai-webdev/scripts/sync-launchers.mjs` — **оставлен**: он ставит флаг VFS в
  лаунчеры, и это не про общее.

### Шаг 5 — тесты — **сделан**

- `u2ai-shared/test/` — свои тесты общего пакета: barrel, песочница, кеш, спецификация.
- В пакетах дома тесты на то, что осталось у них; импорты переписаны.
- **Три новых проверки**, потому что «путь есть» — этого мало:
  - `check-imports.mjs` — каждый импорт общего пакета называет то, что в нём есть;
  - `check-paths.mjs` — каждый относительный импорт дома указывает на файл, который
    есть (список известных разрывов — тех, что были до переноса);
  - `check-house.mjs` — тесты всех пакетов дома и счётчик.

### Шаг 6 — профили моделей и бюджеты — **сделан**

Объединённая таблица `MODEL_PROFILES` + `snapEffort`/`capEffort`/`snapQuality`/
`contextBytes`/`maxOutputFor`/`writeBudgetFor`/`CONTEXT_LEVELS`.

**Пять копий таблицы расходились не по omissions, а по смыслу** — и разошлись они потому,
что правились в разные дни:

| | window | maxOutput | ceiling |
|---|---|---|---|
| webdev (2026-12-01) | 4 MiB | 128K | xhigh |
| server (2026-12-05) | 272 KiB | 128K | high |
| measurer (2026-11-29) | 1 MiB | 128K | xhigh |
| decomposer (2026-11-18) | 272 KiB | 128K | high |

Теперь таблица одна, и **значения в ней — значения карточек вендоров** (проверено
декабрь 2026):

- **GPT-6.1 Sol / 6.2 Sol** — 1 050 000 токенов контекста и 128 000 вывода;
- **GPT-6.1 Terra и GPT-6 Luna** — то же окно и тот же вывод, и они **сохраняют `none`**:
  их карточки называют шесть уровней, от `none` до `max`. Старая таблица говорила иное, и
  дом платил за разницу: семейство отвечало более дорогой моделью на работе, которую
  берёт дешёвая (Terra — половина цены Sol);
- **MiniMax M3.1 Flash / M4** — 1M токенов и 512K вывода, `none` не на лестнице;
- **Gemini 4 Hydrogen** — 1 048 576 токенов на вход, мысли и вывод вместе, 64K вывода;
- **Kimi K3.1 Pro** — 1M токенов и 944K вывода, `none` остаётся;
- **DeepSeek V4.1 Flash** — модель завершения дома.

**Профиль неизвестной модели — скромный** (128 KiB окна, 16 384 вывода). Дом не знает
каждую модель каждого шлюза, а запрос, который просит больше, чем модель может дать, —
это запрос, который падает; запрос, который просит меньше, — это запрос, который
отвечает.

Две разницы пакетов остались в пакетах: **доля ответа для хода только на чтение** —
`cap / 6.4` в webdev и `cap / 8` в measurer (стало параметром `share`/`floor`).

Союз принёс то, что было в одном пакете: `writeBudgetFor` (webdev), `capEffort`
(measurer), `schemaChannel` (webdev и server), `CONTEXT_LEVELS` (весь дом).

### Шаг 7 — TUI — **не сделан (следующий заход)**

Лучшая версия — из `u2ai-webdev`: `render.js` 21 KB против 9 KB в остальных, и в ней
есть то, чего нет ни в одном другом пакете: панель мыслей модели (4 строки, скролл),
markdown в мыслях, строки субагентов, ширина- responsive статус-строка, рисование кадра
**по разнице** (строка, что не изменилась, не пишется), `Shift+↑/↓` для прокрутки мыслей.

Из `legacy/ui` есть то, чего нет ни в одном пакете: четыре режима вывода
(`tty | plain | json | quiet`), анимированный спиннер, словарь глифов, **учёт токенов и
денег**, **интерактивное подтверждение инструментов**, `summary()` с рамкой, очистка
терминала от bidi/C1/разделителей строк, и около шестидесяти типов событий.

## 6. Что сделано и проверено

```
 ok  u2ai-webdev      1128/1128 passed
 ok  u2ai-server      721/722 passed, 1 skipped
 ok  u2ai-images      494/495 passed, 1 skipped
 ok  u2ai-subagent    173/173 passed
 ok  u2ai-measurer    283/283 passed
 ok  u2ai-decomposer  376/376 passed

all 3177 tests of the house pass.
```

Сам общий пакет: 28 тестов. Корень репозитория (`@u2ai/universal-ai`): 988 тестов,
0 падений.

**Найденная и исправленная ошибка дома.** Мост библиотек Code Mode звал нативный класс как
обычную функцию и ждал ответа с пустым прототипом. Нативный класс может и **бросить**
(`Failed to initialize class`) — и тогда повтор с `new` не случался, и программа падала.
Это проявлялось на `openvector` и на `canvas` — то есть на главном пути картинок.

## 7. Что дальше

| Шаг | Что | Почему не сейчас |
|---|---|---|
| TUI | лучшая версия — из `u2ai-webdev` (`render.js` 21 KB против 9 KB; мысли, сабагенты, markdown, рисование по разнице) + то, что есть только в `legacy/ui` (режимы вывода, спиннер, токены и деньги, подтверждение инструментов) | у TUI свой рендер и свои тесты |
| Слой API | OpenAI/APIMart по лучшему из всех | у каждого пакета своя специфика (`u2ai-images` — `client.js` на 105 KB с песочницей парсера) |
| Слой протоколов | ACP, MCP, WS, HTTP/2, HTTP/3, native — в `src/interface/` | **нечего переносить**: в `u2ai-shared` 43 пустых файла, реализация есть только в `u2ai-server` |
| Колесо `u2ai-solver` | у него нет `package.json` | он вне дома по факту |

## 8. Риски

| Риск | Что сделано |
|---|---|
| Пакет без `node_modules` не найдёт `@u2ai/shared` | junction, как у `@u2ai/subagent`; плюс sync как страховка |
| Формулы бюджета у `measurer`/`decomposer` затёрты | формула осталась в `agent/code-mode.js` пакета — её нечего затирать |
| `code-mode.js` у разных пакетов отличался путём к воркеру | имя и глубина стали **параметрами** запуска |
| Импорт называет то, чего нет | `check-imports.mjs` — проверка ловит это до тестов |
| Путь указывает на файл, которого нет | `check-paths.mjs` — то же |
| Молчаливое расхождение при синке | sync падает на незаписанной разнице |
