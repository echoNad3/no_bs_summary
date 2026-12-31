import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequestContext } from '../src/request-context.js';
import {
  creditOwnerSummary,
  JobBudget,
  LUNA_JOB_LIMIT,
  updateLunaBudget,
} from '../src/summary/luna-budget.js';
import { LunaFirstProvider } from '../src/summary/luna-first.js';
import type { SummaryProvider } from '../src/summary/provider.js';

function ledger() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...values: (string | number)[]) {
      const stmt = db.prepare(query);
      if (query.startsWith('SELECT')) return { one: () => stmt.get(...values) };
      return stmt.run(...values);
    },
  } as unknown as SqlStorage;
  const rpc = vi.fn(async (request: Request) =>
    Response.json(updateLunaBudget(sql, await request.json())),
  );
  return { ns: { getByName: () => ({ fetch: rpc }) }, rpc, db };
}

describe('Luna spending across retries and jobs', () => {
  it('reserves the maximum, releases the unused portion, and caps the whole job', async () => {
    const { ns, db } = ledger();
    const first = new JobBudget(ns);
    expect(await first.reserve(7_000_000)).toBe(true);
    expect(await first.reserve(1)).toBe(false);
    await expect(first.settle(7_000_001)).rejects.toThrow();
    await first.settle(3_000_000);
    await creditOwnerSummary(ns); // another owner result between draft and correction
    expect(await first.reserve(7_000_000)).toBe(false);
    expect(await first.reserve(6_900_000)).toBe(true);
    db.close();
  });
  it('counts failures against the next job, including concurrent and unconfirmed charges', async () => {
    const { ns, db } = ledger();
    const first = new JobBudget(ns);
    const grants = await Promise.all([
      first.reserve(7_000_000),
      new JobBudget(ns).reserve(5_000_000),
    ]);
    expect(grants).toEqual([true, false]);
    expect(await new JobBudget(ns).reserve(2_900_000)).toBe(true);
    expect(await new JobBudget(ns).reserve(1)).toBe(false);
    await creditOwnerSummary(ns);
    expect(await new JobBudget(ns).reserve(LUNA_JOB_LIMIT)).toBe(true);
    await first.settle(100); // late settlement cannot release somebody else's hold
    expect(await new JobBudget(ns).reserve(1)).toBe(false);
    db.close();
  });
  it('never grants an invalid reservation or accepts a failed quota response', async () => {
    const { ns, db, rpc } = ledger();
    for (const n of [0, -1, 0.1, NaN, Infinity, LUNA_JOB_LIMIT + 1]) {
      expect(await new JobBudget(ns).reserve(n)).toBe(false);
    }
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce(Response.json(true, { status: 503 }));
    expect(await new JobBudget(ns).reserve(1)).toBe(false);
    db.close();
  });
});

const text = 'This whole lesson explains how a worker handles a busy model.';
const source = { transcriptLanguage: 'en' };
const fallback = {
  verdict: 'WATCH',
  reason: 'The worked example explains timeouts.',
  summary: 'Recovered.',
} as const;
function setup(timeout = 60_000) {
  const { ns, db, rpc } = ledger();
  const fetchFn = vi.fn<typeof fetch>();
  const summarize = vi.fn<SummaryProvider['summarize']>().mockResolvedValue(fallback);
  const primary = new LunaFirstProvider('test', ns, { name: 'gemini', summarize }, 'test', fetchFn);
  const { context, dispose } = createRequestContext(timeout);
  const run = () => primary.summarize(text, context, source);
  return {
    fetchFn,
    summarize,
    context,
    run,
    rpc,
    close: () => {
      db.close();
      dispose();
    },
  };
}

describe('Luna primary with a separate Gemini deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it.each([401, 403, 429, 503])(
    'reuses captions on HTTP %s and clears stale status',
    async (status) => {
      const t = setup();
      t.fetchFn.mockResolvedValueOnce(Response.json({}, { status }));
      expect(await t.run()).toEqual(fallback);
      expect(t.summarize).toHaveBeenCalledExactlyOnceWith(text, t.context, source);
      expect(t.context.providerStatus).toBeUndefined();
      expect(t.context.summaryRetries).toBe(1);
      t.close();
    },
  );
  it('recovers when the budget service fails without issuing a paid request', async () => {
    const t = setup();
    t.fetchFn.mockResolvedValueOnce(Response.json({ input_tokens: 1000 }));
    t.rpc.mockRejectedValueOnce(new Error('no quota service'));
    expect(await t.run()).toEqual(fallback);
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
    t.close();
  });
  it('falls back after the one permitted correction also fails validation', async () => {
    const t = setup();
    t.fetchFn.mockImplementation(async (url) =>
      String(url).endsWith('input_tokens')
        ? Response.json({ input_tokens: 1000 })
        : Response.json({
            status: 'completed',
            model: 'gpt-6-luna',
            service_tier: 'default',
            usage: {
              input_tokens: 1000,
              output_tokens: 1,
              total_tokens: 1001,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
            output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
          }),
    );
    expect(await t.run()).toEqual(fallback);
    expect(t.fetchFn).toHaveBeenCalledTimes(4);
    expect(t.summarize).toHaveBeenCalledTimes(1);
    expect(t.context.summaryRetries).toBe(2);
    t.close();
  });
  it('preserves backup time when a provider ignores its abort signal', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.fetchFn.mockImplementation(() => new Promise<Response>(() => {}));
    const pending = t.run();
    await vi.advanceTimersByTimeAsync(20_001);
    expect(await pending).toEqual(fallback);
    expect(t.context.signal.aborted).toBe(false);
    expect(t.context.deadlineAt - Date.now()).toBeGreaterThan(23_000);
    t.close();
  });
  it('skips Luna on short deadlines and never restarts a cancelled job', async () => {
    const t = setup(25_000);
    expect(await t.run()).toEqual(fallback);
    expect(t.fetchFn).not.toHaveBeenCalled();
    t.context.signal = AbortSignal.abort();
    await expect(t.run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(t.summarize).toHaveBeenCalledTimes(1);
    t.close();
  });
});
