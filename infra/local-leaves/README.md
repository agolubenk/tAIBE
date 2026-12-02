# infra/local-leaves — диспетчер листьев на локальных моделях

Для сессии владельца, роли plan и ролей зон. Скрипт отдаёт листья дерева задач локальным моделям ai.hrhrm-v2.com,
забирает дифф, проверяет его и отдаёт Claude на приём. Процесс и правила — спека
[`docs/specs/local-leaves.md`](../../docs/specs/local-leaves.md); карточка — OPS-99.

> **Статус (2026-12-02):** 🔶 строится. Контракты модулей — заготовки с docstring; их реализуют листья L1–L5
> дерева [`trees/OPS-99.json`](trees/OPS-99.json) (пилот на самом диспетчере). Работа Claude — `owui.py`,
> `egress.py`, `sandbox.py`, `dispatch.py`.

## Модули

| Модуль | Что | Кто пишет |
|---|---|---|
| `envelope.py` | разбор ответа модели: ровно один блок `diff`, пути файлов, сверка со списком | лист L1 |
| `packet.py` | текст пакета по полям спеки, раздел RETRY, хвост лога | лист L2 |
| `state.py` | переходы листа, следующий готовый лист, пауза и возврат зависимых | лист L3 |
| `tree.py` | загрузка и проверка файла дерева, порядок, лист с умолчаниями | лист L4 |
| `report.py` | исход листа, сводка дерева, порог AC-4 | лист L5 |
| `owui.py` | клиент сервиса: ключ из Keychain только в stdin `curl -K -`, в выводе — хэш | Claude |
| `egress.py` | секреты (`infra/checks/secrets_scan.py`) и PII до любой отправки | Claude |
| `sandbox.py` | экспорт `base_sha`, `git apply`, сверка файлов, гейт в docker без сети | Claude |
| `dispatch.py` | CLI: `whoami`, `run <дерево>`, `reconcile`, `report` | Claude |

Чистые модули (листья) не ходят в сеть, не читают файлы (кроме `tree.load`) и не меняют аргументы.

## Файл дерева

Формат и проверки — docstring `tree.py`. Пакет листа собирает `packet.build` из листа, где элементы контекста с
`path` диспетчер заменяет текстом файла на `base_sha`, а `{"skeleton": true}` — текстом `common.skeleton`.

## Гейт

```bash
for t in infra/local-leaves/test_*.py; do python3 -I "$t" || exit 1; done
```
