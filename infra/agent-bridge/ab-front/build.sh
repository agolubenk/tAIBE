#!/usr/bin/env bash
# Build ab-front (static bundle) and check the OPS-82 gzip limit.
set -euo pipefail
cd "$(dirname "$0")"
npm ci --no-audit --no-fund
npm run build
python3 -I check_bundle.py
