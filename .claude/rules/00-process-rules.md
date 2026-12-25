# Process rules — waiting, live facts, positive control

## Waiting subscription (IDEA-13)

- Open an idle subscription (`notify_when_idle`, an idle Monitor) only for one named expected result.
- Remove the subscription after that result.
- Do not open an idle subscription without a named result.

## Live facts (IDEA-20)

- Do not write the head SHA of an open PR or a card status into text files: role state, handoff, work_state, notes.
- Write the PR link and the card link. Read the live value (`gh pr view`, the board card).

## Positive control (IDEA-54)

- A new regression test fails in the target assertion before the fix, not on an import or a module load error.
- A shell-script test checks the return code and the marker of the reached step.
- Pass test parameters as flags, not through env: an empty variable silently clears the path.
