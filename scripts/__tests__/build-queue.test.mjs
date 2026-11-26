// 测试价值
// - 生产入口与可观察结果：调用 scripts/build-queue.mjs 导出的 isHeavyBuildCommand、computeGitStateHash、
//   computeBuildKey、runQueuedBuild 及 CLI 入口，验证排队互斥（AC-1）、同键合并复用（AC-2）、
//   工作区状态隔离（AC-3）、崩溃/非0退出兜底与零残留锁文件（AC-4）。
// - Bug／规则依据：任务 #861af25d-bac5-482c-8a49-dd68b95ccc57 验收标准 AC-1..AC-4 与
//   docs/dev-rules/engineering-conventions.md §3.2。
// - 现有覆盖缺口：仓库此前无跨进程/跨引擎 build 队列与合并执行器及其自动化测试。
// - 最小失败输入：并发两个相同或不同 build 请求、修改 untracked 文件后哈希未变、或持锁进程 SIGKILL 后死锁。
// - tier: unit / local integration (node:test)

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import {
  computeBuildKey,
  computeGitStateHash,
  isHeavyBuildCommand,
  normalizeCommand,
  runQueuedBuild,
} from '../build-queue.mjs';

const CLI_PATH = path.resolve(import.meta.dirname, '../build-queue.mjs');
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assertZeroLeftovers(queueDir) {
  assert.equal(fs.existsSync(path.join(queueDir, 'lock.json')), false, 'lock.json should be cleaned');
  assert.deepEqual(fs.readdirSync(path.join(queueDir, 'tickets')), [], 'tickets/ should be empty');
  assert.deepEqual(fs.readdirSync(path.join(queueDir, 'inflight')), [], 'inflight/ should be empty');
  assert.deepEqual(fs.readdirSync(path.join(queueDir, 'batches')), [], 'batches/ should be empty');
}

function spawnCli(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (c) => stdout.push(c));
    child.stderr.on('data', (c) => stderr.push(c));
    child.on('close', (code) => {
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

test('isHeavyBuildCommand & normalizeCommand: 识别重型 build 命令并排除常规命令', () => {
  const cases = [
    ['pnpm build', true],
    ['pnpm --filter desktop build', true],
    ['npm run build', true],
    ['vite build --mode production', true],
    ['tsc -b', true],
    ['cargo build --release', true],
    ['git status', false],
    ['pnpm test', false],
    ['ls -la', false],
  ];
  for (const [cmd, expected] of cases) {
    assert.equal(isHeavyBuildCommand(cmd), expected, `command=${cmd}`);
  }
  assert.equal(normalizeCommand(['  pnpm ', ' --filter', 'desktop', 'build  ']), 'pnpm --filter desktop build');
});

test('AC-3: computeGitStateHash 覆盖 HEAD、staged/unstaged diff 与 untracked 文件内容，非 git 目录安全降级', () => {
  const nonGit = makeTempDir('bq-nongit-');
  const hNonGit = computeGitStateHash(nonGit);
  assert.match(hNonGit, /^non-git:[0-9a-f]{64}$/);

  const repo = makeTempDir('bq-git-');
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  const hClean = computeGitStateHash(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v2\n');
  const hUnstaged = computeGitStateHash(repo);
  execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore' });
  const hStaged = computeGitStateHash(repo);
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'u1\n');
  const hUntracked1 = computeGitStateHash(repo);
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'u2\n');
  const hUntracked2 = computeGitStateHash(repo);

  const unique = new Set([hClean, hUnstaged, hStaged, hUntracked1, hUntracked2]);
  assert.equal(unique.size, 5, 'all 5 git workspace states must produce distinct hashes');

  const k1 = computeBuildKey({ cwd: repo, command: 'pnpm build', gitStateHash: hClean });
  const k2 = computeBuildKey({ cwd: repo, command: 'pnpm build', gitStateHash: hUntracked2 });
  assert.notEqual(k1.key, k2.key);
});

test('AC-1 & AC-3: 不同键跨进程并发严格串行 (concurrency=1) 且 FIFO 排队，零残留锁', async () => {
  const queueDir = makeTempDir('bq-ac1-');
  const workDir = makeTempDir('bq-work1-');
  const logFile = path.join(workDir, 'trace.log');
  const stub = (id) => {
    const code = `const fs=require('fs');fs.appendFileSync(${JSON.stringify(logFile)},'start:${id}:'+process.pid+'\\n');const end=Date.now()+40;while(Date.now()<end){}fs.appendFileSync(${JSON.stringify(logFile)},'end:${id}:'+process.pid+'\\n');`;
    const b64 = Buffer.from(code, 'utf8').toString('base64');
    return `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${b64}','base64').toString())"`;
  };

  const p1 = spawnCli(['--queue-dir', queueDir, '--cwd', workDir, '--poll-ms', '10', '--', stub('A')], workDir);
  await new Promise((r) => setTimeout(r, 25));
  const p2 = spawnCli(['--queue-dir', queueDir, '--cwd', workDir, '--poll-ms', '10', '--', stub('B')], workDir);
  await new Promise((r) => setTimeout(r, 25));
  const p3 = spawnCli(['--queue-dir', queueDir, '--cwd', workDir, '--poll-ms', '10', '--', stub('C')], workDir);

  const results = await Promise.all([p1, p2, p3]);
  for (const r of results) assert.equal(r.exitCode, 0, r.stderr);

  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 6);
  const events = lines.map((l) => l.split(':'));
  assert.deepEqual(
    events.map(([phase, id]) => `${phase}:${id}`),
    ['start:A', 'end:A', 'start:B', 'end:B', 'start:C', 'end:C'],
  );
  assertZeroLeftovers(queueDir);
});

