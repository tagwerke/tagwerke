// Thin HTTP client for the Tagwerke backend. All calls are same-origin (Vite proxies
// /api -> the Fastify server) and carry the session cookie.
//
// Offline-critical mutations (tasks, tab docs, projects, tabs, time blocks) are
// funneled through a DURABLE, ordered outbox (see src/offline/outbox.ts) so edits
// made offline survive a reload and replay on reconnect. Reads, plus the
// collaboration/admin endpoints that need a live response (members, events, admin),
// stay as direct fetches and simply fail while offline.

import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import type { BoardState, StatusCategory } from '../../shared/status';
import type { BoardField, FieldType, FieldValue, FieldValues } from '../../shared/fields';
import type { Wallpaper } from '../../shared/wallpaper';
import type { BlockFilter, CalendarEvent, Comment as CommentDTO, DocumentDTO, DocumentItem, ExtractionRun, ID, Notification as NotificationDTO, RsvpStatus, SecretEntryDTO, SecretLinkDTO, Sprint, Task } from '../types';
import { submitMutation, outboxIdle, setConflictHandler, type Handlers, type Mutation } from '../offline/outbox';
import { offline } from '../offline/status';

async function req<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, {
      credentials: 'include',
      headers: init?.body ? { 'content-type': 'application/json' } : undefined,
      ...init,
    });
  } catch (e) {
    offline.setOnline(false); // network unreachable
    throw e;
  }
  offline.setOnline(true);
  if (!r.ok) {
    let detail = '';
    let data: { error?: string; code?: string; [k: string]: unknown } | undefined;
    try {
      data = await r.json();
      detail = data?.error ?? '';
    } catch {
      /* ignore */
    }
    throw new ApiError(r.status, `${init?.method ?? 'GET'} ${path} -> ${r.status} ${detail}`, data);
  }
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export class ApiError extends Error {
  status: number;
  /** The server's JSON error body, when it sent one — `error`, and sometimes a machine `code`. */
  data?: { error?: string; code?: string; [k: string]: unknown };
  constructor(status: number, message: string, data?: ApiError['data']) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

// ---- write path: durable outbox ------------------------------------------
const M = (method: Mutation['method'], path: string, body?: unknown): Mutation => ({ method, path, body });

/** After a server-rejected (4xx) write the session re-pulls authoritative state. */
export function setWriteErrorHandler(fn: () => void): void {
  setConflictHandler(fn);
}

/** Back-compat shim: store/persist call `enqueue(() => api.X.Y(...))`; the api
 *  mutation methods already submit to the durable outbox, so this just invokes
 *  the thunk. Ordering + retry + persistence now live in the outbox. */
export function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  return fn();
}

/** Resolves once all queued writes have settled (used before reads that must see them). */
export function drain(): Promise<void> {
  return outboxIdle();
}

// ---- auth ----------------------------------------------------------------

export interface SessionUser {
  id: string;
  email: string;
  role: 'admin' | 'member';
  totpEnabled: boolean;
  /** False for an SSO-only account (no password to confirm with). Absent right after login/signup. */
  hasPassword?: boolean;
}

export interface SecretInput {
  name: string;
  username?: string | null;
  secret: string;
  url?: string | null;
  notes?: string | null;
}

export const auth = {
  signup: (email: string, password: string, inviteCode: string) =>
    req<{ user: SessionUser }>('/api/auth/signup', { method: 'POST', body: JSON.stringify({ email, password, inviteCode }) }),
  // Returns `{ user }` on success, or `{ totpRequired: true }` when a 2FA code is needed.
  login: (email: string, password: string, totp?: string) =>
    req<{ user?: SessionUser; totpRequired?: boolean }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password, totp }) }),
  logout: () => req('/api/auth/logout', { method: 'POST' }),
  me: () => req<{ user: SessionUser }>('/api/me'),
  forgot: (email: string) => req('/api/auth/forgot', { method: 'POST', body: JSON.stringify({ email }) }),
  reset: (token: string, password: string) =>
    req<{ ok: true; passkeysRemoved?: number }>('/api/auth/reset', { method: 'POST', body: JSON.stringify({ token, password }) }),
  // MFA / TOTP (authenticated).
  totpEnroll: () =>
    req<{ secret: string; otpauthUrl: string; qr: string; backupCodes: string[] }>('/api/auth/totp/enroll', { method: 'POST' }),
  totpVerify: (code: string) => req('/api/auth/totp/verify', { method: 'POST', body: JSON.stringify({ code }) }),
  totpDisable: (code: string) => req('/api/auth/totp/disable', { method: 'POST', body: JSON.stringify({ code }) }),
  // SSO: tells the login screen whether to show the button (no secrets).
  oidcPublic: () => req<OidcPublic>('/api/auth/oidc/public'),
  // Passkeys (WebAuthn). The ceremonies wrap @simplewebauthn/browser.
  passkey: {
    list: () => req<{ passkeys: PasskeyInfo[] }>('/api/auth/passkey'),
    rename: (id: ID, nickname: string) => req(`/api/auth/passkey/${id}`, { method: 'PATCH', body: JSON.stringify({ nickname }) }),
    remove: (id: ID) => req(`/api/auth/passkey/${id}`, { method: 'DELETE' }),
    // Needs a fresh step-up: the options call answers `401 sudo required` without one.
    register: async (nickname?: string) => {
      const options = await req<Parameters<typeof startRegistration>[0]['optionsJSON']>('/api/auth/passkey/register/options', { method: 'POST' });
      const response = await startRegistration({ optionsJSON: options });
      return req('/api/auth/passkey/register/verify', { method: 'POST', body: JSON.stringify({ response, nickname }) });
    },
    login: async () => {
      const options = await req<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/auth/passkey/login/options', { method: 'POST' });
      const response = await startAuthentication({ optionsJSON: options });
      return req<{ user: SessionUser }>('/api/auth/passkey/login/verify', { method: 'POST', body: JSON.stringify({ response }) });
    },
    // Conditional-UI (autofill) login — resolves when the user picks a passkey from the field.
    loginConditional: async () => {
      const options = await req<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/auth/passkey/login/options', { method: 'POST' });
      const response = await startAuthentication({ optionsJSON: options, useBrowserAutofill: true });
      return req<{ user: SessionUser }>('/api/auth/passkey/login/verify', { method: 'POST', body: JSON.stringify({ response }) });
    },
  },
};

