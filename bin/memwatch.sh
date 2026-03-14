#!/bin/bash
# Test runner with macOS memory pressure watchdog.
#
# WHY THIS EXISTS:
#   Running test suites (Playwright + Chromium, heavy vitest runs, etc.) can cause
#   severe memory pressure, slowing the machine to a halt. This wrapper:
#     1. Monitors kern.memorystatus_level every few seconds and kills the test
#        process if the OS reports critical memory pressure (level < KILL_LEVEL).
#     2. Passes --max-failures to the test runner so a broken suite stops quickly.
#
# Usage:
#   memwatch <runner> [runner args...]
#
#   # Playwright examples:
#   memwatch npx playwright test --workers=1
#   memwatch npx playwright test path/to/spec.ts
#   memwatch npx playwright test --project=nurse-tests
#
#   # Vitest examples:
#   memwatch npx vitest run tests/unit/
#   memwatch npx vitest run --reporter=verbose tests/unit/foo.test.ts
#
#   # Any test runner:
#   memwatch npm test
#   memwatch jest --runInBand
#
# Environment variables (all optional):
#   MEMWATCH_KILL_LEVEL     Kill when kern.memorystatus_level drops below this (default: 15)
#   MEMWATCH_POLL_SECS      Seconds between memory checks (default: 4)
#   MEMWATCH_MAX_FAILURES   If runner supports --max-failures, pass this value (default: 10)
#   MEMWATCH_NO_MAX_FAIL    Set to "1" to skip injecting --max-failures (default: unset)
#   MEMWATCH_KILL_PATTERNS  Comma-separated patterns to pkill on kill (default: "Chromium,chromium,playwright")

set -euo pipefail

# ── Tunable thresholds ────────────────────────────────────────────────────────
# macOS memory pressure is best measured via kern.memorystatus_level (0-100).
# The OS starts killing background processes around level 15-20.
# Free page counts alone are misleading — macOS uses nearly all RAM for cache.
#
#   kern.memorystatus_level < KILL_LEVEL  →  kill tests
#   Typical values: 60-80 = healthy, 30-50 = some pressure, <20 = danger zone

KILL_LEVEL=${MEMWATCH_KILL_LEVEL:-15}
POLL_INTERVAL=${MEMWATCH_POLL_SECS:-4}
MAX_FAILURES=${MEMWATCH_MAX_FAILURES:-10}
NO_MAX_FAIL=${MEMWATCH_NO_MAX_FAIL:-}
KILL_PATTERNS=${MEMWATCH_KILL_PATTERNS:-Chromium,chromium,playwright}

PAGE_SIZE=$(vm_stat | awk '/page size/ {print $8}')
PAGE_SIZE=${PAGE_SIZE:-16384}