test('AC-2: 相同 (cwd, git_state_hash, normalized_command) 并发请求合并为单次执行并共享结果', async () => {
  const queueDir = makeTempDir('bq-ac2-');
  const workDir = makeTempDir('bq-work2-');
  const countFile = path.join(workDir, 'count.txt');
  const code = `const fs=require('fs');const f=${JSON.stringify(countFile)};const n=(fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1;fs.writeFileSync(f,String(n));const end=Date.now()+60;while(Date.now()<end){}process.stdout.write('out-'+n);process.stderr.write('err-'+n);`;
  const b64 = Buffer.from(code, 'utf8').toString('base64');
  const cmd = `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${b64}','base64').toString())"`;

  const [r1, r2, r3] = await Promise.all([
    runQueuedBuild({ queueDir, cwd: workDir, command: cmd, gitStateHash: 'same', pollMs: 10 }),
    runQueuedBuild({ queueDir, cwd: workDir, command: cmd, gitStateHash: 'same', pollMs: 10 }),
    runQueuedBuild({ queueDir, cwd: workDir, command: cmd, gitStateHash: 'same', pollMs: 10 }),
  ]);

  for (const r of [r1, r2, r3]) {
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, 'out-1');
    assert.equal(r.stderr, 'err-1');
  }
  assert.equal(fs.readFileSync(countFile, 'utf8'), '1');
  assert.equal([r1, r2, r3].filter((r) => !r.coalesced).length, 1);
  assert.equal([r1, r2, r3].filter((r) => r.coalesced).length, 2);
  assertZeroLeftovers(queueDir);
});

