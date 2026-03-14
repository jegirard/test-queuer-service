#!/usr/bin/env node
/**
 * test-queuer-service CLI entry point.
 *
 * Usage:
 *   tqs vitest [options]     — Start the vitest queue service
 *   tqs e2e [options]        — Start the e2e (Playwright) queue service
 *   tqs --help               — Show help
 *
 * Options are passed through to the respective queue service.
 * See `tqs vitest --help` or `tqs e2e --help` for details.
 */

const path = require('path');
const { execFileSync, fork } = require('child_process');

const subcommand = process.argv[2];

function showHelp() {
  console.log(`
test-queuer-service — Serialized test queue with memory protection

Usage:
  tqs vitest [options]     Start the vitest queue service
  tqs e2e [options]        Start the e2e (Playwright) queue service
  tqs memwatch <cmd...>    Run a command with macOS memory pressure watchdog

Queue service options:
  --port <n>           Port to listen on (vitest: 9876, e2e: 9877)
  --test-root <dir>    Test subdirectory (vitest: tests/vitest, e2e: tests/e2e)
  --max-memory <mb>    Kill threshold in MB (vitest: 4096, e2e: 3072)
  --timeout <secs>     Hard timeout per run (vitest: 300, e2e: 600)
  --memory-poll <ms>   Ms between memory checks (vitest: 3000, e2e: 5000)
  --max-queue <n>      Max queued jobs (default: 50)
  --dev-port <n>       Default dev server port, e2e only (default: 8080)

Environment variables:
  TQS_PROJECT_ROOT     Project root directory (default: cwd)
  TQS_PORT             Port override
  TQS_TEST_ROOT        Test root override
  TQS_MAX_MEMORY_MB    Memory limit override
  TQS_TIMEOUT_SECS     Timeout override
  TQS_MEMORY_POLL_MS   Poll interval override
  TQS_MAX_QUEUE        Queue size override
  TQS_DEV_PORT         Dev port override (e2e only)

Memwatch environment variables:
  MEMWATCH_KILL_LEVEL      Kill below this kern.memorystatus_level (default: 15)
  MEMWATCH_POLL_SECS       Seconds between checks (default: 4)
  MEMWATCH_MAX_FAILURES    --max-failures value for Playwright (default: 10)
  MEMWATCH_NO_MAX_FAIL     Set to "1" to skip --max-failures injection
  MEMWATCH_KILL_PATTERNS   Comma-separated pkill patterns (default: Chromium,chromium,playwright)

Examples:
  # Start vitest queue on default port 9876
  tqs vitest

  # Start e2e queue on custom port
  tqs e2e --port 9900

  # Run playwright with memory watchdog
  tqs memwatch npx playwright test --workers=1

  # Enqueue a test (from another terminal)
  curl -s -X POST http://localhost:9876/test \\
    -H "Content-Type: application/json" \\
    -d '{"file":"tests/vitest/foo.test.ts"}'

  # Poll for results
  curl -s http://localhost:9876/job/<jobId>
`);
}

if (!subcommand || subcommand === '--help' || subcommand === '-h') {
  showHelp();
  process.exit(0);
}

if (subcommand === 'vitest') {
  require('./vitest-queue');
} else if (subcommand === 'e2e') {
  require('./e2e-queue');
} else if (subcommand === 'memwatch') {
  const memwatchPath = path.join(__dirname, 'memwatch.sh');
  const rest = process.argv.slice(3);
  try {
    execFileSync(memwatchPath, rest, { stdio: 'inherit' });
  } catch (err) {
    process.exit(err.status || 1);
  }
} else {
  console.error(`Unknown subcommand: ${subcommand}`);
  console.error('Run "tqs --help" for usage.');
  process.exit(1);
}
