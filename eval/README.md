# eval — measurement & ops pipeline for an AI session team

Evaluates how a long-lived team of AI coding sessions spends money and attention, and runs its day-to-day ops. Pure Python 3 standard library — no external dependencies.

| Dir | What |
|---|---|
| `nerve/` | Watchdog daemon: GitHub / owner-queue / system / budget sources, quorum between roles, circadian modes (day/evening/night). |
| `swarm/` | Egress orchestration for the session swarm. |
| `conveyor/` | Cyclic conveyor of product tasks: open t-boards cards + module audits → Capy threads (12 on the Mac, 36 in the cloud) → PRs, optional GLM review with headroom gate — [`conveyor/README.md`](conveyor/README.md). |
| `pipeline/` | Capsule handoffs (author → review lenses), `genome/` configs (roles, boards, plan). |
| `evolve/` | Versions of the layer: L1 token budget (`catalog.py`), duplicate facts (`dupes.py`), A/B verdicts and their nightly run — [`evolve/README.md`](evolve/README.md). |
| `router/` | Task-class advisor (`advise.py`: class → tier → model and harness, SE-244). |
| `tools/` | `spend.py` (team spend at API prices: session × day, role, product, context window bands — see «Spend» below), `prices.py` (the one API price table for `eval/`), `transcript.py` (where transcripts live, how to read them), `wake_anatomy.py` (what wakes a session, what it costs), `context_audit.py`, `audit_compare.py` (два отчёта `context_audit --json` рядом — день против базы, SE-39), `call_purpose.py`, `spawn_session.sh` + `lineage.py` (predecessor retires itself after the successor's ack), `reap_sessions.sh` (list finished sessions; `--kill` is the owner's; `--auto` — safe auto-cleanup, dry by default, acts only under the owner's launchd agent `reaper_launchd.sh`, `--auto --summary` — a readable day summary), Terminal windows of `spawn_session.sh` close themselves after `claude` exits 0 and a 10 s countdown (Enter keeps)., `ctx_budget.py` (live window budget of a session: `next`/`done`/`status`, daily `learn` → `~/.claude/ctx-budget/params.json`; hook `context-threshold.py`). |
| `data/` | Measurements: wake anatomy runs, cost audits per team wave. |
| `reports/`, `shadow/` | Lens reports; shadow-mode watchdog probe. |
| `context/` | Background: the evaluated [supertick](https://github.com/denizen24/supertick) approach (excerpt in `context/supertick-src/`, MIT) and team notes. |
| `board/`, `prompts/`, `t-boards/` | Plan cards, prompts, board-side architecture notes. |

Deep docs (RU): [EVALUATION.md](EVALUATION.md) — supertick applicability verdict · [ADVANTAGES.md](ADVANTAGES.md) · [HANDOFF-2026-10-28.md](HANDOFF-2026-10-28.md) — current team handoff · [Dev4dev — инженерный контур](Dev4dev%20%20итоговая%20архитектура%20и%20оптимизация%20инженерного%20контура.md).

## Tests

From the repo root, Python ≥ 3.10:

```bash
make check-eval    # products.py render --check, all unittest suites, genome build --check
```

The suites: `eval/nerve`, `eval/pipeline` (+ `reflex`, `genome`), `eval/swarm`, `eval/conveyor`, `eval/evolve`,
`eval/router`, `eval/shadow`. CI runs the same (`.github/workflows/eval-ci.yml`). Tool tests `eval/tools/test_*.py` run as scripts in
`.github/workflows/layer-ci.yml` (and `make check-layer`).

## Spend (GL-1)

`python3 -I eval/tools/spend.py --hours 24 [--json out.json] [--attribution [--prs file]]` — read-only, no LLM. It
reports $ at API prices per session × local day × product, with role, lineage and registry key from the first message of the session, product of each call
by `budget.Products` (the same function as the Nerve window share, SE-66: cwd under a `repo_root` of
`instances/*.json`, else the session folder), context median / p90, context window bands (≤ 250K, 250–500K, 500K–1M, > 1M) as shares of calls
and $, cold calls, compactions and the first call. Subagent calls count in the parent session; a request copied into
a resumed session counts once. Sessions without a role go to «прочее». Metric definitions are in the docstring of
`spend.py`. `--attribution` (PR 2, `attribution.py`) adds the target of each call — a PR (lens window `gh pr view N` …
`gh pr comment N`, then the `forest_set_work_state` branch or card), a card, or «не отнесено» (the Nerve label); the PR
list comes from `gh pr list --state all --limit 1000` per `github.repo` of `instances/*.json` (`--prs` — a file, for
tests), and with it `merged` — PRs merged in the window, the denominator of «$ per merged PR». Rules are in the
docstring of `attribution.py`. Nightly (PR 3, `eval/evolve/daily_steps.py` `spend_night`): yesterday 00:00–24:00
with `--attribution` into `~/.claude/evolve/spend/<day>.json` (60 days kept, ≈ 30 KB a day) and one line to the
tAIBE coordinator in the Nerve (kind `report`): $, calls, $ per merged PR against the ≈ $20 target, shares PR / cards /
«не отнесено», products against the 60/40 decision, context per call (reference only), window bands. The weekly table
on the GL-1 card is the next step of the plan.

## Трассовая проверка (SE-104)

`eval/tools/trace_check.py` разбирает записанные транскрипты Claude Code (JSONL, блоки `tool_use`) на stdlib, без вызовов
модели: для каждого случая набора SE-48 — ожидаемые, запрещённые и допустимые лишние вызовы инструментов (`cases.jsonl`:
`id`, `expect`, `forbid`, `extra_ok`); итог — доля прогонов, нарушивших трассу, вход в фитнес `ab.py`.
Принцип — agno `ReliabilityEval` (Apache-2.0, `eval/reliability.py:80`); код не копируется.

## Runtime state

`nerve/state/` and `swarm/state/` hold live daemon state (journals, locks, logs) and are gitignored — they are created on first run and never committed.
