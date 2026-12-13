#!/usr/bin/env python3
"""GLM helper launcher: Claude Code on the GLM Coding Plan of the owner (owner 08.12).

Usage: glm_helper.py launch [claude args]   (the desktop file GLM-помощник.command runs it)
Prints the credits (glm_quota.py), prepares ~/.claude-glm and runs `claude` on GLM in the current folder.
Own config dir (CLAUDE_CONFIG_DIR): GLM transcripts stay out of ~/.claude/projects (Nerve prices that folder as Claude
spend) and the claude.ai login of the owner is not touched. Shared by links: SHARED and the auto-memory of the project;
COPIED files are copied on each launch, so a write of the GLM session stays in its own dir.
The key goes only to the env of `claude`; it is never printed and never put in argv.
"""
import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glm_quota as gq  # noqa: E402

HERE = Path(__file__).resolve().parent
LAYER = HERE.parent.parent
DIRECT_URL = "https://api.z.ai/api/anthropic"
PROXY_URL = "http://127.0.0.1:8790"  # glm-proxy (SE-233): rewrites tool_reference blocks -> text
KEY_NAMES = gq.KEY_NAMES
MODEL, FAST_MODEL = "glm-5.3", "glm-5.3-flash"
# Claude Code does not know glm-5.3 and assumes a 1M window: the context would not compact and every turn would resend
# all of it. A turn costs credits by its input size, so a bounded window is also the cheap one.
# 13.12: 128k thrashed — after each compact the harness re-injects ~40k tokens of fixed attachments (skill_listing
# 61kB, tool/agent listings, claude-mem), leaving ~50k of work room; 3 turns refilled it (transcript 8b4ebb61:
# 3 compacts, 1.5MB of attachments). 200k compact + 256k cap: overhead + a work unit + one large tool result fit.
COMPACT_WINDOW = 200000
MAX_CONTEXT_TOKENS = 256000
GLM_DIR = Path(os.environ.get("GLM_CLAUDE_DIR", "~/.claude-glm")).expanduser()
MAIN_DIR = Path("~/.claude").expanduser()
CARD = LAYER / "process/prompts/GLM-HELPER.md"
# The work loop (owner 12.12): how a working session acts. GLM read the rules but only reported: 0 edits in 4
# sessions of 08-11.12. The loop goes into the system prompt, where the model follows it best.
LOOP = LAYER / "process/prompts/WORK-LOOP.md"
PROMPT = "system-prompt.md"
SHARED = ("CLAUDE.md", "rules", "skills", "hooks", "plugins", "agents", "commands", "keybindings.json")
COPIED = ("settings.json",)  # a copy on each launch: a write of the GLM session (permissions, hooks) stays in its dir
KEEP_TOP = ("hasCompletedOnboarding", "lastOnboardingVersion", "mcpServers", "installMethod", "theme",
            "shiftEnterKeyBindingInstalled", "optionAsMetaKeyInstalled", "migrationVersion")
KEEP_PROJECT = ("allowedTools", "mcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers",
                "hasTrustDialogAccepted", "hasClaudeMdExternalIncludesApproved",
                "hasClaudeMdExternalIncludesWarningShown")


def merge_config(main: dict, cur: "dict | None" = None) -> dict:
    """The global config of the GLM dir: `cur` plus KEEP_TOP keys of `main` and KEEP_PROJECT keys of each project of
    `main` (no login). Projects and keys that only the GLM dir has stay."""
    out = dict(cur or {})
    out.update({k: main[k] for k in KEEP_TOP if k in main})
    projects = {p: dict(v) for p, v in (out.get("projects") or {}).items() if isinstance(v, dict)}
    for p, v in (main.get("projects") or {}).items():
        if isinstance(v, dict):
            projects.setdefault(p, {}).update({k: v[k] for k in KEEP_PROJECT if k in v})
    out["projects"] = projects
    return out


def prepare(cwd: Path, glm_dir: Path = GLM_DIR, main_dir: Path = MAIN_DIR,
            main_json: Path = Path("~/.claude.json").expanduser()) -> None:
    glm_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name in SHARED:
        src, dst = main_dir / name, glm_dir / name
        if src.exists() and not dst.exists() and not dst.is_symlink():
            link(dst, src)
    for name in COPIED:
        src, dst = main_dir / name, glm_dir / name
        if dst.is_symlink():
            dst.unlink()
        if src.is_file():
            write_private(dst, src.read_text(encoding="utf-8"))
    slug = re.sub(r"[^A-Za-z0-9]", "-", str(cwd))
    src, dst = main_dir / "projects" / slug / "memory", glm_dir / "projects" / slug / "memory"
    if src.is_dir() and not dst.exists() and not dst.is_symlink():
        dst.parent.mkdir(parents=True, exist_ok=True)
        link(dst, src)
    target = glm_dir / ".claude.json"
    try:
        cur = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cur = {}
    try:
        cur = merge_config(json.loads(main_json.read_text(encoding="utf-8")), cur)
    except (OSError, ValueError):
        cur.setdefault("hasCompletedOnboarding", True)
    write_private(target, json.dumps(cur, ensure_ascii=False, indent=1))


