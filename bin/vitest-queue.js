#!/usr/bin/env node
/**
 * Vitest Queue Service — serializes vitest runs with memory protection.
 *
 * Usage:
 *   npx test-queuer-service vitest              # Start with defaults
 *   npx test-queuer-service vitest --port 9876  # Custom port
 *
 * API:
 *   POST /test  {"file":"tests/vitest/path/to/file.test.ts","testName":"optional grep","cwd":"/optional/worktree"}
 *   GET  /job/:jobId   — poll for status + results
 *   GET  /status       — queue overview
 *   GET  /health       — liveness probe
 *
 * Environment variables (all optional):
 *   TQS_PROJECT_ROOT    — project root (default: cwd)
 *   TQS_PORT            — port (default: 9876)
 *   TQS_TEST_ROOT       — test subdirectory (default: tests/vitest)
 *   TQS_MAX_MEMORY_MB   — kill threshold in MB (default: 4096)
 *   TQS_TIMEOUT_SECS    — hard timeout per run in seconds (default: 300)
 *   TQS_MEMORY_POLL_MS  — ms between memory checks (default: 3000)
 *   TQS_MAX_QUEUE       — max queued jobs (default: 50)
 */

const { createQueueServer } = require('../lib/queue-server');

const args = process.argv.slice(2);
function getArg(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const port = parseInt(getArg('--port', process.env.TQS_PORT || '9876'), 10);
const testRoot = getArg('--test-root', process.env.TQS_TEST_ROOT || 'tests/vitest');
const maxMemoryMB = parseInt(getArg('--max-memory', process.env.TQS_MAX_MEMORY_MB || '4096'), 10);
const timeoutSecs = parseInt(getArg('--timeout', process.env.TQS_TIMEOUT_SECS || '300'), 10);
const memoryPollMs = parseInt(getArg('--memory-poll', process.env.TQS_MEMORY_POLL_MS || '3000'), 10);
const maxQueue = parseInt(getArg('--max-queue', process.env.TQS_MAX_QUEUE || '50'), 10);

createQueueServer({
  name: 'vitest-queue',
  port,
  postEndpoint: '/test',
  requiredParam: 'file',
  testRootSubdir: testRoot,
  runnerCommand: ['npx', 'vitest', 'run', '--reporter=verbose'],
  processPatterns: ['vitest'],
  maxMemoryMB,
  memoryPollMs,
  testTimeoutMs: timeoutSecs * 1000,
  maxQueue,
  grepParam: 'testName',
  grepFlag: '--testNamePattern',
  runnerCwd: 'projectRoot',
});
