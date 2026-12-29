"""Check the built ab-front bundle against the OPS-82 acceptance limit (<= 300 KiB gzip).

Run after `npm run build` (or `bash build.sh`):
    python3 -I infra/agent-bridge/ab-front/check_bundle.py
"""
import gzip
import pathlib
import sys

LIMIT = 300 * 1024
DIST = pathlib.Path(__file__).resolve().parent / "dist"


def main() -> int:
    if not DIST.is_dir():
        print(f"dist not found: run `npm ci && npm run build` in {DIST.parent}", file=sys.stderr)
        return 1
    files = sorted(p for p in DIST.rglob("*") if p.is_file())
    total = sum(len(gzip.compress(p.read_bytes(), 9)) for p in files)
    for p in files:
        print(f"{p.relative_to(DIST)}\t{p.stat().st_size}\t{len(gzip.compress(p.read_bytes(), 9))} gz")
    print(f"total gzip: {total} bytes ({total / 1024:.1f} KiB), limit {LIMIT / 1024:.0f} KiB")
    if total > LIMIT:
        print("FAIL: bundle exceeds the gzip limit", file=sys.stderr)
        return 1
    print("ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
