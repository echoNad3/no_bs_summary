import { z } from 'zod';
import { LUNA_MODEL, type GeminiCreateFn } from './gemini.js';
import { LUNA_JOB_LIMIT as LIMIT } from './luna-budget.js';

/** One outstanding reservation per job. Unconfirmed charges retain their full hold. */
export interface LunaBudget {
  reserve(maxNanoUsd: number): Promise<boolean>;
  settle(actualNanoUsd: number): Promise<void>;
}

// Standard, short-context pricing in billionths of a dollar per token.
const INPUT = 100;
const CACHE_READ = 10;
const CACHE_WRITE = 125;
const OUTPUT = 500;
const INPUT_MARGIN = 512;
const MAX_OUTPUT = 6000;
const MIN_LONG_OUTPUT = 1536;
const endpoint = 'https://api.openai.com/v1/responses';

const tokens = z.number().int().nonnegative();
const count = z.object({ input_tokens: tokens.positive().max(250_000) });
const receipt = z.object({
  model: z.literal(LUNA_MODEL),
  service_tier: z.literal('default'),
  status: z.enum(['completed', 'incomplete']),
  usage: z.object({
    input_tokens: tokens.positive(),
    output_tokens: tokens,
    total_tokens: tokens,
    input_tokens_details: z.object({
      cached_tokens: tokens,
      cache_write_tokens: tokens,
      cache_write_tokens_details: z
        .object({ ttl_12h_tokens: z.literal(0), ttl_30m_tokens: tokens })
        .optional(),
    }),
    output_tokens_details: z.object({ reasoning_tokens: tokens }),
  }),
});
const answer = z.object({
  output: z.array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('reasoning') }),
      z.object({
        type: z.literal('message'),
        content: z.array(z.object({ type: z.literal('output_text'), text: z.string() })),
      }),
    ]),
  ),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Full drafts and smaller repairs use the same schema conversion. The shared
// validator still checks semantics and all omitted text and number bounds.
function strictSchema(node: unknown, key?: string): Record<string, unknown> {
  if (!isRecord(node)) throw new Error('Unsupported Luna schema.');
  const { type, description, properties, items } = node;
  const out: Record<string, unknown> = { type };
  if (typeof description === 'string') out.description = description;
  if (type === 'object' && isRecord(properties)) {
    out.properties = Object.fromEntries(
      Object.entries(properties).map(([field, value]) => [field, strictSchema(value, field)]),
    );
    out.required = Object.keys(properties);
    out.additionalProperties = false;
  } else if (type === 'array') {
    out.items = strictSchema(items);
    if (typeof node.minItems === 'number') out.minItems = node.minItems;
    if (typeof node.maxItems === 'number') out.maxItems = node.maxItems;
    if (key === 'evidence')
      out.maxItems = typeof node.maxItems === 'number' ? Math.min(node.maxItems, 8) : 8;
  } else if (type === 'string' || type === 'integer' || type === 'number' || type === 'boolean') {
    if (Array.isArray(node.enum)) out.enum = node.enum;
  } else {
    throw new Error('Unsupported Luna schema.');
  }
  return out;
}

function checkCancelled(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Luna request cancelled.', 'AbortError');
}

function budgetError(message: string) {
  return Object.assign(new Error(message), { name: 'LunaBudgetError' });
}

