"""Regression tests for protected files named by masked write targets (SE-196)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from merge_guard_testkit import ROOT, TMP, bash, finish  # noqa: E402

C, SET = "." + "claude", "settings" + ".json"
UPPER_C = C.upper()[:4] + "*"
BRACE_C = f".{{{C[1]}}}{C[2:]}"
(ROOT / C / SET).write_text("{}\n")

safe = TMP / "write-targets"
safe.mkdir()
(safe / "safe.json").write_text("{}\n")

for label, command in [
    ("redirected directory mask", f"echo x > .cl*/{SET}"),
    ("redirected filename mask", f"echo x > {C}/sett*.json"),
    ("tee target mask", f"printf x | tee .cl*/{SET}"),
    ("cp target mask", f"cp /tmp/source .cl*/{SET}"),
    ("install target mask", f"install /tmp/source .cl*/{SET}"),
    ("nocaseglob target mask", f"setopt nocaseglob; echo x > {UPPER_C}/{SET}"),
    ("braceccl target", f"setopt braceccl; echo x > {BRACE_C}/{SET}"),
    ("braceccl syntax without option", f"echo x > {BRACE_C}/{SET}"),
    ("brace alternative target", f"echo x > .{{claude,rules}}/{SET}"),
]:
    bash(f"SE-196 deny: {label}: {command}", command, True)

bash("SE-196 allow: unrelated masked target", f"echo x > {safe}/*.json", False)
bash("SE-196 allow: quoted redirect mask", f'echo x > ".cl*/{SET}"', False)
bash("SE-196 allow: quoted mask with shell option", f'setopt nocaseglob; echo x > "{UPPER_C}/{SET}"', False)
bash("SE-196 allow: quoted cp mask", f'cp /tmp/source ".cl*/{SET}"', False)
bash("SE-196 allow: quoted brace alternative", f'echo x > ".{{claude,rules}}/{SET}"', False)
bash("SE-196 allow: quoted braceccl syntax", f'echo x > "{BRACE_C}/{SET}"', False)

# SE-158: неизвестная переменная в цели вместе с признаком защищённого пути — отказ; без признака — проход.
for label, command, want in [
    ("unknown variable and .claude/ target", 'printf x > "${UNKNOWN}/' + C + '/' + SET + '"', True),
    ("unknown variable and shell init target", 'printf x > "$UNKNOWN/.zshenv"', True),
    ("unknown variable and cp target", 'cp /tmp/source "$UNKNOWN/' + C + '/' + SET + '"', True),
    ("unknown variable and unrelated target", 'printf x > "$UNKNOWN/notes.txt"', False),
    ("unknown variable and random name", 'printf x > /tmp/x-$RANDOM.txt', False),
]:
    bash(f"SE-158 {'deny' if want else 'allow'}: {label}: {command}", command, want)

finish(" (SE-196, SE-158)")
