// Lightweight Listr-style tree formatter for local packaging output.

const isColorEnabled = () =>
  Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';

const ansi = {
  green: (s) => (isColorEnabled() ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (isColorEnabled() ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s) => (isColorEnabled() ? `\x1b[31m${s}\x1b[0m` : s),
  cyan: (s) => (isColorEnabled() ? `\x1b[36m${s}\x1b[0m` : s),
  dim: (s) => (isColorEnabled() ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s) => (isColorEnabled() ? `\x1b[1m${s}\x1b[0m` : s),
};

export function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function stepOk(title, { indent = 0, ms } = {}) {
  const pad = ' '.repeat(indent);
  const timing = typeof ms === 'number' ? ` ${ansi.dim(`(${formatDuration(ms)})`)}` : '';
  console.log(`${pad}${ansi.green('✔')} ${title}${timing}`);
}

export function stepWarn(title, { indent = 0 } = {}) {
  const pad = ' '.repeat(indent);
  console.warn(`${pad}${ansi.yellow('⚠')} ${title}`);
}

export function stepFail(title, { indent = 0 } = {}) {
  const pad = ' '.repeat(indent);
  console.error(`${pad}${ansi.red('✖')} ${title}`);
}

export function stepHeader(title) {
  console.log(ansi.bold(title));
}
