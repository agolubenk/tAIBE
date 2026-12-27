# agent-loop — циклический круг из шести ИИ-ролей

Круг сам размышляет по кругу и раз в цикл возвращается к владельцу одним вопросом. Владелец (и сессия
Particle-1 как его собеседник) отвечает — ответ становится входом следующего цикла. Ветка «запретных» тем не
блокируется: Связной оформляет её как запрос разрешения, владелец даёт «да / да с условием / нет».

Роль `infra/`: сервис процесса, рантайм — python stdlib, без зависимостей. Только локально на Mac.

## Роли (`core/roles.py`)

Порядок фиксирован; каждая следующая роль видит мысли предыдущих в этом же цикле.

| id | кто | что делает |
|---|---|---|
| `dreamer` | Мечтатель | свежая идея для продукта или ИИ-контура |
| `engineer` | Инженер | проверяемый шаг: что, где, как проверить, чем измерить |
| `critic` | Критик | адвокат дьявола: что сломается, кому навредит |
| `researcher` | Исследователь | сверка с фактами из контекста; чего не проверял — помечает |
| `keeper` | Хранитель | связь с прошлыми циклами и ответами владельца, без повторов |
| `liaison` | Связной | границы (люди, сервисы, владелец); **один** вопрос владельцу и/или запрос разрешения |

Границы круга: только качественное влияние на продукт, никакого вреда людям, ноль негативного влияния на
сервисы и владельца. Всё остальное — можно (свои ветки, эксперименты, обучение локальных моделей через
разрешение).

## Команды

```bash
python3 -I infra/agent-loop/agent_loop.py cycle [--dry] [--model M] [--timeout 120]  # один цикл шести ролей
python3 -I infra/agent-loop/agent_loop.py outbox                      # что ждёт владельца (outbox.md)
python3 -I infra/agent-loop/agent_loop.py answer a-000001 "текст"     # ответ владельца на вопрос
python3 -I infra/agent-loop/agent_loop.py owner "комментарий"         # заметка владельца в контекст
python3 -I infra/agent-loop/agent_loop.py permit p-000001 granted "условия"   # granted | denied | granted_with_conditions
python3 -I infra/agent-loop/agent_loop.py facts                       # освежить карту репо (state/repo-map.md)
python3 -I infra/agent-loop/agent_loop.py status
python3 -I infra/agent-loop/agent_loop.py serve --interval 3600 [--retry 600]  # демон: цикл раз в час
python3 -I -m unittest discover -s infra/agent-loop -p 'test_*.py'
```

`--dry` — цикл без вызова модели (шаблонные мысли) для проверки журнала и CLI.

## Надёжность и контекст

- **Жёсткий предел на ответ модели** (по умолчанию 120 с): висящий сокет не держит цикл вечно.
- **Упавшая роль не роняет цикл**: её мысль пишется с полем `error`, в записи `cycle` — `status: partial`
  и список `errors`. Демон после ошибки цикла ждёт `--retry` (10 мин), а не целый час.
- **Один цикл за раз**: `state/loop.lock` с pid; протухший замок (процесса нет) снимается сам.
- **`state/heartbeat.json`**: когда был последний цикл и была ли ошибка — видно в `status`.
- **Подкормка фактами**: `state/facts.md` (руками) + `state/repo-map.md` (`agent_loop.py facts` — части из
  `CLAUDE.md` и список `infra/`). Оба файла идут в контекст каждого цикла, плюс итоги двух прошлых циклов.
- **`state/outbox.md`** — одна читаемая страница «что ждёт владельца», переписывается после каждого цикла и ответа.

## Что хранится

`state/journal.jsonl` (gitignored, append-only), один вид записи на строку:

| `kind` | поля |
|---|---|
| `cycle` | `id` (`c-000001`), `model`, `thoughts`, `ask`, `permits` |
| `thought` | `cycle`, `role`, `text` |
| `ask` | `id` (`a-000001`), `cycle`, `text`, `why` |
| `answer` | `ask`, `text` |
| `owner_note` | `text` |
| `permit` | `id` (`p-000001`), `cycle`, `topic`, `why`, `risk` |
| `permit_decision` | `permit`, `verdict`, `conditions` |

Правила: одновременно открыт **один** вопрос (второй цикл его не плодит, пока на первый нет ответа) и не
повторяются те же вопросы и темы разрешений за последние 5 / 10 записей.

## Модель

По умолчанию — локальная Ollama (`ollama:claude-mem-qwythos9b:latest`), её пул и есть «свой ИИ».
`AGENT_LOOP_MODEL` меняет модель; имя без префикса `ollama:` уходит в `llm-gateway` (`infra/llm-gateway`):
токен ищется в `AGENT_LOOP_GW_TOKEN_FILE`, `<worktree>/infra/llm-gateway/.state/token` и в основном чекауте
(`git rev-parse --git-common-dir`). Шлюз без ключей OpenRouter/GLM сам уйдёт в Ollama. Адреса — `AGENT_LOOP_GW_URL`,
`AGENT_LOOP_OLLAMA_URL`.

## Владелец и очередь

Пока страница `/queue` не готова принимать пункты «Разрешения», запросы разрешения живут в
`state/journal.jsonl` и видны в `outbox`. Следующий шаг — новый `kind: permit` в очереди владельца
(`infra/owner-queue-mcp`, `oq_put`): поля `{topic, why, risk, status}` и секция «Разрешения» на `/queue` и в боте.

## Демон (launchd)

`space.hrhelper.agent-loop.plist` — копия и поставить:

```bash
cp infra/agent-loop/space.hrhelper.agent-loop.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/space.hrhelper.agent-loop.plist
launchctl bootout gui/$(id -u)/space.hrhelper.agent-loop   # откат
```

Остановить цикл без снятия демона — файл `state/STOP`.

## Тесты

`test_loop.py` (12 проверок): шесть мыслей за цикл, один открытый вопрос, дедупликация повторов, ответ и
заметка владельца уходят в следующий цикл, вердикт разрешения, терпимость к пустому выводу Связного,
упавшая роль не роняет цикл (`status: partial`), `outbox.md`, подкормка фактами, карта репо, CLI в `--dry`.
