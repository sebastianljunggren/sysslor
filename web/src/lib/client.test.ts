import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../test/fixtures';
import {
  ApiError,
  CONNECT_TIMEOUT_MS,
  RETRY_TIMEOUT_MS,
  STALE_MS,
  WRITE_TIMEOUT_MS, createTask, deleteCompletion, getProject, isUnauthorized, putCompletion, subscribe, uuidv7 } from './client';

describe('request', () => {
  it('sends JSON only when there is a body', async () => {
    const fetch = vi.fn().mockImplementation(async () => jsonResponse({ id: 'x' }));
    vi.stubGlobal('fetch', fetch);

    await putCompletion('x', { task_id: 1, executor_id: 2, completed_at: 3 });
    await getProject(1);

    expect(fetch).toHaveBeenNthCalledWith(1, '/api/completions/x', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{"task_id":1,"executor_id":2,"completed_at":3}',
      signal: expect.any(AbortSignal),
    });
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/projects/1', {
      method: 'GET',
      headers: {},
      body: undefined,
      signal: expect.any(AbortSignal),
    });
  });

  it('returns undefined for 204', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse()));
    await expect(deleteCompletion('x')).resolves.toBeUndefined();
  });

  it('uses the error body as the message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: 'no such task' }, 404)));
    const error = await getProject(1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: 'no such task (404)', status: 404 });
  });

  it('falls back to the status text for non-JSON errors', async () => {
    const response = new Response('<html>bad gateway</html>', { status: 502, statusText: 'Bad Gateway' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(getProject(1)).rejects.toMatchObject({ message: 'Bad Gateway (502)', status: 502 });
  });

  it('reports an unreachable server without a status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(getProject(1)).rejects.toMatchObject({ message: 'Could not reach the server.', status: null });
  });

  /** A fetch that only settles when aborted, like one to a host that doesn't answer. */
  function stubHangingFetch() {
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
    );
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it('gives up on a write without an answer, as if unreachable', async () => {
    vi.useFakeTimers();
    stubHangingFetch();

    const result = putCompletion('x', { task_id: 1, executor_id: 2, completed_at: 3 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS);

    expect(await result).toMatchObject({ message: 'Could not reach the server.', status: null });
  });

  it('leaves the timeout of reads to the service worker', async () => {
    vi.useFakeTimers();
    const fetch = stubHangingFetch();

    getProject(1).catch(() => {});
    await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS * 2);

    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
  });

  it('does not give up on a POST, which would create a duplicate if retried', async () => {
    vi.useFakeTimers();
    const fetch = stubHangingFetch();

    createTask(1, { name: 'x', cadence: { amount: 1, unit: 'days' }, priority: 2, group_id: null }).catch(() => {});
    await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS * 2);

    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
  });
});

describe('isUnauthorized', () => {
  it('only matches API errors with status 401', () => {
    expect(isUnauthorized(new ApiError('', 401))).toBe(true);
    expect(isUnauthorized(new ApiError('', 403))).toBe(false);
    expect(isUnauthorized(new ApiError('', null))).toBe(false);
    expect(isUnauthorized(new Error('401'))).toBe(false);
  });
});

describe('uuidv7', () => {
  it('is an RFC 9562 version 7 UUID', () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('starts with the current unix milliseconds', () => {
    vi.useFakeTimers({ now: 0x0199_b2c3_d4e5 });
    expect(uuidv7().slice(0, 13)).toBe('0199b2c3-d4e5');
  });

  it('sorts by creation time across milliseconds', () => {
    vi.useFakeTimers({ now: 1_000 });
    const first = uuidv7();
    vi.advanceTimersByTime(1);
    expect(uuidv7() > first).toBe(true);
  });

  it('is unique within a millisecond', () => {
    vi.useFakeTimers({ now: 1_000 });
    expect(new Set(Array.from({ length: 100 }, uuidv7)).size).toBe(100);
  });
});

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  listeners = new Map<string, () => void>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }

  open() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.();
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

