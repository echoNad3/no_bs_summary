import { afterEach, expect, it, vi } from 'vitest';
import { handleRequest, SlidingWindowRateLimiter, SummaryJob } from '../src/worker.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('bounds concurrent waits, rechecks storage on timeout and releases slots on abort', async () => {
  vi.useFakeTimers();
  const running = {
    status: 'running',
    stage: 'writing',
    expiresAt: Date.now() + 60_000,
    requestId: crypto.randomUUID(),
  };
  const storage = { get: vi.fn().mockResolvedValue(running) };
  const job = new SummaryJob({ storage } as unknown as DurableObjectState, {} as WorkerBindings);
  const controller = new AbortController();
  const read = (signal?: AbortSignal) =>
    job.fetch(
      new Request('https://summary-job.internal', {
        headers: { 'x-after-stage': 'writing' },
        signal,
      }),
    );
  const first = read(controller.signal);
  const rest = Array.from({ length: 7 }, () => read());
  await vi.advanceTimersByTimeAsync(0);
  expect(await (await read()).json()).toMatchObject({ waitForChange: false });
  controller.abort();
  expect(await (await first).json()).toMatchObject({ waitForChange: true });
  await vi.advanceTimersByTimeAsync(2999);
  expect(storage.get).toHaveBeenCalledTimes(10);
  storage.get.mockResolvedValue({ ...running, status: 'done', result: { summary: 'ready' } });
  await vi.advanceTimersByTimeAsync(1);
  for (const response of await Promise.all(rest)) expect(response.status).toBe(200);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['owner', 'guest', 'legacy'])(
  'recovers a %s job after duplicate submissions and a network change',
  async (mode) => {
    const stored = new Map<string, unknown>();
    const operations = {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => {
        stored.set(key, value);
      },
      delete: async (key: string) => stored.delete(key),
      setAlarm: vi.fn().mockResolvedValue(undefined),
    };
    const storage = {
      ...operations,
      async transaction<T>(run: (transaction: typeof operations) => Promise<T>): Promise<T> {
        return run(operations);
      },
    };
    const summaries = new Map<string, string>();
    const quota = vi.fn(async (request: Request) => {
      const periods = await request.json<{ dailyResetsAt: string; monthlyResetsAt: string }>();
      return Response.json({
        allowed: true,
        status: {
          daily: { used: 1, limit: 100, remaining: 99, resetsAt: periods.dailyResetsAt },
          free: {
            user: { used: 1, limit: 5, remaining: 4, resetsAt: periods.monthlyResetsAt },
            shared: { used: 1, limit: 50, remaining: 49, resetsAt: periods.monthlyResetsAt },
          },
        },
      });
    });
    const env = {
      ASSETS: { fetch: vi.fn() },
      SUMMARIES: {
        get: async (key: string) => summaries.get(key) ?? null,
        put: async (key: string, value: string) => {
          summaries.set(key, value);
        },
      },
      GENERATION_QUOTA: { getByName: () => ({ fetch: quota }) },
      GEMINI_API_KEY: 'mock-gemini-key',
      APP_PASSWORD: 'mock-owner-password',
      TRANSCRIPTAPI_API_KEY: 'mock-transcript-key',
      ...(mode === 'legacy'
        ? {}
        : { FETCHTRANSCRIPT_API_KEY: 'owner-test', SUPADATA_API_KEY: 'guest-test' }),
      SUMMARY_JOBS: { getByName: () => job },
    };
    const job: SummaryJob = new SummaryJob(
      { storage, waitUntil: vi.fn() } as unknown as DurableObjectState,
      env as unknown as WorkerBindings,
    );
    const fixture = {
      content_type: 'simple_story',
      coverage_groups: [{ id: 1, subject: 'Town library', kind: 'story' }],
      excluded: [],
      qualifications: [],
      verdict: 'SKIM',
      reason: 'The repair gets resolved quickly, with little extra detail.',
      topics: [
        ['A water leak', 'Staff discovered a water leak in the town library.'],
        ['Pipe repair', 'The library closed its reading room until workers fixed the pipe.'],
        ['Monday reopening', 'The reading room reopened on Monday after an inspection.'],
      ].map(([label, text], index) => ({
        id: index + 1,
        coverage_group_id: 1,
        kind: 'event',
        evidence: [1],
        label,
        text,
      })),
    };
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const target = new Request(input, init);
      const url = new URL(target.url);
      const text = fixture.topics.map(({ text }) => text).join(' ');
      if (url.hostname === 'api.supadata.ai') {
        expect(mode).toBe('guest');
        expect(url.searchParams.get('mode')).toBe('native');
        return Response.json({ lang: 'en', content: [{ text, offset: 0, duration: 12000 }] });
      }
      if (url.hostname === 'api.fetchtranscript.com') {
        expect(mode).toBe('owner');
        return Response.json(
          { video_id: 'Gb9H4eozG7M', language: 'en', segments: [{ text, start: 0, duration: 12 }] },
          { headers: { 'x-credits-remaining': '97' } },
        );
      }
      if (url.hostname === 'transcriptapi.com') {
        expect(mode).toBe('legacy');
        return Response.json({
          video_id: 'Gb9H4eozG7M',
          language: 'en',
          transcript: [
            { text: fixture.topics.map(({ text }) => text).join(' '), start: 0, duration: 12 },
          ],
        });
      }
      expect(url.hostname).toBe('generativelanguage.googleapis.com');
      expect(await target.json()).toMatchObject({ model: 'gemini-3.5-flash-lite' });
      return Response.json({
        status: 'completed',
        steps: [
          { type: 'model_output', content: [{ type: 'text', text: JSON.stringify(fixture) }] },
        ],
      });
    });
    vi.stubGlobal('fetch', fetcher);
    const requestUrl = 'https://app.example/api/summary-job';
    const headers = {
      'x-app-password': mode === 'owner' ? 'mock-owner-password' : '',
      'x-summary-job': crypto.randomUUID(),
      'content-type': 'application/json',
    };
    const post = () =>
      new Request(requestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: 'https://youtu.be/Gb9H4eozG7M' }),
      });
    const deps = { rateLimiter: new SlidingWindowRateLimiter() };
    const start = await handleRequest(post(), env, deps);
    const duplicate = await handleRequest(post(), env, deps);
    expect(start.status).toBe(202);
    expect(duplicate.status).toBe(202);
    expect(duplicate.headers.get('x-request-id')).toBe(start.headers.get('x-request-id'));
    expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    await job.alarm();
    await job.alarm();
    const status = await handleRequest(
      new Request(requestUrl, {
        headers: { ...headers, 'cf-connecting-ip': '203.0.113.22' },
      }),
      env,
      deps,
    );
    expect(status.status, JSON.stringify(await status.clone().json())).toBe(200);
    expect(await status.json()).toMatchObject({
      status: 'done',
      result: { videoId: 'Gb9H4eozG7M' },
    });
    expect(quota).toHaveBeenCalledTimes(mode === 'owner' ? 1 : 2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  },
);
