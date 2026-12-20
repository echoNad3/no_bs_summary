import { afterEach, expect, it, vi } from 'vitest';
import { HostedCaptions, supadataBalance } from '../src/transcript/hosted.js';
import { createRequestContext } from '../src/request-context.js';

const id = 'GkWPIssvVis';
const run = createRequestContext(30000);
run.dispose();
const { context } = run;
const source = {
  video_id: id,
  language: 'en',
  segments: [
    { text: '  First  line', start: 0.08, duration: 1.75 },
    { text: 'Second line', start: 223.4, duration: 2.55 },
  ],
};
const native = { lang: 'en', content: [{ text: 'First line', offset: 80, duration: 1750 }] };
afterEach(() => vi.unstubAllGlobals());

it('converts seconds once, preserves raw caption spacing and reports the owner balance', async () => {
  const report = vi.fn();
  const mock = vi.fn(async () =>
    Response.json(source, { headers: { 'X-Credits-Remaining': '99' } }),
  );
  vi.stubGlobal('fetch', mock);
  const data = await new HostedCaptions('fetchtranscript', 'test', report).fetchTranscript(
    id,
    context,
  );
  expect(mock).toHaveBeenCalledWith(
    'https://api.fetchtranscript.com/v1/transcripts/' + id + '?format=json',
    expect.objectContaining({ headers: { Authorization: 'Bearer test' } }),
  );
  expect(report).toHaveBeenCalledWith(99);
  expect(data.rawText).toBe('  First  line\nSecond line');
  expect(data.segments?.at(-1)).toMatchObject({ startMs: 223400, durationMs: 2550 });
});

it.each(['timeout', 'network', 'slow'])(
  'never spends a second credit on an unconfirmed %s response',
  async (kind) => {
    vi.useFakeTimers();
    const task = createRequestContext(20000);
    try {
      const upstream = vi.fn(async () => {
        if (kind === 'network') throw new TypeError('network');
        return new Promise<Response>((resolve) => {
          if (kind === 'slow') setTimeout(() => resolve(Response.json(source)), 15526);
        });
      });
      vi.stubGlobal('fetch', upstream);
      const uncertain = vi.fn();
      const provider = new HostedCaptions(
        'fetchtranscript',
        'test',
        undefined,
        new HostedCaptions('supadata', 'backup'),
        undefined,
        uncertain,
      );
      const pending = provider.fetchRawTranscript(id, task.context);
      const check =
        kind === 'slow'
          ? expect(pending).resolves.toMatchObject({ provider: 'fetchtranscript' })
          : expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(18001);
      await check;
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(uncertain).toHaveBeenCalledTimes(kind === 'slow' ? 0 : 1);
    } finally {
      task.dispose();
      vi.useRealTimers();
    }
  },
);
it.each(['service error', 'expired key', 'known empty'])(
  'reserves time for owner fallback after %s',
  async (failure) => {
    vi.useFakeTimers();
    const upstream = vi.fn(async (url: string) => {
      if (url.includes('supadata.ai')) return Response.json(native);
      if (failure === 'service error') return Response.json({}, { status: 503 });
      if (failure === 'expired key') return Response.json({}, { status: 401 });
      throw new TypeError('network');
    });
    vi.stubGlobal('fetch', upstream);
    const run = createRequestContext(15000);
    try {
      const primary = new HostedCaptions(
        'fetchtranscript',
        'owner',
        undefined,
        new HostedCaptions('supadata', 'backup'),
        async () => failure === 'known empty',
      );
      const request = primary.fetchRawTranscript(id, run.context);
      await vi.advanceTimersByTimeAsync(1);
      expect((await request).metadata?.source).toBe('supadata');
      expect(upstream).toHaveBeenCalledTimes(failure === 'known empty' ? 1 : 2);
      expect(run.context.signal.aborted).toBe(false);
    } finally {
      run.dispose();
      vi.useRealTimers();
    }
  },
);