export interface OidcPublic {
  enabled: boolean;
  buttonLabel: string;
  passwordDisabled: boolean;
}
export interface PasskeyInfo {
  id: ID;
  nickname: string;
  createdAt: string;
  lastUsedAt: string | null;
  deviceType: string | null;
}
export interface OidcConfig {
  enabled?: boolean;
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  allowedDomain?: string;
  buttonLabel?: string;
}
export interface OrgConfig {
  oidc?: OidcConfig;
  ssoOnly?: boolean;
}

export const getState = () => req('/api/state');

/** Task change feed since an epoch-ms cursor (server/routes/state.ts). `more` = too many to page →
 *  do a full getState() instead. */
export interface TaskChanges {
  tasks: Task[];
  deleted: ID[];
  cursor: number;
  more: boolean;
}
export const getTaskChanges = (since: number) => req<TaskChanges>(`/api/state/changes?since=${Math.floor(since)}`);

// ---- mutations (raw; callers usually wrap in enqueue) ---------------------

export const api = {
  // ── Offline-critical mutations → durable outbox (optimistic, replayed) ──────
  projects: {
    create: (b: { id: ID; name: string; color: string; position: number }) =>
      submitMutation(M('POST', '/api/projects', b)),
    update: (id: ID, patch: { name?: string; color?: string }) =>
      submitMutation(M('PATCH', `/api/projects/${id}`, patch)),
    remove: (id: ID) => submitMutation(M('DELETE', `/api/projects/${id}`)),
    reorder: (order: ID[]) => submitMutation(M('POST', '/api/projects/reorder', { order })),
  },
  tabs: {
    create: (b: { id: ID; projectId: ID; name: string; position: number; starred?: boolean; type?: string }) =>
      submitMutation(M('POST', '/api/tabs', b)),
    // The board document is no longer PATCH-saved — it syncs as a Yjs CRDT over the socket
    // (yProvider.ts) and is persisted server-side (server/realtime/ydoc.ts). This `update` is
    // for board metadata (name/category/star/date/settings) only.
    update: (
      id: ID,
      patch: { name?: string; projectId?: ID; starred?: boolean; starredPosition?: number | null; wallpaper?: Wallpaper | null; dateKey?: string | null; location?: string | null; settings?: { restrictDelete?: 'admin' | null } },
    ) => submitMutation(M('PATCH', `/api/tabs/${id}`, patch)),
    remove: (id: ID) => submitMutation(M('DELETE', `/api/tabs/${id}`)),
    reorder: (order: ID[]) => submitMutation(M('POST', '/api/tabs/reorder', { order })),
    reorderStarred: (order: ID[]) => submitMutation(M('POST', '/api/tabs/reorder-starred', { order })),
  },
  tasks: {
    // Both answer `{ status }` when the server stored a different state than was sent (a state
    // deleted since this client last pulled — BOARD_STATES_PLAN D8); `handlers` lets persist.ts
    // apply it.
    upsert: (id: ID, b: { homeTabId: ID; text: string; description?: string | null; status: string; assigneeId?: ID | null; date?: string | null; priority?: 1 | 2 | 3 | null; rank?: string; parentTaskId?: ID | null; sprintId?: ID | null; owner?: string | null; fields?: FieldValues }, handlers?: Handlers) =>
      submitMutation(M('PUT', `/api/tasks/${id}`, b), handlers),
    // `fields` merges per key on the server; a null value clears that key (CUSTOM_FIELDS_PLAN D5).
    patch: (id: ID, patch: { text?: string; description?: string | null; status?: string; assigneeId?: ID | null; date?: string | null; priority?: 1 | 2 | 3 | null; rank?: string; parentTaskId?: ID | null; sprintId?: ID | null; owner?: string | null; fields?: Record<string, FieldValue | null> }, handlers?: Handlers) =>
      submitMutation(M('PATCH', `/api/tasks/${id}`, patch), handlers),
    remove: (id: ID) => submitMutation(M('DELETE', `/api/tasks/${id}`)),
    deleteOrphans: (homeTabId: ID, keepIds: ID[]) =>
      submitMutation(M('POST', '/api/tasks/delete-orphans', { homeTabId, keepIds })),
    /**
     * Move a task + its sub-tasks to another board. A DIRECT fetch, deliberately not the optimistic
     * outbox: the server decides things this client cannot (which assignments survive the
     * destination's roster, where the task lands among its new siblings) and returns the rewritten
     * rows, which we apply verbatim. Same reasoning as trash.restore and imports.csv — a structural
     * batch operation with a real result to show. It therefore fails while offline, which is right:
     * there is nothing sensible to show for a move whose outcome we'd be guessing at.
     */
    // `states` maps each source state the destination lacks onto one of its own (D9); without it
    // such a move is refused with 409 `states_unmapped`, which says what needs a choice.
    move: (id: ID, toTabId: ID, states?: Record<string, string>) =>
      req<MoveResult>(`/api/tasks/${id}/move`, { method: 'POST', body: JSON.stringify({ toTabId, ...(states ? { states } : {}) }) }),
    /**
     * Point-in-time restore: put the task back as it was at one entry of its history. Direct fetch
     * for the same reason as `move` — the server reconstructs the past state from the audit trail
     * and decides which of those values today's board will still accept, and it returns the row it
     * actually wrote. Nothing to guess at optimistically, and offline there is nothing to read.
     */
    revert: (id: ID, entryId: ID) =>
      req<RevertResult>(`/api/tasks/${id}/revert`, { method: 'POST', body: JSON.stringify({ entryId }) }),
  },
  // ── Calendar (events model) ────────────────────────────────────────────────
  // Reads stay direct (live); writes funnel through the durable outbox so an offline
  // create/edit survives reload and replays on reconnect (the POST carries a client id
  // so replay is idempotent server-side).
  calendar: {
    list: (from: string, to: string) =>
      req<{ events: CalendarEvent[]; roster: { userId: ID; email: string }[] }>(
        `/api/calendar/events?from=${from}&to=${to}`,
      ),
    create: (b: { id: ID; tabId?: ID | null; title?: string | null; start?: string | null; end?: string | null; allDay?: boolean; filter?: BlockFilter | null; rrule?: string | null }) =>
      submitMutation(M('POST', '/api/calendar/events', b)),
    update: (id: ID, patch: { tabId?: ID | null; title?: string | null; start?: string | null; end?: string | null; allDay?: boolean; filter?: BlockFilter | null; rrule?: string | null }) =>
      submitMutation(M('PATCH', `/api/events/${id}`, patch)),
    remove: (id: ID) => submitMutation(M('DELETE', `/api/events/${id}`)),
    rsvp: (id: ID, occurrenceDate: string, status: RsvpStatus) =>
      submitMutation(M('PUT', `/api/events/${id}/attendance`, { occurrenceDate, status })),
  },
  // Workspace user search for the add-member picker (server-side, ≥2 chars, board-admin gated).
  users: {
    lookup: (q: string) => req<{ users: UserLookupResult[] }>(`/api/users/lookup?q=${encodeURIComponent(q)}`),
  },
  // ── Sprints (SPRINTS_PLAN.md) ───────────────────────────────────────────────
  // The list read is direct/live (used for an explicit refresh only — the bulk /api/state
  // hydrate is the primary load, see sprintsByBoard in the store). Writes go through the
  // durable outbox, same as tabs.update/remove: renaming/deleting/switching-current a sprint
  // is exactly as offline-critical as editing a board's own metadata.
  // A board's task states (BOARD_STATES_PLAN P4). Direct calls, not the outbox: this is an admin
  // configuring the board, the server's rules decide (required categories, the cap, the move on
  // delete), and every call answers with the whole new list.
  states: {
    create: (tabId: ID, b: { label: string; category: StatusCategory; color?: string; description?: string | null }) =>
      req<{ state: BoardState; states: BoardState[] }>(`/api/tabs/${tabId}/states`, { method: 'POST', body: JSON.stringify(b) }),
    update: (tabId: ID, key: string, b: { label?: string; color?: string; description?: string | null; category?: StatusCategory; hidden?: boolean }) =>
      req<{ state: BoardState; states: BoardState[] }>(`/api/tabs/${tabId}/states/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(b) }),
    reorder: (tabId: ID, keys: string[]) =>
      req<{ states: BoardState[] }>(`/api/tabs/${tabId}/states/order`, { method: 'PUT', body: JSON.stringify({ keys }) }),
    // No body unless there is something to move: the server refuses an empty JSON body.
    remove: (tabId: ID, key: string, moveTo?: string) =>
      req<{ movedTasks: number; states: BoardState[] }>(`/api/tabs/${tabId}/states/${encodeURIComponent(key)}`, {
        method: 'DELETE', ...(moveTo ? { body: JSON.stringify({ moveTo }) } : {}),
      }),
  },
  // A board's custom fields (CUSTOM_FIELDS_PLAN P2). Direct calls for the same reasons as `states`:
  // admin configuration, the server's rules decide, and every call answers with the whole list.
  fields: {
    /** `column` also adds the field as the table's last column (the table's + button). */
    create: (tabId: ID, b: { label: string; type: FieldType; column?: boolean }) =>
      req<{ field: BoardField } & BoardTable>(`/api/tabs/${tabId}/fields`, { method: 'POST', body: JSON.stringify(b) }),
    update: (tabId: ID, key: string, b: { label?: string; hidden?: boolean }) =>
      req<{ field: BoardField } & BoardTable>(`/api/tabs/${tabId}/fields/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(b) }),
    reorder: (tabId: ID, keys: string[]) =>
      req<BoardTable>(`/api/tabs/${tabId}/fields/order`, { method: 'PUT', body: JSON.stringify({ keys }) }),
    remove: (tabId: ID, key: string) =>
      req<BoardTable>(`/api/tabs/${tabId}/fields/${encodeURIComponent(key)}`, { method: 'DELETE' }),
    /** The table's columns, in order. */
    columns: (tabId: ID, columns: string[]) =>
      req<BoardTable>(`/api/tabs/${tabId}/columns`, { method: 'PUT', body: JSON.stringify({ columns }) }),
  },
  sprints: {
    list: (tabId: ID) => req<{ sprints: Sprint[] }>(`/api/tabs/${tabId}/sprints`),
    rename: (id: ID, label: string) => submitMutation(M('PATCH', `/api/sprints/${id}`, { label })),
    setCurrent: (id: ID, isCurrent: boolean) => submitMutation(M('PATCH', `/api/sprints/${id}`, { isCurrent })),
    remove: (id: ID) => submitMutation(M('DELETE', `/api/sprints/${id}`)),
  },
  members: {
    list: (tabId: ID) => req<{ members: BoardMember[] }>(`/api/tabs/${tabId}/members`),
    add: (tabId: ID, email: string, role: BoardRole) =>
      req<{ ok: boolean; userId: ID }>(`/api/tabs/${tabId}/members`, { method: 'POST', body: JSON.stringify({ email, role }) }),
    setRole: (tabId: ID, userId: ID, role: BoardRole) =>
      req(`/api/tabs/${tabId}/members/${userId}`, { method: 'PATCH', body: JSON.stringify({ role }) }),
    remove: (tabId: ID, userId: ID) => req(`/api/tabs/${tabId}/members/${userId}`, { method: 'DELETE' }),
  },
  // ── Access tokens (PAT_PLAN.md) ───────────────────────────────────────────────
  // Account-level personal access tokens, and the per-board tokens a board admin mints for a
  // project's agent. Creating either needs a fresh step-up (a 401 `sudo required` the caller handles).
  tokens: {
    list: () => req<{ tokens: PersonalToken[] }>('/api/tokens'),
    create: (b: { label: string; scopes: PatScope[]; allBoards: boolean; boardIds: ID[]; days: TokenDays }) =>
      req<CreatedToken>('/api/tokens', { method: 'POST', body: JSON.stringify(b) }),
    revoke: (id: ID) => req(`/api/tokens/${id}`, { method: 'DELETE' }),
  },
  agentTokens: {
    list: (tabId: ID) => req<{ tokens: BoardToken[] }>(`/api/tabs/${tabId}/agent-tokens`),
    create: (tabId: ID, b: { label: string; scopes: AgentExtraScope[]; days: TokenDays }) =>
      req<CreatedToken>(`/api/tabs/${tabId}/agent-tokens`, { method: 'POST', body: JSON.stringify(b) }),
    revoke: (tabId: ID, tokenId: ID) => req(`/api/tabs/${tabId}/agent-tokens/${tokenId}`, { method: 'DELETE' }),
  },
  events: {
    list: (tabId: ID) => req<{ events: BoardEvent[]; roster: { userId: ID; email: string }[] }>(`/api/tabs/${tabId}/events`),
    create: (tabId: ID, b: { start?: string | null; end?: string | null; rrule?: string | null }) =>
      req<{ ok: boolean; id: ID }>(`/api/tabs/${tabId}/events`, { method: 'POST', body: JSON.stringify(b) }),
    update: (eventId: ID, patch: { start?: string | null; end?: string | null; rrule?: string | null }) =>
      req(`/api/events/${eventId}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    remove: (eventId: ID) => req(`/api/events/${eventId}`, { method: 'DELETE' }),
    rsvp: (eventId: ID, occurrenceDate: string, status: AttendanceStatus) =>
      req(`/api/events/${eventId}/attendance`, { method: 'PUT', body: JSON.stringify({ occurrenceDate, status }) }),
  },
  activity: {
    // Board presence: who has seen/edited the board and when (read → live).
    get: (tabId: ID) => req<{ activity: BoardActivityRow[] }>(`/api/tabs/${tabId}/activity`),
    // Beacon: mark myself present on the board. Best-effort — swallow errors so a failed
    // ping never surfaces to the user.
    seen: (tabId: ID) => req(`/api/tabs/${tabId}/seen`, { method: 'POST' }).catch(() => undefined),
  },
  history: {
    // Per-object change timeline (Layer A). Editor+ on the item's board (read → live). Newest
    // first, a page at a time — pass the previous page's `nextCursor` for the one after it.
    task: (id: ID, cursor?: string | null) => req<Page<{ entries: HistoryEntry[] }>>(`/api/tasks/${id}/history${pageQuery(cursor)}`),
    tab: (id: ID, cursor?: string | null) => req<Page<{ entries: HistoryEntry[] }>>(`/api/tabs/${id}/history${pageQuery(cursor)}`),
  },
  // ── Comments on tasks (COMMENTS_PLAN.md) ───────────────────────────────────
  // The thread read is a direct fetch (it's opened on demand and there is nothing to show
  // offline that we'd have). The WRITES go through the durable outbox: a comment typed on a
  // train is exactly the edit that must survive a reload, and the client-generated id makes the
  // replayed POST idempotent server-side (D8).
  // Documents. Uploads are NOT in the outbox (DOCUMENTS_PLAN D1): the outbox is a JSON queue
  // persisted to IndexedDB, and base64-ing a file into it is +33% storage plus an ordered queue
  // parked behind one large retry. So an upload is direct and non-optimistic — the one write in
  // this app allowed to say "not yet" — and only the metadata reads/writes go through req/outbox.
  documents: {
    list: (boardId: ID, taskId?: ID) =>
      req<{ documents: DocumentDTO[] }>(
        `/api/boards/${boardId}/documents${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ''}`,
      ),
    get: (id: ID, includeText = false) =>
      req<{ document: DocumentDTO; text?: string }>(`/api/documents/${id}${includeText ? '?includeText=1' : ''}`),
    /** The download URL. A plain <a href> works — the session cookie authenticates it, so there is
     *  no reason to pull bytes through JS only to hand them back to the browser. */
    contentUrl: (id: ID) => `/api/documents/${id}/content`,
    remove: (id: ID) => submitMutation(M('DELETE', `/api/documents/${id}`)),
    restore: (id: ID) => submitMutation(M('POST', `/api/documents/${id}/restore`)),

    /**
     * Upload one file, with progress. XHR rather than fetch purely because fetch cannot report
     * upload progress — and a file upload with no progress bar is how a user concludes the app
     * has frozen. `onProgress` receives 0..1.
     */
    upload(boardId: ID, file: File, opts: { taskId?: ID; onProgress?: (p: number) => void } = {}) {
      const form = new FormData();
      form.append('file', file, file.name);
      const url = `/api/boards/${boardId}/documents${opts.taskId ? `?taskId=${encodeURIComponent(opts.taskId)}` : ''}`;
      return new Promise<DocumentDTO>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        xhr.withCredentials = true;
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total);
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText) as DocumentDTO);
            } catch {
              reject(new Error('upload succeeded but the response was unreadable'));
            }
          } else {
            let msg = `upload failed (${xhr.status})`;
            try {
              const body = JSON.parse(xhr.responseText) as { error?: string };
              if (body.error) msg = body.error;
            } catch {
              /* non-JSON error body — keep the status message */
            }
            reject(new Error(msg));
          }
        };
        xhr.onerror = () => reject(new Error('upload failed — no connection'));
        xhr.onabort = () => reject(new Error('upload cancelled'));
        xhr.send(form);
      });
    },
  },

  // Commitments pulled out of a document (CONTRACT_TO_PROJECT_PLAN rung 3). Reads are live; the
  // accept/reject writes go through the outbox like any other small mutation.
  items: {
    list: (documentId: ID) =>
      req<{ items: DocumentItem[]; run: ExtractionRun }>(`/api/documents/${documentId}/items`),
    /** Starts a run. 202 — poll list() while run.status === 'running'. */
    extract: (documentId: ID) => req<{ runId: string }>(`/api/documents/${documentId}/extract`, { method: 'POST' }),
    update: (id: ID, patch: { status?: 'accepted' | 'rejected'; text?: string; dueDate?: string | null }) =>
      submitMutation(M('PATCH', `/api/items/${id}`, patch)),
    acceptAll: (documentId: ID) =>
      submitMutation(M('POST', `/api/documents/${documentId}/items/accept-all`)),
  },
  comments: {
    list: (taskId: ID) => req<{ comments: CommentDTO[] }>(`/api/tasks/${taskId}/comments`),
    create: (taskId: ID, b: { id: ID; body: string; parentCommentId?: ID | null }) =>
      submitMutation(M('POST', `/api/tasks/${taskId}/comments`, b)),
    update: (id: ID, body: string) => submitMutation(M('PATCH', `/api/comments/${id}`, { body })),
    remove: (id: ID) => submitMutation(M('DELETE', `/api/comments/${id}`)),
  },
  trash: {
    // A board's soft-deleted tasks + restore (recoverability, §G). Editor+ (read/act → live).
    list: (tabId: ID, cursor?: string | null) => req<Page<{ tasks: TrashedTask[] }>>(`/api/tabs/${tabId}/trash${pageQuery(cursor)}`),
    restore: (id: ID) => req(`/api/tasks/${id}/restore`, { method: 'POST' }),
    /** Delete forever (board admins): the task and its trashed sub-tasks leave for good. The files
     *  that were attached stay on the board, and are listed so they can be deleted too. */
    purge: (id: ID) => req<{ deleted: ID[]; documents: { id: ID; name: string }[] }>(`/api/tasks/${id}/forever`, { method: 'DELETE' }),
  },
  // A CSV import is a batch, blocking operation with a real result to show — direct fetch,
  // like admin.* below, not the optimistic-outbox path tasks/tabs use for single-entity edits.
  imports: {
    csv: (b: {
      boardId: ID;
      projectId: ID;
      boardName: string;
      position: number;
      rows: Array<{
        id: ID;
        title: string;
        status: string;
        assigneeEmail?: string | null;
        assigneeRaw?: string | null;
        priority?: 1 | 2 | 3 | null;
        date?: string | null;
        parentId?: ID | null;
      }>;
    }) =>
      req<{ ok: boolean; tabId: ID; created: number; matchedAssignees: number; unmatchedAssignees: number }>(
        '/api/imports/csv',
        { method: 'POST', body: JSON.stringify(b) },
      ),
  },
  admin: {
    users: () => req<{ users: AdminUser[] }>('/api/admin/users'),
    invites: () => req<{ invites: AdminInvite[] }>('/api/admin/invites'),
    createInvite: (b: { maxUses?: number; days?: number | null; note?: string | null }) =>
      req<AdminInvite>('/api/admin/invites', { method: 'POST', body: JSON.stringify(b) }),
    revokeInvite: (code: string) => req(`/api/admin/invites/${code}`, { method: 'DELETE' }),
    setRole: (id: ID, role: 'admin' | 'member') =>
      req(`/api/admin/users/${id}/role`, { method: 'PATCH', body: JSON.stringify({ role }) }),
    setActive: (id: ID, active: boolean) =>
      req(`/api/admin/users/${id}/active`, { method: 'PATCH', body: JSON.stringify({ active }) }),
    orgConfig: () => req<{ config: OrgConfig }>('/api/org/config'),
    setOrgConfig: (patch: OrgConfig) => req('/api/org/config', { method: 'PATCH', body: JSON.stringify(patch) }),
    audit: (p: AuditParams = {}) =>
      req<{ entries: AuditEntry[]; nextCursor: string | null }>(`/api/admin/audit?${auditQuery(p)}`),
    // Read-only preview of a record behind an audit id (target/actor/scope) + its change list.
    record: (type: string, id: ID, scope?: string) =>
      req<{ record: PreviewRecord | null; history: HistoryEntry[] }>(
        `/api/admin/record/${encodeURIComponent(type)}/${encodeURIComponent(id)}${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`,
      ),
    // Step-up ("sudo"): status doubles as the admin probe (404 ⇒ not an admin).
    sudoStatus: () => req<{ active: boolean }>('/api/admin/sudo'),
    sudo: (creds: { password?: string; totp?: string }) =>
      req('/api/admin/sudo', { method: 'POST', body: JSON.stringify(creds) }),
    // Elevate via a passkey (for admins who signed in with SSO — no password/TOTP).
    sudoPasskey: async () => {
      const options = await req<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/admin/sudo/passkey/options', { method: 'POST' });
      const response = await startAuthentication({ optionsJSON: options });
      return req('/api/admin/sudo/passkey/verify', { method: 'POST', body: JSON.stringify({ response }) });
    },
    // Recovery: unlock a user who lost their 2FA / all their passkeys.
    resetTwoFactor: (id: ID) => req(`/api/admin/users/${id}/reset-2fa`, { method: 'POST' }),
    resetPasskeys: (id: ID) => req(`/api/admin/users/${id}/reset-passkeys`, { method: 'POST' }),
  },
  // ── Board secrets (SECRET_LINKS_PLAN.md) — direct fetch, NEVER the outbox ──
  // The outbox persists request bodies to IndexedDB to replay them; a secret value must never be
  // written to disk on the client. These simply fail while offline.
  secrets: {
    list: (boardId: ID) =>
      req<{ entries: SecretEntryDTO[]; policy: { allowedCidrs: string[] }; clientIp: string; sudo: boolean }>(
        `/api/boards/${boardId}/secrets`,
      ),
    create: (boardId: ID, body: SecretInput) =>
      req<SecretEntryDTO>(`/api/boards/${boardId}/secrets`, { method: 'POST', body: JSON.stringify(body) }),
    update: (id: ID, patch: Partial<SecretInput>) =>
      req<SecretEntryDTO>(`/api/secrets/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    remove: (id: ID) => req(`/api/secrets/${id}`, { method: 'DELETE' }),
    reveal: (id: ID) => req<{ secret: string; notes?: string }>(`/api/secrets/${id}/reveal`, { method: 'POST' }),
    setPolicy: (boardId: ID, allowedCidrs: string[]) =>
      req<{ allowedCidrs: string[] }>(`/api/boards/${boardId}/secret-policy`, { method: 'PUT', body: JSON.stringify({ allowedCidrs }) }),
  },
  secretLinks: {
    create: (body: { ciphertext: string; ttlSeconds: number; pinPrefix?: 32 | 24; label?: string; tabId?: ID; entryId?: ID }) =>
      req<{ id: string; expiresAt: number }>('/api/secret-links', { method: 'POST', body: JSON.stringify(body) }),
    list: (tabId?: ID) =>
      req<{ links: SecretLinkDTO[] }>(`/api/secret-links${tabId ? `?tabId=${encodeURIComponent(tabId)}` : ''}`),
    revoke: (id: ID) => req(`/api/secret-links/${id}`, { method: 'DELETE' }),
    // The recipient's side: unauthenticated, burns the link (D2/D3).
    reveal: (id: string) =>
      req<{ ciphertext: string }>(`/api/public/secret-links/${encodeURIComponent(id)}/reveal`, { method: 'POST' }),
  },
  // Step-up for any signed-in user (board admins are usually not platform admins). Same grant as
  // api.admin.sudo, different mount.
  stepUp: {
    status: () => req<{ active: boolean }>('/api/auth/sudo'),
    password: (creds: { password?: string; totp?: string }) =>
      req('/api/auth/sudo', { method: 'POST', body: JSON.stringify(creds) }),
    passkey: async () => {
      const options = await req<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/auth/sudo/passkey/options', { method: 'POST' });
      const response = await startAuthentication({ optionsJSON: options });
      return req('/api/auth/sudo/passkey/verify', { method: 'POST', body: JSON.stringify({ response }) });
    },
  },
  // ── Notifications (per-user feed + web push) — reads/own-state, direct fetch ──
  notifications: {
    list: (cursor?: string | null) => req<Page<{ notifications: NotificationDTO[]; unread: number }>>(`/api/notifications${pageQuery(cursor)}`),
    markRead: (id: ID) => req(`/api/notifications/${id}/read`, { method: 'POST' }),
    markAllRead: () => req('/api/notifications/read-all', { method: 'POST' }),
    clearAll: () => req('/api/notifications', { method: 'DELETE' }),
    // Web push (Phase 4). vapidKey() returns { key: null } when push is unconfigured server-side.
    vapidKey: () => req<{ key: string | null }>('/api/notifications/vapid-key'),
    subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
      req('/api/notifications/subscribe', { method: 'POST', body: JSON.stringify(sub) }),
    testPush: () => req('/api/notifications/test', { method: 'POST' }),
  },
};

/** A filterable audit field (the row's own columns; `actor`=actorId, `scope`=board/tab id). */
export type AuditField = 'actor' | 'action' | 'targetType' | 'targetId' | 'scope' | 'status' | 'method';

/** One is / is-not filter condition. Conditions are AND-combined server-side. */
export interface AuditCondition {
  field: AuditField;
  op: 'is' | 'isnot';
  value: string;
}

export interface AuditParams {
  limit?: number;
  cursor?: string;
  /** is / is-not conditions over the row's fields (the "show matching / exclude" board filters). */
  conditions?: AuditCondition[];
  from?: string; // ISO datetime (inclusive lower bound)
  to?: string; // ISO datetime (inclusive upper bound)
  category?: 'all' | 'security';
}
export interface AuditEntry {
  id: ID;
  actorId: ID | null;
  actorEmail: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  scopeId: string | null;
  scopeName: string | null; // board/tab name for the scope, resolved server-side
  method: string | null;
  status: number | null;
  createdAt: string;
  payload: unknown;
}

/** One label/value pair in a record preview. */
export interface RecordField {
  label: string;
  value: string;
}
/** Read-only preview of a record behind an audit id (task/board/user/member). */
export interface PreviewRecord {
  type: string;
  id: ID;
  title: string;
  deleted: boolean;
  fields: RecordField[];
}

/** A newest-first list read a page at a time. `nextCursor` is null on the last page. */
export type Page<T> = T & { nextCursor: string | null };

function pageQuery(cursor?: string | null): string {
  return cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
}

/** One row of a per-object history timeline (Layer A). Actor-scoped projection of the audit log. */
export interface HistoryEntry {
  id: ID;
  actorId: ID | null;
  actorEmail: string | null;
  action: string;
  payload: unknown;
  createdAt: string;
  /** What the row is about. On a board's history most rows are its tasks, not the board. */
  targetType?: string | null;
  targetId?: ID | null;
  /** The task's title, for a task row — how a board's history names what changed. */
  subject?: string | null;
}

/**
 * The outcome of a cross-board move. `moved` is every row the server rewrote (the task and the
 * sub-tasks that travelled with it) in its final state — applied to the store verbatim, so the
 * client never has to reproduce the server's placement or roster rules. The cleared counts are
 * assignments that did not survive the destination board's roster; the UI reports them because
 * silently unassigning someone's work is exactly the kind of thing that should be said out loud.
 */
/** A board's fields and its table columns: what every field or column write answers with. */
export interface BoardTable {
  fields: BoardField[];
  columns: string[];
}

export interface MoveResult {
  ok: true;
  moved: Task[];
  subtaskCount: number;
  clearedAssignees: number;
  /** Statuses the move rewrote to fit the destination's states, with the task count of each. */
  stateChanges: { from: string; fromLabel: string; to: string; toLabel: string; count: number }[];
  /** Field values the destination had no matching field for, so they were dropped (D7). */
  droppedFields: number;
}

/**
 * The outcome of a point-in-time restore. `restored` names the fields that actually changed;
 * `skipped` names the ones the server refused to write back and why (a member who has left). Both are reported to the user — a restore that quietly did
 * less than it said is worse than one that explains itself. `task` is the row as written.
 */
export interface RevertResult {
  ok: true;
  at: string;
  restored: string[];
  skipped: { field: string; reason: string }[];
  task: Task;
}

/** A trashed (soft-deleted) task shown in the Trash view. */
export interface TrashedTask {
  id: ID;
  text: string;
  lastTitle: string | null; // retained non-empty title, for tasks emptied before deletion
  status: string;
  assigneeId: ID | null;
  deletedAt: string | null;
  deletedBy: ID | null;
  deleterEmail: string | null;
}

function auditQuery(p: AuditParams): string {
  const qs = new URLSearchParams();
  const { conditions, ...rest } = p;
  for (const [k, v] of Object.entries(rest)) if (v != null && v !== '') qs.set(k, String(v));
  if (conditions?.length) qs.set('conditions', JSON.stringify(conditions)); // JSON: values may hold spaces/colons
  return qs.toString();
}

/** URL for a filtered audit export download (browser GETs it directly with the session cookie). */
export function auditExportUrl(format: 'csv' | 'ndjson', p: AuditParams = {}): string {
  const qs = auditQuery(p);
  return `/api/admin/audit/export?format=${format}${qs ? `&${qs}` : ''}`;
}

export interface BoardActivityRow {
  userId: ID;
  email: string;
  lastSeenAt: string | null;
  lastEditedAt: string | null;
}

export type BoardRole = 'viewer' | 'editor' | 'admin';
export interface BoardMember {
  userId: ID;
  email: string;
  role: BoardRole;
  /** 'agent' for a bot minted from an API token (shown with a badge). */
  kind?: 'human' | 'agent';
}

export type PatScope = 'tasks' | 'comments' | 'boards';
export type AgentExtraScope = 'task:comment' | 'task:write';
export const TOKEN_DAYS = [30, 90, 365] as const;
export type TokenDays = (typeof TOKEN_DAYS)[number];

/** A personal access token as listed — never the secret. */
export interface PersonalToken {
  id: ID;
  label: string;
  scopes: PatScope[];
  allBoards: boolean;
  boardIds: ID[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
}

/** A per-board agent token as listed — never the secret. */
export interface BoardToken {
  id: ID;
  label: string | null;
  scopes: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

/** What creating a token returns. `token` is the secret and is shown exactly once. */
export interface CreatedToken {
  id: ID;
  token: string;
  label: string;
  scopes: string[];
  expiresAt: string;
}

/** A minimal user row from the add-member lookup (id + email only). */
export interface UserLookupResult {
  id: ID;
  email: string;
}

export type AttendanceStatus = 'accepted' | 'declined' | 'tentative' | 'needs-action';
export interface BoardEvent {
  id: ID;
  start: string | null;
  end: string | null;
  rrule: string | null;
  occurrences: { date: string; attendance: { userId: ID; status: AttendanceStatus }[] }[];
}
export interface AdminUser {
  id: ID;
  email: string;
  role: 'admin' | 'member';
  createdAt: string;
  deactivatedAt: string | null;
}
export interface AdminInvite {
  code: string;
  createdAt?: string;
  expiresAt: string | null;
  maxUses: number;
  usedCount?: number;
  note: string | null;
}
