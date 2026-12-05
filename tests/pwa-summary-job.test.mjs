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
