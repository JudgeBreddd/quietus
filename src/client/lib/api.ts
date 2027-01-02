import type { AlertChannelId } from '@shared/alert-channels';
import type { HelperPlace, MachineLevel, MachineView } from '@shared/machine-levels';
import type { PushState, PushSwitch } from '@shared/push';
import type { FleetResponse, ImportPreview, LoginResponse, MachinesResponse, MeResponse, OverviewResponse, QueueResponse, SettingsResponse, SetupCheckResponse, StackFilesResponse, StackResponse, StacksResponse } from '@shared/api';
import type {
  BackupRecord,
  ComposeTemplate,
  DetectedWatcher,
  FleetStatsSnapshot,
  HostImageInfo,
  LabelMacro,
  OperatorApiKeyRecord,
  OperatorApiScope,
  OrphanVolumeInfo,
  QueueItem,
  QuietusSettings,
  SettingsPatch,
  StackImageInfo,
  StackRecord,
  ContainerWhy,
} from '@shared/types';
import type { RecipeView, RehearsalRowView } from './rehearsal';

function idempotencyHeaders(): Record<string, string> {
  const key = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { 'Idempotency-Key': key };
}

/** `force`: install it here and now, where the stack's policy would send it to the agent. */
export interface UpdateOptions {
  approvedRecipeId?: string;
  force?: boolean;
}

/** C02: what a 409 confirm-name names: the protected stack and the guard action (src/server/guard.ts). */
export type ConfirmNameRequest = { stack: string; action: string; step?: number; of?: number; /** The id of another machine, when the stack is there. */ machine?: string };
let askConfirmName: ((req: ConfirmNameRequest) => Promise<string | null>) | null = null;
/** ConfirmNameDialog registers itself here; returns the unregister function. */
export function setConfirmNameAsker(fn: (req: ConfirmNameRequest) => Promise<string | null>): () => void {
  askConfirmName = fn;
  return () => {
    if (askConfirmName === fn) askConfirmName = null;
  };
}

/** X04: the one place a 401 is handled. The app registers what to do (back to the login page); it runs once per session, however many calls were in flight. */
let sessionEnded: (() => void) | null = null;
let sessionEndedFired = false;
export function setSessionEndedHandler(fn: (() => void) | null): void {
  sessionEnded = fn;
  sessionEndedFired = false;
}
/** The calls that ask who you are or sign you in: a 401 there is a wrong password or no session yet, not a session that ended. */
const AUTH_CALLS = new Set(['/api/auth/me', '/api/auth/login', '/api/auth/setup', '/api/auth/logout']);

/** What each /api/push call takes and answers. The browser's address goes in the body, never the URL. */
interface PushCalls {
  state: [{ endpoint?: string }, PushState];
  save: [{ endpoint: string; keys?: { p256dh: string; auth: string }; replaces?: string } & Partial<Record<PushSwitch, boolean>>, PushState];
  off: [{ endpoint: string }, PushState];
  test: [{ endpoint: string }, { ok: true }];
  look: [{ what: string }, { ok: true }];
}

/** Where the calls for a machine go: null is this Quietus itself. */
export const apiRoot = (machine: string | null): string => (machine ? `/api/m/${machine}` : '/api');
/** `machine-off` and the like: a short code, with the sentence for the owner beside it. */
const CODE = /^[a-z]+(-[a-z]+)+$/;