if [[ $# -eq 0 ]]; then
  echo "Usage: memwatch <command> [args...]"
  echo ""
  echo "Examples:"
  echo "  memwatch npx playwright test --workers=1"
  echo "  memwatch npx vitest run tests/unit/"
  echo "  memwatch npm test"
  echo ""
  echo "Environment variables:"
  echo "  MEMWATCH_KILL_LEVEL=15      Kill below this kern.memorystatus_level"
  echo "  MEMWATCH_POLL_SECS=4        Seconds between memory checks"
  echo "  MEMWATCH_MAX_FAILURES=10    --max-failures value (for supported runners)"
  echo "  MEMWATCH_NO_MAX_FAIL=1      Skip injecting --max-failures"
  echo "  MEMWATCH_KILL_PATTERNS=...  Comma-separated patterns to pkill on kill"
  exit 1
fi

CURRENT_LEVEL=$(sysctl -n kern.memorystatus_level 2>/dev/null || echo "50")

echo "═══════════════════════════════════════════════════════"
echo " memwatch — memory pressure watchdog"
echo " Signal       : kern.memorystatus_level (current: ${CURRENT_LEVEL})"
echo " Kill below   : level ${KILL_LEVEL}  (set MEMWATCH_KILL_LEVEL to adjust)"
echo " Poll interval: ${POLL_INTERVAL}s"
echo " Max failures : ${MAX_FAILURES}  (set MEMWATCH_MAX_FAILURES to adjust)"
echo " Kill patterns: ${KILL_PATTERNS}"
echo " Command      : $*"
echo "═══════════════════════════════════════════════════════"

# ── Detect if runner supports --max-failures ──────────────────────────────────
# Playwright supports it natively. We inject it unless the user opts out.
INJECT_MAX_FAIL=""
if [[ -z "$NO_MAX_FAIL" ]]; then
  # Check if the command line contains "playwright"
  CMD_STR="$*"
  if [[ "$CMD_STR" == *"playwright"* ]]; then
    INJECT_MAX_FAIL="--max-failures=${MAX_FAILURES}"
  fi
fi

# ── Launch test runner ────────────────────────────────────────────────────────
if [[ -n "$INJECT_MAX_FAIL" ]]; then
  "$@" "$INJECT_MAX_FAIL" &
else
  "$@" &
fi
RUNNER_PID=$!
echo "Runner PID: $RUNNER_PID"

# ── Watchdog loop ─────────────────────────────────────────────────────────────
killed=0
while kill -0 "$RUNNER_PID" 2>/dev/null; do
  sleep "$POLL_INTERVAL"

  # Parse vm_stat — strip trailing periods, sum free + speculative + purgeable
  eval "$(vm_stat | awk '
    /Pages free/         { gsub(/\./,"",$3); print "FREE_PAGES="$3 }
    /Pages speculative/  { gsub(/\./,"",$3); print "SPEC_PAGES="$3 }
    /Pages purgeable/    { gsub(/\./,"",$3); print "PURG_PAGES="$3 }
  ')"
  FREE_PAGES=${FREE_PAGES:-0}
  SPEC_PAGES=${SPEC_PAGES:-0}
  PURG_PAGES=${PURG_PAGES:-0}
  TOTAL_FREE=$(( FREE_PAGES + SPEC_PAGES + PURG_PAGES ))
  FREE_MB=$(( (TOTAL_FREE * PAGE_SIZE) / 1024 / 1024 ))

  # sysctl reports memory pressure as kern.memorystatus_level (0-100, lower = more pressure)
  MEM_LEVEL=$(sysctl -n kern.memorystatus_level 2>/dev/null || echo "50")
  if   [[ "$MEM_LEVEL" -lt 10 ]]; then PRESSURE_LEVEL="critical"
  elif [[ "$MEM_LEVEL" -lt 25 ]]; then PRESSURE_LEVEL="warn"
  else                                   PRESSURE_LEVEL="normal"
  fi

  printf "\r[memwatch] Free+purgeable: %4d MB | kern.memorystatus_level: %-3s (%s)" "$FREE_MB" "$MEM_LEVEL" "$PRESSURE_LEVEL"

  if [[ "$PRESSURE_LEVEL" == "critical" ]] || [[ "$MEM_LEVEL" -lt "$KILL_LEVEL" ]]; then
    echo ""
    echo "MEMORY CRITICAL (${FREE_MB} MB free, pressure=${PRESSURE_LEVEL})"
    echo "  Killing runner and related processes..."
    kill -TERM "$RUNNER_PID" 2>/dev/null || true
    sleep 2
    kill -KILL "$RUNNER_PID" 2>/dev/null || true

    # Kill related processes by pattern
    IFS=',' read -ra PATTERNS <<< "$KILL_PATTERNS"
    for pattern in "${PATTERNS[@]}"; do
      pkill -9 -f "$pattern" 2>/dev/null || true
    done

    killed=1
    break
  fi
done

echo ""
if [[ "$killed" -eq 1 ]]; then
  echo "Tests killed due to memory pressure."
  echo "  Tip: re-run with fewer workers or lower the threshold:"
  echo "    MEMWATCH_KILL_LEVEL=25 memwatch $*"
  exit 1
else
  wait "$RUNNER_PID"
  EXIT_CODE=$?
  if [[ "$EXIT_CODE" -eq 0 ]]; then
    echo "Tests completed successfully."
  else
    echo "Tests finished with failures (exit code $EXIT_CODE)."
  fi
  exit "$EXIT_CODE"
fi
