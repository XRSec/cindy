// Shared Vite build/renderer target manifest and ASAR unpack constants
// consumed by both forge.config.ts and incremental local-vite-runner.mjs.

export const BASE_ASAR_UNPACK_GLOB =
  '**/{@img/{sharp-libvips-*,sharp-win32-*},loudness,native/sqlite-vec,node-pty,sherpa-onnx-{darwin,win,linux}-*}/**';

// Exact pattern produced by AutoUnpackNativesPlugin appending `,**/{.**,**}/**/*.node`.
export const FULL_ASAR_UNPACK_GLOB = `{${BASE_ASAR_UNPACK_GLOB},**/{.**,**}/**/*.node}`;

export const VITE_BUILD_TARGETS = [
  {
    entry: 'src/main/index.ts',
    config: 'vite.main.config.ts',
    target: 'main',
  },
  {
    entry: 'src/main/localDb/worker/dbWorker.ts',
    config: 'vite.db-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/localDb/dbSlimmingMaintenanceProcess.ts',
    config: 'vite.db-slimming-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/cindy-brain/libraryDbWorker.ts',
    config: 'vite.library-db-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/im/wechat/silkWorker.ts',
    config: 'vite.silk-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/voice-input/speaker/speakerGateWorker.ts',
    config: 'vite.speaker-gate-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/voice-input/local-asr/localAsrWorker.ts',
    config: 'vite.speaker-gate-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/im/imessage/archiveWorker.ts',
    config: 'vite.node-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/bot-import/openclawCronWorker.ts',
    config: 'vite.node-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/maker-host/claudeCliStatusWorker.ts',
    config: 'vite.node-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/performance-trace/traceRedactionWorker.ts',
    config: 'vite.node-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/worktree/recoveryArchiveWorker.ts',
    config: 'vite.recovery-archive-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/process-monitor/windowsProcessScanWorker.ts',
    config: 'vite.process-scan-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/mcp-integrations/forgeIconConversionProcess.ts',
    config: 'vite.forge-icon-conversion-process.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/reviewer/reviewPdfUtilityProcess.ts',
    config: 'vite.review-pdf-process.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/skillhub/customizationScanProcess.ts',
    config: 'vite.node-worker.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/watcher-host/watcherHostProcess.ts',
    config: 'vite.watcher-host.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/worklouder-codex/workLouderCodexHostProcess.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/cindy-brain/piSubagentRunnerProcess.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/cindy-brain/nodeRuntimeWorkerProcess.desktop.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/cindy-brain/forgeScaffoldWorkerProcess.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/main/cindy-brain/ghostSnapshotWorkerProcess.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/preload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/desktopCapturePreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/regionScreenshotPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/regionScreenshotPinPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/regionScreenshotEditorPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/recordingPreviewPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/resourceUsagePreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/quotaTrayPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/cloudLoginWindowPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/remoteDesktopViewerPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/sidebarWindowPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/browserCommentPreload.ts',
    config: 'vite.preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/ghostPagePreload.ts',
    config: 'vite.ghost-preload.config.ts',
    target: 'preload',
  },
  {
    entry: 'src/preload/ghostPreload.ts',
    config: 'vite.ghost-preload.config.ts',
    target: 'preload',
  },
];

export const VITE_RENDERER_TARGETS = [
  { name: 'desktop_capture', config: 'vite.capture.config.ts' },
  { name: 'main_window', config: 'vite.renderer.config.ts' },
];
