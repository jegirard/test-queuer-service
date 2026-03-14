#!/usr/bin/env node
/**
 * Configurable Test Queue Server — serializes test runs with memory protection.
 *
 * This is the shared core used by both the vitest and e2e queue services.
 * It provides:
 *   - FIFO job queue (never rejects, up to MAX_QUEUE jobs)
 *   - Async polling API (POST to enqueue, GET to poll)
 *   - Per-process memory monitoring with kill threshold
 *   - Hard timeout per test run
 *   - Git worktree support (run tests from isolated checkouts)
 *
 * Not meant to be used directly — use vitest-queue or e2e-queue instead,
 * or call createQueueServer() with your own config.
 */

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');

/**
 * @typedef {Object} QueueServerConfig
 * @property {string}   name            - Display name for logs (e.g. "vitest-queue", "e2e-queue")
 * @property {number}   port            - Port to listen on
 * @property {string}   postEndpoint    - POST endpoint path (e.g. "/test", "/e2e-test")
 * @property {string}   requiredParam   - Name of the required param in POST body (e.g. "file", "spec")
 * @property {string}   testRootSubdir  - Subdirectory under project root that test files must be in (e.g. "tests/vitest", "tests/e2e")
 * @property {string[]} runnerCommand   - Base command to run tests (e.g. ["npx", "vitest", "run", "--reporter=verbose"])
 * @property {string[]} processPatterns - Patterns to match in `ps` output for memory monitoring (e.g. ["vitest"], ["playwright", "chromium"])
 * @property {number}   maxMemoryMB     - Kill threshold in MB (e.g. 4096, 3072)
 * @property {number}   memoryPollMs    - Milliseconds between memory checks (e.g. 3000, 5000)
 * @property {number}   testTimeoutMs   - Hard timeout per test run in ms (e.g. 300000, 600000)
 * @property {number}   maxQueue        - Max queued jobs (default 50)
 * @property {Object}   [env]           - Extra environment variables to set for the test process
 * @property {boolean}  [checkDevServer]     - Whether to check dev server before running (default false)
 * @property {number}   [defaultDevPort]     - Default dev server port (default 8080)
 * @property {function} [buildArgs]     - (job) => string[] — build runner args from job. Default: append resolved file path + grep.
 * @property {function} [buildEnv]      - (job, baseEnv) => env — customize env per job. Default: identity.
 * @property {string}   [grepParam]     - Name of the optional grep/filter param (e.g. "testName", "grep")
 * @property {string}   [grepFlag]      - CLI flag for grep (e.g. "--testNamePattern", "--grep")
 * @property {string}   [runnerCwd]     - "projectRoot" (default) or "testRoot" — where to run the test command from
 */

/**
 * Create and start a queue server with the given configuration.
 * Returns the http.Server instance.
 */
