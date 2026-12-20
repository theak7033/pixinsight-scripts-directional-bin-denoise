#!/usr/bin/env bash
# ============================================================
# test.sh — run the portable-math self-test and the smoke test.
#
# selftest.js checks the math block on synthetic images; smoketest.js runs
# the whole script against a FAKE PixInsight (dialog flow, usage statistics
# on a fake network). Neither proves the GUI / process calls work — only
# PixInsight can.
#
# Usage:  tools/test.sh
# ============================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

if command -v node >/dev/null 2>&1; then
   echo "runtime: node $(node --version)"
   node tools/selftest.js
   node tools/smoketest.js
else
   echo "No JavaScript runtime found: install Node.js." >&2
   exit 2
fi
