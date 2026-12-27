# eval/router — советник «класс задачи → ярус → модель и харнес»

Для ролей и Нерва. Фазы 0 и 1 плана `docs/specs/model-harness-routing.md`; запись исхода — `docs/specs/card-outcome.md`.
Советник только печатает рекомендацию: конфигурацию, геномы и карточки он не меняет.

| Файл | Что делает |
|---|---|
| `outcome.py` | схема записи исхода, проверка, чтение JSONL |
| `classify.py` | класс и признаки по тексту карточки, без модели |
| `policy.json` | класс → ярус → пара; живой конфигурацией не является |
| `advise.py` | рекомендация по заголовку и тексту |
| `labels.json` | ручной класс карточек эталонного набора |
| `collect.py` | сбор набора из транскриптов, досок и gh; только на Mac с транскриптами |
| `report.py` | `eval/reports/router-baseline.md`; `--check` — свежесть |

```bash
python3 -I eval/router/advise.py --title 'Ошибка: поиск теряет слова' --priority high
python3 -I eval/router/collect.py 2026-11-23 2026-12-24 --out eval/data/router-reference.jsonl
python3 -I eval/router/report.py
python3 -I -m unittest discover -s eval/router -p 'test_*.py'
```

Правила `classify.py` не подгоняются под эталонный набор: иначе доля совпадений перестаёт что-либо значить. Новое
правило проверяется на карточках, закрытых после него.