function createQueueServer(config) {
  const {
    name,
    port,
    postEndpoint,
    requiredParam,
    testRootSubdir,
    runnerCommand,
    processPatterns,
    maxMemoryMB,
    memoryPollMs,
    testTimeoutMs,
    maxQueue = 50,
    env: extraEnv = {},
    checkDevServer: shouldCheckDevServer = false,
    defaultDevPort = 8080,
    grepParam = null,
    grepFlag = null,
    runnerCwd = 'projectRoot',
  } = config;

  const PROJECT_ROOT = process.env.TQS_PROJECT_ROOT
    ? path.resolve(process.env.TQS_PROJECT_ROOT)
    : process.cwd();

  const jobs = new Map();
  const queue = [];
  let running = false;
  let runCount = 0;
  let currentJobId = null;
  let currentMemoryMB = 0;

  function log(msg) {
    process.stdout.write(`[${name}] ${new Date().toISOString()} ${msg}\n`);
  }

  function makeJobId() {
    return crypto.randomBytes(4).toString('hex');
  }

  function checkDevServerPort(devPort) {
    return new Promise((resolve) => {
      const socket = net.createConnection(devPort, '127.0.0.1');
      socket.setTimeout(2000);
      socket.on('connect', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
      socket.on('timeout', () => { socket.destroy(); resolve(false); });
    });
  }

  function getProcessMemoryMB() {
    return new Promise((resolve) => {
      const ps = spawn('ps', ['-eo', 'rss,args'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      ps.stdout.on('data', (d) => { out += d; });
      ps.on('close', () => {
        let totalKB = 0;
        for (const line of out.split('\n')) {
          const lower = line.toLowerCase();
          if (processPatterns.some((p) => lower.includes(p.toLowerCase()))) {
            const kb = parseInt(line.trim().split(/\s+/)[0], 10);
            if (!isNaN(kb)) totalKB += kb;
          }
        }
        resolve(Math.round(totalKB / 1024));
      });
      ps.on('error', () => resolve(0));
    });
  }

  function killProcesses() {
    return Promise.all(
      processPatterns.map(
        (pattern) =>
          new Promise((resolve) => {
            const pk = spawn('pkill', ['-9', '-f', pattern], { stdio: 'ignore' });
            pk.on('close', resolve);
            pk.on('error', resolve);
          })
      )
    );
  }

  function getPosition(jobId) {
    if (currentJobId === jobId) return 0;
    const idx = queue.indexOf(jobId);
    return idx === -1 ? -1 : idx + 1 + (running ? 1 : 0);
  }

  function resolveWorktreeCwd(cwd) {
    if (!cwd) return { projectRoot: PROJECT_ROOT, testRoot: path.join(PROJECT_ROOT, testRootSubdir), error: null };

    const resolved = path.resolve(cwd);

    try {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        return { projectRoot: null, testRoot: null, error: `cwd is not a directory: ${resolved}` };
      }
    } catch {
      return { projectRoot: null, testRoot: null, error: `cwd does not exist: ${resolved}` };
    }

    const pkgJson = path.join(resolved, 'package.json');
    if (!fs.existsSync(pkgJson)) {
      return { projectRoot: null, testRoot: null, error: `cwd missing package.json (not a valid project root): ${resolved}` };
    }

    const testRoot = path.join(resolved, testRootSubdir);
    if (!fs.existsSync(testRoot)) {
      return { projectRoot: null, testRoot: null, error: `cwd missing ${testRootSubdir}/ directory: ${resolved}` };
    }

    return { projectRoot: resolved, testRoot, error: null };
  }

  function runNext() {
    if (running || queue.length === 0) return;
    running = true;

    const jobId = queue.shift();
    const job = jobs.get(jobId);
    if (!job) { running = false; runNext(); return; }

    currentJobId = jobId;
    runCount++;
    const runId = runCount;
    job.status = 'running';
    job.startedAt = Date.now();

    const { testFile, grepValue, projectRoot: jobProjectRoot, testRoot: jobTestRoot, devPort } = job;
    const isWorktree = jobProjectRoot !== PROJECT_ROOT;
    log(`Run #${runId} [${jobId}] START — ${requiredParam}: ${testFile}${grepValue ? ` ${grepParam}: "${grepValue}"` : ''}${isWorktree ? ` cwd: ${jobProjectRoot}` : ''}${devPort && devPort !== defaultDevPort ? ` devPort: ${devPort}` : ''} — queue: ${queue.length} waiting`);

    // Resolve and validate test file path
    let resolvedFile;
    if (path.isAbsolute(testFile)) {
      resolvedFile = testFile;
    } else if (testFile.startsWith(testRootSubdir + '/') || testFile.startsWith(testRootSubdir + path.sep)) {
      resolvedFile = path.resolve(jobProjectRoot, testFile);
    } else {
      resolvedFile = path.resolve(jobTestRoot, testFile);
    }

    if (!resolvedFile.startsWith(path.resolve(jobTestRoot))) {
      job.status = 'error';
      job.stdout = `[${name}] ERROR: ${requiredParam} path must be within ${testRootSubdir}/ (resolved: ${resolvedFile}, expected root: ${jobTestRoot})\n`;
      job.exitCode = 1;
      job.completedAt = Date.now();
      running = false;
      currentJobId = null;
      setImmediate(runNext);
      return;
    }

    // Build runner arguments
    let args;
    if (config.buildArgs) {
      args = config.buildArgs(job, resolvedFile, jobTestRoot);
    } else {
      // Default: base command + relative path from cwd + grep flag
      const cwd = runnerCwd === 'testRoot' ? jobTestRoot : jobProjectRoot;
      const relPath = path.relative(cwd, resolvedFile);
      args = [...runnerCommand.slice(1), relPath];
      if (grepValue && grepFlag) {
        args.push(grepFlag, grepValue);
      }
    }

    let output = '';
    let timedOut = false;
    let memoryKilled = false;

    // Build environment
    const baseEnv = { ...process.env, FORCE_COLOR: '0', ...extraEnv };
    const jobEnv = config.buildEnv ? config.buildEnv(job, baseEnv) : baseEnv;

    const cwd = runnerCwd === 'testRoot' ? jobTestRoot : jobProjectRoot;
    const proc = spawn(runnerCommand[0], args, {
      cwd,
      stdio: 'pipe',
      env: jobEnv,
    });

    const hardTimer = setTimeout(() => {
      timedOut = true;
      log(`Run #${runId} TIMEOUT — killing`);
      proc.kill('SIGKILL');
      killProcesses();
    }, testTimeoutMs);

    let memTimerActive = true;
    const memPoll = async () => {
      while (memTimerActive) {
        const mb = await getProcessMemoryMB();
        currentMemoryMB = mb;
        if (mb > maxMemoryMB) {
          memoryKilled = true;
          log(`Run #${runId} MEMORY KILL — ${mb} MB > ${maxMemoryMB} MB`);
          proc.kill('SIGKILL');
          await killProcesses();
          break;
        } else if (mb > 0) {
          log(`Run #${runId} memory: ${mb} MB`);
        }
        await new Promise((r) => setTimeout(r, memoryPollMs));
      }
    };
    memPoll();

    proc.stdout.on('data', (d) => { output += d; });
    proc.stderr.on('data', (d) => { output += d; });

    proc.on('close', (code) => {
      clearTimeout(hardTimer);
      memTimerActive = false;
      currentMemoryMB = 0;
      running = false;
      currentJobId = null;

      const status = memoryKilled ? 'MEM-KILL' : timedOut ? 'TIMEOUT' : code === 0 ? 'PASS' : 'FAIL';
      log(`Run #${runId} [${jobId}] ${status} — exit ${code}`);

      job.status = 'complete';
      job.exitCode = code ?? 1;
      job.stdout = output;
      job.completedAt = Date.now();
      job.memoryKilled = memoryKilled;
      job.timedOut = timedOut;

      setImmediate(runNext);
    });

    proc.on('error', (err) => {
      clearTimeout(hardTimer);
      memTimerActive = false;
      currentMemoryMB = 0;
      running = false;
      currentJobId = null;
      log(`Run #${runId} [${jobId}] ERROR — ${err.message}`);
      job.status = 'error';
      job.stdout = err.message;
      job.exitCode = 1;
      job.completedAt = Date.now();
      setImmediate(runNext);
    });
  }

  // ── HTTP Server ──────────────────────────────────────────────────────────────

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok\n');
      return;
    }

    if (req.method === 'GET' && req.url === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        service: name,
        running,
        currentJobId,
        currentMemoryMB,
        maxMemoryMB,
        queueLength: queue.length,
        totalRuns: runCount,
        queue: queue.map((id, i) => {
          const j = jobs.get(id);
          return { jobId: id, position: i + 1 + (running ? 1 : 0), [requiredParam]: j?.testFile };
        }),
      }, null, 2));
      return;
    }

    // GET /job/:jobId
    const jobMatch = req.url?.match(/^\/job\/([a-f0-9]+)$/);
    if (req.method === 'GET' && jobMatch) {
      const jobId = jobMatch[1];
      const job = jobs.get(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Job not found' }));
        return;
      }
      const position = getPosition(jobId);
      const elapsed = job.startedAt ? Date.now() - job.startedAt : null;
      const response = {
        jobId,
        status: job.status,
        [requiredParam]: job.testFile,
        ...(grepParam ? { [grepParam]: job.grepValue || null } : {}),
        ...(job.projectRoot !== PROJECT_ROOT ? { cwd: job.projectRoot } : {}),
        ...(shouldCheckDevServer && job.devPort !== defaultDevPort ? { devPort: job.devPort } : {}),
        position: job.status === 'queued' ? position : null,
        queueLength: queue.length,
        elapsed: elapsed ? Math.round(elapsed / 1000) + 's' : null,
      };
      if (job.status === 'complete' || job.status === 'error') {
        response.exitCode = job.exitCode;
        response.stdout = job.stdout;
        response.passed = job.exitCode === 0;
        response.duration = job.completedAt && job.startedAt
          ? Math.round((job.completedAt - job.startedAt) / 1000) + 's'
          : null;
        response.memoryKilled = job.memoryKilled || false;
        response.timedOut = job.timedOut || false;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response, null, 2));
      return;
    }

    // POST endpoint — enqueue a test run
    if (req.method === 'POST' && req.url === postEndpoint) {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', async () => {
        let testFile, grepValue, cwd, devPort;
        try {
          const parsed = JSON.parse(body || '{}');
          testFile = parsed[requiredParam] || null;
          grepValue = grepParam ? (parsed[grepParam] || null) : null;
          cwd = parsed.cwd || null;
          devPort = parsed.devPort ? parseInt(parsed.devPort, 10) : defaultDevPort;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
          return;
        }

        if (!testFile) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `\`${requiredParam}\` param required — never run the full suite from agents` }));
          return;
        }

        if (shouldCheckDevServer) {
          if (isNaN(devPort) || devPort < 1 || devPort > 65535) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Invalid devPort: ${devPort}` }));
            return;
          }
        }

        // Validate cwd
        const { projectRoot, testRoot, error: cwdError } = resolveWorktreeCwd(cwd);
        if (cwdError) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: cwdError }));
          return;
        }

        // Check dev server if configured
        if (shouldCheckDevServer) {
          const devUp = await checkDevServerPort(devPort);
          if (!devUp) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: `Dev server not running on port ${devPort}`,
              fix: devPort === defaultDevPort ? 'npm run dev' : `npm run dev -- --port ${devPort}`,
            }));
            return;
          }
        }

        if (queue.length >= maxQueue) {
          log(`WARNING: queue at ${queue.length} jobs`);
        }

        const jobId = makeJobId();
        const position = queue.length + (running ? 1 : 0) + 1;
        const job = {
          jobId,
          testFile,
          grepValue,
          projectRoot,
          testRoot,
          devPort,
          status: 'queued',
          enqueuedAt: Date.now(),
          position,
        };
        jobs.set(jobId, job);
        queue.push(jobId);

        const isWorktree = projectRoot !== PROJECT_ROOT;
        log(`Enqueue [${jobId}] ${requiredParam}="${testFile}"${grepValue ? ` ${grepParam}="${grepValue}"` : ''}${isWorktree ? ` cwd="${projectRoot}"` : ''}${shouldCheckDevServer ? ` devPort=${devPort}` : ''} — position ${position}`);
        runNext();

        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jobId,
          status: 'queued',
          position,
          [requiredParam]: testFile,
          pollUrl: `http://localhost:${port}/job/${jobId}`,
          message: `Job queued at position ${position}. Poll GET /job/${jobId} every 10s for status and results.`,
        }, null, 2));
      });
      return;
    }

    // Fallback — show available endpoints
    const endpoints = {
      [`POST ${postEndpoint}`]: `{"${requiredParam}":"${testRootSubdir}/..."${grepParam ? `,"${grepParam}":"optional"` : ''},"cwd":"/optional/worktree"${shouldCheckDevServer ? ',"devPort":' + defaultDevPort : ''}}`,
      'GET /job/:jobId': 'poll for status + results (status: queued|running|complete)',
      'GET /status': 'queue overview',
      'GET /health': 'liveness',
    };
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ endpoints }));
  });

  server.listen(port, '127.0.0.1', () => {
    log(`Listening on http://localhost:${port}`);
    log(`Project root: ${PROJECT_ROOT}`);
    log(`Test root: ${testRootSubdir}/`);
    log(`Memory limit: ${maxMemoryMB} MB | Timeout: ${testTimeoutMs / 1000}s`);
    log(`POST ${postEndpoint} {"${requiredParam}":"${testRootSubdir}/..."} → GET /job/:id for results`);
    if (shouldCheckDevServer) {
      log(`Dev server check: localhost:${defaultDevPort}`);
    }
    log(`Worktree support: pass "cwd" for isolated runs`);
  });

  process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
  process.on('SIGINT', () => { server.close(() => process.exit(0)); });

  return server;
}

module.exports = { createQueueServer };
