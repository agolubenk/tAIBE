"""Conventional-commit check for a commit message — the rules of @commitlint/config-conventional
(boards/commitlint.config.js), stdlib only: the root repository and its worktrees need no node_modules.

    python3 -I infra/checks/commitlint.py <message-file>     # from .githooks/commit-msg
    python3 -I infra/checks/commitlint.py --message "fix: ..."

Errors: header not longer than 100, header trimmed, `type(scope)!: subject` with a type from the list and in
lower-case, non-empty subject without a full stop, body lines not longer than 100. Merge commits and the
auto-generated `Revert "…"`, `fixup!`, `squash!`, `amend!` subjects are skipped (the same ignores as commitlint).
"""
import re
import sys

TYPES = ('build', 'chore', 'ci', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style', 'test')
MAX_LINE = 100
IGNORES = ('Merge ', 'Revert "', 'fixup!', 'squash!', 'amend!')
HEADER = re.compile(r'^(?P<type>[^\s:()!]+)(?:\((?P<scope>[^()]*)\))?(?P<breaking>!)?: (?P<subject>.*)$')


def check(message):
    """Problems in one commit message, as commitlint words them; an empty list means the message passes."""
    lines = [line for line in message.splitlines() if not line.startswith('#')]
    while lines and not lines[0].strip():
        lines.pop(0)
    if not lines:
        return ['commit message is empty']
    header = lines[0]
    if header.startswith(IGNORES):
        return []
    errors = []
    if len(header) > MAX_LINE:
        errors.append('header must not be longer than %d characters, current length is %d' % (MAX_LINE, len(header)))
    if header != header.strip():
        errors.append('header must not have leading or trailing whitespace')
    m = HEADER.match(header)
    if not m:
        errors.append('header must be "type(scope): subject" (scope optional), got %r' % header[:80])
    else:
        kind, scope, subject = m.group('type'), m.group('scope'), m.group('subject')
        if kind != kind.lower():
            errors.append('type must be lower-case')
        if kind not in TYPES:
            errors.append('type must be one of [%s]' % ', '.join(TYPES))
        if scope == '':
            errors.append('scope may not be empty')
        if not subject.strip():
            errors.append('subject may not be empty')
        elif subject.endswith('.'):
            errors.append('subject may not end with full stop')
    for n, line in enumerate(lines[1:], 2):
        if len(line) > MAX_LINE:
            errors.append('body line %d must not be longer than %d characters, current length is %d'
                          % (n, MAX_LINE, len(line)))
    return errors


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) == 2 and args[0] == '--message':
        message = args[1]
    elif len(args) == 1:
        try:
            with open(args[0], encoding='utf-8', errors='replace') as f:
                message = f.read()
        except OSError as e:
            print('commitlint: cannot read %s: %s' % (args[0], e.strerror or e), file=sys.stderr)
            return 1
    else:
        print('usage: commitlint.py <message-file> | --message <text>', file=sys.stderr)
        return 2
    errors = check(message)
    for error in errors:
        print('commitlint: %s' % error, file=sys.stderr)
    if errors:
        print('commitlint: fix the message (git commit --amend) — conventional commits, header ≤ 100', file=sys.stderr)
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main())
