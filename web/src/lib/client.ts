import type { Completion } from './api/Completion';
import type { CompletionInput } from './api/CompletionInput';
import type { ErrorBody } from './api/ErrorBody';
import type { Event } from './api/Event';
import type { Executor } from './api/Executor';
import type { ExecutorInput } from './api/ExecutorInput';
import type { Group } from './api/Group';
import type { GroupInput } from './api/GroupInput';
import type { LoginInput } from './api/LoginInput';
import type { Project } from './api/Project';
import type { ProjectInput } from './api/ProjectInput';
import type { ProjectView } from './api/ProjectView';
import type { Task } from './api/Task';
import type { TaskInput } from './api/TaskInput';
import { m } from './paraglide/messages.js';

// Only one project exists until multiple projects are supported.
export const DEFAULT_PROJECT = 1;

export class ApiError extends Error {
  /** The HTTP status, or `null` if the server couldn't be reached. */
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
  }
}

export const isUnauthorized = (error: unknown) =>
  error instanceof ApiError && error.status === 401;

// When the hostname resolves but nothing answers (VPN down, weak signal), fetch would wait
// for the OS connect timeout, often minutes, before a completion is queued instead.
// Only idempotent writes are cut off: a slow server may still commit a timed-out
// request, and retrying a POST would then create a duplicate. Reads aren't cut off
// either: the service worker has its own timeout and then answers from its cache.
export const WRITE_TIMEOUT_MS = 5000;

// The event stream has the same problem: after a network change (VPN on or off) the
// browser's own reconnect can hang for minutes, and the "no connection" banner with it.
// So a connect that doesn't open in time is replaced. After an error the browser waits
// about 3 s before retrying, so that attempt gets longer.
export const CONNECT_TIMEOUT_MS = 5000;
export const RETRY_TIMEOUT_MS = 10_000;
// A stream can also die without an error. The server pings every 15 s, so this means
// more than two missed pings.
export const STALE_MS = 40_000;

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const controller = new AbortController();
  const idempotentWrite = method === 'PUT' || method === 'DELETE';
  const timer = idempotentWrite ? setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS) : undefined;
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    throw new ApiError(m.server_unreachable(), null);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const error = await response
      .json()
      .then((body: ErrorBody) => body.error)
      .catch(() => response.statusText);
    throw new ApiError(`${error} (${response.status})`, response.status);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

export const login = (input: LoginInput) => request<void>('POST', '/login', input);
export const logout = () => request<void>('POST', '/logout');

export const getProject = (id: number) => request<ProjectView>('GET', `/projects/${id}`);
export const renameProject = (id: number, input: ProjectInput) =>
  request<Project>('PUT', `/projects/${id}`, input);

export const createTask = (projectId: number, input: TaskInput) =>
  request<Task>('POST', `/projects/${projectId}/tasks`, input);
export const updateTask = (id: number, input: TaskInput) =>
  request<Task>('PUT', `/tasks/${id}`, input);
export const archiveTask = (id: number) => request<void>('DELETE', `/tasks/${id}`);

export const createGroup = (projectId: number, input: GroupInput) =>
  request<Group>('POST', `/projects/${projectId}/groups`, input);
export const updateGroup = (id: number, input: GroupInput) =>
  request<Group>('PUT', `/groups/${id}`, input);
export const deleteGroup = (id: number) => request<void>('DELETE', `/groups/${id}`);

export const listExecutors = () => request<Executor[]>('GET', '/executors');
export const createExecutor = (input: ExecutorInput) =>
  request<Executor>('POST', '/executors', input);
export const renameExecutor = (id: number, input: ExecutorInput) =>
  request<Executor>('PUT', `/executors/${id}`, input);

export const putCompletion = (id: string, input: CompletionInput) =>
  request<Completion>('PUT', `/completions/${id}`, input);
export const deleteCompletion = (id: string) => request<void>('DELETE', `/completions/${id}`);

/**
 * Calls `onChange` with the affected project (or `null` for "refetch everything")
 * whenever data changes on the server. Also fires on every (re)connect, since events
 * sent while disconnected are lost. The stream is closed while the page is hidden and
 * reopened when it is shown. Returns a function that closes the stream.
 */
export function subscribe(
  onChange: (project: number | null) => void,
  onConnection: (connected: boolean) => void,
): () => void {
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    clearTimeout(retry);
    clearTimeout(watchdog);
    source?.close();
  };
  const restart = () => {
    onConnection(false);
    close();
    open();
  };
  const arm = (ms: number) => {
    clearTimeout(watchdog);
    watchdog = setTimeout(restart, ms);
  };
  const open = () => {
    source = new EventSource('/api/events');
    arm(CONNECT_TIMEOUT_MS);
    source.onopen = () => {
      arm(STALE_MS);
      onConnection(true);
      onChange(null);
    };
    source.onerror = () => {
      onConnection(false);
      // EventSource retries network errors by itself, but gives up for good on an
      // error status: a 401 (logged out) or a 502 from the ingress during a deploy.
      if (source?.readyState !== EventSource.CLOSED) {
        arm(RETRY_TIMEOUT_MS);
        return;
      }
      clearTimeout(watchdog);
      // A refetch surfaces the reason, e.g. by showing the login form.
      onChange(null);
      retry = setTimeout(open, 5000);
    };
    source.onmessage = (message) => {
      arm(STALE_MS);
      const event: Event = JSON.parse(message.data);
      onChange(event.project);
    };
    source.addEventListener('ping', () => arm(STALE_MS));
  };
  // Background tabs and locked phones drop the connection and throttle the timers
  // that would reconnect it, so the page would show a stale "no connection" when
  // it is shown again. Changes made meanwhile are picked up by the refetch on open.
  const onVisibilityChange = () => {
    close();
    if (document.visibilityState === 'visible') open();
  };
  // Don't wait for the watchdog when the OS says the network is back.
  const onOnline = () => {
    if (document.visibilityState === 'hidden') return;
    if (source?.readyState !== EventSource.OPEN) restart();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);
  if (document.visibilityState !== 'hidden') open();
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', onOnline);
    close();
  };
}

/** RFC 9562 UUIDv7: 48-bit millisecond timestamp, then random bits. */
export function uuidv7(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const ms = Date.now();
  for (let i = 0; i < 6; i++) {
    bytes[i] = Math.floor(ms / 2 ** (8 * (5 - i))) & 0xff;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
