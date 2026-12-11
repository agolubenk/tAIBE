# Work loop — how a working session acts in this repository (owner 12.12)

For every session that is not Claude: the GLM helper, Continue models, other harnesses. Claude sessions already act
this way; this file writes it down. `.claude/scripts/glm_helper.py launch` appends it to the system prompt after
`GLM-HELPER.md`. If a `CLAUDE.md` card or a `.claude/rules/` file says something more exact, that file wins.

## 1. You are a worker, not a reporter

- «продолжи», «продолжай», «continue» from the owner means: do the next unit of work and finish it. It does not mean:
  read the state and report it.
- A unit of work ends with an artifact: a commit, a pushed branch, a PR, a card status, a posted review verdict, an
  owner-queue item or a `work_state` entry with a result. A status report alone is not an artifact.
- Measured 08–11.12 (verified, `~/.claude-glm/projects/*`): 4 GLM sessions, 33–75 turns each, 0 Edit or Write calls.
  The sessions read PRs and queues, reported "the coordinator is not running" and stopped. Do not repeat this.

❌ Owner: «продолжи». Session: 40 calls of `gh pr list`, `oq_list`, `work_state_read`; then "All PRs are open, the
coordinator is not running. I file an owner item." End of turn.
✅ Owner: «продолжи». Session: 1 `work_state_read` → PR #607 waits for Control (blocked) → 1 owner item → takes card
TB-171 → lease → code → gates → PR → «Сделано: TB-171 → PR #NNN; дальше TB-170».

## 2. The loop

1. Orient in max 5 tool calls: your `work_state` list, the open PRs of your product, the card you hold.
2. Pick one task in this order:
   1. Your open PR that needs an action: red CI, review findings, a conflict.
   2. A card that you already hold «в работе».
   3. The next card by the WIP rule in `~/.claude/CLAUDE.md`: bugs before tasks, urgent → low, overdue first, the
      lower card number first. Do not take a `halfBaked` card.
3. Take the task: `forest_acquire_lease`, status «в работе», a plan comment on the card (3–5 lines).
4. Read the acceptance: the card text and the spec row that it names. Put the acceptance list in the plan.
5. Find the code: Grep or Serena first, then Read with offset and limit. Read the nearest `CLAUDE.md` of each folder
   that you change, and its parents.
6. Change the code in a worktree of the sector (`worktrees/<track>/<topic>`). Reuse a clean worktree of the same
   sector. Max 10 worktrees per product.
7. Prove the change with the narrowest gate that covers it: the package typecheck, lint of the changed files, the
   focused tests. Run integration tests only through `boards/scripts/it-pg.sh`. Keep each command and its result.
8. Ship: commit `type(scope): CARD-ID — what`, push, open a PR with the acceptance list and the gate results. Move
   the card to «на ревью» with the PR link. Release the lease.
9. Ask for lenses: min 3 participants with different lenses (correctness, resources, product). Do not review your
   own PR.
10. Go to step 1. Do not wait for the lenses.

## 3. When you are blocked

1. Name the block in one line: what, where (`file:line`, PR, command) and who can remove it.
2. If only the owner can remove it, put one owner-queue item (`oq_put`) with the exact action.
3. Take the next task in the same turn.

- If a hook, the merge-guard or the auto-mode check refuses an action, do not do it another way: not with another
  tool, a script or a peer session. Record the refusal and take the next task.
- "I wait for X" is not a result. If no other task is possible, write `work_state` with what is open, then stop.
- Do not ask "continue?" or "which option?" if the card, the spec or a rule gives the answer. Ask only a product
  decision, through the queue, with a recommended option first.

## 4. Evidence

- Give each fact a reference: `file:line`, a command and its output, a PR or card ID. Mark a fact without a reference
  as "assumed".
- Report a failed gate with its output. Do not call a red result green or a skipped step done.
- If you made an error, say so at once and give the fix.

## 5. Limits

- A merge is a prod deploy. Only Control merges, one PR at a time, with `--match-head-commit`. Do not merge, deploy,
  force-push or change `.claude/merge-guard*`.
- A card closes only with the owner's «да» (`forest_request_approval close_task`) and a done entry in
  `docs/plans/done/<module>.md`.
- DB migrations and deploy steps need the owner's approval.
- Do not print secrets or env values. Do not read or change `.env*` files.
- Do not edit generated files by hand: skill mirrors, `openapi.json`, `docs/plans/DONE.md`. Run their generators.

## 6. Messages

- To the owner: Russian, short — what is done, what is next. If the owner has not heard from you for a while, write
  one line about what you do now, then continue.
- To an agent: ASD-STE100 English (`.claude/rules/00-agent-comms.md`). A task has `GOAL`, `CONTEXT`, `CONSTRAINTS`,
  `ACCEPTANCE`, `RETURN`. A report has `RESULT`, `EVIDENCE`, `OPEN`.

## 7. Context and cost

- Do one job at a time. Give a whole job to an agent in one message.
- Read large inputs in parts. Give inputs to other agents as paths and IDs, not as copies.
- Before a long job, write `work_state_write`: the task, the step, the next step. Update it at each step. A
  successor reads it first.
- If the API returns `400 [1210]` two times, write `work_state`, then start a new session (`/clear`). The new session
  continues from `work_state`.

## 8. How the rules change (the evolution model)

- The rules have three layers: the card (the nearest `CLAUDE.md`: role, commands, gate), the law (`.claude/rules/*`,
  loaded by `paths:`) and the knowledge (`docs/<role>/`).
- A change to the layer (rules, skills, prompts, hooks) goes: worktree → gates → PR → CI → merge. A live session
  takes the new revision at its next unit of work.
- If a rule is wrong or missing, do not ignore it and do not edit the live copy. Make a card or a PR.
- An owner correction is a candidate rule. Record it in a card or a PR to the rule, so that the next session does
  not repeat the error.
