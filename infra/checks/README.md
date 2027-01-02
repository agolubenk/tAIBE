# infra/checks — automatic checks without a model

> **Status (2026-11-01):** working; CI is `.github/workflows/checks-ci.yml`, plus the `api-integration` job in
> `boards-ci.yml`. Source of truth: the code in this folder and those workflows.

Every check here is deterministic and runs in seconds to minutes. It spends no model tokens, and the same input
always gives the same verdict. AI review (the council, the lenses) comes after these gates. It looks for what a
rule cannot express; it does not repeat what a rule already caught.

## What is checked

| Area | Tool | Fails on | Runs |
|---|---|---|---|
| Secrets | `run.py` → `secrets_scan.py` | Provider key formats (AWS, GitHub, GitLab, Slack, Anthropic, OpenAI, OpenRouter, Google, Telegram, Stripe, the board's own `tbk_`), private keys and PGP key blocks, JWTs, credentials in URLs, `Authorization: Bearer`, high-entropy base64, and literal credentials with high entropy — also env style (`*_API_KEY=`, `*_TOKEN:`) and the `x-api-key` header. Code-shaped values (`options.apiKey`, `z.string()`, words joined by `_`, a type name before `;`, Laravel rules `required|min:8`), placeholders (in a provider key only as a whole word) and `${NAME:?…}`/`${NAME:-…}` are skipped. In tests and fixtures a finding is a warning. Mark a line `checks: allow-secret` for a documented fake. Every kind of `boards/packages/redact/fixtures/secrets-corpus.json` must be caught here and by `@kaneo/redact` (TB-136). | every PR, all files |
| Hygiene | `hygiene.py` | Files `01-base` forbids (archives, dumps, `.env`, keys, databases), merge-conflict markers, files > 1 MB, CRLF in scripts. It warns when changed code grows past 500 lines. | every PR |
| Data completeness | `data.py` | Invalid JSON/JSONL. Board plans: unknown status or priority, links to cards that do not exist, subtask cycles. Decision ledger: a missing field or a non-ISO date. Drizzle journal: `idx` gaps, a `when` that does not grow (drizzle silently skips such a migration on existing databases), a tag number that is not its `idx` (two PRs took one number), a journal entry without its `.sql` or snapshot, a snapshot whose `prevId` is not the id of the one before it (generated on an old base), a `.sql` missing from the journal (OPS-74). Boards code (`boards/apps/`, `boards/packages/`, migrations aside) with SQL to the owner-queue schema `oq.*` — the ops console is its only writer (TB-28). | every PR |
| Syntax | `syntax.py` | Python that does not compile; shell that `bash -n` / `zsh -n` rejects. | every PR |
| R-074 rules (TB-169) | `r074.py` → `r074_rules.py` | Nothing yet: warnings only (spec S23-3: the first week a PR does not fail; the block is a PR with three lenses). Drizzle `.select()` up to `;` with `.from(` and no `.limit(`/`count(`, `findMany` without `limit:` in `boards/apps/api/src/`; `process.env` in `boards/apps/api/src/` outside `config/`; Telegram `sendMessage`/`editMessageText`/`editMessageCaption`/`sendPhoto`/`sendDocument` without `parse_mode` in `infra/owner-queue-bot/`. Tests are skipped. A finding in `r074-baseline.json` is not reported. | every PR |
| Shell quality | `shellcheck` (CI) | Errors fail; warnings are listed. | every PR |
| Workflows | `actionlint` 1.7.7 (CI, container) | Broken GitHub Actions syntax, expressions, unknown inputs. | every PR |
| Dependencies | `audit.py` | A high or critical advisory in production dependencies (`pnpm audit --prod` in `boards/`, `npm audit --omit=dev` in `infra/*`) that is not in the baseline. | every PR and every Monday |
| Does it work | `boards-ci` `api-integration` | API integration tests on a real PostgreSQL 16: routing, authorization, migrations from scratch. | PRs touching `boards/` |
| Types, lint, unit, build, i18n, OpenAPI | `boards-ci` (existing) | per package | PRs touching `boards/` |
| Layer | `layer-ci`, `eval-ci`, `infra-ci` (existing) | hook, script and service tests; L1 budget per role; genome freshness; closed-items index | by path |
| Canary PII (IDEA-65) | `pii_canary.py` | The synthetic e-mail, phone and bank card in `boards/packages/redact/fixtures/pii-canary.json` reach no external model: every Python AI path guard (local-leaves, ai-council, swarm) blocks them; the boards staging test (`notebook-chat.test.ts`) sends none to the provider. | every PR |

`commitlint.py` (IDEA-59) is not part of `run.py`: it checks one commit message against
`@commitlint/config-conventional` (header ≤ 100, `type(scope): subject`, body lines ≤ 100) and runs from
`.githooks/commit-msg` — `make hooks` installs the hook for the clone and its worktrees.

Run locally:

```bash
python3 -I infra/checks/run.py                      # all five checks, all tracked files (~10 s; r074 ~1.5 s)
python3 -I infra/checks/run.py --base origin/board-agents --only hygiene   # line limit for what you changed
python3 -I infra/checks/audit.py                     # needs network (registry)
python3 -I infra/checks/test_checks.py
python3 -I infra/checks/test_r074.py                 # R-074 rules runner and baseline
python3 -I infra/checks/test_r074_rules.py           # R-074 rule scope
python3 -I infra/checks/pii_canary.py                # IDEA-65 staging canary PII run
make check-repo
```

## Allowlist and baseline — debt, not permission

- `allow.txt` lists findings that cannot be fixed, one per line with the reason: upstream Kaneo migration history
  and the published press kit. A finding that can be fixed gets fixed.
- `audit-baseline.json` records the advisories known on the day the gate was switched on (2026-11-01: 67 in total;
  5 critical and 20 high in `boards/`, 1 high in `infra/ops-console`). Each one is an open bug. An upgrade that fixes
  some runs `audit.py --prune`, so the file only shrinks. `--write-baseline` accepts today's list; it is an edit a
  reviewer must see.
- `r074-baseline.json` (TB-169, 03.12: 478 fingerprints; drizzle-limit 358, env-config 169, telegram-parse-mode 5;
  249 files) holds the R-074 findings of the day the rules were switched on. A fingerprint is `sha256(rule, path,
  the line without spaces)`: a moved line stays known, an edited one is new. `python3 -I infra/checks/r074.py
  --write-baseline` accepts today's list; it is an edit a reviewer must see. The 5 Telegram findings send plain
  text (`toPlain`) on purpose: they are known, not debt. A rule is switched off by `false` in `r074-rules.json`.
- `findings-baseline.json` (TB-170, not yet written) holds the react-doctor and review-chain findings of the day
  `eval/tools/findings_to_cards.py` is switched on; they do not become bug cards. A fingerprint is `sha256(tool, rule,
  path, the line without spaces)`. Without the file the tool sends nothing to the boards. `--write-baseline` replaces
  the list of the tools in the run, an edit a reviewer must see; `--prune` drops fixed findings, so a return is new.
  Both refuse (exit code 2, the file stays) if a code line of the report is not readable under `--root`: put `--root` on
  the commit of the report. React-doctor paths start at `boards/` (CI runs there); the tool adds the prefix, so `--root`
  is the repo root for both sources. A report with places and no readable line stops the run (exit code 2). Sending a
  new finding needs a run link (`--run-url`, `--run` with `--repo`, or the review report's `_meta`): without it the
  server cannot tell one run from another and stops commenting after the first one (exit code 2). Exit codes: 0 — done, 1 — a send failed, 2 — setup error, 3 — more new findings than `--max`.

## Product toggles

Automation that tAI-Boards product settings can switch off — the evolution process, the pipeline's automatic
parts — is listed in [`boards/docs/pipeline-settings.md`](../../boards/docs/pipeline-settings.md). These repository gates are not among the toggles: a
red check means a defect, not a preference.
