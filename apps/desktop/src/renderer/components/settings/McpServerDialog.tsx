/** Shared MCP settings form: remote endpoints or a local command, saved for all harnesses. */

import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Sparkles, Trash2 } from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { FormField } from '@/components/ui/form-field';
import { Tip } from '@/components/ui/tooltip';
import { McpTokenField } from './McpTokenField';
import { SettingsTextInput } from './SettingsTextInput';
import { mcpFields } from './McpServerDialog.settings-search';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  createCustomMcpServer,
  readCustomMcpToken,
  updateCustomMcpServer,
} from '@/lib/customMcpServers';

import type { McpSetupProposal } from '@/../shared/mcpSetup';
import { MCP_TRANSPORTS, isStdioMcpConfig, type StdioMcpConfig, type CustomMcpConfig, type McpTransport } from '@/../shared/customMcp';

/**
 * Saves the server somewhere other than this computer. Credentials are then managed apart from
 * this dialog, so the token and header fields are not shown, and an empty URL on edit keeps a
 * stored endpoint that is not shown back.
 */
export interface McpServerPersistence {
  create(config: CustomMcpConfig): Promise<void>;
  update(config: CustomMcpConfig): Promise<void>;
  credentialsNote?: ReactNode;
}

interface McpServerDialogProps {
  initial?: CustomMcpConfig;
  proposal?: McpSetupProposal;
  embedded?: boolean;
  /** 伙伴对话里打开：新工具在同一对话下一轮生效，不提示新建任务。 */
  teammate?: boolean;
  /** 若传入则创建为仅属于该伙伴的私有 MCP。 */
  botId?: string;
  /** 已占用的全部 MCP id;新建自动生成 id 时避让。 */
  existingIds?: string[];
  onSaved: (serverId: string) => void;
  onClose: () => void;
  persistence?: McpServerPersistence;
}

type EditMode = 'form' | 'json';

interface KeyValueRow {
  name: string;
  value: string;
  _key: number;
}

interface ArgRow {
  value: string;
  _key: number;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isCleanString(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

function rowsToRecord(rows: KeyValueRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.name.trim();
    if (key) out[key] = row.value.trim();
  }
  return out;
}

function recordToRows(
  record: Record<string, string> | undefined,
  nextKey: () => number,
  minOneEmpty: boolean,
): KeyValueRow[] {
  const entries = record ? Object.entries(record) : [];
  if (entries.length === 0) return minOneEmpty ? [{ name: '', value: '', _key: nextKey() }] : [];
  return entries.map(([name, value]) => ({ name, value, _key: nextKey() }));
}

function parseStdioDraft(raw: string): StdioMcpConfig | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    if (!Object.keys(parsed).every((k) => k === 'command' || k === 'args' || k === 'env')) return null;
    const command = parsed.command === undefined ? '' : parsed.command;
    const args = parsed.args === undefined ? [] : parsed.args;
    const env = parsed.env === undefined ? {} : parsed.env;
    if (!isCleanString(command)) return null;
    if (!Array.isArray(args) || !args.every(isCleanString)) return null;
    if (!isPlainObject(env) || !Object.values(env).every(isCleanString)) return null;
    return { command, args, env: env as Record<string, string> };
  } catch {
    return null;
  }
}

function parseHttpJson(raw: string): { url: string; headers: Record<string, string> } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    if (!Object.keys(parsed).every((k) => k === 'url' || k === 'headers')) return null;
    const url = parsed.url === undefined ? '' : parsed.url;
    const headers = parsed.headers === undefined ? {} : parsed.headers;
    if (typeof url !== 'string') return null;
    if (!isPlainObject(headers) || !Object.values(headers).every((v) => typeof v === 'string')) return null;
    return { url, headers: headers as Record<string, string> };
  } catch {
    return null;
  }
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 自定义 MCP id 统一前缀。内置 lizi MCP 命名为 `lizi_*` 与裸 `slack`;自定义 id 一律带
 * `custom_` 前缀,保证不会与内置 provider.name 撞车(Claude 按 name 映射配置、Codex 的
 * `mcp_servers.<name>` 是单一命名空间,撞名会覆盖内置)。前缀是对用户隐藏的内部句柄。
 */
