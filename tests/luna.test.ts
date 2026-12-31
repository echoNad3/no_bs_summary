import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { factResponseSchema } from '../src/summary/facts.js';
import { type GeminiCreateParams, LUNA_MODEL } from '../src/summary/gemini.js';
import { createLunaRequest, type LunaBudget } from '../src/summary/luna.js';

const endpoint = 'https://api.openai.com/v1/responses';
const key = 'private-test-credential';

function reply() {
  return {
    model: 'gpt-6-luna',
    service_tier: 'default',
    status: 'completed',
    output: [
      { type: 'reasoning' },
      {
        type: 'message',
        content: [
          { type: 'output_text', text: '{"x":' },
          { type: 'output_text', text: '1}' },
        ],
      },
    ],
    usage: {
      input_tokens: 4000,
      output_tokens: 300,
      total_tokens: 4300,
      input_tokens_details: {
        cached_tokens: 0,
        cache_write_tokens: 0,
        cache_write_tokens_details: { ttl_12h_tokens: 0, ttl_30m_tokens: 0 },
      },
      output_tokens_details: { reasoning_tokens: 50 },
    },
  };
}

function setup() {
  const controller = new AbortController();
  const fetchFn = vi.fn<typeof fetch>();
  const budget = {
    reserve: vi.fn<LunaBudget['reserve']>().mockResolvedValue(true),
    settle: vi.fn<LunaBudget['settle']>().mockResolvedValue(undefined),
  };
  const params: GeminiCreateParams = {
    model: LUNA_MODEL,
    system_instruction: 'Make a summary.',
    input: 'Private captions.',
    store: false,
    generation_config: { thinking_level: 'low', max_output_tokens: 6000 },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: z.toJSONSchema(factResponseSchema),
    },
  };
  const request = createLunaRequest(key, budget, fetchFn);
  const count = (n: unknown = 4000) =>
    fetchFn.mockResolvedValueOnce(Response.json({ input_tokens: n }));
  const call = () =>
    request(params, { fetchOptions: { signal: controller.signal }, maxRetries: 0 });
  const body = (i: number) => JSON.parse(String(fetchFn.mock.calls[i]![1]!.body));
  return { params, fetchFn, budget, controller, count, call, body };
}

