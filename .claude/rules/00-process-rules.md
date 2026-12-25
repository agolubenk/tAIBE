# Process rules (IDEA-13, 20, 54)

## Waiting subscription

- Open an idle subscription (`notify_when_idle`, an idle Monitor) only for one named expected result; remove it after.
- Do not open an idle subscription without a named result.

## Live facts

- Do not copy the head SHA of an open PR or a card status into text files (role state, handoff, notes).
- Give the PR or card link; read the live value (`gh pr view`, the board).

## Positive control

- A regression test fails in the target assertion before the fix, not on an import or a module load error.
- A shell-script test checks the return code and the step marker; pass the test's own parameters by flag, not by env.
