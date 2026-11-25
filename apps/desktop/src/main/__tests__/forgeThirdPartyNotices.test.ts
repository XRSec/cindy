import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { ForgePlatform } from '@electron-forge/shared-types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type PackagerUnzipModule,
  extractElectronZipCompat,
  installPackagerZipExtractorPatch,
  resolveBundledElectronDownloadOptions,
} from '../../../forge-electron-zip';
import {
  desktopNoticeNameForPlatform,
  packagedResourcesPath,
  stagePackagedThirdPartyNotices,
} from '../../../forge-third-party-notices';

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdmaker-forge-notices-'));
  fixtures.push(root);
  const noticesRoot = path.join(root, 'docs', 'legal', 'notices');
  fs.mkdirSync(noticesRoot, { recursive: true });
  for (const platform of ['win', 'macos', 'linux']) {
    fs.writeFileSync(path.join(noticesRoot, `desktop-${platform}.txt`), `${platform} open\n`);
    fs.writeFileSync(
      path.join(noticesRoot, `desktop-${platform}-restricted.txt`),
      `${platform} restricted\n`,
    );
  }
  return { root, noticesRoot };
}

describe('Forge third-party notice staging', () => {
  it.each([
    ['win32', 'desktop-win.txt'],
    ['darwin', 'desktop-macos.txt'],
    ['mas', 'desktop-macos.txt'],
    ['linux', 'desktop-linux.txt'],
  ] as const)('maps %s to %s', (platform, expected) => {
    expect(desktopNoticeNameForPlatform(platform)).toBe(expected);
  });

  it.each(['darwin', 'mas'] as const)('stages %s notices under Contents/Resources', (platform) => {
    const fixture = createFixture();
    const buildPath = path.join(fixture.root, 'xdt-maker.app');
    const resourcesDir = path.join(buildPath, 'Contents', 'Resources');
    fs.mkdirSync(resourcesDir, { recursive: true });

    stagePackagedThirdPartyNotices(buildPath, platform, fixture.noticesRoot);

    expect(packagedResourcesPath(buildPath, platform)).toBe(resourcesDir);
    expect(fs.readFileSync(path.join(resourcesDir, 'THIRD-PARTY-NOTICES.txt'), 'utf8')).toBe(
      'macos open\n',
    );
  });

  it.each(['darwin', 'mas'] as const)(
    'stages %s notices when buildPath is the platform output dir (Forge outputPaths)',
    (platform) => {
      // 复现真实 postPackage:buildPath 是平台产物目录,.app 在其内部。
      const fixture = createFixture();
      const buildPath = path.join(fixture.root, 'xdt-maker-darwin-arm64');
      const resourcesDir = path.join(buildPath, 'xdt-maker.app', 'Contents', 'Resources');
      fs.mkdirSync(resourcesDir, { recursive: true });

      stagePackagedThirdPartyNotices(buildPath, platform, fixture.noticesRoot);

      expect(packagedResourcesPath(buildPath, platform)).toBe(resourcesDir);
      expect(fs.readFileSync(path.join(resourcesDir, 'THIRD-PARTY-NOTICES.txt'), 'utf8')).toBe(
        'macos open\n',
      );
    },
  );

  it.each([
    ['win32', 'win'],
    ['linux', 'linux'],
  ] as const)('stages %s notices under resources', (platform, noticePlatform) => {
    const fixture = createFixture();
    const buildPath = path.join(fixture.root, `xdt-maker-${platform}`);
    const resourcesDir = path.join(buildPath, 'resources');
    fs.mkdirSync(resourcesDir, { recursive: true });

    stagePackagedThirdPartyNotices(buildPath, platform as ForgePlatform, fixture.noticesRoot);

    expect(packagedResourcesPath(buildPath, platform as ForgePlatform)).toBe(resourcesDir);
    expect(fs.readFileSync(path.join(resourcesDir, 'THIRD-PARTY-NOTICES.txt'), 'utf8')).toBe(
      `${noticePlatform} open\n`,
    );
  });
});

