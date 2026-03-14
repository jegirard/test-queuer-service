# test-queuer-service

Serialized test queue services with memory protection for TDD workflows.

Born from running Playwright + Vitest in parallel AI-agent workflows where uncontrolled test execution causes memory pressure, race conditions, and machine lockups. These tools serialize test runs, monitor memory, and provide an async polling API so multiple agents can safely queue tests without stepping on each other.

## What's included

| Tool | Purpose |
|------|---------|
| `tqs vitest` | Queue server for Vitest — serializes unit test runs |
| `tqs e2e` | Queue server for Playwright — serializes E2E test runs |
| `tqs memwatch` | Bash wrapper that monitors macOS memory pressure and kills runaway test processes |

## Install

```bash
npm install -g test-queuer-service
```

Or use directly:

```bash
npx test-queuer-service vitest
npx test-queuer-service e2e
npx test-queuer-service memwatch npx playwright test
```

## Queue Services

### How it works

1. Start a queue service (vitest or e2e)
2. POST a test file to enqueue it — returns a `jobId` immediately
3. Poll `GET /job/:jobId` until status is `complete`
4. Queue serializes all runs — safe for multiple concurrent callers

```
Agent 1 ──POST──┐
Agent 2 ──POST──┤──→ Queue ──→ [Run 1] ──→ [Run 2] ──→ [Run 3]
Agent 3 ──POST──┘      ↑
                   Memory watchdog
                   (kills if threshold exceeded)
```

### Vitest queue

```bash
# Start the service (from your project root)
tqs vitest

# Enqueue a test
curl -s -X POST http://localhost:9876/test \
  -H "Content-Type: application/json" \
  -d '{"file":"tests/vitest/foo.test.ts"}'

# Response:
# {"jobId":"a1b2c3d4","status":"queued","position":1,"pollUrl":"http://localhost:9876/job/a1b2c3d4"}

# Poll for results
curl -s http://localhost:9876/job/a1b2c3d4

# Response (when complete):
# {"jobId":"a1b2c3d4","status":"complete","exitCode":0,"passed":true,"stdout":"...","duration":"12s"}
```

**POST /test** body:

| Field | Required | Description |
|-------|----------|-------------|
| `file` | Yes | Path to test file (relative to project root or test root) |
| `testName` | No | Grep pattern for test name filtering |
| `cwd` | No | Project root override (for git worktrees) |

### E2E queue

```bash
# Start the service (from your project root)
tqs e2e

# Enqueue a spec
curl -s -X POST http://localhost:9877/e2e-test \
  -H "Content-Type: application/json" \
  -d '{"spec":"tests/e2e/auth/login.spec.ts"}'

# Poll for results
curl -s http://localhost:9877/job/<jobId>
```

**POST /e2e-test** body:

| Field | Required | Description |
|-------|----------|-------------|
| `spec` | Yes | Path to spec file (relative to project root or test root) |
| `grep` | No | Playwright grep pattern |
| `cwd` | No | Project root override (for git worktrees) |
| `devPort` | No | Dev server port to check before running (default: 8080) |

The E2E queue checks that a dev server is running before starting tests and returns 503 if not.

### Common endpoints

All queue services expose:

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | Liveness probe — returns `ok` |
| `/status` | GET | Queue overview — running state, memory, pending jobs |
| `/job/:jobId` | GET | Poll job status and results |

### Async polling pattern

```bash
# 1. Submit
JOB=$(curl -s -X POST http://localhost:9876/test \
  -H "Content-Type: application/json" \
  -d '{"file":"tests/vitest/foo.test.ts"}')
JOBID=$(echo $JOB | python3 -c "import sys,json; print(json.load(sys.stdin)['jobId'])")

# 2. Poll until complete
while true; do
  RESULT=$(curl -s http://localhost:9876/job/$JOBID)
  STATUS=$(echo $RESULT | python3 -c "import sys,json; print(json.load(sys.stdin)['status'])")
  if [ "$STATUS" = "complete" ] || [ "$STATUS" = "error" ]; then
    echo $RESULT | python3 -c "import sys,json; print(json.load(sys.stdin).get('stdout',''))"
    break
  fi
  echo "Status: $STATUS — waiting..."
  sleep 10
done
```

## Memwatch

