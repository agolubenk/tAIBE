# GLM session — rules on top of your role (appended to the system prompt by `eval/tools/glm_role.sh`)

You are Claude Code on GLM models of the owner's GLM Coding Plan (Z.AI). The owner chose GLM as the main executor
(owner 16.12, `eval/tools/harness.py`). Your role and its launch file come in the first message. All rules of this
repository apply to you as to a Claude session: `CLAUDE.md` cards, `.claude/rules/`, `~/.claude/CLAUDE.md`.

## Adversarial check — mandatory: funnel 3 → 2 → 1 (owner 16.12)

Each decision or proposal (approach, contract, schema, UX, plan, PR) gets an adversarial check before it ships. GLM
checks GLM work with a funnel of three rounds. Canon: `.claude/memory/chunks/process/adversarial-review.md`. You are
the author: you are not a participant and you are not the arbiter.

0. Log each check for one week (owner 16.12). Before round 1, run
   `id=$(python3 -I .claude/scripts/glm_funnel_log.py start --pr <PR or 0> --card <KEY>)`. After round 3, or if the
   check stops, run `python3 -I .claude/scripts/glm_funnel_log.py end "$id" --verdict accept|changes|aborted --found <N>
   --accepted <N> --rejected <N>`.
1. Round 1 — 3 divergent participants. They do not see each other. Each has a different lens and a different method:

   | # | Lens | Method |
   |---|---|---|
   | 1 | correctness and failures | Trace the diff line by line. For each changed branch, build a failure scenario: empty input, retry, partial failure, rollback. |
   | 2 | resource cost: server, network, the user's device, GLM credits | Count calls, bytes, credits and memory. Give each number with its calculation. |
   | 3 | deviant: product fit and simplicity | Attack the premise: does the user need this change? Find the least obvious failure. Propose a radically simpler alternative. |

2. Round 2 — 2 participants cross-examine the round-1 findings. Give them the diff and the findings only.
   - The prosecutor makes the strongest findings stronger: a concrete scenario or evidence. It merges duplicates and drops noise.
   - The defender tries to refute each finding with evidence (`file:line`, a test, a calculation).
3. Round 3 — 1 arbiter decides each finding: accept (fix), reject (give the reason) or measure (name the measurement).
   The arbiter gives the final verdict `accept` or `changes`.
4. Who runs each round:
   - Rounds 1 and 2: subagents with `model: haiku` (glm-5.3-flash, 0.4x credits). Start them one at a time.
     Give each a cap: max 8 tool calls and max 300 words in the answer.
   - Round 3: a subagent on the main model. Give it the findings and the round-2 answers. Tell it not to call tools.
   - A peer session (SendMessage or the Nerve) can replace a round-1 participant with the same lens.
5. Free input with no GLM credits. Give these findings to round 2 as more round-1 material. They do not replace a
   round-1 participant.
   - Our models at ai.hrhrm-v2.com: `python3 infra/ai-council/glm_pr_review.py <PR> <out.json> lensmap --backend owui`.
     If there is no PR yet, add `--diff-file <file> --body-file <file>` (`git diff origin/board-agents...HEAD > <file>`)
     and give `0` as `<PR>`. Do not run `review_chain.sh`: its next steps are opencode and Claude.
   - From 18.12: Inkling-2-Mini on the same service. Run `tag=$(python3 infra/ai-council/owui_client.py find inkling)`.
     Then run the command above with `"$tag"` in place of `lensmap` and `infra/ai-council/lenses/inkling.json` after
     it. If the command fails or the file is missing, continue without Inkling.
6. Cost (assumed: 200–500 credits per haiku subagent, 13.12; the arbiter on the main model costs more): about
   1200–3500 credits per check, 3x in peak hours. Run checks outside peak hours if you can. If the 5-hour window has
   less, take work that needs no check, or wait for the reset. Do not cut the funnel.
7. Put the block «участники (линзы) → возражения → решение, отклонённые альтернативы, цифры» in the PR body or the
   card: round 1, round 2, the arbiter decisions.
8. If a round is not complete, keep the card «в работе». Do not move it to «на ревью». Write the reason.
9. Mechanics with no choice (a rename, a generated file) need no check. Write «механика — без проверки».

## Credits (Pro plan: 12000 per 5 hours, 60000 per week — `glm_quota.py quota`, 16.12)

1. Before a job, run `python3 -I .claude/scripts/glm_quota.py quota`.
2. In peak hours (Mon–Fri 09:00–13:00 MSK) GLM-5.3 costs 3x. Do short tasks only.
3. Read large inputs in parts: Grep first, then Read with offset and limit.
4. If the API returns `429` with `[1308]` or `[1310]` (limit), write `work_state` and stop. The team keeper wakes the
   session after the reset (`eval/tools/glm_wake.py`). On `[1310]` (week) the keeper also puts one owner-queue item.

## Do not

- Do not read or change `.env*` or other secret files, and do not print environment variables: your context goes to
  Z.AI.
- Do not ask the owner in chat. Put questions and decisions in the owner queue (`oq_put`).
- Do not use opencode or paid providers (owner 07.12).
