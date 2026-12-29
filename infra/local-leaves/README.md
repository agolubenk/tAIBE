# infra/local-leaves — диспетчер листьев на локальных моделях

Для сессии владельца, роли plan и ролей зон. Скрипт отдаёт листья дерева задач локальным моделям ai.hrhrm-v2.com,
забирает целые файлы, проверяет их гейтом и тремя линзами-моделями и отдаёт Claude на приём. Процесс и правила — спека
[`docs/specs/local-leaves.md`](../../docs/specs/local-leaves.md); карточка — OPS-99.

> **Статус (2026-12-02):** 🔶 пилот. Листья L1–L5 дерева [`trees/OPS-99.json`](trees/OPS-99.json) написаны группой
> моделей и приняты Claude. Работа Claude — `owui.py`, `egress.py`, `sandbox.py`, `review.py`, `treestate.py`,
> `dispatch.py`, `service.py`. Агент launchd — `install.sh <sha>` (ставит владелец).
>
> **Установка (03.12):** `install.sh` ждёт, пока launchd снимет старое задание после `bootout` (до 30 с), повторяет
> `bootstrap` и проверяет, что задание загружено; иначе — код 1 и причина. Раньше `bootstrap` сразу после `bootout`
> падал с 37 «Operation already in progress»: старый serve останавливался, новый не стартовал. Снимок получает файл
> `.repo` с путём основного checkout: `dispatch.py status|add|accept` из снимка работает без `LOCAL_LEAVES_REPO`.
> Тест — `test_install.py` (поддельный `launchctl`, временный HOME).

## Модули

| Модуль | Что | Кто пишет |
|---|---|---|
| `envelope.py` | разбор ответа модели: блоки `=== FILE: … ===` целых файлов, пути, сверка со списком | лист L1 |
| `packet.py` | текст пакета по полям спеки, раздел RETRY, хвост лога | лист L2 |
| `state.py` | переходы листа, следующий готовый лист, пауза и возврат зависимых | лист L3 |
| `tree.py` | загрузка и проверка файла дерева, порядок, лист с умолчаниями | лист L4 |
| `report.py` | исход листа, сводка дерева, порог AC-4 | лист L5 |
| `limits.py` | предел ответа автора по размеру файлов листа; снятие меток `# noqa: F401 — leaf` у используемых импортов при приёме (OPS-114, спека v0.9) | лист OPS-114-4 L1, правка Claude |
| `owui.py` | клиент сервиса: ключ из Keychain только в stdin `curl -K -`, в выводе — хэш; `serial_call` — общий слот диспетчера, ревью PR и консилиума, чат сайта главнее | Claude |
| `egress.py` | секреты (`infra/checks/secrets_scan.py`) и PII до любой отправки | Claude |
| `measure_egress.py` | замер `egress.scan` до enforce: оверхед на типовом пакете и ложные срабатывания по тексту репозитория (IDEA-69, [`docs/ai/local-leaves-egress-measure-2026-12-28.md`](../../docs/ai/local-leaves-egress-measure-2026-12-28.md)) | Claude |
| `sandbox.py` | экспорт `base_sha`, сверка файлов, гейт и пробы линз в docker без сети (образ с git, снятие по таймауту) | Claude |
| `review.py` | две линзы (correctness, tests) на `gpt-oss:20b`, разбор вердикта, решение по подтверждённым пробам | Claude |
| `treestate.py` | состояние дерева на диске: блокировка, стадии попытки, коммит листа | Claude |
| `dispatch.py` | CLI: `whoami`, `add`, `serve`, `run`, `accept`/`reject`/`claude-done`, `status`, `report` | Claude |
| `service.py` | настройки сервиса (агенты, роутер, база знаний) из `service.json`: `plan`, `apply`, `docs` | Claude |

Чистые модули (листья) не ходят в сеть, не читают файлы (кроме `tree.load`) и не меняют аргументы.

## Файл дерева

Формат и проверки — docstring `tree.py`. Пакет листа собирает `packet.build` из листа, где элементы контекста с
`path` диспетчер заменяет текстом файла на `base_sha`, а `{"skeleton": true}` — текстом `common.skeleton`.

Спека v0.6: тесты листа Claude коммитит в ветку дерева вместе с контрактом и пишет в поле листа `tests` (не в
`files`) — модель пишет только код; формулы контракта — кодом в поле `exact`. До гейта диспетчер проверяет ответ
(`envelope.precheck`): файл теста не тронут, каждый файл листа есть, `.py` компилируется.

## Гейт

```bash
for t in infra/local-leaves/test_*.py; do python3 -I "$t" || exit 1; done
```

The lens scripts `eval/lens_recall.py` and `eval/lens_swap.py` save each case result as it completes and return exit
code 2 if a model call fails or a response has no valid verdict; do not score an incomplete run. `eval/ab_exact.py`
and `eval/probe_recall.py` do not gate their exit code: check their rows for `run_error` steps and probe outputs
before scoring.
