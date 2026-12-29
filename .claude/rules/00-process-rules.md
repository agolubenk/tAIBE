# Process rules (IDEA-13, 20, 54, 59)

## Waiting subscription

- Open an idle subscription (`notify_when_idle`, an idle Monitor) only for one named expected result; remove it after.
- Do not open an idle subscription without a named result.

## Live facts

- Do not copy the head SHA of an open PR or a card status into text files (role state, handoff, notes).
- Give the PR or card link; read the live value (`gh pr view`, the board).

## Positive control

- A regression test fails in the target assertion before the fix, not on an import or a module load error.
- A shell-script test checks the return code and the step marker; pass the test's own parameters by flag, not by env.

## Minimal config diffs (IDEA-59)

- Edit a config (`mcp.json`, `settings.json`, `*.json` under `infra/`, `.claude/`) as text: change only the lines
  the task needs. Never round-trip it through `json.load`/`json.dump` — that reformats the whole file, and the
  reviewer cannot see the one block that changed.
- After editing a config, look at `git diff --stat` for it: hundreds of changed lines for one block means the file
  was rewritten — revert and make the text edit.

## Commit messages (IDEA-59)

- A commit is `type(scope): subject` with a type from `@commitlint/config-conventional` (build, chore, ci, docs,
  feat, fix, perf, refactor, revert, style, test), header ≤ 100 characters, no full stop at the end of the subject.
- `.githooks/commit-msg` checks it before the commit exists: `make wt-add` installs the hook (`core.hooksPath`),
  once per clone — or `make hooks`; a long or malformed header is fixed with `git commit --amend`, not after push.

## Конвейер (conveyor)

- Конвейер — модуль `conveyor` общего обхода модулей (`eval/conveyor`, конфиг — `eval/conveyor/config.json`).
- Отчёт цикла конвейера несёт строку «что улучшено в самом конвейере: …»; поток, заметивший улучшение в
  `eval/conveyor`, пишет её в отчёт — конвейер тоже объект эволюции.
