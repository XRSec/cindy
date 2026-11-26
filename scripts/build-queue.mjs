#!/usr/bin/env node
// Purpose: Host-wide FIFO build queue (concurrency=1) with in-flight coalescing.
// Context: Route A lightweight cross-engine build serializer for Cindy multi-agent tasks.
// Usage: node scripts/build-queue.mjs [--queue-dir <dir>] [--cwd <dir>] -- <cmd...>
// Prerequisites: Node.js >= 22; optional git binary for git_state_hash.

import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_QUEUE_DIR = path.join(os.tmpdir(), 'cindy-build-queue');
const DEFAULT_POLL_MS = 30;
const DEFAULT_STALE_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 2_000;
const HEAVY_BUILD_PATTERNS = [
  /^(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:--filter\s+\S+\s+|-[rw]\s+)*build(?:\s|$)/i,
  /^(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?(?:tsc|vite\s+build|webpack|esbuild|rollup|tsup)(?:\s|$)/i,
  /^(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?(?:next|nuxt|astro)\s+build(?:\s|$)/i,
  /^(?:turbo|nx)\s+(?:run\s+)?build(?:\s|$)/i,
  /^cargo\s+build(?:\s|$)/i,
  /^(?:cmake\s+--build|xcodebuild|(?:\.\/)?gradlew?\s+build)(?:\s|$)/i,
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function normalizeCommand(cmd) {
  const raw = Array.isArray(cmd) ? cmd.map((s) => String(s).trim()).filter(Boolean).join(' ') : String(cmd ?? '');
  return raw.replace(/\s+/g, ' ').trim();
}

export function isHeavyBuildCommand(cmd) {
  const normalized = normalizeCommand(cmd);
  if (!normalized) return false;
  return HEAVY_BUILD_PATTERNS.some((re) => re.test(normalized));
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function hashUntrackedFiles(cwd) {
  const out = runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!out) return '';
  const files = out.split('\0').filter(Boolean).sort();
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    h.update(rel);
    h.update('\0');
    try {
      const full = path.join(cwd, rel);
      const stat = fs.statSync(full);
      if (stat.isFile()) {
        h.update(fs.readFileSync(full));
      }
    } catch {
      h.update('UNREADABLE');
    }
    h.update('\0');
  }
  return h.digest('hex');
}

export function computeGitStateHash(cwd) {
  const inside = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside || inside.trim() !== 'true') {
    const resolved = safeRealpath(cwd);
    return `non-git:${sha256(resolved)}`;
  }
  const head = (runGit(cwd, ['rev-parse', 'HEAD']) ?? 'UNBORN').trim();
  const status = runGit(cwd, ['status', '--porcelain=v1']) ?? '';
  const diff = head === 'UNBORN'
    ? `${runGit(cwd, ['diff', '--cached', '--binary']) ?? ''}${runGit(cwd, ['diff', '--binary']) ?? ''}`
    : (runGit(cwd, ['diff', '--binary', 'HEAD']) ?? '');
  const untracked = hashUntrackedFiles(cwd);
  return sha256(JSON.stringify({ head, status, diff, untracked }));
}

function safeRealpath(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function computeBuildKey({ cwd, command, gitStateHash }) {
  const realCwd = safeRealpath(cwd ?? process.cwd());
  const normalizedCommand = normalizeCommand(command);
  const stateHash = gitStateHash ?? computeGitStateHash(realCwd);
  const key = sha256(JSON.stringify([realCwd, stateHash, normalizedCommand]));
  const batchKey = sha256(JSON.stringify([realCwd, normalizedCommand]));
  return { key, batchKey, cwd: realCwd, gitStateHash: stateHash, normalizedCommand };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, filePath);
}

function unlinkIfExists(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function ensureQueueDirs(queueDir) {
  const dirs = {
    root: queueDir,
    tickets: path.join(queueDir, 'tickets'),
    inflight: path.join(queueDir, 'inflight'),
    batches: path.join(queueDir, 'batches'),
    results: path.join(queueDir, 'results'),
    lockPath: path.join(queueDir, 'lock.json'),
  };
  for (const d of [dirs.root, dirs.tickets, dirs.inflight, dirs.batches, dirs.results]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return dirs;
}

function tryCreateExclusiveJson(filePath, payload) {
  try {
    const fd = fs.openSync(filePath, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify(payload), 0, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  }
}

function cleanDeadPidFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  const alive = [];
  for (const name of entries) {
    const full = path.join(dir, name);
    const data = readJsonSafe(full);
    const pid = data?.pid ?? data?.leaderPid;
    if (!data || !isPidAlive(pid)) {
      unlinkIfExists(full);
      continue;
    }
    alive.push(name);
  }
  return alive;
}

function isLockStale(lockData, staleMs) {
  if (!lockData) return true;
  if (!isPidAlive(lockData.pid)) return true;
  const lastBeat = Number(lockData.heartbeatAt ?? lockData.createdAt ?? 0);
  return Date.now() - lastBeat > staleMs;
}

function releaseLockIfOwned(lockPath, token) {
  const current = readJsonSafe(lockPath);
  if (current && current.token === token) {
    unlinkIfExists(lockPath);
  }
}

async function acquireFifoLock({ dirs, ticketName, key, token, pollMs, staleMs, signal }) {
  while (true) {
    if (signal?.aborted) throw new Error('Aborted');
    cleanDeadPidFiles(dirs.inflight);
    cleanDeadPidFiles(dirs.batches);
    const aliveTickets = cleanDeadPidFiles(dirs.tickets);
    const isHead = aliveTickets.length === 0 || aliveTickets[0] === ticketName;
    if (isHead) {
      const payload = { pid: process.pid, token, key, createdAt: Date.now(), heartbeatAt: Date.now() };
      if (tryCreateExclusiveJson(dirs.lockPath, payload)) {
        return;
      }
      const existing = readJsonSafe(dirs.lockPath);
      if (isLockStale(existing, staleMs)) {
        unlinkIfExists(dirs.lockPath);
        continue;
      }
    }
    await sleep(pollMs);
  }
}

function executeShellCommand(command, cwd, signal) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      stderrChunks.push(Buffer.from(String(err?.message ?? err)));
      resolve({ exitCode: 1, signal: null, stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8') });
    });
    child.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: code ?? (sig ? 1 : 0),
        signal: sig ?? null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

async function waitForCoalescedResult({ inflightPath, inflightData, pollMs }) {
  const resultPath = inflightData.resultPath;
  while (true) {
    const result = readJsonSafe(resultPath);
    if (result) {
      return { ...result, coalesced: true, runId: inflightData.runId };
    }
    const currentInflight = readJsonSafe(inflightPath);
    if (!currentInflight || currentInflight.runId !== inflightData.runId) {
      const lateResult = readJsonSafe(resultPath);
      if (lateResult) {
        return { ...lateResult, coalesced: true, runId: inflightData.runId };
      }
      return null;
    }
    if (!isPidAlive(currentInflight.leaderPid)) {
      unlinkIfExists(inflightPath);
      return null;
    }
    await sleep(pollMs);
  }
}

async function runAsLeader({ dirs, key, cwd, normalizedCommand, runId, inflightPath, batchPath, resultPath, pollMs, staleMs, heartbeatMs, runner, signal }) {
  const token = crypto.randomBytes(8).toString('hex');
  const ticketName = `${String(Date.now()).padStart(15, '0')}-${String(process.pid).padStart(7, '0')}-${runId}.json`;
  const ticketPath = path.join(dirs.tickets, ticketName);
  fs.writeFileSync(ticketPath, JSON.stringify({ pid: process.pid, runId, key }), 'utf8');

  let heartbeatTimer = null;
  let lockAcquired = false;
  const cleanup = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (lockAcquired) releaseLockIfOwned(dirs.lockPath, token);
    unlinkIfExists(ticketPath);
    const cur = readJsonSafe(inflightPath);
    if (cur && cur.runId === runId) unlinkIfExists(inflightPath);
    if (batchPath) {
      const curBatch = readJsonSafe(batchPath);
      if (curBatch && curBatch.runId === runId) unlinkIfExists(batchPath);
    }
  };
  signal?.addEventListener('abort', cleanup, { once: true });

  try {
    await acquireFifoLock({ dirs, ticketName, key, token, pollMs, staleMs, signal });
    lockAcquired = true;

    // Close the pending batch window before execution starts so any request
    // arriving while this run is already executing starts a single next-wave batch.
    if (batchPath) {
      const curBatch = readJsonSafe(batchPath);
      if (curBatch && curBatch.runId === runId) unlinkIfExists(batchPath);
    }

    writeJsonAtomic(inflightPath, {
      runId, key, leaderPid: process.pid, status: 'running', createdAt: Date.now(), resultPath,
    });

    heartbeatTimer = setInterval(() => {
      const cur = readJsonSafe(dirs.lockPath);
      if (cur && cur.token === token) {
        writeJsonAtomic(dirs.lockPath, { ...cur, heartbeatAt: Date.now() });
      }
    }, heartbeatMs);
    heartbeatTimer.unref();

    const execResult = await (runner
      ? runner(normalizedCommand, cwd, signal)
      : executeShellCommand(normalizedCommand, cwd, signal));
    const finalResult = {
      exitCode: Number(execResult?.exitCode ?? 0),
      signal: execResult?.signal ?? null,
      stdout: String(execResult?.stdout ?? ''),
      stderr: String(execResult?.stderr ?? ''),
    };
    writeJsonAtomic(resultPath, finalResult);
    return { ...finalResult, coalesced: false, runId };
  } finally {
    signal?.removeEventListener('abort', cleanup);
    cleanup();
  }
}

export async function runQueuedBuild(options) {
  const cwd = options?.cwd ?? process.cwd();
  const normalizedCommand = normalizeCommand(options?.command);
  if (!normalizedCommand) throw new Error('Command is required');

  const queueDir = options?.queueDir ?? process.env.CINDY_BUILD_QUEUE_DIR ?? DEFAULT_QUEUE_DIR;
  const pollMs = options?.pollMs ?? DEFAULT_POLL_MS;
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const dirs = ensureQueueDirs(queueDir);
  const { key, batchKey, cwd: realCwd, gitStateHash } = computeBuildKey({
    cwd,
    command: normalizedCommand,
    gitStateHash: options?.gitStateHash,
  });
  const inflightPath = path.join(dirs.inflight, `${key}.json`);
  const batchPath = path.join(dirs.batches, `${batchKey}.json`);

  while (true) {
    // 1. Exact (cwd, git_state_hash, normalized_command) match already queued or running: attach directly.
    const existingExact = readJsonSafe(inflightPath);
    if (existingExact) {
      if (!isPidAlive(existingExact.leaderPid)) {
        unlinkIfExists(inflightPath);
      } else {
        const coalesced = await waitForCoalescedResult({ inflightPath, inflightData: existingExact, pollMs });
        if (coalesced) {
          return { ...coalesced, key, batchKey, cwd: realCwd, gitStateHash, normalizedCommand };
        }
        continue;
      }
    }

    // 2. Trailing batch coalescing (1 + N -> 1): if another build for the same (cwd, normalized_command)
    // is already queued and waiting for the current build to finish, coalesce all N queued requests into
    // that single pending batch run instead of spawning N back-to-back builds.
    const existingBatch = readJsonSafe(batchPath);
    if (existingBatch) {
      if (!isPidAlive(existingBatch.leaderPid)) {
        unlinkIfExists(batchPath);
      } else {
        const coalesced = await waitForCoalescedResult({ inflightPath: batchPath, inflightData: existingBatch, pollMs });
        if (coalesced) {
          return { ...coalesced, batchCoalesced: true, key, batchKey, cwd: realCwd, gitStateHash, normalizedCommand };
        }
        continue;
      }
    }

    const runId = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const resultPath = path.join(dirs.results, `${runId}.json`);
    const payload = {
      runId, key, batchKey, leaderPid: process.pid, status: 'queued', createdAt: Date.now(), resultPath,
    };
    const claimedBatch = tryCreateExclusiveJson(batchPath, payload);
    if (!claimedBatch) continue;
    const claimedExact = tryCreateExclusiveJson(inflightPath, payload);
    if (!claimedExact) {
      const curBatch = readJsonSafe(batchPath);
      if (curBatch && curBatch.runId === runId) unlinkIfExists(batchPath);
      continue;
    }

    const res = await runAsLeader({
      dirs, key, cwd: realCwd, normalizedCommand, runId, inflightPath, batchPath, resultPath,
      pollMs, staleMs, heartbeatMs, runner: options?.runner, signal: options?.signal,
    });
    return { ...res, key, batchKey, cwd: realCwd, gitStateHash, normalizedCommand };
  }
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const sepIdx = args.indexOf('--');
  const flagArgs = sepIdx === -1 ? args : args.slice(0, sepIdx);
  const cmdArgs = sepIdx === -1 ? [] : args.slice(sepIdx + 1);
  const opts = { cwd: process.cwd(), queueDir: undefined, pollMs: undefined, staleMs: undefined, json: false };
  const positional = [];

  for (let i = 0; i < flagArgs.length; i += 1) {
    const a = flagArgs[i];
    if (a === '--json') opts.json = true;
    else if (a === '--cwd') opts.cwd = flagArgs[++i];
    else if (a.startsWith('--cwd=')) opts.cwd = a.slice(6);
    else if (a === '--queue-dir') opts.queueDir = flagArgs[++i];
    else if (a.startsWith('--queue-dir=')) opts.queueDir = a.slice(12);
    else if (a === '--poll-ms') opts.pollMs = Number(flagArgs[++i]);
    else if (a === '--stale-ms') opts.staleMs = Number(flagArgs[++i]);
    else positional.push(a);
  }
  const command = cmdArgs.length > 0 ? cmdArgs.join(' ') : positional.join(' ');
  return { ...opts, command };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.command) {
    process.stderr.write('Usage: node scripts/build-queue.mjs [--queue-dir <dir>] [--cwd <dir>] [--json] -- <cmd...>\n');
    process.exit(2);
  }
  const ac = new AbortController();
  const handleSignal = (sig) => {
    ac.abort();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  const res = await runQueuedBuild({ ...parsed, signal: ac.signal });
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(res)}\n`);
  } else {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
  process.exit(res.exitCode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