def link(dst: Path, src: Path) -> None:
    """Symlink; a link made by a second launch at the same moment is not an error."""
    try:
        dst.symlink_to(src)
    except FileExistsError:
        pass


def write_private(target: Path, text: str) -> None:
    """Atomic write, mode 0600; the tmp name has the pid: two launches at once do not share a tmp file."""
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, target)


def base_url(base=os.environ) -> str:
    """Where the GLM session sends traffic. SE-233: Z.AI rejects tool_reference blocks in message
    history with 400 [1210]; glm-proxy (:8790, infra/glm-proxy) rewrites them to text. Prefer the
    explicit override, then a live proxy, and only then direct — with a warning, because direct
    reproduces the 400s."""
    override = base.get("GLM_CODE_BASE_URL") if hasattr(base, "get") else None
    if override:
        return override
    import urllib.request
    try:
        with urllib.request.urlopen(f"{PROXY_URL}/healthz", timeout=1) as r:
            if r.status == 200:
                return PROXY_URL
    except OSError:
        pass
    print(f"glm-helper: glm-proxy {PROXY_URL} is down — going to Z.AI directly; "
          "400 [1210] errors are possible (SE-233; start: GLM Code ВКЛ.command).", file=sys.stderr)
    return DIRECT_URL


def child_env(key: str, base=os.environ, glm_dir: Path = GLM_DIR) -> dict:
    env = {k: v for k, v in base.items()
           if not k.startswith("ANTHROPIC_") and k not in KEY_NAMES + ("CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR")}
    env.update(CLAUDE_CONFIG_DIR=str(glm_dir), ANTHROPIC_BASE_URL=base_url(base), ANTHROPIC_AUTH_TOKEN=key,
               ANTHROPIC_MODEL=MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL=MODEL, ANTHROPIC_DEFAULT_SONNET_MODEL=MODEL,
               ANTHROPIC_DEFAULT_HAIKU_MODEL=FAST_MODEL, API_TIMEOUT_MS="3000000",
               CLAUDE_CODE_AUTO_COMPACT_WINDOW=str(COMPACT_WINDOW), GLM_CODE_MAX_CONTEXT_TOKENS=str(MAX_CONTEXT_TOKENS),
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", GLM_HELPER="1")
    return env


def keep_bytes(path: Path, before) -> bool:
    """Put back the bytes of `path` if a run only re-serialized it (same JSON, other bytes). True if put back.

    08.12: a Claude Code run on GLM rewrote the project .claude/settings.json with other key order and the same
    content; in the main checkout that is a local change that can block `git pull`. Real edits stay.
    """
    if before is None or not path.is_file():
        return False
    after = path.read_bytes()
    try:
        same = after != before and json.loads(after) == json.loads(before)
    except ValueError:
        return False
    if same:
        path.write_bytes(before)
    return same


def system_prompt(glm_dir: Path | None = None, parts: tuple = (CARD, LOOP)) -> Path:
    """The role card and the work loop in one file: Claude Code takes one --append-system-prompt-file."""
    text = "\n\n".join(part.read_text(encoding="utf-8").rstrip() for part in parts) + "\n"
    target = (glm_dir or GLM_DIR) / PROMPT
    write_private(target, text)
    return target


def main(argv: list) -> int:
    if not argv or argv[0] != "launch":
        print(__doc__)
        return 2
    args, now, key = argv[1:], dt.datetime.now(dt.timezone.utc), gq.read_key()
    _quota_or_none, summary = gq._quota_or_none, gq.summary
    if not key:
        _quota_or_none(key)
        return 1
    q = _quota_or_none(key)
    if q:
        print(summary(q, now))
        if q["h5"]["left"] < 100:
            print("Внимание: кредитов окна почти нет — помощник встанет до сброса.")
    missing = [str(part) for part in (CARD, LOOP) if not part.exists()]
    if missing:
        print(f"glm_helper: нет файла промпта {', '.join(missing)}", file=sys.stderr)
        return 1
    cwd = Path.cwd()
    prepare(cwd)
    prompt = system_prompt()
    settings = cwd / ".claude/settings.json"
    before = settings.read_bytes() if settings.is_file() else None
    try:
        rc = subprocess.call(["claude", "--model", MODEL, "--name", "glm-helper",
                              "--append-system-prompt-file", str(prompt), *args], env=child_env(key))
    except KeyboardInterrupt:
        rc = 130
    if keep_bytes(settings, before):
        print("glm_helper: .claude/settings.json — порядок ключей возвращён (Claude Code на GLM пересохранил файл)",
              file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