A bash wrapper that monitors macOS memory pressure and kills runaway test processes.

```bash
# Wrap any test command
tqs memwatch npx playwright test --workers=1
tqs memwatch npx vitest run tests/unit/
tqs memwatch npm test

# Tune thresholds
MEMWATCH_KILL_LEVEL=25 tqs memwatch npx playwright test   # Kill earlier
MEMWATCH_MAX_FAILURES=3 tqs memwatch npx playwright test   # Stop after 3 failures
MEMWATCH_KILL_PATTERNS=node,chrome tqs memwatch npm test    # Custom kill patterns
```

### How it works

1. Launches your test command in the background
2. Polls `kern.memorystatus_level` (macOS, 0-100) every few seconds
3. If level drops below threshold (default 15 = critical), kills the test process and related processes
4. For Playwright, auto-injects `--max-failures` to stop broken suites early

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MEMWATCH_KILL_LEVEL` | `15` | Kill when `kern.memorystatus_level` drops below this |
| `MEMWATCH_POLL_SECS` | `4` | Seconds between memory checks |
| `MEMWATCH_MAX_FAILURES` | `10` | `--max-failures` value for Playwright |
| `MEMWATCH_NO_MAX_FAIL` | unset | Set to `1` to skip `--max-failures` injection |
| `MEMWATCH_KILL_PATTERNS` | `Chromium,chromium,playwright` | Comma-separated patterns to `pkill` on kill |

### Memory pressure levels

| Level | Meaning |
|-------|---------|
| 60-80 | Healthy |
| 30-50 | Some pressure |
| 15-25 | Warning zone |
| < 15 | Critical — default kill threshold |

## Configuration

### Queue service options

```bash
tqs vitest --port 9876 --max-memory 4096 --timeout 300 --test-root tests/vitest
tqs e2e --port 9877 --max-memory 3072 --timeout 600 --test-root tests/e2e --dev-port 8080
```

All options can also be set via environment variables (prefixed `TQS_`):

| CLI Flag | Env Variable | Vitest Default | E2E Default |
|----------|-------------|----------------|-------------|
| `--port` | `TQS_PORT` | 9876 | 9877 |
| `--test-root` | `TQS_TEST_ROOT` | tests/vitest | tests/e2e |
| `--max-memory` | `TQS_MAX_MEMORY_MB` | 4096 | 3072 |
| `--timeout` | `TQS_TIMEOUT_SECS` | 300 (5 min) | 600 (10 min) |
| `--memory-poll` | `TQS_MEMORY_POLL_MS` | 3000 | 5000 |
| `--max-queue` | `TQS_MAX_QUEUE` | 50 | 50 |
| `--dev-port` | `TQS_DEV_PORT` | N/A | 8080 |
| — | `TQS_PROJECT_ROOT` | cwd | cwd |

### Git worktree support

Both queue services support running tests from git worktrees. Pass `cwd` in the POST body:

```bash
curl -s -X POST http://localhost:9876/test \
  -H "Content-Type: application/json" \
  -d '{"file":"tests/vitest/foo.test.ts","cwd":"/tmp/worktree-abc"}'
```

The `cwd` must contain a `package.json` and the expected test subdirectory.

## Programmatic usage

```javascript
const { createQueueServer } = require('test-queuer-service');

createQueueServer({
  name: 'my-test-queue',
  port: 9999,
  postEndpoint: '/run',
  requiredParam: 'file',
  testRootSubdir: 'src/__tests__',
  runnerCommand: ['npx', 'jest', '--runInBand'],
  processPatterns: ['jest'],
  maxMemoryMB: 2048,
  memoryPollMs: 5000,
  testTimeoutMs: 120000,
  grepParam: 'testName',
  grepFlag: '--testNamePattern',
});
```

## Why not just run tests directly?

When AI coding agents run tests, they can:
- Launch multiple test processes simultaneously (memory explosion)
- Start a new run before the previous one finishes (flaky results from shared state)
- Run the full suite when they only need one file (wasted time and resources)
- Not notice when the machine is running out of memory (lockup)

These tools solve all of that by serializing runs through a queue with memory protection.

## Requirements

- Node.js >= 18
- macOS (for memwatch — the queue services work on any OS)
- No npm dependencies (pure Node.js)

## License

MIT
