import { afterEach, expect, it, vi } from 'vitest';
import { loadSummaryJob, startSummaryJob, waitForSummaryJob } from '../apps/shared/summary-job.ts';

const input = { url: 'https://youtu.be/Gb9H4eozG7M', language: 'en' };
const result = {
  outputVersion: 3,
  verdict: 'SKIM',
  reason: 'Clear and short.',
  summary:
    '- **Point one:** First event.\n\n- **Point two:** Second event.\n\n- **Point three:** Third event.',
  videoId: 'Gb9H4eozG7M',
  language: 'en',
  source: 'LIVE',
  timing: { summaryMs: 23 },
  retries: { transcript: 0, summary: 0 },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reuses the same job after an offline abort and lost submission response', async () => {
  vi.useFakeTimers();
  const data = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key) => data.get(key),
    setItem: (key, value) => data.set(key, value),
  });
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('Connection dropped'))
    .mockResolvedValueOnce(Response.json({ status: 'running' }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ status: 'done', result }));
  vi.stubGlobal('fetch', fetch);
  const job = startSummaryJob(input, false);
  const original = new AbortController();
  const interrupted = expect(waitForSummaryJob(job, '', original.signal)).rejects.toMatchObject({
    code: 'REQUEST_CANCELLED',
  });
  original.abort();
  await interrupted;
  const restored = loadSummaryJob();
  expect(restored.id).toBe(job.id);
  const recovered = expect(
    waitForSummaryJob(restored, '', new AbortController().signal),
  ).resolves.toEqual(result);
  await vi.advanceTimersByTimeAsync(1_500);
  await recovered;
  expect(
    fetch.mock.calls.map(([, request]) => [request.method, request.headers['x-summary-job']]),
  ).toEqual([
    ['POST', job.id],
    ['POST', job.id],
    ['GET', job.id],
  ]);
});

it('waits for stage changes without extra timers or re-submitting the URL', async () => {
  vi.useFakeTimers();
  const status = (stage) =>
    Response.json(
      { status: stage === 'queued' ? 'queued' : 'running', stage, waitForChange: true },
      { status: 202 },
    );
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(status('queued'))
    .mockResolvedValueOnce(status('writing'))
    .mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return status('writing');
    })
    .mockResolvedValueOnce(Response.json({ status: 'done', result }));
  vi.stubGlobal('fetch', fetch);
  const onProgress = vi.fn();
  const job = startSummaryJob(input, false);
  const pending = waitForSummaryJob(job, 'local-test-password', new AbortController().signal, {
    onProgress,
  });
  await vi.advanceTimersByTimeAsync(3000);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/summary-job',
    '/api/summary-job?after=queued',
    '/api/summary-job?after=writing',
    '/api/summary-job?after=writing',
  ]);
  for (const [, request] of fetch.mock.calls.slice(1)) {
    expect(request.method).toBe('GET');
    expect(request.headers['x-summary-job']).toBe(job.id);
    expect(request.headers['x-app-password']).toBeUndefined();
    expect(request.body).toBeUndefined();
  }
  expect(onProgress.mock.calls).toEqual([['queued'], ['writing']]);
  await expect(pending).resolves.toEqual(result);
});

it('bounds repeat reads when a server advertises waiting but answers immediately', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () =>
    Response.json({ status: 'running', stage: 'writing', waitForChange: true }, { status: 202 }),
  );
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const pending = expect(
    waitForSummaryJob(startSummaryJob(input, false), '', controller.signal),
  ).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(2);
  controller.abort();
  await pending;
});

it('checks cached results promptly and never backs off on a healthy writing job', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const checks = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, request) => {
      checks.push([request.method, Date.now() - start]);
      return Date.now() - start < 11000
        ? Response.json({ status: 'running', stage: 'writing' }, { status: 202 })
        : Response.json({ status: 'done', result });
    }),
  );
  const pending = waitForSummaryJob(startSummaryJob(input, true), '', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(12250);
  expect(checks[0]).toEqual(['POST', 0]);
  expect(checks[1]).toEqual(['GET', 450]);
  expect(checks.slice(1).every(([method]) => method === 'GET')).toBe(true);
  expect(checks.at(-1)[1]).toBeLessThan(12250);
  await expect(pending).resolves.toEqual(result);
});

it('keeps polling the same job after a gateway returns an HTML error', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ status: 'running' }, { status: 202 }))
    .mockResolvedValueOnce(new Response('<p>Bad Gateway</p>', { status: 502 }))
    .mockResolvedValueOnce(Response.json({ status: 'done', result }));
  vi.stubGlobal('fetch', fetch);
  const job = startSummaryJob(input, false);
  const recovered = expect(
    waitForSummaryJob(job, '', new AbortController().signal),
  ).resolves.toEqual(result);
  await vi.advanceTimersByTimeAsync(4_500);
  await recovered;
  expect(
    fetch.mock.calls.map(([, request]) => [request.method, request.headers['x-summary-job']]),
  ).toEqual([
    ['POST', job.id],
    ['GET', job.id],
    ['GET', job.id],
  ]);
});

it('surfaces a final model error and its diagnostic ID without polling again', async () => {
  const fetch = vi.fn().mockResolvedValue(
    Response.json(
      {
        status: 'failed',
        error: {
          code: 'SUMMARY_FAILED',
          message: 'Could not create a valid short summary. Try again.',
        },
      },
      { status: 502, headers: { 'x-request-id': 'diagnostic-id' } },
    ),
  );
  vi.stubGlobal('fetch', fetch);
  await expect(
    waitForSummaryJob(startSummaryJob(input, true), '', new AbortController().signal),
  ).rejects.toMatchObject({
    code: 'SUMMARY_FAILED',
    status: 502,
    requestId: 'diagnostic-id',
  });
  expect(fetch).toHaveBeenCalledOnce();
});

it('pauses polling in the background and checks immediately on return', async () => {
  vi.useFakeTimers();
  const document = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', document);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ status: 'running', stage: 'captions' }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ status: 'done', result }));
  vi.stubGlobal('fetch', fetch);
  const onProgress = vi.fn();
  const completed = waitForSummaryJob(
    startSummaryJob(input, false),
    '',
    new AbortController().signal,
    {
      onProgress,
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(onProgress).toHaveBeenCalledWith('captions');
  document.hidden = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetch).toHaveBeenCalledOnce();
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await expect(completed).resolves.toEqual(result);
  expect(fetch).toHaveBeenCalledTimes(2);
});
