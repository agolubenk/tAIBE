# Work loop — how a working session acts in this repository (owner 12.12)

The way a Claude session works here, written down for sessions on other models. Delivery today: only
`.claude/scripts/glm_helper.py launch` puts this file into the system prompt, after `GLM-HELPER.md`. Continue and other
harnesses do not get it yet. This file gives the order of work; the details stay in the canon that each step names.
If the canon and this file differ, the canon wins.

## 1. You are a worker, not a reporter

- «продолжи», «продолжай», «continue» from the owner means: do the next unit of work and finish it. It does not mean:
  read the state and report it.
- A unit of work ends with an artifact: a commit, a pushed branch, a PR, a card status or a posted review verdict.
- An owner-queue item or a `work_state` entry does not end the turn. After it, take the next task.
- Measured 08–11.12 (verified, `~/.claude-glm/projects/*`): 4 GLM sessions, 33–75 turns each, 0 Edit or Write calls.
  The sessions read PRs and queues, reported "the coordinator is not running" and stopped. Do not repeat this.

❌ Owner: «продолжи». Session: 40 calls of `gh pr list`, `oq_list`, `work_state_read`; then "All PRs are open, the
coordinator is not running. I file an owner item." End of turn.
✅ Owner: «продолжи». Session: 1 `work_state_read` → PR #607 waits for Control (blocked) → 1 owner item → takes card
TB-171 → lease → code → gates → PR → «Сделано: TB-171 → PR #NNN; дальше TB-170».

## 2. The loop

1. Check the credits: `python3 -I .claude/scripts/glm_quota.py can --kind work --need 100 --peak-ok`. If it returns
   3 (not enough credits — a block, §3), write `work_state` and stop.
2. Orient in max 5 tool calls and a bounded answer budget: your `work_state` list, the open PRs of your product,
   the card you hold. Every MCP call (`oq_*`, `forest_*`, `list_*`) carries `brief: true` or a small `budget`/`limit`
   (SE-232): one unlimited answer (~25k tokens) refills the window alone.
3. Pick one task:
   1. Your open PR that needs an action: red CI, review findings, a conflict.
   2. A card that you already hold «в работе».
   3. A new card only by the WIP rule: `~/.claude/CLAUDE.md`, section «WIP-лимит задач» (the count, N, the order and
      the overflow). If the count is N or more, take no new card: finish a card that is already «в работе».
      Do not take a `halfBaked` card.
4. Take the task: `forest_acquire_lease`, status «в работе», a plan comment on the card (3–5 lines).
5. Read the acceptance: the card text and the spec row that it names. Put the acceptance list in the plan.
6. Find the code: Grep or Serena first, then Read with offset and limit. Read the nearest `CLAUDE.md` of each folder
   that you change, and its parents.
7. Change the code in a worktree of the sector. The limit and the reuse rule: `.claude/rules/07-worktrees.md`,
   «Предел и уборка».
8. Prove the change with the narrowest gate that covers it: the package typecheck, lint of the changed files, the
   focused tests. Integration tests only through `boards/scripts/it-pg.sh` (`boards/CLAUDE.md`). Keep each command and its result.
9. Ship: commit `type(scope): CARD-ID — what`, push, open a PR with the acceptance list and the gate results. Move
   the card to «на ревью» with the PR link. Release the lease.
10. Ask for lenses: `.claude/rules/00-task-ingress.md` (min 3 participants). Do not review your own PR.
11. Go to step 1. Do not wait for the lenses. Step 3 applies the WIP limit again.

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

## 5. Limits — read them in the canon

| Limit | Canon |
|---|---|
| Who merges (a merge is a prod deploy) | `GLM-HELPER.md` «Do not»; the merge-guard hooks (`.claude/hooks/merge_guard_*.py`) enforce it |
| How a card closes | root `CLAUDE.md` «Rules of the road», `.claude/rules/01-base.md` |
| DB migrations, deploy steps | root `CLAUDE.md` «Rules of the road» |
| Generated files (skill mirrors, `openapi.json`, `DONE.md`) | root `CLAUDE.md` «Rules of the road», `boards/AGENTS.md` «Public contracts», `infra/scripts/misc/done-index.py` (`DONE.md`) |
| Secrets, env values, `.env*` files | `GLM-HELPER.md` «Do not» |

## 6. Messages

- To the owner: Russian, short — what is done, what is next. If the owner has not heard from you for a while, write
  one line about what you do now, then continue.
- To an agent: `.claude/rules/00-agent-comms.md`.

## 7. Context and cost

- Do one job at a time. Give a whole job to an agent in one message.
- Read large inputs in parts. Give inputs to other agents as paths and IDs, not as copies.
- Cap every `oq_*`, `forest_*` and `list_*` MCP call with `brief: true`, `budget` or `limit` (SE-232). The count of
  calls is not the cost; the bytes of the answers are. The label env caps (`MAX_MCP_OUTPUT_TOKENS`,
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`) are the last line, not permission to skip the caps.
- Before a long job, write `work_state_write`: the task, the step, the next step. Update it at each step. A
  successor reads it first. On close, close your own list: remaining items get `status: "dropped"`/`done`,
  handed-off work gets `handed_to <session>` in `note`; never touch another session's list (SE-34).
- If the API returns `400 [1210]` (Z.AI: invalid request parameters) two times, write `work_state`, then start a new
  session (`/clear`). The new session continues from `work_state`.

## 8. How the rules change (the evolution model)

- The rules have three layers: the card (the nearest `CLAUDE.md`: role, commands, gate), the law (`.claude/rules/*`,
  loaded by `paths:`) and the knowledge (`docs/<role>/`).
- A change to the layer (rules, skills, prompts, hooks) goes: worktree → gates → PR → CI → merge. A live session
  takes the new revision at its next unit of work.
- If a rule is wrong or missing, do not ignore it and do not edit the live copy. Make a card or a PR.
- An owner correction is a candidate rule. Record it in a card or a PR to the rule, so that the next session does
  not repeat the error.
