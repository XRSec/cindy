/** ACP v1 client. No OAuth, backend HTTP, credentials, or provider fallbacks live here. */
export interface AcpTransport {
  write(line: string): void;
  onLine(listener: (line: string) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): Promise<void>;
  /** Process exit confirmation, even if a previous close attempt timed out. */
  readonly whenExited?: Promise<void>;
}
export type AcpRecord = Record<string, unknown>;
export type AcpResponse = { result: AcpRecord } | { error: Error };
export function record(value: unknown): AcpRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as AcpRecord : {};
}
/** Extract only a sanitized duration token (e.g. `3h 24m 15s`) so raw upstream error text is never forwarded. */
export function parseQuotaResetCountdown(message: string): string | undefined {
  const match = message.match(/\b(?:resets?|retry)\s+(?:after|in)\s+(\d+\s*d(?:\s*\d+\s*h)?(?:\s*\d+\s*m)?|\d+\s*h(?:\s*\d+\s*m)?(?:\s*\d+\s*s)?|\d+\s*m(?:\s*\d+\s*s)?|\d+\s*s)\b/i);
  return match?.[1]?.replace(/\s+/g, ' ').trim();
}

export class AcpError extends Error {
  readonly resetCountdown?: string;
  constructor(readonly code: number, quota = false, resetCountdown?: string) {
    // Upstream error text may contain authorization URLs or credentials. Never forward it.
    super(quota
      ? `Google 返回额度或速率限制，请检查订阅额度${resetCountdown ? `（预计 ${resetCountdown} 后重置）` : ''}。`
      : code === -32000 ? 'Google 登录已失效，请在 Cindy 中重新登录。' :
      code === 429 ? `Google 订阅额度已用尽；未切换 API 或使用额外 credits${resetCountdown ? `（预计 ${resetCountdown} 后重置）` : ''}。` : `ACP 请求失败 (${code})`);
    if (resetCountdown) this.resetCountdown = resetCountdown;
  }
}
export type AcpRequestTimeout = number | {
  timeoutMs?: number | null;
  idleTimeoutMs?: number;
  maxTimeoutMs?: number | null;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_MAX_TIMEOUT_MS = 5 * 60_000;

export class AcpClient {
  private nextId = 0;
  private closed = false;
  private pending = new Map<number, {
    resolve: (v: AcpRecord) => void;
    reject: (e: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
    idleTimer?: ReturnType<typeof setTimeout>;
    resetIdle?: () => void;
    onResponse?: (response: AcpResponse) => void;
  }>();
  private unsub: Array<() => void>;
  onNotification: (method: string, params: AcpRecord) => void = () => {};
  onRequest: (method: string, params: AcpRecord, signal: AbortSignal) => Promise<unknown> = async () => { throw new AcpError(-32601); };
  private requests = new Set<AbortController>();
  constructor(private transport: AcpTransport, private onClose?: () => void) {
    this.unsub = [
      transport.onLine(line => {
        for (const pending of this.pending.values()) pending.resetIdle?.();
        void this.receive(line).catch(() => this.ended());
      }),
      transport.onClose(() => this.ended()),
    ];
  }
  request(method: string, params: AcpRecord, timeout: AcpRequestTimeout = DEFAULT_REQUEST_TIMEOUT_MS, onSent?: () => void, onResponse?: (response: AcpResponse) => void): Promise<AcpRecord> {
    if (this.closed) return Promise.reject(new AcpError(-32001));
    const id = ++this.nextId;
    const opts = typeof timeout === 'number' ? { timeoutMs: timeout } : timeout;
    const idleMs = opts.idleTimeoutMs;
    const hardMs = idleMs !== undefined
      ? (opts.maxTimeoutMs === undefined ? DEFAULT_IDLE_MAX_TIMEOUT_MS : opts.maxTimeoutMs)
      : (opts.timeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : opts.timeoutMs);
    return new Promise((resolve, reject) => {
      const clearTimers = (entry: { timer?: ReturnType<typeof setTimeout>; idleTimer?: ReturnType<typeof setTimeout> }) => {
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
      };
      const failTimeout = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimers(entry);
        this.pending.delete(id);
        reject(new AcpError(-32002));
      };
      const timer = hardMs !== null ? setTimeout(failTimeout, hardMs) : undefined;
      timer?.unref?.();
      const entry: {
        resolve: (v: AcpRecord) => void;
        reject: (e: Error) => void;
        timer?: ReturnType<typeof setTimeout>;
        idleTimer?: ReturnType<typeof setTimeout>;
        resetIdle?: () => void;
        onResponse?: (response: AcpResponse) => void;
      } = { resolve, reject, timer, onResponse };
      if (idleMs !== undefined) {
        entry.resetIdle = () => {
          if (entry.idleTimer) clearTimeout(entry.idleTimer);
          entry.idleTimer = setTimeout(failTimeout, idleMs);
          entry.idleTimer.unref?.();
        };
        entry.resetIdle();
      }
      this.pending.set(id, entry);
      try { this.send({ jsonrpc: '2.0', id, method, params }); onSent?.(); }
      catch { clearTimers(entry); this.pending.delete(id); reject(new AcpError(-32001)); }
    });
  }
  notify(method: string, params: AcpRecord): void { this.send({ jsonrpc: '2.0', method, params }); }
  cancelPermissions(): void { for (const controller of this.requests) controller.abort(); }
  private send(message: AcpRecord): void {
    if (this.closed) throw new AcpError(-32001);
    this.transport.write(JSON.stringify(message) + '\n');
  }
  private async receive(line: string): Promise<void> {
    if (this.closed) return;
    let msg: AcpRecord;
    try { msg = record(JSON.parse(line)); } catch { this.ended(); return; }
    if (msg.jsonrpc !== '2.0') { this.ended(); return; }
    if (typeof msg.method === 'string') {
      const params = record(msg.params);
      if (msg.id === undefined) {
        try { this.onNotification(msg.method, params); } catch { /* Isolate single notification failure from transport lifecycle. */ }
        return;
      }
      if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return;
      const controller = new AbortController(); this.requests.add(controller);
      try {
        const result = await this.onRequest(msg.method, params, controller.signal);
        if (!this.closed) this.send({ jsonrpc: '2.0', id: msg.id, result });
      } catch {
        if (!this.closed) this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Client request failed' } });
      } finally { this.requests.delete(controller); }
      return;
    }
    if (typeof msg.id !== 'number') return;
    const pending = this.pending.get(msg.id); if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer); if (pending.idleTimer) clearTimeout(pending.idleTimer); this.pending.delete(msg.id);
    if (msg.error) {
      const error = record(msg.error);
      const rawMessage = typeof error.message === 'string' ? error.message : '';
      const quota = /quota|resource.exhausted|rate.limit/i.test(rawMessage);
      const resetCountdown = quota || error.code === 429 ? parseQuotaResetCountdown(rawMessage) : undefined;
      const failure = new AcpError(typeof error.code === 'number' ? error.code : -32603, quota, resetCountdown);
      pending.reject(failure);
      pending.onResponse?.({ error: failure });
    }
    else {
      const result = record(msg.result);
      pending.resolve(result);
      pending.onResponse?.({ result });
    }
  }
  private ended(notify = true): void {
    if (this.closed) return;
    this.closed = true; this.cancelPermissions();
    for (const p of this.pending.values()) { if (p.timer) clearTimeout(p.timer); if (p.idleTimer) clearTimeout(p.idleTimer); p.reject(new AcpError(-32001)); }
    this.pending.clear();
    if (notify) this.onClose?.();
  }
  async close(): Promise<void> { this.ended(false); for (const unsub of this.unsub) unsub(); await this.transport.close(); }
}