/*
测试价值
- 生产入口与可观察结果：`installPackagerZipExtractorPatch` / `extractElectronZipCompat` 与 `resolveBundledElectronDownloadOptions`；Node >= 24 下 Electron `.zip`（含 Framework symlink）打包阶段在百毫秒级解压完成而不在 `Packaging for arm64 on darwin` 永久死锁，且命中本地 Electron 缓存时直接用随包 checksums 离线校验。
- Bug／规则依据：Node 24/26 下 `@electron/packager` 旧依赖 `extract-zip@2.0.1` (`get-stream@5.2.0` + `yauzl`) 解压含 symlink 的 Electron 包死锁，及未透传 `electron/checksums.json` 导致每次打包强制拉取远端 `SHASUMS256.txt`；跨平台能力探测遵循 `engineering-conventions.md` §3.2、§3.3。
- 现有覆盖缺口：`forgeThirdPartyNotices.test.ts` 与 `forgeMacLocales.test.ts` 仅覆盖 postPackage/afterCopyExtraResources 文件拷贝，未覆盖 `@electron/packager` 解压与 checksum 选项装配。
- 最小失败输入：含 Unix symlink 条目（`0120777`）的 zip 归档在 Node 26 交给 `@electron/packager` 解压入口，以及带/不带 `electron_use_remote_checksums` 的下载选项解析。
- tier：unit（纯内存构造最小 zip 归档 + 临时目录，零网络、零外部进程，并入既有 Forge 单测文件避免新开小文件）。
- 实测耗时：< 0.5s（`pnpm --dir apps/desktop exec vitest run src/main/__tests__/forgeThirdPartyNotices.test.ts`）。
*/
function buildStoredZip(entries: Array<{ name: string; data: Buffer; unixMode: number }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    // Archive entry names use ZIP's stable forward-slash wire format.
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = zlib.crc32(entry.data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // version made by Unix (3)
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((entry.unixMode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, entry.data);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + entry.data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function canCreateSymlinks(tempRoot: string): boolean {
  const probeTarget = path.join(tempRoot, 'probe-target');
  const probeLink = path.join(tempRoot, 'probe-link');
  try {
    fs.writeFileSync(probeTarget, 'ok');
    fs.symlinkSync('probe-target', probeLink);
    return fs.lstatSync(probeLink).isSymbolicLink();
  } catch {
    return false;
  } finally {
    fs.rmSync(probeLink, { force: true });
    fs.rmSync(probeTarget, { force: true });
  }
}

describe('Forge Electron zip extraction & local checksum options', () => {
  it('patches packager unzip and extracts files and symlinks without hanging on Node >= 24', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-forge-zip-'));
    fixtures.push(root);
    const symlinksSupported = canCreateSymlinks(root);

    const entries: Array<{ name: string; data: Buffer; unixMode: number }> = [
      {
        name: 'Electron.app/Contents/Resources/version',
        data: Buffer.from('v42.11.12\n', 'utf8'),
        unixMode: 0o100644,
      },
    ];
    if (symlinksSupported) {
      entries.push({
        name: 'Electron.app/Contents/Frameworks/Current',
        data: Buffer.from('../Resources/version', 'utf8'),
        unixMode: 0o120777,
      });
    }

    const zipPath = path.join(root, 'electron-fixture.zip');
    const extractDir = path.join(root, 'out');
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(zipPath, buildStoredZip(entries));

    const fakeUnzip: PackagerUnzipModule = {
      extractElectronZip: async () => {
        throw new Error('unpatched extractElectronZip should not run');
      },
    };
    installPackagerZipExtractorPatch(fakeUnzip);
    expect(fakeUnzip.extractElectronZip).toBe(extractElectronZipCompat);

    await fakeUnzip.extractElectronZip(zipPath, extractDir);

    const versionFile = path.join(extractDir, 'Electron.app', 'Contents', 'Resources', 'version');
    expect(fs.readFileSync(versionFile, 'utf8')).toBe('v42.11.12\n');
    if (symlinksSupported) {
      const linkPath = path.join(extractDir, 'Electron.app', 'Contents', 'Frameworks', 'Current');
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(linkPath, 'utf8')).toBe('v42.11.12\n');
    }
  });

  it.each([
    {
      label: 'returns bundled checksums when pinned desktop & installed electron versions match',
      env: {},
      desktopVersion: '42.11.12',
      installedVersion: '42.11.12',
      checksums: { 'electron-v42.11.12-darwin-arm64.zip': 'abc123' },
      expected: { checksums: { 'electron-v42.11.12-darwin-arm64.zip': 'abc123' } },
    },
    {
      label: 'honors electron_use_remote_checksums override',
      env: { electron_use_remote_checksums: '1' },
      desktopVersion: '42.11.12',
      installedVersion: '42.11.12',
      checksums: { 'electron-v42.11.12-darwin-arm64.zip': 'abc123' },
      expected: undefined,
    },
    {
      label: 'skips local checksums when versions diverge',
      env: {},
      desktopVersion: '42.11.12',
      installedVersion: '41.0.0',
      checksums: { 'electron-v41.0.0-darwin-arm64.zip': 'def456' },
      expected: undefined,
    },
  ])('$label', ({ env, desktopVersion, installedVersion, checksums, expected }) => {
    const loader = (specifier: string): unknown => {
      if (specifier === './package.json') {
        return { devDependencies: { electron: desktopVersion } };
      }
      if (specifier === 'electron/package.json') {
        return { version: installedVersion };
      }
      if (specifier === 'electron/checksums.json') {
        return checksums;
      }
      throw new Error(`unexpected specifier: ${specifier}`);
    };
    expect(resolveBundledElectronDownloadOptions(env, loader)).toEqual(expected);
  });
});
