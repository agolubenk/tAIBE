"""TB-23 S23-3 (TB-169): rules of R-074 for tAIBE — deterministic checks without a model (owner d-taibe-abide-1411 = A).

Contract for leaf L1 (`docs/specs/local-leaves.md`, v0.6). Tests: `infra/checks/test_r074_rules.py`. Pure functions:
no file, no network. A hit is a tuple (line, message); line numbers start at 1. Rules (spec phase-c-stage2.md §3):

| Rule | What it finds | Where |
|---|---|---|
| drizzle-limit | a Drizzle select or findMany without a row limit (R-074 (2)) | `boards/apps/api/src/**.ts` |
| env-config | `process.env` outside the config module (R-074 (4)) | `boards/apps/api/src/**.ts`, not `config/` |
| telegram-parse-mode | a Telegram send or edit call without `parse_mode` (R-074 (7)) | `infra/owner-queue-bot/**` |

Test files (`is_test`) are out of scope for all rules.
"""
import re

RULES = ("drizzle-limit", "env-config", "telegram-parse-mode")
API_SRC = "boards/apps/api/src/"
CONFIG_DIR = "boards/apps/api/src/config/"
BOT_DIR = "infra/owner-queue-bot/"
TG_CALL = re.compile(r"\.call\(\s*['\"](sendMessage|editMessageText|editMessageCaption|sendPhoto|sendDocument)['\"]")
SELECT = re.compile(r"\.select(?:Distinct)?\(")
FIND_MANY = re.compile(r"\.findMany\(")


def is_test(path):
    """True if `path` is a test file: it has ".test." or ".spec." in it, or a part "__tests__", "test" or "tests"
    (parts = path.split("/")[:-1], the folders)."""
    raise NotImplementedError


def in_scope(rule, path):
    """True if the rule checks the file `path`. An unknown rule -> ValueError(f"unknown rule: {rule}").

    - "drizzle-limit": path starts with API_SRC, ends with ".ts", and is not a test.
    - "env-config": the same as "drizzle-limit", and path does not start with CONFIG_DIR.
    - "telegram-parse-mode": path starts with BOT_DIR, ends with ".js", ".mjs" or ".ts", and is not a test.
    """
    raise NotImplementedError


def line_of(text, index):
    """The line number of the character at `index`: text.count("\\n", 0, index) + 1."""
    raise NotImplementedError


def call_args(text, start):
    """The text of a call's arguments: from `start` (the index just after an opening "(") up to, not including, its
    matching ")". Count only "(" (+1) and ")" (-1), starting at depth 1; quotes and comments are not parsed. If no
    ")" brings the depth to 0, return text[start:].

    Example: call_args("f(a, g(b)) + 1", 2) == "a, g(b)".
    """
    raise NotImplementedError


def env_hits(text):
    """A hit (line, "process.env outside the config module") for each line that has "process.env", except a line
    whose text without the leading spaces starts with "//", "/*" or "*" (a comment line). One hit per line."""
    raise NotImplementedError


def telegram_hits(text):
    """A hit for each match m of TG_CALL whose call arguments do not have "parse_mode":
    args = call_args(text, m.start() + len(".call(")); hit = (line_of(text, m.start()),
    f"Telegram {m.group(1)} without parse_mode"). In the order of the text."""
    raise NotImplementedError


def drizzle_hits(text):
    """The hits of both kinds, sorted by line (a stable sort: at the same line, the order of the text).

    1. For each match m of SELECT: st = the text from m.start() up to, not including, the first ";" after m.start()
       (no ";" -> to the end of the text). A hit (line_of(text, m.start()), "Drizzle select without .limit()") if
       ".from(" is in st, ".limit(" is not in st, and "count(" is not in st (an aggregate gives one row).
    2. For each match m of FIND_MANY: args = call_args(text, m.end()). A hit (line_of(text, m.start()),
       "Drizzle findMany without limit") if "limit:" is not in args.
    """
    raise NotImplementedError


def hits(rule, text):
    """The hits of one rule: "drizzle-limit" -> drizzle_hits, "env-config" -> env_hits, "telegram-parse-mode" ->
    telegram_hits. An unknown rule -> ValueError(f"unknown rule: {rule}")."""
    raise NotImplementedError