describe('Luna Standard', () => {
  it('counts the identical strict prompt and reserves before each draft and repair', async () => {
    const { call, fetchFn, count, params, budget, controller, body } = setup();
    count().mockResolvedValueOnce(Response.json(reply()));
    await expect(call()).resolves.toEqual({
      output_text: '{"x":1}',
      status: 'completed',
      usage: {
        total_input_tokens: 4000,
        total_output_tokens: 250,
        total_thought_tokens: 50,
        total_tokens: 4300,
      },
    });
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([endpoint + '/input_tokens', endpoint]);
    for (const [, init] of fetchFn.mock.calls) {
      expect(init?.signal).toBe(controller.signal);
      expect(init).toMatchObject({
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      });
    }
    const prompt = body(0);
    expect(prompt).toMatchObject({
      model: 'gpt-6-luna',
      instructions: params.system_instruction,
      input: params.input,
      reasoning: { effort: 'low' },
      text: { format: { type: 'json_schema', name: 'summary_response', strict: true } },
    });
    const schema = prompt.text.format.schema;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(Object.keys(schema.properties));
    const topic = schema.properties.topics;
    expect(topic).toMatchObject({
      minItems: 3,
      maxItems: 60,
      items: {
        additionalProperties: false,
        properties: {
          evidence: { minItems: 1, maxItems: 8, items: { type: 'integer' } },
          kind: { enum: ['event', 'attributed'] },
        },
      },
    });
    expect(topic.items.required).toEqual(Object.keys(topic.items.properties));
    expect(topic.items.properties.text).not.toHaveProperty('maxLength');
    expect(Object.keys(prompt).sort()).toEqual([
      'input',
      'instructions',
      'model',
      'reasoning',
      'text',
    ]);
    expect(body(1)).toEqual({
      ...prompt,
      max_output_tokens: 6000,
      store: false,
      service_tier: 'default',
      prompt_cache_options: { mode: 'explicit' },
    });
    expect(budget.reserve).toHaveBeenCalledWith(4512 * 125 + 6000 * 500);
    expect(budget.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      fetchFn.mock.invocationCallOrder[1]!,
    );
    expect(budget.settle).toHaveBeenCalledWith(4000 * 100 + 300 * 500);

    params.input = 'Check this disputed sentence.';
    params.response_format.schema = {
      type: 'object',
      properties: {
        evidence: { type: 'array', maxItems: 3, items: { type: 'integer' } },
      },
    };
    params.generation_config.max_output_tokens = 500;
    count(4050).mockResolvedValueOnce(Response.json(reply()));
    await call();
    expect(body(2).text.format.schema.properties.evidence.maxItems).toBe(3);
    expect(body(3).input).toBe(params.input);
    expect(body(3).max_output_tokens).toBe(500);
    expect(budget.reserve).toHaveBeenLastCalledWith(4562 * 125 + 500 * 500);
    expect(budget.settle).toHaveBeenCalledTimes(2);
  });

  it('charges cached reads, 30-minute writes and reasoning once each', async () => {
    const { call, count, budget } = setup();
    const data = reply();
    data.usage.input_tokens_details = {
      cached_tokens: 200,
      cache_write_tokens: 100,
      cache_write_tokens_details: { ttl_12h_tokens: 0, ttl_30m_tokens: 100 },
    };
    count().mockResolvedValueOnce(Response.json(data));
    await call();
    expect(budget.settle).toHaveBeenCalledWith(3700 * 100 + 200 * 10 + 100 * 125 + 300 * 500);
  });

  it('shrinks the output bound for a long tutorial without exceeding the per-call limit', async () => {
    const { call, count, body, budget } = setup();
    const data = reply();
    data.usage.input_tokens = 64796;
    data.usage.total_tokens = 65096;
    count(64796).mockResolvedValueOnce(Response.json(data));
    await call();
    expect(body(1).max_output_tokens).toBe(3473);
    expect(budget.reserve).toHaveBeenCalledWith(9_900_000);
    expect(budget.settle).toHaveBeenCalledWith(64796 * 100 + 300 * 500);
  });

  it.each([null, '4', 0, -1, 0.5, 72545, 250001, Number.MAX_SAFE_INTEGER])(
    'does not reserve or generate for unsafe counts (%s)',
    async (n) => {
      const { call, count, budget, fetchFn } = setup();
      count(n);
      await expect(call()).rejects.toThrow();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(budget.reserve).not.toHaveBeenCalled();
    },
  );
  it('rejects a different model, unsafe output limit or unsupported schema before any request', async () => {
    const { params, call, fetchFn } = setup();
    params.model = 'gpt-6-sol';
    await expect(call()).rejects.toThrow();
    params.model = LUNA_MODEL;
    params.generation_config.max_output_tokens = NaN;
    await expect(call()).rejects.toThrow();
    params.generation_config.max_output_tokens = 500;
    params.response_format.schema = { type: 'object', properties: { bad: { type: 'unknown' } } };
    await expect(call()).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('fails closed when the reservation is refused or the ledger fails', async () => {
    const { call, count, budget, fetchFn } = setup();
    count();
    count();
    budget.reserve.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error(key));
    for (let i = 0; i < 2; ++i)
      await expect(call()).rejects.toMatchObject({
        name: 'LunaBudgetError',
        message: 'Luna budget unavailable.',
      });
    expect(fetchFn.mock.calls.every(([url]) => url === endpoint + '/input_tokens')).toBe(true);
    expect(budget.settle).not.toHaveBeenCalled();
  });
  it.each([302, 403])('rejects a count response with HTTP %s before generation', async (status) => {
    const { call, fetchFn, budget } = setup();
    fetchFn.mockResolvedValueOnce(new Response(key, { status }));
    await expect(call()).rejects.toMatchObject({ status, message: 'Luna request rejected.' });
    expect(budget.reserve).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it('fails closed without leaking a settlement exception or repeating the request', async () => {
    const { call, count, fetchFn, budget } = setup();
    count().mockResolvedValueOnce(Response.json(reply()));
    budget.settle.mockRejectedValueOnce(new Error(key));
    await expect(call()).rejects.toMatchObject({
      name: 'LunaBudgetError',
      message: 'Luna settlement failed.',
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(budget.settle).toHaveBeenCalledExactlyOnceWith(550000);
  });
  it('holds the reservation for uncertain HTTP, transport or decoding failures without retrying', async () => {
    for (const failure of [new Response(key, { status: 503 }), new Response(key), new Error(key)]) {
      const { call, count, fetchFn, budget } = setup();
      count();
      if (failure instanceof Error) fetchFn.mockRejectedValueOnce(failure);
      else fetchFn.mockResolvedValueOnce(failure);
      await expect(call()).rejects.not.toThrow(key);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(budget.reserve).toHaveBeenCalledTimes(1);
      expect(budget.settle).not.toHaveBeenCalled();
    }
  });
  it.each<[string, (data: ReturnType<typeof reply>) => void]>([
    ['tier', (r) => (r.service_tier = 'fast')],
    ['model', (r) => (r.model = 'gpt-6-sol')],
    ['usage', (r) => Reflect.deleteProperty(r, 'usage')],
    ['truncated count', (r) => (r.usage.total_tokens = 4299)],
    [
      'overlong input',
      (r) => {
        r.usage.input_tokens = 4513;
        r.usage.total_tokens = 4813;
      },
    ],
    [
      'overlong output',
      (r) => {
        r.usage.output_tokens = 6001;
        r.usage.total_tokens = 10001;
      },
    ],
    ['thoughts', (r) => (r.usage.output_tokens_details.reasoning_tokens = 301)],
    ['negative', (r) => (r.usage.input_tokens_details.cached_tokens = -1)],
    ['too many cache hits', (r) => (r.usage.input_tokens_details.cached_tokens = 4001)],
    ['unaccounted writes', (r) => (r.usage.input_tokens_details.cache_write_tokens = 32)],
    [
      '12h writes',
      (r) => (r.usage.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens = 1),
    ],
  ])('holds the full reservation on unverified %s', async (_label, change) => {
    const { call, count, budget } = setup();
    const data = reply();
    change(data);
    count().mockResolvedValueOnce(Response.json(data));
    await expect(call()).rejects.toThrow();
    expect(budget.settle).not.toHaveBeenCalled();
  });
  it('charges known usage even when a refusal or a truncated answer is unusable', async () => {
    for (const change of [
      { status: 'incomplete' },
      { output: [{ type: 'message', content: [{ type: 'refusal', refusal: key }] }] },
    ]) {
      const { call, count, budget } = setup();
      count().mockResolvedValueOnce(Response.json({ ...reply(), ...change }));
      await expect(call()).rejects.toThrow('No complete Luna answer.');
      expect(budget.settle).toHaveBeenCalledWith(550000);
    }
  });
  it('does not send an aborted prompt or charge for a cancellation while reserving', async () => {
    const early = setup();
    early.controller.abort(key);
    await expect(early.call()).rejects.toMatchObject({ name: 'AbortError' });
    expect(early.fetchFn).not.toHaveBeenCalled();
    const { controller, call, count, budget, fetchFn } = setup();
    count();
    budget.reserve.mockImplementationOnce(async () => {
      controller.abort(key);
      return true;
    });
    await expect(call()).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(budget.settle).toHaveBeenCalledWith(0);
  });
  it('keeps the hold after cancellation during a paid call', async () => {
    const { controller, call, count, budget } = setup();
    count().mockImplementationOnce(async () => {
      controller.abort(key);
      throw new Error(key);
    });
    await expect(call()).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Luna request cancelled.',
    });
    expect(budget.settle).not.toHaveBeenCalled();
  });
});
