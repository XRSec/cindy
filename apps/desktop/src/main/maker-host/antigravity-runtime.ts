import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GOOGLE_MAC_REQUIREMENT = 'anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"';
const WINDOWS_SIGNATURE_CHECK = `
$ErrorActionPreference = 'Stop'
$file = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:CINDY_AGY_VERIFY_PATH))
$signature = Get-AuthenticodeSignature -LiteralPath $file
if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate -or
    $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -cne 'Google LLC') { exit 1 }
exit 0
`;
const MAX_NVM_VERSIONS = 16;
const verificationCache = new Map<string, string>();

export function supportsAntigravityRuntime(platform = process.platform, arch = process.arch): boolean {
  return (platform === 'win32' && arch === 'x64') || (platform === 'darwin' && arch === 'arm64');
}

function fingerprint(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.size === 0n) throw new Error('ANTIGRAVITY_UNVERIFIED_RUNTIME');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
}

/** Check the OS signature before the CLI receives any account, workspace, or ACP arguments. */
export function assertVerifiedAntigravityBinary(binary: string): string {
  if (!supportsAntigravityRuntime() || !path.isAbsolute(binary)
    || fs.realpathSync(binary) !== binary
    || !/^(?:agy|antigravity)(?:\.exe)?$/i.test(path.basename(binary))) {
    throw new Error('ANTIGRAVITY_UNVERIFIED_RUNTIME');
  }
  fs.accessSync(binary, fs.constants.X_OK);
  const before = fingerprint(binary);
  if (verificationCache.get(binary) === before) return before;
  verificationCache.delete(binary);
  const options = { timeout: 15_000, windowsHide: true, stdio: 'ignore' as const };
  const windows = process.platform === 'win32';
  if (windows && !/\.exe$/i.test(binary)) throw new Error('ANTIGRAVITY_UNVERIFIED_RUNTIME');
  const result = windows
    ? spawnSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
        '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_SIGNATURE_CHECK, 'utf16le').toString('base64'),
      ], { ...options, env: { ...process.env, CINDY_AGY_VERIFY_PATH: Buffer.from(binary).toString('base64') } })
    : spawnSync('/usr/bin/codesign', ['--verify', '--strict', '-R', `=${GOOGLE_MAC_REQUIREMENT}`, binary], options);
  if (result.status !== 0 || result.error || fingerprint(binary) !== before || fs.realpathSync(binary) !== binary) {
    throw new Error('ANTIGRAVITY_UNVERIFIED_RUNTIME');
  }
  if (verificationCache.size >= 16) {
    const oldest = verificationCache.keys().next().value;
    if (oldest !== undefined) verificationCache.delete(oldest);
  }
  verificationCache.set(binary, before);
  return before;
}

function envGet(env: NodeJS.ProcessEnv, name: string, windows: boolean): string | undefined {
  if (!windows) return typeof env[name] === 'string' ? env[name] : undefined;
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && typeof env[key] === 'string') return env[key];
  }
  return undefined;
}

