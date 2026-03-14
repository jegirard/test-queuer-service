#!/usr/bin/env node
/**
 * E2E Queue Service — serializes Playwright runs with memory protection.
 *
 * Usage:
 *   npx test-queuer-service e2e                # Start with defaults
 *   npx test-queuer-service e2e --port 9877    # Custom port
 *
 * API:
 *   POST /e2e-test  {"spec":"tests/e2e/path/to/spec.ts","grep":"optional","cwd":"/optional/worktree","devPort":8080}
 *   GET  /job/:jobId   — poll for status + results
 *   GET  /status       — queue overview
 *   GET  /health       — liveness probe
 *
 * Environment variables (all optional):
 *   TQS_PROJECT_ROOT    — project root (default: cwd)
 *   TQS_PORT            — port (default: 9877)
 *   TQS_TEST_ROOT       — test subdirectory (default: tests/e2e)
 *   TQS_MAX_MEMORY_MB   — kill threshold in MB (default: 3072)
 *   TQS_TIMEOUT_SECS    — hard timeout per run in seconds (default: 600)
 *   TQS_MEMORY_POLL_MS  — ms between memory checks (default: 5000)
 *   TQS_MAX_QUEUE       — max queued jobs (default: 50)
 *   TQS_DEV_PORT        — default dev server port (default: 8080)
 */

const { createQueueServer } = require('../lib/queue-server');

const args = process.argv.slice(2);
function getArg(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const port = parseInt(getArg('--port', process.env.TQS_PORT || '9877'), 10);
const testRoot = getArg('--test-root', process.env.TQS_TEST_ROOT || 'tests/e2e');
const maxMemoryMB = parseInt(getArg('--max-memory', process.env.TQS_MAX_MEMORY_MB || '3072'), 10);
const timeoutSecs = parseInt(getArg('--timeout', process.env.TQS_TIMEOUT_SECS || '600'), 10);
const memoryPollMs = parseInt(getArg('--memory-poll', process.env.TQS_MEMORY_POLL_MS || '5000'), 10);
const maxQueue = parseInt(getArg('--max-queue', process.env.TQS_MAX_QUEUE || '50'), 10);
const defaultDevPort = parseInt(getArg('--dev-port', process.env.TQS_DEV_PORT || '8080'), 10);

createQueueServer({
  name: 'e2e-queue',
  port,
  postEndpoint: '/e2e-test',
  requiredParam: 'spec',
  testRootSubdir: testRoot,
  runnerCommand: ['npx', 'playwright', 'test'],
  processPatterns: ['playwright', 'chromium'],
  maxMemoryMB,
  memoryPollMs,
  testTimeoutMs: timeoutSecs * 1000,
  maxQueue,
  checkDevServer: true,
  defaultDevPort,
  grepParam: 'grep',
  grepFlag: '--grep',
  runnerCwd: 'testRoot',
  env: {
    CI: '1',
    PW_TEST_HTML_REPORT_OPEN: 'never',
  },
  buildArgs(job, resolvedFile, testRoot) {
    const relPath = require('path').relative(testRoot, resolvedFile);
    const args = ['playwright', 'test', relPath, '--workers=1', '--retries=0'];
    if (job.grepValue) args.push('--grep', job.grepValue);
    return args;
  },
  buildEnv(job, baseEnv) {
    if (job.devPort && job.devPort !== defaultDevPort) {
      return { ...baseEnv, BASE_URL: `http://localhost:${job.devPort}` };
    }
    return baseEnv;
  },
});