async function request<T>(machine: string | null, path: string, init?: RequestInit, asked: ReadonlySet<string> = new Set()): Promise<T> {
  const url = apiRoot(machine) + path.slice('/api'.length);
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(url, { ...init, credentials: 'include', headers });
  if (AUTH_CALLS.has(url) && res.ok) sessionEndedFired = false; // signed in again: the next ending counts
  if (res.status === 401 && !AUTH_CALLS.has(url) && !sessionEndedFired) {
    sessionEndedFired = true;
    sessionEnded?.();
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string; code?: string; volumes?: string[]; stack?: string; action?: string; step?: number; of?: number; needsApproval?: boolean; recipeId?: string; status?: { message?: string } };
    // C02: a protected stack needs its name typed; one dialog for every route, then the same request with the name
    // in the X-Confirm-Name header (never the URL: URLs land in proxy and browser logs). Asked once per stack: an
    // image several protected stacks use asks for each, and the header carries every typed name, comma-separated.
    if (res.status === 409 && body.code === 'confirm-name' && body.stack && askConfirmName && !asked.has(body.stack)) {
      const typed = await askConfirmName({ stack: body.stack, action: body.action ?? '', ...(body.step && body.of ? { step: body.step, of: body.of } : {}), ...(machine ? { machine } : {}) });
      if (typed !== null) {
        const before = headers.get('X-Confirm-Name');
        headers.set('X-Confirm-Name', before ? `${before},${typed}` : typed);
        return request<T>(machine, path, { ...init, headers }, new Set([...asked, body.stack]));
      }
      throw Object.assign(new Error('Cancelled: the protected stack\'s name was not typed.'), { code: body.code });
    }
    // `code` names a refusal the UI can act on (e.g. 'foreign-volumes': ask, then resend confirmVolumes: volumes).
    // C04 UI review P1-1: needsApproval and recipeId say which recipe the approval screen must show (a 409 of the click).
    throw Object.assign(new Error((body.error && CODE.test(body.error) && body.message) || body.error || body.status?.message || `Request failed (${res.status})`), { code: body.code ?? (body.error && CODE.test(body.error) ? body.error : undefined), volumes: body.volumes, status: res.status, needsApproval: body.needsApproval, recipeId: body.recipeId });
  }
  return res.json() as Promise<T>;
}

/** X13: the server's short error code for a sign-in, said in a sentence (the code stays on the error). */
function inWords<T>(call: Promise<T>, words: string): Promise<T> {
  return call.catch((err: unknown) => {
    if (err instanceof Error && err.message === 'invalid-credentials') throw Object.assign(new Error(words), { code: err.message });
    throw err;
  });
}