/** `prefix=` from the user's `~/.npmrc` (where `npm i -g` places executables). */
function npmPrefixFromRc(env: NodeJS.ProcessEnv, homeDir: string, windows: boolean): string | undefined {
  if (!homeDir) return undefined;
  let text: string;
  try {
    const file = path.join(homeDir, '.npmrc');
    if (fs.statSync(file).size > 64 * 1024) return undefined;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const match = /^[ \t]*prefix[ \t]*=[ \t]*(.+?)[ \t]*$/m.exec(text);
  if (!match) return undefined;
  let value = match[1].replace(/^(["'])(.*)\1$/, '$2');
  value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => envGet(env, name, windows) ?? '');
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = homeDir + value.slice(1);
  }
  return path.isAbsolute(value) ? value : undefined;
}

function compareVersionNamesDesc(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  }
  return 0;
}

/** `bin` directories of nvm-managed Node versions, newest first. */
function nvmBinDirs(env: NodeJS.ProcessEnv, homeDir: string): string[] {
  const nvmDir = envGet(env, 'NVM_DIR', false)?.trim() || (homeDir ? path.join(homeDir, '.nvm') : '');
  if (!nvmDir) return [];
  const versionsDir = path.join(nvmDir, 'versions', 'node');
  let names: string[];
  try {
    names = fs.readdirSync(versionsDir).filter(name => /^v\d+\.\d+\.\d+$/.test(name));
  } catch {
    return [];
  }
  return names
    .sort(compareVersionNamesDesc)
    .slice(0, MAX_NVM_VERSIONS)
    .map(name => path.join(versionsDir, name, 'bin'));
}

function candidateBinaryDirs(env: NodeJS.ProcessEnv, homeDir: string, windows: boolean): string[] {
  const rawDirs: string[] = [];
  const pathValue = envGet(env, 'PATH', windows) ?? '';
  for (const entry of pathValue.split(path.delimiter)) {
    const cleaned = entry.trim().replace(/^"(.*)"$/, '$1');
    if (cleaned) rawDirs.push(cleaned);
  }
  const npmPrefix = npmPrefixFromRc(env, homeDir, windows);
  if (npmPrefix) rawDirs.push(windows ? npmPrefix : path.join(npmPrefix, 'bin'));
  const pnpmHome = envGet(env, 'PNPM_HOME', windows)?.trim();
  if (windows) {
    const localAppData = envGet(env, 'LOCALAPPDATA', true)?.trim() || (homeDir ? path.join(homeDir, 'AppData', 'Local') : '');
    if (localAppData) rawDirs.push(path.join(localAppData, 'agy', 'bin'));
    const appData = envGet(env, 'APPDATA', true)?.trim() || (homeDir ? path.join(homeDir, 'AppData', 'Roaming') : '');
    if (appData) rawDirs.push(path.join(appData, 'npm'));
    if (localAppData) {
      rawDirs.push(path.join(localAppData, 'Volta', 'bin'));
      if (pnpmHome) rawDirs.push(pnpmHome);
      rawDirs.push(path.join(localAppData, 'pnpm'));
    }
    if (homeDir) rawDirs.push(path.join(homeDir, '.bun', 'bin'));
  } else {
    if (homeDir) {
      rawDirs.push(
        path.join(homeDir, '.agy', 'bin'),
        path.join(homeDir, '.npm-global', 'bin'),
        path.join(homeDir, '.local', 'bin'),
        path.join(homeDir, '.volta', 'bin'),
      );
    }
    rawDirs.push('/opt/homebrew/bin', '/usr/local/bin');
    if (homeDir) {
      rawDirs.push(...nvmBinDirs(env, homeDir));
      if (pnpmHome) rawDirs.push(pnpmHome);
      rawDirs.push(
        path.join(homeDir, 'Library', 'pnpm'),
        path.join(homeDir, '.local', 'share', 'pnpm'),
        path.join(homeDir, '.bun', 'bin'),
      );
    }
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dir of rawDirs) {
    if (!path.isAbsolute(dir)) continue;
    const normalized = path.normalize(dir).replace(/[\\/]+$/, '') || path.sep;
    const key = windows ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(normalized);
  }
  return unique;
}

/** Discover and verify a pre-installed official Antigravity CLI without touching user config. */
export function discoverInstalledAntigravityBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): string | null {
  if (!supportsAntigravityRuntime()) return null;
  const windows = process.platform === 'win32';
  const names = windows ? ['agy.exe'] : ['agy'];
  const seen = new Set<string>();
  for (const dir of candidateBinaryDirs(env, homeDir, windows)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const resolved = fs.realpathSync(candidate);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        assertVerifiedAntigravityBinary(resolved);
        return resolved;
      } catch {
        // Skip missing, non-executable, or unverified candidates.
      }
    }
  }
  return null;
}