export function createLunaRequest(
  apiKey: string,
  budget: LunaBudget,
  fetchFn: typeof fetch = fetch,
): GeminiCreateFn {
  const key = apiKey.trim();
  async function post(path: '' | '/input_tokens', body: unknown, signal: AbortSignal) {
    checkCancelled(signal);
    let response: Response;
    try {
      response = await fetchFn(endpoint + path, {
        method: 'POST',
        // workerd supports manual redirects. A 3xx fails the response.ok check.
        redirect: 'manual',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      checkCancelled(signal);
      throw new Error('Luna connection failed.');
    }
    if (!response.ok) {
      // Do not surface the provider response text, API key, or any of the input.
      await response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error('Luna request rejected.'), { status: response.status });
    }
    try {
      return await response.json();
    } catch {
      checkCancelled(signal);
      throw new Error('Invalid Luna response.');
    }
  }

  return async (p, { fetchOptions: { signal } }) => {
    const requested = p.generation_config.max_output_tokens;
    if (
      !key ||
      p.model !== LUNA_MODEL ||
      !Number.isSafeInteger(requested) ||
      requested < 16 ||
      p.response_format.schema.type !== 'object'
    )
      throw new Error('Invalid Luna configuration.');
    const core = {
      model: LUNA_MODEL,
      instructions: p.system_instruction,
      input: p.input,
      reasoning: { effort: 'low' },
      text: {
        format: {
          type: 'json_schema',
          name: 'summary_response',
          strict: true,
          schema: strictSchema(p.response_format.schema),
        },
      },
    };
    const measured = count.safeParse(await post('/input_tokens', core, signal));
    checkCancelled(signal);
    if (!measured.success) throw new Error('Invalid Luna input count.');
    const inputBound = measured.data.input_tokens + INPUT_MARGIN;
    // Reserve even for unexpected 30-minute cache writes. Shrink the output
    // allowance on long captions only when a useful answer still fits.
    const remaining = Math.floor((LIMIT - inputBound * CACHE_WRITE) / OUTPUT);
    const maxOutput = Math.min(requested, MAX_OUTPUT, remaining);
    if (maxOutput < Math.min(requested, MIN_LONG_OUTPUT))
      throw budgetError('Luna input exceeds the price limit.');
    const reservation = inputBound * CACHE_WRITE + maxOutput * OUTPUT;
    let reserved: boolean;
    try {
      reserved = await budget.reserve(reservation);
    } catch {
      throw budgetError('Luna budget unavailable.');
    }
    if (reserved !== true) throw budgetError('Luna budget unavailable.');
    if (signal.aborted) {
      try {
        await budget.settle(0);
      } catch {
        // A failed release keeps the hold. Preserve the cancellation.
      }
      checkCancelled(signal);
    }
    const data = await post(
      '',
      {
        ...core,
        store: false,
        service_tier: 'default',
        prompt_cache_options: { mode: 'explicit' },
        max_output_tokens: maxOutput,
      },
      signal,
    );
    const parsed = receipt.safeParse(data);
    if (!parsed.success) throw new Error('Unconfirmed Luna billing.');
    const { status, usage } = parsed.data;
    const { input_tokens: input, output_tokens: output, total_tokens: total } = usage;
    const {
      cached_tokens: cached,
      cache_write_tokens: written,
      cache_write_tokens_details: writes,
    } = usage.input_tokens_details;
    const thought = usage.output_tokens_details.reasoning_tokens;
    if (
      input > inputBound ||
      output > maxOutput ||
      input + output !== total ||
      thought > output ||
      cached + written > input ||
      (writes?.ttl_30m_tokens ?? 0) !== written
    )
      throw new Error('Inconsistent Luna usage.');
    const actual =
      (input - cached - written) * INPUT +
      cached * CACHE_READ +
      written * CACHE_WRITE +
      output * OUTPUT;
    try {
      await budget.settle(actual);
    } catch {
      throw budgetError('Luna settlement failed.');
    }
    checkCancelled(signal);
    const result = answer.safeParse(data);
    if (!result.success || status !== 'completed') throw new Error('No complete Luna answer.');
    const output_text = result.data.output
      .flatMap((item) => (item.type === 'message' ? item.content.map((part) => part.text) : []))
      .join('');
    if (!output_text.trim()) throw new Error('Empty Luna answer.');
    return {
      status,
      output_text,
      usage: {
        total_input_tokens: input,
        total_output_tokens: output - thought,
        total_thought_tokens: thought,
        total_tokens: total,
      },
    };
  };
}