test('AC-4: 非 0 退出码透传给所有合并等待方，且持锁进程被 SIGKILL 后可自动回收并放行后续任务', async () => {
  const queueDir = makeTempDir('bq-ac4-');
  const workDir = makeTempDir('bq-work4-');

  // 1. 非 0 退出码透传给合并等待方，且不阻塞后续任务
  const failCmd = `${process.execPath} -e "const end=Date.now()+50;while(Date.now()<end){}process.stderr.write('boom');process.exit(42);"`;
  const [f1, f2] = await Promise.all([
    runQueuedBuild({ queueDir, cwd: workDir, command: failCmd, gitStateHash: 'fail-key', pollMs: 10 }),
    runQueuedBuild({ queueDir, cwd: workDir, command: failCmd, gitStateHash: 'fail-key', pollMs: 10 }),
  ]);
  assert.equal(f1.exitCode, 42);
  assert.equal(f2.exitCode, 42);
  assert.equal(f1.stderr, 'boom');
  assert.equal(f2.stderr, 'boom');

  // 2. 持锁进程被 SIGKILL 强制杀死后，后续任务通过 PID 存活检测立即回收锁并完成
  const hangChild = spawn(
    process.execPath,
    [CLI_PATH, '--queue-dir', queueDir, '--cwd', workDir, '--poll-ms', '10', '--', `${process.execPath} -e "setInterval(()=>{},1000)"`],
    { cwd: workDir, stdio: 'ignore' },
  );
  // 等待 lock.json 出现
  const lockPath = path.join(queueDir, 'lock.json');
  while (!fs.existsSync(lockPath)) {
    await new Promise((r) => setTimeout(r, 10));
  }
  hangChild.kill('SIGKILL');
  await new Promise((r) => hangChild.on('close', r));

  const recovered = await runQueuedBuild({
    queueDir,
    cwd: workDir,
    command: `${process.execPath} -e "process.stdout.write('recovered')"`,
    gitStateHash: 'recover-key',
    pollMs: 10,
  });
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.stdout, 'recovered');
  assertZeroLeftovers(queueDir);
});

test('AC-5 (1 + N -> 1 攒批合并): 第 1 个编译运行期间后续到达的 N 个不同 gitStateHash 的同命令请求自动合并为第 2 次编译', async () => {
  const queueDir = makeTempDir('bq-ac5-');
  const workDir = makeTempDir('bq-work5-');
  let runCount = 0;
  let releaseFirstRun;
  const firstRunGate = new Promise((resolve) => {
    releaseFirstRun = resolve;
  });
  let notifyFirstStarted;
  const firstStarted = new Promise((resolve) => {
    notifyFirstStarted = resolve;
  });

  const runner = async () => {
    runCount += 1;
    const myRun = runCount;
    if (myRun === 1) {
      notifyFirstStarted();
      await firstRunGate;
    }
    return { exitCode: 0, signal: null, stdout: `build-run-${myRun}`, stderr: '' };
  };

  // 启动第 1 个编译（gitStateHash = state-1）并等待它进入 running
  const p1 = runQueuedBuild({
    queueDir,
    cwd: workDir,
    command: 'pnpm --filter desktop typecheck',
    gitStateHash: 'state-1',
    pollMs: 5,
    runner,
  });
  await firstStarted;

  // 在第 1 个编译尚未完成前，陆续到来 3 个代码已改动（不同 gitStateHash）的相同编译命令
  const p2 = runQueuedBuild({
    queueDir,
    cwd: workDir,
    command: 'pnpm --filter desktop typecheck',
    gitStateHash: 'state-2',
    pollMs: 5,
    runner,
  });
  await new Promise((r) => setTimeout(r, 15));
  const p3 = runQueuedBuild({
    queueDir,
    cwd: workDir,
    command: 'pnpm --filter desktop typecheck',
    gitStateHash: 'state-3',
    pollMs: 5,
    runner,
  });
  const p4 = runQueuedBuild({
    queueDir,
    cwd: workDir,
    command: 'pnpm --filter desktop typecheck',
    gitStateHash: 'state-4',
    pollMs: 5,
    runner,
  });
  await new Promise((r) => setTimeout(r, 15));

  // 放行第 1 个编译，后续 3 个请求应合并为唯一的第 2 次编译（总共只执行 2 次，而非 4 次）
  releaseFirstRun();
  const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

  assert.equal(runCount, 2, '1 running + 3 queued builds must coalesce into exactly 2 executions total');
  assert.equal(r1.stdout, 'build-run-1');
  assert.equal(r1.coalesced, false);
  for (const r of [r2, r3, r4]) {
    assert.equal(r.stdout, 'build-run-2');
    assert.equal(r.exitCode, 0);
  }
  assert.equal([r2, r3, r4].filter((r) => !r.coalesced).length, 1);
  assert.equal([r2, r3, r4].filter((r) => r.coalesced && r.batchCoalesced).length, 2);
  assertZeroLeftovers(queueDir);
});