const CUSTOM_ID_PREFIX = 'custom_';
// MAX_ID_LEN on server = 40; prefix = 7; reserve 3 chars for '-99' suffix → slug ≤ 30 chars
const MAX_SLUG_LEN = 40 - CUSTOM_ID_PREFIX.length - 3;

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  return s || 'mcp';
}
function uniqueId(name: string, existing: ReadonlySet<string>, botId?: string): string {
  const prefix = botId
    ? `bot_${botId.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 6) || 'bot'}_`
    : CUSTOM_ID_PREFIX;
  const maxSlug = Math.max(8, 40 - prefix.length - 3);
  const base = `${prefix}${slugify(name).slice(0, maxSlug)}`;
  if (!existing.has(base)) return base;
  let i = 2;
  while (existing.has(`${base}-${i}`)) i += 1;
  return `${base}-${i}`;
}

export function McpServerDialog({ initial, proposal, embedded, teammate, botId, existingIds, onSaved, onClose, persistence }: McpServerDialogProps) {
  const { t } = useTranslation();
  const editing = !!initial;

  const [name, setName] = useState(initial?.name ?? proposal?.name ?? '');
  const [transport, setTransport] = useState<McpTransport>(initial?.transport ?? proposal?.transport ?? 'http');
  const [editMode, setEditMode] = useState<EditMode>('form');
  const [url, setUrl] = useState(initial?.url ?? proposal?.url ?? '');
  const rowKeyRef = useRef(0);
  const nextRowKey = useCallback(() => rowKeyRef.current++, []);

  const [stdioCommand, setStdioCommand] = useState(
    initial?.stdio?.command ?? proposal?.command ?? '',
  );
  const [stdioArgs, setStdioArgs] = useState<ArgRow[]>(() =>
    (initial?.stdio?.args ?? proposal?.args ?? []).map((value) => ({ value, _key: nextRowKey() })),
  );
  const [stdioEnv, setStdioEnv] = useState<KeyValueRow[]>(() =>
    recordToRows(initial?.stdio?.env, nextRowKey, false),
  );
  const [jsonConfig, setJsonConfig] = useState(() => {
    const tp = initial?.transport ?? proposal?.transport ?? 'http';
    if (tp === 'stdio') {
      return JSON.stringify(
        initial?.stdio ?? { command: proposal?.command ?? '', args: proposal?.args ?? [], env: {} },
        null,
        2,
      );
    }
    return JSON.stringify(
      { url: initial?.url ?? proposal?.url ?? '', headers: initial?.headers ?? {} },
      null,
      2,
    );
  });
  const [token, setToken] = useState('');
  const [hasToken, setHasToken] = useState(false);
  const [headers, setHeaders] = useState<KeyValueRow[]>(() =>
    recordToRows(initial?.headers, nextRowKey, true),
  );
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const addArgRef = useRef<HTMLButtonElement>(null);
  const addEnvRef = useRef<HTMLButtonElement>(null);
  const addHeaderRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const [errors, setErrors] = useState<{
    name?: string;
    url?: string;
    command?: string;
    env?: string;
    localConfig?: string;
  }>({});
  const close = () => {
    if (!savingRef.current) onClose();
  };

  const formatJsonForTransport = useCallback(
    (
      tp: McpTransport,
      nextUrl = url,
      nextHeaders = headers,
      nextCommand = stdioCommand,
      nextArgs = stdioArgs,
      nextEnv = stdioEnv,
    ) =>
      tp === 'stdio'
        ? JSON.stringify(
            {
              command: nextCommand.trim(),
              args: nextArgs.map((a) => a.value).filter((v) => v.length > 0),
              env: rowsToRecord(nextEnv),
            },
            null,
            2,
          )
        : JSON.stringify({ url: nextUrl.trim(), headers: rowsToRecord(nextHeaders) }, null, 2),
    [url, headers, stdioCommand, stdioArgs, stdioEnv],
  );

  const syncJsonToForm = useCallback(
    (tp: McpTransport, raw: string): boolean => {
      if (tp === 'stdio') {
        const draft = parseStdioDraft(raw);
        if (!draft) return false;
        setStdioCommand(draft.command);
        setStdioArgs(draft.args.map((value) => ({ value, _key: nextRowKey() })));
        setStdioEnv(recordToRows(draft.env, nextRowKey, false));
        return true;
      }
      const parsed = parseHttpJson(raw);
      if (!parsed) return false;
      setUrl(parsed.url);
      setHeaders(recordToRows(parsed.headers, nextRowKey, true));
      return true;
    },
    [nextRowKey],
  );

  const handleEditModeChange = useCallback(
    (nextMode: EditMode) => {
      if (nextMode === editMode) return;
      if (nextMode === 'json') {
        setJsonConfig(formatJsonForTransport(transport));
        setErrors((prev) => ({ ...prev, url: undefined, command: undefined, env: undefined, localConfig: undefined }));
        setEditMode('json');
        return;
      }
      if (!syncJsonToForm(transport, jsonConfig)) {
        setErrors((prev) => ({ ...prev, localConfig: t('settings.mcp.errors.jsonSwitchInvalid') }));
        requestAnimationFrame(() => document.getElementById(`${id}-localConfig`)?.focus());
        return;
      }
      setErrors((prev) => ({ ...prev, localConfig: undefined }));
      setEditMode('form');
    },
    [editMode, formatJsonForTransport, transport, syncJsonToForm, jsonConfig, t, id],
  );

  const handleTransportChange = useCallback(
    (nextTransport: McpTransport) => {
      if (nextTransport === transport) return;
      if (editMode === 'json') {
        // Persist valid edits from current JSON before switching transport schema.
        syncJsonToForm(transport, jsonConfig);
        setJsonConfig(formatJsonForTransport(nextTransport));
      }
      setErrors((prev) => ({ ...prev, url: undefined, command: undefined, env: undefined, localConfig: undefined }));
      setTransport(nextTransport);
    },
    [transport, editMode, syncJsonToForm, jsonConfig, formatJsonForTransport],
  );

  // 编辑态:回填已存 token(让 token 框「能看」/可核对,据此点亮「已保存」徽标)。
  useEffect(() => {
    if (!editing || !initial || persistence || initial.transport === 'stdio') return;
    let cancelled = false;
    void (async () => {
      const k = await readCustomMcpToken(initial.id);
      if (cancelled) return;
      if (k) {
        setHasToken(true);
        setToken(k);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editing, initial, persistence]);

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    const trimmedName = name.trim();
    const nextErrors: {
      name?: string;
      url?: string;
      command?: string;
      env?: string;
      localConfig?: string;
    } = {};
    if (!trimmedName) nextErrors.name = t('settings.mcp.errors.nameRequired');
    let stdio: StdioMcpConfig | undefined;
    let finalUrl = url.trim();
    let finalHeaders = rowsToRecord(headers);

    if (editMode === 'json') {
      if (transport === 'stdio') {
        try {
          const parsed: unknown = JSON.parse(jsonConfig);
          if (!isStdioMcpConfig(parsed)) throw new Error();
          stdio = parsed;
        } catch {
          nextErrors.localConfig = t('settings.mcp.errors.localConfigInvalid');
        }
      } else {
        const parsed = parseHttpJson(jsonConfig);
        const parsedUrl = parsed?.url.trim() ?? '';
        const keepStoredUrl = !!persistence && editing && !initial?.url && !parsedUrl;
        if (!parsed || (!keepStoredUrl && !isValidHttpUrl(parsedUrl))) {
          nextErrors.localConfig = t('settings.mcp.errors.remoteJsonInvalid');
        } else {
          finalUrl = parsedUrl;
          finalHeaders = Object.fromEntries(
            Object.entries(parsed.headers)
              .map(([k, v]) => [k.trim(), v.trim()] as const)
              .filter(([k]) => k.length > 0),
          );
        }
      }
    } else if (transport === 'stdio') {
      const trimmedCmd = stdioCommand.trim();
      const argsList = stdioArgs.map((a) => a.value).filter((v) => v.length > 0);
      const envMap = rowsToRecord(stdioEnv);
      if (!trimmedCmd || trimmedCmd.includes('\0')) {
        nextErrors.command = t('settings.mcp.errors.commandRequired');
      } else if (!Object.keys(envMap).every((k) => ENV_KEY_PATTERN.test(k))) {
        nextErrors.env = t('settings.mcp.errors.envInvalid');
      } else {
        const candidate: StdioMcpConfig = { command: trimmedCmd, args: argsList, env: envMap };
        if (!isStdioMcpConfig(candidate)) {
          nextErrors.command = t('settings.mcp.errors.localConfigInvalid');
        } else {
          stdio = candidate;
        }
      }
    } else {
      const keepStoredUrl = !!persistence && editing && !initial?.url && !finalUrl;
      if (!keepStoredUrl && !isValidHttpUrl(finalUrl)) {
        nextErrors.url = t('settings.mcp.errors.urlInvalid');
      }
    }
    setErrors(nextErrors);
    const firstInvalidKey = nextErrors.name
      ? 'name'
      : nextErrors.localConfig
        ? 'localConfig'
        : nextErrors.command
          ? 'command'
          : nextErrors.url
            ? 'url'
            : undefined;
    if (firstInvalidKey || nextErrors.env) {
      const invalid = firstInvalidKey
        ? document.getElementById(`${id}-${firstInvalidKey}`)
        : document.getElementById(`${id}-env-error`);
      invalid?.focus();
      invalid?.scrollIntoView?.({ block: 'nearest' });
      return;
    }

    const configId =
      editing && initial ? initial.id : uniqueId(trimmedName, new Set(existingIds ?? []), botId);
    const ownerBotId = botId ?? initial?.botId;
    const config: CustomMcpConfig = {
      id: configId,
      name: trimmedName,
      transport,
      url: transport === 'stdio' ? '' : finalUrl,
      headers: transport === 'stdio' ? {} : finalHeaders,
      ...(stdio ? { stdio } : {}),
      ...(ownerBotId ? { botId: ownerBotId } : {}),
    };
    savingRef.current = true;
    setSaving(true);
    try {
      if (persistence) {
        if (editing) await persistence.update(config);
        else await persistence.create(config);
        toast.success(t(editing ? 'settings.mcp.toast.updated' : 'settings.mcp.toast.created'));
      } else if (editing) {
        // clearToken=true：只有在 token 已加载（hasToken=true）且字段被清空时才撤销鉴权；
        // 若 token 字段为空但 hasToken=false（async 回填尚未完成），则保留已存 token。
        const clearToken = transport === 'stdio' || (hasToken && !token.trim());
        await updateCustomMcpServer(config, transport === 'stdio' ? '' : token, clearToken);
        toast.success(t('settings.mcp.toast.updated'));
      } else {
        await createCustomMcpServer(config, transport === 'stdio' ? '' : token);
        toast.success(t('settings.mcp.toast.created'));
      }
      onSaved(configId);
    } catch (e) {
      const ipc = extractIpcError(e);
      toast.error(ipc?.message ?? t('settings.mcp.toast.saveFailed'));
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    id,
    name,
    url,
    transport,
    editMode,
    jsonConfig,
    stdioCommand,
    stdioArgs,
    stdioEnv,
    token,
    hasToken,
    headers,
    editing,
    initial,
    botId,
    existingIds,
    onSaved,
    persistence,
    t,
  ]);

  const tokenPlaceholder = hasToken
    ? t('settings.mcp.fields.tokenEditPlaceholder')
    : t('settings.mcp.fields.tokenPlaceholder');

  const Title = embedded ? 'h3' : Dialog.Title;
  const Description = embedded ? 'p' : Dialog.Description;
  const content = <>
          <div className="flex shrink-0 items-center gap-2.5 p-4">
            <Sparkles size={20} className="shrink-0 text-[var(--settings-section-title)]" />
            <Title className="text-18 font-medium text-[var(--settings-section-title)]">
              {editing ? t('settings.mcp.dialog.editTitle') : t('settings.mcp.dialog.createTitle')}
            </Title>
          </div>
          <div className={cn("flex min-h-0 flex-col gap-4 px-4 pb-2 pt-1", !embedded && "overflow-y-auto")}>
            {embedded && (
              <p className="text-13 leading-relaxed text-[var(--settings-section-desc)]">
                {t('settings.mcp.dialog.embeddedGuide')}
              </p>
            )}
            <Description className="text-13 leading-relaxed text-[var(--settings-section-desc)]">
              {t(teammate ? 'settings.mcp.dialog.teammateDesc' : 'settings.mcp.dialog.desc')}
            </Description>
            <FormField
              id={`${id}-name`}
              label={t('settings.mcp.fields.name')}
              required
              error={errors.name}
              reserveFeedback
            >
              {(control) => (
                <SettingsTextInput
                  {...control}
                  data-setting-id={mcpFields.name.id}
                  inputRef={nameRef}
                  surface="ivory"
                  value={name}
                  onChange={(value) => {
                    setName(value);
                    setErrors((prev) => ({ ...prev, name: undefined }));
                  }}
                  placeholder={t('settings.mcp.fields.namePlaceholder')}
                />
              )}
            </FormField>
            <fieldset className="flex min-w-0 flex-col gap-2">
              <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
                {t('settings.mcp.fields.transport')}
              </legend>
              <div className="flex flex-wrap gap-2">
                {/*
                  transport 是紧凑互斥设置,走共享分段控件(DESIGN.md §4 Settings
                  segmented controls):单一 Tab 停靠点、方向键 / Home / End 与 RTL
                  键盘行为由控件自带,不再用独立 Button 自造第二套选中态(review P2)。
                */}
                <SegmentedControl
                  data-setting-id={mcpFields.transport.id}
                  aria-label={t('settings.mcp.fields.transport')}
                  value={transport}
                  onValueChange={handleTransportChange}
                  options={MCP_TRANSPORTS.map((tp) => ({
                    value: tp,
                    label: <span className="uppercase">{tp}</span>,
                  }))}
                />
              </div>
            </fieldset>
            <div className="flex flex-col gap-4 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--surface)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-12 font-medium text-[var(--settings-section-desc)]">
                  {transport === 'stdio'
                    ? t('settings.mcp.fields.localConfigTitle')
                    : t('settings.mcp.fields.remoteConfigTitle')}
                </span>
                <SegmentedControl
                  aria-label={t('settings.mcp.fields.editMode')}
                  value={editMode}
                  height={28}
                  optionHeight={24}
                  onValueChange={handleEditModeChange}
                  options={[
                    { value: 'form', label: t('settings.mcp.editMode.form') },
                    { value: 'json', label: t('settings.mcp.editMode.json') },
                  ]}
                />
              </div>
              {editMode === 'json' ? (
                <FormField
                  id={`${id}-localConfig`}
                  label={t(
                    transport === 'stdio'
                      ? 'settings.mcp.fields.localConfig'
                      : 'settings.mcp.fields.remoteJsonConfig',
                  )}
                  hint={t(
                    transport === 'stdio'
                      ? 'settings.mcp.fields.localHelp'
                      : 'settings.mcp.fields.remoteJsonHelp',
                  )}
                  required
                  error={errors.localConfig}
                  reserveFeedback
                >
                  {(control) => (
                    <Textarea
                      {...control}
                      data-setting-id={transport === 'stdio' ? mcpFields.localConfig.id : undefined}
                      surface="ivory"
                      rows={9}
                      spellCheck={false}
                      className="min-h-[180px] font-mono text-12 leading-relaxed"
                      value={jsonConfig}
                      onChange={(value) => {
                        setJsonConfig(value);
                        setErrors((prev) => ({ ...prev, localConfig: undefined }));
                      }}
                    />
                  )}
                </FormField>
              ) : transport === 'stdio' ? (
                <>
                  <FormField
                    id={`${id}-command`}
                    label={t('settings.mcp.fields.command')}
                    required
                    error={errors.command}
                    reserveFeedback
                  >
                    {(control) => (
                      <SettingsTextInput
                        {...control}
                        surface="ivory"
                        mono
                        value={stdioCommand}
                        onChange={(value) => {
                          setStdioCommand(value);
                          setErrors((prev) => ({ ...prev, command: undefined }));
                        }}
                        placeholder={t('settings.mcp.fields.commandPlaceholder')}
                      />
                    )}
                  </FormField>
                  <fieldset className="flex min-w-0 flex-col gap-2">
                    <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
                      {t('settings.mcp.fields.args')}
                    </legend>
                    {stdioArgs.map((arg, i) => (
                      <div key={arg._key} className="flex min-w-0 items-center gap-2">
                        <FormField
                          id={`${id}-arg-${arg._key}`}
                          label={`${t('settings.mcp.fields.argPlaceholder')} ${i + 1}`}
                          hideLabel
                          className="flex-1"
                        >
                          {(control) => (
                            <SettingsTextInput
                              {...control}
                              surface="ivory"
                              mono
                              value={arg.value}
                              onChange={(value) =>
                                setStdioArgs((prev) =>
                                  prev.map((row) =>
                                    row._key === arg._key ? { ...row, value } : row,
                                  ),
                                )
                              }
                              placeholder={t('settings.mcp.fields.argPlaceholder')}
                            />
                          )}
                        </FormField>
                        <Tip text={t('settings.mcp.fields.removeRow')}>
                          <Button
                            variant="secondary"
                            className="w-9 px-0"
                            size="lg"
                            aria-label={`${t('settings.mcp.fields.removeRow')} ${i + 1}`}
                            onClick={() => {
                              const next = stdioArgs[i + 1] ?? stdioArgs[i - 1];
                              setStdioArgs((prev) => prev.filter((row) => row._key !== arg._key));
                              requestAnimationFrame(() => {
                                (next
                                  ? document.getElementById(`${id}-arg-${next._key}`)
                                  : addArgRef.current
                                )?.focus();
                              });
                            }}
                          >
                            <Trash2 size={16} />
                          </Button>
                        </Tip>
                      </div>
                    ))}
                    <Button
                      ref={addArgRef}
                      variant="secondary"
                      className="gap-1.5 self-start"
                      onClick={() => {
                        const key = nextRowKey();
                        setStdioArgs((prev) => [...prev, { value: '', _key: key }]);
                        requestAnimationFrame(() =>
                          document.getElementById(`${id}-arg-${key}`)?.focus(),
                        );
                      }}
                    >
                      <Plus size={14} />
                      {t('settings.mcp.fields.addArg')}
                    </Button>
                  </fieldset>
                  <KeyValueListField
                    idPrefix={`${id}-env`}
                    legend={t('settings.mcp.fields.env')}
                    rows={stdioEnv}
                    setRows={(updater) => {
                      setStdioEnv(updater);
                      setErrors((prev) => ({ ...prev, env: undefined }));
                    }}
                    nextRowKey={nextRowKey}
                    addRef={addEnvRef}
                    namePlaceholder={t('settings.mcp.fields.envNamePlaceholder')}
                    valuePlaceholder={t('settings.mcp.fields.envValuePlaceholder')}
                    addLabel={t('settings.mcp.fields.addEnv')}
                    removeLabel={t('settings.mcp.fields.removeRow')}
                    mono
                    error={errors.env}
                  />
                </>
              ) : (
                <>
                  <FormField
                    id={`${id}-url`}
                    label={t('settings.mcp.fields.url')}
                    required
                    error={errors.url}
                    reserveFeedback
                  >
                    {(control) => (
                      <SettingsTextInput
                        {...control}
                        surface="ivory"
                        data-setting-id={mcpFields.url.id}
                        value={url}
                        onChange={(value) => {
                          setUrl(value);
                          setErrors((prev) => ({ ...prev, url: undefined }));
                        }}
                        placeholder={t('settings.mcp.fields.urlPlaceholder')}
                      />
                    )}
                  </FormField>
                  {persistence ? (
                    persistence.credentialsNote
                  ) : (
                    <>
                      <McpTokenField
                        id={`${id}-token`}
                        value={token}
                        onChange={setToken}
                        hasToken={hasToken}
                        placeholder={tokenPlaceholder}
                      />
                      <KeyValueListField
                        idPrefix={`${id}-header`}
                        legend={t('settings.mcp.fields.headers')}
                        rows={headers}
                        setRows={setHeaders}
                        nextRowKey={nextRowKey}
                        addRef={addHeaderRef}
                        namePlaceholder={t('settings.mcp.fields.headerNamePlaceholder')}
                        valuePlaceholder={t('settings.mcp.fields.headerValuePlaceholder')}
                        addLabel={t('settings.mcp.fields.addHeader')}
                        removeLabel={t('settings.mcp.fields.removeRow')}
                        dataSettingIdName={mcpFields.headerName.id}
                        dataSettingIdValue={mcpFields.headerValue.id}
                        addAction="Add a header row to this configuration"
                        removeAction="Remove this header row"
                      />
                    </>
                  )}
                </>
              )}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2.5 p-4">
            <Button
              variant="secondary"
              size="lg"
              disabled={saving}
              data-settings-search-action="Cancel editing this configuration"
              onClick={close}
              palette="confirmation"
            >
              {t('settings.mcp.cancel')}
            </Button>
            <Button
              variant="primary"
              size="lg"
              loading={saving}
              data-settings-search-action="Save this MCP configuration"
              onClick={() => void handleSave()}
              palette="confirmation"
              className="min-w-[96px]"
            >
              {t('settings.mcp.save')}
            </Button>
          </div>
  </>;
  if (embedded) return (
    <section aria-label={t('settings.mcp.dialog.createTitle')}
      className="w-full min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      {content}
    </section>
  );

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          className={cn(
            'modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[88vh] w-[min(600px,calc(100vw-32px))] flex-col outline-none',
            '[&_button:focus-visible]:outline-none [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-[var(--focus-ring)]',
          )}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            nameRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (savingRef.current || event.isComposing || event.keyCode === 229)
              event.preventDefault();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          {content}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function KeyValueListField({
  idPrefix,
  legend,
  rows,
  setRows,
  nextRowKey,
  addRef,
  namePlaceholder,
  valuePlaceholder,
  addLabel,
  removeLabel,
  mono,
  error,
  dataSettingIdName,
  dataSettingIdValue,
  addAction,
  removeAction,
}: {
  idPrefix: string;
  legend: string;
  rows: KeyValueRow[];
  setRows: (updater: (prev: KeyValueRow[]) => KeyValueRow[]) => void;
  nextRowKey: () => number;
  addRef: RefObject<HTMLButtonElement | null>;
  namePlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  removeLabel: string;
  mono?: boolean;
  error?: string;
  dataSettingIdName?: string;
  dataSettingIdValue?: string;
  addAction?: string;
  removeAction?: string;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
        {legend}
      </legend>
      {rows.map((row, i) => (
        <div key={row._key} className="flex min-w-0 items-center gap-2">
          <FormField
            id={`${idPrefix}-${row._key}-name`}
            label={`${namePlaceholder} ${i + 1}`}
            hideLabel
            className="flex-1"
          >
            {(control) => (
              <SettingsTextInput
                {...control}
                surface="ivory"
                mono={mono}
                data-setting-id={dataSettingIdName}
                value={row.name}
                onChange={(value) =>
                  setRows((prev) =>
                    prev.map((item) => (item._key === row._key ? { ...item, name: value } : item)),
                  )
                }
                placeholder={namePlaceholder}
              />
            )}
          </FormField>
          <FormField
            id={`${idPrefix}-${row._key}-value`}
            label={`${valuePlaceholder} ${i + 1}`}
            hideLabel
            className="flex-1"
          >
            {(control) => (
              <SettingsTextInput
                {...control}
                surface="ivory"
                mono={mono}
                data-setting-id={dataSettingIdValue}
                value={row.value}
                onChange={(value) =>
                  setRows((prev) =>
                    prev.map((item) => (item._key === row._key ? { ...item, value } : item)),
                  )
                }
                placeholder={valuePlaceholder}
              />
            )}
          </FormField>
          <Tip text={removeLabel}>
            <Button
              data-settings-search-action={removeAction}
              variant="secondary"
              className="w-9 px-0"
              size="lg"
              aria-label={`${removeLabel} ${i + 1}`}
              onClick={() => {
                const next = rows[i + 1] ?? rows[i - 1];
                setRows((prev) => prev.filter((item) => item._key !== row._key));
                requestAnimationFrame(() => {
                  (next
                    ? document.getElementById(`${idPrefix}-${next._key}-name`)
                    : addRef.current
                  )?.focus();
                });
              }}
            >
              <Trash2 size={16} />
            </Button>
          </Tip>
        </div>
      ))}
      {error ? (
        <p id={`${idPrefix}-error`} tabIndex={-1} className="text-12 text-[var(--error-fg)] outline-none">
          {error}
        </p>
      ) : null}
      <Button
        data-settings-search-action={addAction}
        ref={addRef}
        variant="secondary"
        className="gap-1.5 self-start"
        onClick={() => {
          const key = nextRowKey();
          setRows((prev) => [...prev, { name: '', value: '', _key: key }]);
          requestAnimationFrame(() =>
            document.getElementById(`${idPrefix}-${key}-name`)?.focus(),
          );
        }}
      >
        <Plus size={14} />
        {addLabel}
      </Button>
    </fieldset>
  );
}