it('does not send a cancelled lookup to the backup', async () => {
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      controller.abort();
      throw new TypeError('cancelled');
    }),
  );
  const primary = new HostedCaptions(
    'fetchtranscript',
    'owner',
    undefined,
    new HostedCaptions('supadata', 'backup'),
  );
  await expect(
    primary.fetchRawTranscript(id, { ...context, signal: controller.signal }),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('keeps native Supadata timestamps in milliseconds and never requests AI transcription', async () => {
  const request = vi.fn(async () => Response.json(native));
  vi.stubGlobal('fetch', request);
  const data = await new HostedCaptions('supadata', 'guest').fetchRawTranscript(id, context);
  expect(request).toHaveBeenCalledWith(
    'https://api.supadata.ai/v1/transcript?url=' +
      encodeURIComponent('https://youtu.be/' + id) +
      '&mode=native',
    expect.objectContaining({ headers: { 'x-api-key': 'guest' } }),
  );
  expect(data.segments?.[0]).toMatchObject({ startMs: 80, durationMs: 1750 });
});
it.each([
  { ...source, video_id: 'rfscVS0vtbw' },
  { ...source, segments: [] },
])('rejects unusable results without calling the backup', async (body) => {
  const mock = vi.fn(async () => Response.json(body));
  vi.stubGlobal('fetch', mock);
  await expect(
    new HostedCaptions(
      'fetchtranscript',
      'owner',
      undefined,
      new HostedCaptions('supadata', 'guest'),
    ).fetchTranscript(id, context),
  ).rejects.toThrow();
  expect(mock).toHaveBeenCalledTimes(1);
});
it('never forwards caption or balance credentials to a redirect target', async () => {
  const upstream = vi.fn(async () => Response.redirect('https://example.org/', 302));
  vi.stubGlobal('fetch', upstream);
  await expect(
    new HostedCaptions('supadata', 'guest').fetchRawTranscript(id, context),
  ).rejects.toMatchObject({ status: 502 });
  await expect(supadataBalance('guest')).resolves.toBeUndefined();
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(upstream).toHaveBeenCalledWith(
    expect.stringMatching(/^[^:]+:\/\/api\.supadata\.ai\//),
    expect.objectContaining({ redirect: 'manual' }),
  );
});
it('uses the secondary only once after an owner credit failure', async () => {
  const mock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({}, { status: 402 }))
    .mockResolvedValueOnce(Response.json(native));
  vi.stubGlobal('fetch', mock);
  const report = vi.fn();
  const data = await new HostedCaptions(
    'fetchtranscript',
    'owner',
    report,
    new HostedCaptions('supadata', 'guest'),
  ).fetchTranscript(id, context);
  expect(data.metadata?.source).toBe('supadata');
  expect(report).toHaveBeenCalledWith(0);
  expect(mock).toHaveBeenCalledTimes(2);
});
it.each([
  ['Plan usage limit was exceeded.', 402],
  ['Request rate limit on current plan was exceeded.', 429],
] as const)('distinguishes %s', async (details, status) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: 'limit-exceeded', details }, { status: 429 })),
  );
  await expect(
    new HostedCaptions('supadata', 'guest').fetchTranscript(id, context),
  ).rejects.toMatchObject({ status });
});

it.each(['fetchtranscript', 'supadata'] as const)(
  'uses original Latvian captions on %s without an English probe',
  async (provider) => {
    const upstream = vi.fn(async (url: string) => {
      expect(new URL(url).searchParams.has('lang')).toBe(false);
      return Response.json(
        provider === 'fetchtranscript'
          ? { ...source, language: 'lv' }
          : { ...native, lang: 'asr-lv' },
      );
    });
    vi.stubGlobal('fetch', upstream);
    const result = await new HostedCaptions(provider, 'key').fetchTranscript(id, context);
    expect(result.language).toMatch(/lv$/);
    expect(upstream).toHaveBeenCalledTimes(1);
  },
);

it('still rejects the wrong track when requesting a specific language', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ...source, language: 'lv' })),
  );
  await expect(
    new HostedCaptions('fetchtranscript', 'key').fetchTranscript(id, context, 'de'),
  ).rejects.toMatchObject({ status: 404 });
});