describe('subscribe', () => {
  let onChange: ReturnType<typeof vi.fn<(project: number | null) => void>>;
  let onConnection: ReturnType<typeof vi.fn<(connected: boolean) => void>>;
  let unsubscribe = () => {};

  const setVisibility = (state: DocumentVisibilityState) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    onChange = vi.fn();
    onConnection = vi.fn();
  });

  afterEach(() => {
    unsubscribe();
    vi.restoreAllMocks();
    vi.clearAllTimers();
  });

  it('refetches everything on connect, then the project in each event', () => {
    unsubscribe = subscribe(onChange, onConnection);
    const [source] = FakeEventSource.instances;
    expect(source.url).toBe('/api/events');

    source.onopen?.();
    source.onmessage?.({ data: '{"type":"changed","project":1}' });

    expect(onConnection).toHaveBeenCalledWith(true);
    expect(onChange.mock.calls).toEqual([[null], [1]]);
  });

  it('leaves transient errors to the browser to retry for a while', () => {
    unsubscribe = subscribe(onChange, onConnection);
    FakeEventSource.instances[0].onerror?.();
    vi.advanceTimersByTime(RETRY_TIMEOUT_MS - 1);

    expect(onConnection).toHaveBeenCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(1);

    // E.g. the retry hangs in a connect after the network changed.
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.instances[0].readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('replaces a connect that does not open in time', () => {
    unsubscribe = subscribe(onChange, onConnection);
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);

    expect(onConnection).toHaveBeenCalledWith(false);
    expect(FakeEventSource.instances[0].readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.instances).toHaveLength(2);

    FakeEventSource.instances[1].open();
    expect(onConnection).toHaveBeenLastCalledWith(true);
  });

  it('keeps an open stream while pings or events arrive', () => {
    unsubscribe = subscribe(onChange, onConnection);
    const [source] = FakeEventSource.instances;
    source.open();

    vi.advanceTimersByTime(STALE_MS - 1);
    source.listeners.get('ping')?.();
    vi.advanceTimersByTime(STALE_MS - 1);
    source.onmessage?.({ data: '{"type":"changed","project":1}' });
    vi.advanceTimersByTime(STALE_MS - 1);

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(onConnection).not.toHaveBeenCalledWith(false);
  });

  it('replaces an open stream that went silent', () => {
    unsubscribe = subscribe(onChange, onConnection);
    const [source] = FakeEventSource.instances;
    source.open();

    vi.advanceTimersByTime(STALE_MS);

    expect(onConnection).toHaveBeenLastCalledWith(false);
    expect(source.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('reconnects right away when the browser is back online', () => {
    unsubscribe = subscribe(onChange, onConnection);
    FakeEventSource.instances[0].onerror?.();

    window.dispatchEvent(new Event('online'));

    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('keeps an open stream when the browser is back online', () => {
    unsubscribe = subscribe(onChange, onConnection);
    FakeEventSource.instances[0].open();

    window.dispatchEvent(new Event('online'));

    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('does not reconnect while hidden or once unsubscribed', () => {
    unsubscribe = subscribe(onChange, onConnection);
    setVisibility('hidden');
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(STALE_MS);
    expect(FakeEventSource.instances).toHaveLength(1);

    setVisibility('visible');
    unsubscribe();
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(STALE_MS);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('reopens a stream the browser gave up on', () => {
    unsubscribe = subscribe(onChange, onConnection);
    const [source] = FakeEventSource.instances;
    source.close();
    source.onerror?.();

    expect(onChange).toHaveBeenCalledWith(null);
    vi.advanceTimersByTime(5000);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('stops retrying once unsubscribed', () => {
    unsubscribe = subscribe(onChange, onConnection);
    const [source] = FakeEventSource.instances;
    source.close();
    source.onerror?.();
    unsubscribe();

    vi.advanceTimersByTime(5000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('closes the stream while the page is hidden', () => {
    unsubscribe = subscribe(onChange, onConnection);
    const [source] = FakeEventSource.instances;

    setVisibility('hidden');
    vi.advanceTimersByTime(10_000);

    expect(source.readyState).toBe(FakeEventSource.CLOSED);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(onConnection).not.toHaveBeenCalled();
  });

  it('reopens the stream and refetches when the page is shown again', () => {
    unsubscribe = subscribe(onChange, onConnection);
    setVisibility('hidden');

    setVisibility('visible');
    expect(FakeEventSource.instances).toHaveLength(2);
    FakeEventSource.instances[1].onopen?.();

    expect(onConnection).toHaveBeenCalledWith(true);
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('does not retry a given-up stream while the page is hidden', () => {
    unsubscribe = subscribe(onChange, onConnection);
    const [source] = FakeEventSource.instances;
    source.close();
    source.onerror?.();

    setVisibility('hidden');
    vi.advanceTimersByTime(10_000);
    expect(FakeEventSource.instances).toHaveLength(1);

    setVisibility('visible');
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('waits for a page opened in the background to be shown', () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    unsubscribe = subscribe(onChange, onConnection);
    expect(FakeEventSource.instances).toHaveLength(0);

    setVisibility('visible');
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('ignores the page being shown once unsubscribed', () => {
    subscribe(onChange, onConnection)();

    setVisibility('hidden');
    setVisibility('visible');

    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