const calls = (apiFetch: <T>(path: string, init?: RequestInit) => Promise<T>) => ({
  me: () => apiFetch<MeResponse>('/api/auth/me'),
  setup: (username: string, password: string) =>
    inWords(
      apiFetch<LoginResponse>('/api/auth/setup', { method: 'POST', body: JSON.stringify({ username, password }) }),
      'The username needs at least 2 characters and the password at least 8.',
    ),
  login: (username: string, password: string) =>
    inWords(apiFetch<LoginResponse>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }), 'Wrong username or password'),
  logout: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  overview: () =>
    apiFetch<OverviewResponse>('/api/overview'),
  stacks: () => apiFetch<StacksResponse>('/api/stacks'),
  syncStacks: () => apiFetch<{ ok: boolean; stacks: StackRecord[] }>('/api/stacks/sync', { method: 'POST' }),
  updateStack: (name: string, patch: Partial<StackRecord>) =>
    apiFetch<StackResponse>(`/api/stacks/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  bulkPolicy: (input: {
    stackNames: string[];
    tier?: StackRecord['tier'];
    apiTier?: StackRecord['apiTier'];
    backupSchedule?: StackRecord['backupSchedule'];
    addTags?: string[];
    removeTags?: string[];
  }) =>
    apiFetch<{ ok: boolean; updated: number; skipped?: Array<{ name: string; reason: string }> }>('/api/stacks/bulk-policy', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  stackLogs: (name: string) => apiFetch<{ logs: Record<string, string> }>(`/api/stacks/${encodeURIComponent(name)}/logs`),
  stackBackups: (name: string) => apiFetch<{ backups: BackupRecord[] }>(`/api/stacks/${encodeURIComponent(name)}/backups`),
  triggerBackup: (name: string) =>
    apiFetch<{ ok: boolean; backup: BackupRecord | null }>(`/api/stacks/${encodeURIComponent(name)}/backup`, { method: 'POST' }),
  briefUpdate: (name: string, serviceName: string) =>
    apiFetch<{ ok: boolean }>(`/api/stacks/${encodeURIComponent(name)}/briefing`, { method: 'POST', body: JSON.stringify({ serviceName }) }),
  skipUpdate: (name: string, input: { serviceName: string; newTag: string; reason: string; reviewOn: string }) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/stacks/${encodeURIComponent(name)}/skip`, { method: 'POST', body: JSON.stringify(input) }),
  endSkip: (name: string, serviceName: string, newTag: string) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/stacks/${encodeURIComponent(name)}/skip/end`, { method: 'POST', body: JSON.stringify({ serviceName, newTag }) }),
  clearStackHold: (name: string, start = false) =>
    apiFetch<{ ok: boolean; output?: string }>(`/api/stacks/${encodeURIComponent(name)}/hold/clear`, { method: 'POST', body: JSON.stringify({ start }) }),
  restoreBackup: (name: string, backupId: string) =>
    apiFetch<{ ok: boolean }>(`/api/stacks/${encodeURIComponent(name)}/backups/${encodeURIComponent(backupId)}/restore`, {
      method: 'POST',
    }),
  retryForget: (name: string, backupId: string) =>
    apiFetch<{ ok: boolean; removed: number }>(`/api/stacks/${encodeURIComponent(name)}/backups/${encodeURIComponent(backupId)}/forget-retry`, {
      method: 'POST',
    }),
  releaseNotes: (name: string, service?: string) =>
    apiFetch<{
      preview: {
        repo: string | null;
        tag: string;
        url: string | null;
        publishedAt: string | null;
        breakingFlags: string[];
        body: string;
      };
    }>(`/api/stacks/${encodeURIComponent(name)}/release-notes${service ? `?service=${encodeURIComponent(service)}` : ''}`),
  testProbe: (name: string, url?: string) =>
    apiFetch<{ ok: boolean; status: number | null; latencyMs: number; url: string; error?: string }>(
      `/api/stacks/${encodeURIComponent(name)}/probe/test`,
      { method: 'POST', body: JSON.stringify({ url }) },
    ),
  detectProbe: (name: string) =>
    apiFetch<{ found: boolean; url: string | null; status?: number | null; latencyMs?: number; error?: string; tried: string[] }>(
      `/api/stacks/${encodeURIComponent(name)}/probe/detect`,
      { method: 'POST' },
    ),
  stats: () => apiFetch<{ stats: FleetStatsSnapshot }>('/api/stats'),
  refreshStats: () => apiFetch<{ ok: boolean; stats: FleetStatsSnapshot }>('/api/stats/refresh', { method: 'POST' }),
  triggerUpdate: (name: string, serviceName?: string, newTag?: string, opts: UpdateOptions = {}) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/stacks/${encodeURIComponent(name)}/update`, {
      method: 'POST',
      body: JSON.stringify({ serviceName, newTag, ...opts }),
    }),
  versionTag: (name: string, service: string) =>
    apiFetch<{ tag?: string; reason?: string }>(`/api/stacks/${encodeURIComponent(name)}/version-tag?service=${encodeURIComponent(service)}`),
  switchToVersionTag: (name: string, serviceName: string, tag: string) =>
    apiFetch<{ ok: boolean; message: string }>(`/api/stacks/${encodeURIComponent(name)}/version-tag`, { method: 'POST', body: JSON.stringify({ serviceName, tag }) }),
  queue: () => apiFetch<QueueResponse>('/api/queue'),
  enqueue: (stackName: string, kind: QueueItem['kind'], summary: string) =>
    apiFetch<{ ok: boolean; item: QueueItem }>('/api/queue', {
      method: 'POST',
      body: JSON.stringify({ stackName, kind, summary }),
    }),
  cancelQueueItem: (id: string) => apiFetch<{ ok: boolean }>(`/api/queue/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  retryQueueItem: (id: string) => apiFetch<{ ok: boolean }>(`/api/queue/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  dismissAllEscalated: () => apiFetch<{ ok: boolean; dismissed: number }>('/api/queue/dismiss-escalated', { method: 'POST' }),
  dismissQueueItem: (id: string) => apiFetch<{ ok: boolean }>(`/api/queue/${encodeURIComponent(id)}/dismiss`, { method: 'POST' }),
  settings: () => apiFetch<SettingsResponse>('/api/settings'),
  setupCheck: () => apiFetch<SetupCheckResponse>('/api/setup-check'),
  urlSecretRefused: () => apiFetch<{ at: string | null }>('/api/watchers/url-secret-refused'),
  detectedWatchers: () =>apiFetch<{ detected: DetectedWatcher[] }>('/api/watchers/detected'),
  updateSettings: (patch: SettingsPatch) =>
    apiFetch<{ settings: QuietusSettings }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  testNotification: (target: AlertChannelId | 'heartbeat') =>
    apiFetch<{ ok: boolean; status: { ok: boolean; at: string; message: string }; settings: QuietusSettings }>(
      '/api/notifications/test',
      { method: 'POST', body: JSON.stringify({ target }) },
    ),
  push: <K extends keyof PushCalls>(call: K, body: PushCalls[K][0]) => apiFetch<PushCalls[K][1]>(`/api/push/${call}`, { method: 'POST', body: JSON.stringify(body) }),
  previewImport: (doc: unknown) => apiFetch<ImportPreview>('/api/config/import/preview', { method: 'POST', body: JSON.stringify(doc) }),
  importConfig: (doc: unknown) =>
    apiFetch<{ ok: boolean; keptProtected: string[]; droppedSettings: string[] }>('/api/config/import', { method: 'POST', body: JSON.stringify(doc) }),
  createStack: (input: { name: string; composeYaml: string; envText?: string; deploy?: boolean; confirmVolumes?: string[] }) =>
    apiFetch<{ ok: boolean; composePath: string; output: string; warnings?: string[] }>('/api/stacks', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  lifecycleOp: (name: string, op: 'up' | 'recreate' | 'stop' | 'down' | 'restart' | 'pull' | 'clean-orphans', confirmVolumes?: string[]) =>
    apiFetch<{ ok: boolean; op: string; output: string }>(`/api/stacks/${encodeURIComponent(name)}/lifecycle/${op}`, {
      method: 'POST',
      ...(confirmVolumes ? { body: JSON.stringify({ confirmVolumes }) } : {}),
    }),
  purgeStack: (name: string, opts: { removeVolumes: boolean; removeImages: boolean; confirmName?: string }) =>
    apiFetch<{ ok: boolean; output: string }>(`/api/stacks/${encodeURIComponent(name)}/purge`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  containerOp: (stackName: string, containerName: string, op: 'start' | 'stop' | 'restart') =>
    apiFetch<{ ok: boolean; output: string }>(
      `/api/stacks/${encodeURIComponent(stackName)}/containers/${encodeURIComponent(containerName)}/${op}`,
      { method: 'POST' },
    ),
  stackWhy: (name: string) => apiFetch<{ containers: ContainerWhy[] }>(`/api/stacks/${encodeURIComponent(name)}/why`),
  containerExec: (stackName: string, containerName: string, command: string) =>
    apiFetch<{ exitCode: number | null; stdout: string; stderr: string }>(
      `/api/stacks/${encodeURIComponent(stackName)}/containers/${encodeURIComponent(containerName)}/exec`,
      { method: 'POST', body: JSON.stringify({ command }) },
    ),
  hostImages: () => apiFetch<{ images: HostImageInfo[] }>('/api/images'),
  pinHostImage: (ref: string, pinned: boolean) =>
    apiFetch<{ ok: boolean; pinnedImages: string[] }>('/api/images/pin', {
      method: 'POST',
      body: JSON.stringify({ ref, pinned }),
    }),
  pruneDanglingImages: () => apiFetch<{ ok: boolean; output: string; kept: string[] }>('/api/images/prune-dangling', { method: 'POST' }),
  removeHostImage: (ref: string) =>
    apiFetch<{ ok: boolean; output: string }>(`/api/images/${encodeURIComponent(ref)}`, {
      method: 'DELETE',
    }),
  orphanVolumes: () => apiFetch<{ volumes: OrphanVolumeInfo[] }>('/api/volumes/orphans'),
  removeOrphanVolumes: (names: string[]) =>
    apiFetch<{ ok: boolean; removed: string[]; failed: Array<{ name: string; error: string }> }>('/api/volumes/orphans/remove', {
      method: 'POST',
      body: JSON.stringify({ names }),
    }),
  stackFiles: (name: string) => apiFetch<StackFilesResponse>(`/api/stacks/${encodeURIComponent(name)}/files`),
  readStackFile: (name: string, filePath: string) =>
    apiFetch<{ path: string; content: string }>(`/api/stacks/${encodeURIComponent(name)}/file?path=${encodeURIComponent(filePath)}`),
  stackFileHistory: (name: string, filePath: string) =>
    apiFetch<{ backups: Array<{ backupRelPath: string; sizeBytes: number; mtime: string }> }>(
      `/api/stacks/${encodeURIComponent(name)}/file/history?path=${encodeURIComponent(filePath)}`,
    ),
  restoreStackFile: (name: string, filePath: string, backupRelPath: string) =>
    apiFetch<{ ok: boolean; content: string }>(`/api/stacks/${encodeURIComponent(name)}/file/restore`, {
      method: 'POST',
      body: JSON.stringify({ path: filePath, backupRelPath }),
    }),
  writeStackFile: (name: string, filePath: string, content: string, recreate: boolean) =>
    apiFetch<{ ok: boolean; backupPath: string | null; output: string }>(`/api/stacks/${encodeURIComponent(name)}/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: filePath, content, recreate }),
    }),
  stackImages: (name: string) => apiFetch<{ images: StackImageInfo[] }>(`/api/stacks/${encodeURIComponent(name)}/images`),
  removeStackImage: (name: string, ref: string) =>
    apiFetch<{ ok: boolean; output: string }>(`/api/stacks/${encodeURIComponent(name)}/images/${encodeURIComponent(ref)}`, {
      method: 'DELETE',
    }),
  templates: () => apiFetch<{ templates: ComposeTemplate[] }>('/api/templates'),
  saveTemplate: (input: { id?: string; name: string; description?: string; composeYaml: string; envTemplate?: string }) =>
    apiFetch<{ ok: boolean; template: ComposeTemplate }>('/api/templates', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  labelMacros: () => apiFetch<{ macros: LabelMacro[] }>('/api/label-macros'),
  saveLabelMacro: (input: { id?: string; name: string; action: 'set' | 'remove'; entries: string[] }) =>
    apiFetch<{ ok: boolean; macro: LabelMacro }>('/api/label-macros', {
      method: 'POST',
      headers: idempotencyHeaders(),
      body: JSON.stringify(input),
    }),
  deleteLabelMacro: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/label-macros/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  runLabelMacro: (input: {
    action: 'set' | 'remove';
    entries: string[];
    targets: Array<{ stackName: string; services?: string[] }>;
    dryRun: boolean;
    recreate?: boolean;
  }) =>
    apiFetch<{
      ok: boolean;
      dryRun: boolean;
      changedStacks: number;
      results: Array<{
        stackName: string;
        composePath: string;
        availableServices: string[];
        targetedServices: string[];
        changed: boolean;
        added: string[];
        removed: string[];
        error?: string;
      }>;
    }>('/api/label-macros/run', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  freePort: (from?: number) =>
    apiFetch<{ freePort: number; usedPorts: number[] }>(`/api/ports/free${from ? `?from=${encodeURIComponent(String(from))}` : ''}`),
  generateTemplates: () => apiFetch<{ ok: boolean; templates: ComposeTemplate[] }>('/api/templates/generate', { method: 'POST' }),
  deleteTemplate: (id: string) => apiFetch<{ ok: boolean }>(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  syncWudApi: (url?: string) =>
    apiFetch<{ ok: boolean; found: number; matched: number }>('/api/watchers/wud/sync', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  operatorKeys: () => apiFetch<{ keys: OperatorApiKeyRecord[] }>('/api/operator-keys'),
  createOperatorKey: (input: { name: string; scope: OperatorApiScope; allowEnvAccess: boolean }) =>
    apiFetch<{ ok: boolean; record: OperatorApiKeyRecord; rawKey: string }>('/api/operator-keys', {
      method: 'POST',
      headers: idempotencyHeaders(),
      body: JSON.stringify(input),
    }),
  rehearse: (stack: string, body: { service: string; newDigest?: string }) =>
    apiFetch<{ id: string }>('/api/stacks/' + encodeURIComponent(stack) + '/rehearse', { method: 'POST', body: JSON.stringify(body) }),
  rehearsals: (stack: string) => apiFetch<{ rehearsals: RehearsalRowView[] }>('/api/stacks/' + encodeURIComponent(stack) + '/rehearsals'),
  recipes: (stack: string) =>
    apiFetch<{ recipes: { id: string; createdAt: string; recipe: RecipeView | null }[] }>('/api/stacks/' + encodeURIComponent(stack) + '/recipes'),
  recipe: (stack: string, id: string) =>
    apiFetch<{ id: string; recipe: RecipeView }>('/api/stacks/' + encodeURIComponent(stack) + '/recipes/' + encodeURIComponent(id)),
  rehearsal: (stack: string, id: string) =>
    apiFetch<RehearsalRowView>('/api/stacks/' + encodeURIComponent(stack) + '/rehearsals/' + encodeURIComponent(id)),
  cancelRehearsal: (stack: string, id: string) =>
    apiFetch<{ id: string; cancelling: boolean }>('/api/stacks/' + encodeURIComponent(stack) + '/rehearsals/' + encodeURIComponent(id) + '/cancel', { method: 'POST' }),
  revokeOperatorKey: (id: string) => apiFetch<{ ok: boolean }>(`/api/operator-keys/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
  machines: () => apiFetch<MachinesResponse>('/api/machines'),
  fleet: () => apiFetch<FleetResponse>('/api/machines/apps'),
  setMachineAddresses: (addresses: string[]) => apiFetch<{ addresses: string[] }>('/api/machines/addresses', { method: 'PUT', body: JSON.stringify({ addresses }) }),
  addMachine: (name: string, level: MachineLevel) => apiFetch<{ id: string; key: string }>('/api/machines', { method: 'POST', body: JSON.stringify({ name, level }) }),
  changeMachine: (id: string, patch: { name?: string; level?: MachineLevel }) => apiFetch<{ machine: MachineView }>(`/api/machines/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  newMachineKey: (id: string) => apiFetch<{ id: string; key: string }>(`/api/machines/${id}/key`, { method: 'POST' }),
  removeMachine: (id: string) => apiFetch<HelperPlace>(`/api/machines/${id}/leave`, { method: 'POST' }),
  forgetMachine: (id: string) => apiFetch<{ ok: boolean }>(`/api/machines/${id}`, { method: 'DELETE' }),
  /** Where the helper's own container and data are; only another machine has one. */
  helperPlace: () => apiFetch<HelperPlace>('/api/helper'),
});

export type Api = ReturnType<typeof calls>;
const made = new Map<string | null, Api>();
/** The calls of one machine, always the same object. Each is tied to its machine, so work that began on one can never end on another. */
export function apiFor(machine: string | null): Api {
  const known = made.get(machine);
  if (known) return known;
  const fresh = calls((path, init) => request(machine, path, init));
  made.set(machine, fresh);
  return fresh;
}
/** This Quietus itself: who is signed in, this browser's alerts, the list of machines. A screen about apps uses useApi(). */
export const api = apiFor(null);
