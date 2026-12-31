import { createHash } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import {
  captionServiceCreditsExhausted,
  ownerAccessRequired,
  parseSummaryRequest,
  ProductError,
  SummaryService,
} from './product/service.js';
import type { SummaryRequestOptions } from './product/service.js';
import type { SummarizeRequest, SummarizeResponse } from './product/schema.js';
import { KvSummaryCache } from './product/kv-summary-cache.js';
import type { KvNamespaceLike } from './product/kv-summary-cache.js';
import {
  DEFAULT_DAILY_SUMMARY_LIMIT,
  DEFAULT_FREE_GLOBAL_MONTHLY_LIMIT,
  DEFAULT_FREE_USER_MONTHLY_LIMIT,
  DurableGenerationQuotaClient,
  freeQuotaUserKey,
  generationQuotaRequest,
  type GenerationQuotaClient,
  type GenerationQuotaNamespaceLike,
  type GenerationQuotaRequest,
  type FreeQuotaStatus,
  type UsageCounterStatus,
  type QuotaAccess,
} from './generation-quota.js';
import { cacheKey, MemoryTranscriptStore } from './transcript/store.js';
import { TranscriptError, videoIdSchema } from './transcript/provider.js';
import {
  createRequestContext,
  requestTimedOut,
  withinDeadline,
  type RequestContext,
} from './request-context.js';
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_PROMPT_VERSION,
  GeminiSummaryProvider,
  LUNA_MODEL,
} from './summary/gemini.js';
import { LunaFirstProvider } from './summary/luna-first.js';
import { creditOwnerSummary } from './summary/luna-budget.js';
import { HostedCaptions, supadataBalance, type CaptionProvider } from './transcript/hosted.js';
import { TranscriptApiProvider } from './transcript/transcriptapi.js';
import { DEFAULT_END_TO_END_TIMEOUT_MS } from './config.js';
import { fetchYouTubeVideoMetadata } from './video-metadata.js';

const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 20;
const METADATA_RATE_LIMIT_MAX_REQUESTS = 60;
const RATE_LIMIT_MAX_TRACKED_CLIENTS = 5_000;

export interface AssetsFetcherLike {
  fetch(request: Request): Promise<Response>;
}

type RuntimeEnv = WorkerBindings;

export interface WorkerEnv {
  ASSETS: AssetsFetcherLike;
  SUMMARIES: KvNamespaceLike;
  GENERATION_QUOTA?: GenerationQuotaNamespaceLike;
  SUMMARY_JOBS?: GenerationQuotaNamespaceLike;
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  TRANSCRIPTAPI_API_KEY?: string;
  FETCHTRANSCRIPT_API_KEY?: string;
  SUPADATA_API_KEY?: string;
  APP_PASSWORD?: string;
  GEMINI_MODEL?: string;
  END_TO_END_TIMEOUT_MS?: string;
  DAILY_SUMMARY_LIMIT?: string;
  FREE_USER_MONTHLY_LIMIT?: string;
  FREE_GLOBAL_MONTHLY_LIMIT?: string;
}

export interface WorkerDeps {
  service?: Pick<SummaryService, 'summarize'>;
  generationQuota?: GenerationQuotaClient;
  rateLimiter?: SlidingWindowRateLimiter;
  metadataRateLimiter?: SlidingWindowRateLimiter;
  metadataFetcher?: typeof fetch;
  now?: () => number;
  waitUntil?: (operation: Promise<unknown>) => void;
  requestId?: string;
}

export { GenerationQuota } from './generation-quota.js';

export class SlidingWindowRateLimiter {
  private readonly log = new Map<string, number[]>();

  constructor(private readonly maxRequests = RATE_LIMIT_MAX_REQUESTS) {}

  allow(client: string, now: number): boolean {
    const windowStart = now - RATE_LIMIT_WINDOW_MS;
    const recent = (this.log.get(client) ?? []).filter((at) => at > windowStart);
    if (recent.length >= this.maxRequests) {
      this.log.set(client, recent);
      return false;
    }
    recent.push(now);
    this.log.set(client, recent);
    if (this.log.size > RATE_LIMIT_MAX_TRACKED_CLIENTS) {
      const oldest = this.log.keys().next().value;
      if (oldest !== undefined) this.log.delete(oldest);
    }
    return true;
  }

  retryAfterSeconds(client: string, now: number): number {
    const oldest = (this.log.get(client) ?? []).filter((at) => at > now - RATE_LIMIT_WINDOW_MS)[0];
    if (oldest === undefined) return 0;
    return Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
  }
}

// Keep only bounded counters and completed caption data across invocations.
const defaultRateLimiter = new SlidingWindowRateLimiter();
const defaultMetadataRateLimiter = new SlidingWindowRateLimiter(METADATA_RATE_LIMIT_MAX_REQUESTS);
// Only completed, validated captions can outlive a request. A SummaryService
// owns in-progress promises and must never be reused by another invocation.
const transcriptCache = new MemoryTranscriptStore();

export default {
  async fetch(request: Request, env: RuntimeEnv, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, { waitUntil: (operation) => ctx.waitUntil(operation) });
  },
} satisfies ExportedHandler<RuntimeEnv>;

export async function handleRequest(
  request: Request,
  env: WorkerEnv,
  deps: WorkerDeps = {},
): Promise<Response> {
  const startedAt = Date.now();
  const now = deps.now ?? Date.now;
  const requestId = crypto.randomUUID();
  const requestDeps = { ...deps, requestId };
  try {
    const response = await routeRequest(request, env, requestDeps, now);
    if (new URL(request.url).pathname === '/api/summarize') {
      response.headers.set('X-Request-Id', requestId);
    }
    return response;
  } catch (error) {
    const corsHeaders = corsHeadersFor(request, new URL(request.url)) ?? {};
    if (error instanceof ProductError) {
      if (error.statusCode >= 500) {
        console.error(
          JSON.stringify({
            event: 'request_failed',
            method: request.method,
            path: new URL(request.url).pathname,
            status: error.statusCode,
            code: error.code,
            durationMs: Math.max(0, Date.now() - startedAt),
            requestId,
            model: env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL,
            promptVersion: GEMINI_PROMPT_VERSION,
            ...error.diagnostics,
          }),
        );
      }
      const retryHeaders: Record<string, string> =
        error.retryAfterSeconds === undefined
          ? {}
          : { 'Retry-After': String(error.retryAfterSeconds) };
      return json(
        error.statusCode,
        { error: { code: error.code, message: error.message } },
        { ...corsHeaders, ...retryHeaders, 'X-Request-Id': requestId },
      );
    }
    console.error(
      JSON.stringify({
        event: 'unhandled_error',
        method: request.method,
        path: new URL(request.url).pathname,
        error: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      }),
    );
    return json(
      500,
      { error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error.' } },
      { ...corsHeaders, 'X-Request-Id': requestId },
    );
  }
}

async function routeRequest(
  request: Request,
  env: WorkerEnv,
  deps: WorkerDeps,
  now: () => number,
): Promise<Response> {
  const url = new URL(request.url);
  const corsHeaders = corsHeadersFor(request, url);
  if (corsHeaders === undefined) {
    return json(403, { error: { code: 'ORIGIN_DENIED', message: 'Origin not allowed.' } });
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method === 'GET' && url.pathname === '/api/health') {
    return json(
      200,
      {
        status: 'ok',
        provider: env.FETCHTRANSCRIPT_API_KEY?.trim()
          ? 'fetchtranscript'
          : env.SUPADATA_API_KEY?.trim()
            ? 'supadata'
            : 'transcriptapi',
        promptVersion: GEMINI_PROMPT_VERSION,
      },
      corsHeaders,
    );
  }

  if (request.method === 'GET' && url.pathname === '/api/status') {
    const ownerAccess = await passwordMatches(
      request.headers.get('x-app-password'),
      env.APP_PASSWORD,
    );
    const generation = await readGenerationQuotaStatus(request, env, deps, now());
    return json(
      200,
      {
        status: 'ok',
        access: ownerAccess ? 'owner' : 'free',
        dailyGeneration: ownerAccess ? generation.daily : null,
        freeGeneration: generation.free,
        ...(ownerAccess ? await creditStatus(env, deps) : {}),
      },
      corsHeaders,
    );
  }

  if (request.method === 'GET' && url.pathname === '/api/video-metadata') {
    return videoMetadata(request, url, deps, now, corsHeaders);
  }

  if (request.method === 'GET' && url.pathname === '/api/transcript') {
    return rawTranscript(request, url, env, deps, now, corsHeaders);
  }

  if (request.method === 'POST' && url.pathname === '/api/summarize') {
    return summarize(request, env, deps, now, corsHeaders);
  }

  if (url.pathname === '/api/summary-job' && ['GET', 'POST'].includes(request.method)) {
    return summaryJob(request, env, deps, now, corsHeaders);
  }

  if (url.pathname.startsWith('/api/')) {
    return json(
      404,
      { error: { code: 'NOT_FOUND', message: 'API route not found.' } },
      corsHeaders,
    );
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' } });
  }

  return serveAsset(request, env);
}

async function rawTranscript(
  request: Request,
  url: URL,
  env: WorkerEnv,
  deps: WorkerDeps,
  now: () => number,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const id = videoIdSchema.safeParse(url.searchParams.get('id'));
  if (!id.success)
    throw new ProductError(400, 'INVALID_YOUTUBE_URL', 'Enter a valid YouTube link.');
  const headers = { ...corsHeaders, 'Cache-Control': 'no-store' };
  const client = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const limiter = deps.rateLimiter ?? defaultRateLimiter;
  const requestTime = now();
  if (!limiter.allow(client, requestTime)) {
    const delay = limiter.retryAfterSeconds(client, requestTime);
    throw new ProductError(
      429,
      'RATE_LIMITED',
      `Too many requests. Try again in ${delay} seconds.`,
      delay,
    );
  }

  const access = await requestAccess(request, env);
  const provider = captionProvider(env, access, deps);
  if (provider.name === 'unavailable') throw ownerAccessRequired();
  const defaultKey = cacheKey(provider.name, id.data);
  const cached = await transcriptCache.read(defaultKey);
  if (cached?.rawText)
    return json(200, { text: cached.rawText, language: cached.language }, headers);

  const { context, dispose } = createRequestContext(20_000);
  let reservationId: string | undefined;
  try {
    reservationId = access === 'free' ? deps.requestId : undefined;
    try {
      await withinDeadline(
        (async () => {
          const requestTime = now();
          const quota = await generationQuotaRequestFor(request, env, requestTime);
          if (reservationId) quota.pair = videoPair(quota.userKey, id.data, 'copy');
          await consumeGenerationQuota(quota, env, deps, requestTime, access, reservationId);
        })(),
        context,
        5_000,
      );
    } catch (error) {
      if (error instanceof ProductError) throw error;
      throw new ProductError(
        503,
        'QUOTA_UNAVAILABLE',
        'Usage limits are temporarily unavailable. Try again shortly.',
      );
    }

    const result = await withinDeadline(provider.fetchRawTranscript(id.data, context), context);
    try {
      await withinDeadline(transcriptCache.write(defaultKey, result), context, 250);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'raw_transcript_cache_write_failed',
          error: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
    }
    if (reservationId) await completeFree(env, deps, reservationId);
    return json(200, { text: result.rawText, language: result.language }, headers);
  } catch (error) {
    if (error instanceof ProductError) throw error;
    if (reservationId) await refundFreeAllowance(env, deps, reservationId);
    if (error instanceof TranscriptError && error.status === 402) {
      throw captionServiceCreditsExhausted();
    }
    if (requestTimedOut(error, context)) {
      throw new ProductError(
        504,
        'TRANSCRIPT_TIMEOUT',
        'Captions took too long to load. Try again.',
      );
    }
    if (error instanceof Error && /no captions/iu.test(error.message)) {
      throw new ProductError(404, 'NO_CAPTIONS', 'Couldn’t find readable captions for this video.');
    }
    throw new ProductError(
      502,
      'TRANSCRIPT_FAILED',
      "Could not get this video's captions. Try again.",
    );
  } finally {
    dispose();
  }
}

async function videoMetadata(
  request: Request,
  url: URL,
  deps: WorkerDeps,
  now: () => number,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const videoId = url.searchParams.get('id') ?? '';
  const client = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const rateLimiter = deps.metadataRateLimiter ?? defaultMetadataRateLimiter;
  const requestTime = now();
  if (!rateLimiter.allow(client, requestTime)) {
    const retryAfterSeconds = rateLimiter.retryAfterSeconds(client, requestTime);
    return json(
      429,
      {
        error: {
          code: 'RATE_LIMITED',
          message: `Too many title lookups. Try again in ${retryAfterSeconds} seconds.`,
        },
      },
      { ...corsHeaders, 'Retry-After': String(retryAfterSeconds) },
    );
  }

  const metadata = await fetchYouTubeVideoMetadata(videoId, deps.metadataFetcher);
  return json(200, metadata, {
    ...corsHeaders,
    'Cache-Control': 'public, max-age=86400',
    Vary: 'Origin',
  });
}

async function summarize(
  request: Request,
  env: WorkerEnv,
  deps: WorkerDeps,
  now: () => number,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const access = await requestAccess(request, env);

  enforceSummaryRateLimit(request, deps, now());
  const input = await readJsonBody(request);
  const result = await runSummary(
    input,
    env,
    deps,
    access,
    (requestTime) => generationQuotaRequestFor(request, env, requestTime),
    undefined,
    now,
  );
  return json(200, result, { ...corsHeaders, 'Cache-Control': 'no-store' });
}

function enforceSummaryRateLimit(request: Request, deps: WorkerDeps, now: number): void {
  const client = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const limiter = deps.rateLimiter ?? defaultRateLimiter;
  if (limiter.allow(client, now)) return;
  const retry = limiter.retryAfterSeconds(client, now);
  throw new ProductError(
    429,
    'RATE_LIMITED',
    `Too many requests. Try again in ${retry} seconds.`,
    retry,
  );
}

async function runSummary(
  input: unknown,
  env: WorkerEnv,
  deps: WorkerDeps,
  access: QuotaAccess,
  getQuota: (requestTime: number) => GenerationQuotaRequest | Promise<GenerationQuotaRequest>,
  onProgress?: SummaryRequestOptions['onProgress'],
  now: () => number = Date.now,
): Promise<SummarizeResponse & { delivery?: { summaryCacheHit: boolean; requestMs: number } }> {
  const service = deps.service ?? getService(env, access, deps);
  const reservationId = access === 'free' ? deps.requestId : undefined;
  let reserved = false;
  const requestOptions: SummaryRequestOptions = {
    waitUntil: deps.waitUntil,
    onProgress,
    beforeGenerate: async () => {
      const requestTime = now();
      const quota = await getQuota(requestTime);
      if (reservationId) {
        const parsed = parseSummaryRequest(input);
        if (!parsed.input.regenerate && parsed.input.language.toLowerCase() === 'en')
          quota.pair = videoPair(quota.userKey, parsed.videoId, 'summary');
      }
      await consumeGenerationQuota(quota, env, deps, requestTime, access, reservationId);
      reserved = true;
    },
    onDiagnostic: (details) => {
      diagnostic = details;
    },
  };
  let diagnostic: Parameters<NonNullable<SummaryRequestOptions['onDiagnostic']>>[0] | undefined;
  const startedAt = Date.now();
  let result: SummarizeResponse;
  try {
    result = await service.summarize(input, requestOptions);
    if (reserved && access === 'owner' && env.OPENAI_API_KEY?.trim() && env.GENERATION_QUOTA) {
      // Accounting outages can only reduce the next paid allowance. Never
      // turn a completed summary into a user-facing error.
      const credit = creditOwnerSummary(env.GENERATION_QUOTA).catch(() =>
        console.warn('Luna credit unavailable'),
      );
      if (deps.waitUntil) deps.waitUntil(credit);
      else await credit;
    }
    if (reserved && reservationId) await completeFree(env, deps, reservationId);
  } catch (error) {
    if (reserved && reservationId && isRefundableSummaryFailure(error)) {
      await refundFreeAllowance(env, deps, reservationId);
    }
    throw error;
  }
  const requestMs = Math.max(0, Date.now() - startedAt);
  if (diagnostic) {
    console.info(
      JSON.stringify({
        event: 'summary_completed',
        requestId: deps.requestId,
        model: diagnostic.attemptedModel ?? summaryRoute(env, access),
        promptVersion: GEMINI_PROMPT_VERSION,
        requestMs,
        firstAttemptSuccess: diagnostic.summaryCacheHit
          ? undefined
          : diagnostic.modelAttempts === 1,
        source: result.source,
        ...diagnostic,
      }),
    );
  }
  return diagnostic
    ? { ...result, delivery: { summaryCacheHit: diagnostic.summaryCacheHit, requestMs } }
    : result;
}

function videoPair(userKey: string, id: string, action: 'copy' | 'summary') {
  return {
    key: createHash('sha256')
      .update(userKey + ':' + id)
      .digest('hex'),
    action,
  };
}
async function completeFree(env: WorkerEnv, deps: WorkerDeps, id: string) {
  const run = createRequestContext(500);
  try {
    const task = generationQuotaClient(env, deps).completeFree?.(id);
    if (task) await withinDeadline(task, run.context);
  } catch {
    console.warn('Guest video pairing unavailable');
  } finally {
    run.dispose();
  }
}

async function refundFreeAllowance(env: WorkerEnv, deps: WorkerDeps, reservationId: string) {
  try {
    await generationQuotaClient(env, deps).refundFree?.(reservationId);
  } catch {
    console.error(
      JSON.stringify({ event: 'summary_allowance_refund_failed', requestId: reservationId }),
    );
  }
}

function isRefundableSummaryFailure(error: unknown): boolean {
  if (!(error instanceof ProductError)) return false;
  return [
    'TRANSCRIPT_FAILED',
    'NO_CAPTIONS',
    'CAPTION_SERVICE_CREDITS_EXHAUSTED',
    'TRANSCRIPT_TIMEOUT',
    'TRANSCRIPT_CACHE_FAILED',
    'MODEL_BUSY',
    'MODEL_RATE_LIMITED',
    'SUMMARY_TIMEOUT',
    'SUMMARY_FAILED',
    'DEADLINE_EXCEEDED',
  ].includes(error.code);
}

interface SummaryJobStart {
  // Jobs already queued during an upgrade may not have their own ID here.
  jobId?: string;
  input: SummarizeRequest;
  userKey: string;
  access: QuotaAccess;
  requestId: string;
}

type SummaryJobState = { requestId: string; expiresAt: number } & (
  | { status: 'queued'; start: SummaryJobStart }
  | { status: 'linked'; leader: string }
  | { status: 'running'; startedAt: number; stage?: 'captions' | 'writing' }
  | { status: 'done'; result: Awaited<ReturnType<typeof runSummary>> }
  | {
      status: 'failed';
      error: { code: string; message: string };
      httpStatus: number;
      retryAfter?: number;
    }
);

const JOB_RECORD = 'job';
const ACTIVE_RECORD = 'active';
type ActiveJob = { id: string; until: number };

// Use the existing namespace, with a separate non-public name per scope.
// The client keeps its own random job capability, even when it joins a job.
async function jobCoordinator(env: WorkerEnv, start: SummaryJobStart) {
  if (!start.jobId || !env.SUMMARY_JOBS) return;
  const { videoId } = parseSummaryRequest(start.input);
  const scope = JSON.stringify([
    start.access,
    videoId,
    start.input.language.toLowerCase(),
    start.input.regenerate,
    summaryRoute(env, start.access),
    GEMINI_PROMPT_VERSION,
  ]);
  const key = createHash('sha256')
    .update(start.userKey + scope)
    .digest('hex');
  const request = (method: string) =>
    env
      .SUMMARY_JOBS!.getByName('active-' + key)
      .fetch(new Request('https://summary-job.internal/active', { method, body: start.jobId }));
  const r = await request('PUT');
  if (!r.ok)
    throw new ProductError(503, 'JOBS_UNAVAILABLE', 'Could not start the summary. Try again.');
  return {
    leader: await r.text(),
    release: async () => {
      const res = await request('DELETE');
      await res.text();
    },
  };
}
const MAX_JOB_LISTENERS = 8;
const JOB_WAIT_MS = 3000;
const JOB_RETENTION_MS = 24 * 60 * 60 * 1000;
const JOB_WATCHDOG_MS = 120_000;

async function summaryJob(
  request: Request,
  env: WorkerEnv,
  deps: WorkerDeps,
  now: () => number,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const id = request.headers.get('x-summary-job') ?? '';
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id)) {
    throw new ProductError(400, 'INVALID_JOB', 'Invalid summary job ID.');
  }
  if (!env.SUMMARY_JOBS) {
    throw new ProductError(503, 'JOBS_UNAVAILABLE', 'Summary jobs are temporarily unavailable.');
  }
  let body: string | undefined;
  if (request.method === 'POST') {
    enforceSummaryRateLimit(request, deps, now());
    const { input } = parseSummaryRequest(await readJsonBody(request));
    const [{ userKey }, access] = await Promise.all([
      generationQuotaRequestFor(request, env, now()),
      requestAccess(request, env),
    ]);
    body = JSON.stringify({
      input,
      jobId: id,
      userKey,
      access,
      requestId: deps.requestId,
    });
  }
  // The random job ID is a capability. It stays out of URLs and server logs.
  const after = new URL(request.url).searchParams.get('after');
  const response = await env.SUMMARY_JOBS.getByName(id).fetch(
    new Request('https://summary-job.internal', {
      method: request.method,
      body,
      headers:
        after && ['queued', 'running', 'captions', 'writing'].includes(after)
          ? { 'x-after-stage': after }
          : {},
    }),
  );
  const result = new Response(response.body, response);
  result.headers.set('Cache-Control', 'no-store');
  for (const [header, value] of Object.entries(corsHeaders)) result.headers.set(header, value);
  return result;
}

export class SummaryJob extends DurableObject<RuntimeEnv> {
  // A listener is only a wake-up signal. The durable record remains authoritative
  // if the mobile client disconnects, the instance restarts, or the timer wins.
  private readonly listeners = new Set<() => void>();

  private waitForChange(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.listeners.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, JOB_WAIT_MS);
      this.listeners.add(finish);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
    });
  }
  private notifyChange() {
    for (const finish of this.listeners) finish();
  }

  private async coordinate(request: Request) {
    const id = await request.text();
    const leader = await this.ctx.storage.transaction(async (tx) => {
      const active = await tx.get<ActiveJob>(ACTIVE_RECORD);
      if (request.method === 'DELETE') {
        if (active?.id === id) await tx.delete(ACTIVE_RECORD);
        return '';
      }
      if (active && active.until > Date.now()) return active.id;
      const until = Date.now() + JOB_WATCHDOG_MS;
      await tx.put(ACTIVE_RECORD, { id, until });
      await tx.setAlarm(until);
      return id;
    });
    return new Response(leader);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method === 'PUT' || request.method === 'DELETE') return this.coordinate(request);
    const storage = this.ctx.storage;
    let state: SummaryJobState | undefined;
    if (request.method === 'POST') {
      const start = await request.json<SummaryJobStart>();
      state = await storage.transaction(async (transaction) => {
        const existing = await transaction.get<SummaryJobState>(JOB_RECORD);
        if (existing) return existing;
        const created: SummaryJobState = {
          status: 'queued',
          start,
          requestId: start.requestId,
          expiresAt: Date.now() + JOB_RETENTION_MS,
        };
        await transaction.put(JOB_RECORD, created);
        await transaction.setAlarm(Date.now());
        return created;
      });
    } else {
      state = await storage.get<SummaryJobState>(JOB_RECORD);
      const after = request.headers.get('x-after-stage');
      if (
        state &&
        state.expiresAt > Date.now() &&
        this.listeners.size < MAX_JOB_LISTENERS &&
        (state.status === 'queued' || state.status === 'running') &&
        after === (state.status === 'running' ? (state.stage ?? 'running') : state.status)
      ) {
        await this.waitForChange(request.signal);
        state = await storage.get<SummaryJobState>(JOB_RECORD);
      }
    }
    if (!state || state.expiresAt <= Date.now()) {
      return json(404, {
        error: {
          code: 'JOB_NOT_FOUND',
          message: 'This summary job expired or could not be found.',
        },
      });
    }
    if (state.status === 'linked') {
      const after = request.headers.get('x-after-stage');
      return this.env.SUMMARY_JOBS.getByName(state.leader).fetch(
        new Request('https://summary-job.internal', {
          headers: after ? { 'x-after-stage': after } : {},
        }),
      );
    }
    const headers: Record<string, string> = { 'X-Request-Id': state.requestId };
    if (state.status === 'failed') {
      if (state.retryAfter) headers['Retry-After'] = String(state.retryAfter);
      return json(state.httpStatus, { status: state.status, error: state.error }, headers);
    }
    if (state.status === 'done')
      return json(200, { status: state.status, result: state.result }, headers);
    return json(
      202,
      {
        status: state.status,
        stage: state.status === 'running' ? state.stage : undefined,
        waitForChange: this.listeners.size < MAX_JOB_LISTENERS,
      },
      headers,
    );
  }

  override async alarm(): Promise<void> {
    const storage = this.ctx.storage;
    const state = await storage.get<SummaryJobState>(JOB_RECORD);
    if (!state) {
      await storage.transaction(async (tx) => {
        const active = await tx.get<ActiveJob>(ACTIVE_RECORD);
        if (active && active.until <= Date.now()) await tx.delete(ACTIVE_RECORD);
      });
      return;
    }
    const now = Date.now();
    if (state.expiresAt <= now) {
      await storage.delete(JOB_RECORD);
      return;
    }
    if (state.status === 'done' || state.status === 'failed' || state.status === 'linked') {
      await storage.setAlarm(state.expiresAt);
      return;
    }
    const base = { requestId: state.requestId, expiresAt: state.expiresAt };
    if (state.status === 'running') {
      const watchdogAt = state.startedAt + JOB_WATCHDOG_MS;
      if (watchdogAt > now) {
        await storage.setAlarm(watchdogAt);
        return;
      }
      await this.finish({
        ...base,
        status: 'failed',
        httpStatus: 504,
        error: {
          code: 'JOB_INTERRUPTED',
          message: 'Summary processing was interrupted. Try again.',
        },
      });
      return;
    }
    const { start } = state;
    const running = { ...base, status: 'running', startedAt: now } as const;
    // Persist the claim before I/O. A replayed alarm must not consume quota or fetch captions again.
    await storage.transaction(async (transaction) => {
      await transaction.put(JOB_RECORD, running);
      await transaction.setAlarm(now + JOB_WATCHDOG_MS);
    });
    this.notifyChange();
    const deps: WorkerDeps = {
      requestId: state.requestId,
      waitUntil: (operation) => this.ctx.waitUntil(operation),
    };
    let terminal: SummaryJobState;
    let coordinator: Awaited<ReturnType<typeof jobCoordinator>>;
    try {
      coordinator = await jobCoordinator(this.env, start);
      if (coordinator && coordinator.leader !== start.jobId) {
        await this.finish({ ...base, status: 'linked', leader: coordinator.leader });
        return;
      }
      const result = await runSummary(
        start.input,
        this.env,
        deps,
        start.access,
        (requestTime) => quotaForUser(this.env, requestTime, start.userKey),
        async (stage) => {
          await storage.put(JOB_RECORD, { ...running, stage });
          this.notifyChange();
        },
      );
      terminal = { ...base, status: 'done', result };
    } catch (error) {
      const failure =
        error instanceof ProductError
          ? error
          : new ProductError(500, 'INTERNAL_ERROR', 'Unexpected server error.');
      console.error(
        JSON.stringify({
          event: 'summary_job_failed',
          requestId: base.requestId,
          code: failure.code,
          ...failure.diagnostics,
        }),
      );
      terminal = {
        ...base,
        status: 'failed',
        httpStatus: failure.statusCode,
        retryAfter: failure.retryAfterSeconds,
        error: { code: failure.code, message: failure.message },
      };
    }
    // Release before advertising completion so an immediate Retry cannot
    // attach itself to a failed predecessor. Abandoned claims expire too.
    if (coordinator && coordinator.leader === start.jobId)
      await coordinator.release().catch(() => console.warn('Job coordination cleanup deferred'));
    await this.finish(terminal);
  }

  private async finish(state: SummaryJobState): Promise<void> {
    await this.ctx.storage.transaction(async (transaction) => {
      await transaction.put(JOB_RECORD, state);
      await transaction.setAlarm(state.expiresAt);
    });
    this.notifyChange();
  }
}

async function readGenerationQuotaStatus(
  request: Request,
  env: WorkerEnv,
  deps: WorkerDeps,
  now: number,
): Promise<{ daily: UsageCounterStatus; free: FreeQuotaStatus }> {
  const input = await generationQuotaRequestFor(request, env, now);
  try {
    return await generationQuotaClient(env, deps).read(input);
  } catch {
    throw new ProductError(
      503,
      'QUOTA_UNAVAILABLE',
      'Generation limits are temporarily unavailable. Try again shortly.',
    );
  }
}

async function consumeGenerationQuota(
  input: GenerationQuotaRequest,
  env: WorkerEnv,
  deps: WorkerDeps,
  now: number,
  access: QuotaAccess,
  reservationId?: string,
): Promise<void> {
  let decision;
  try {
    decision = await generationQuotaClient(env, deps).consume(input, access, reservationId);
  } catch {
    throw new ProductError(
      503,
      'QUOTA_UNAVAILABLE',
      'Generation limits are temporarily unavailable. Try again shortly.',
    );
  }
  if (decision.allowed) return;

  if (decision.blockedBy === 'daily') {
    const retryAfterSeconds = secondsUntil(decision.status.daily.resetsAt, now);
    throw new ProductError(
      429,
      'DAILY_LIMIT_REACHED',
      'Daily new-summary limit reached. Already cached videos still work.',
      retryAfterSeconds,
    );
  }
  const free = decision.status.free;
  const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(free.shared.resetsAt) - now) / 1000));
  if (decision.blockedBy === 'global') {
    throw new ProductError(
      429,
      'FREE_GLOBAL_LIMIT_REACHED',
      `The shared guest allowance is used up this month. Saved summaries still work.`,
      retryAfterSeconds,
    );
  }
  throw new ProductError(
    429,
    'FREE_USER_LIMIT_REACHED',
    `This network reached its limit of ${free.user.limit} guest videos this month. Saved summaries still work.`,
    retryAfterSeconds,
  );
}

async function generationQuotaRequestFor(
  request: Request,
  env: WorkerEnv,
  now: number,
): Promise<GenerationQuotaRequest> {
  const password = env.APP_PASSWORD?.trim();
  if (!password) {
    throw new ProductError(
      500,
      'SERVER_MISCONFIGURED',
      'The app password is not configured on the server.',
    );
  }
  const userKey = await freeQuotaUserKey(request.headers.get('cf-connecting-ip'), password);
  return quotaForUser(env, now, userKey);
}

function quotaForUser(env: WorkerEnv, now: number, userKey: string): GenerationQuotaRequest {
  return generationQuotaRequest(
    now,
    userKey,
    configuredLimit(env.DAILY_SUMMARY_LIMIT) ?? DEFAULT_DAILY_SUMMARY_LIMIT,
    configuredLimit(env.FREE_USER_MONTHLY_LIMIT) ?? DEFAULT_FREE_USER_MONTHLY_LIMIT,
    configuredLimit(env.FREE_GLOBAL_MONTHLY_LIMIT) ?? DEFAULT_FREE_GLOBAL_MONTHLY_LIMIT,
  );
}

function generationQuotaClient(env: WorkerEnv, deps: WorkerDeps): GenerationQuotaClient {
  if (deps.generationQuota) return deps.generationQuota;
  if (!env.GENERATION_QUOTA) {
    throw new ProductError(
      500,
      'SERVER_MISCONFIGURED',
      'The generation quota service is not configured on the server.',
    );
  }
  return new DurableGenerationQuotaClient(env.GENERATION_QUOTA);
}

/**
 * CORS allowlist. Returns undefined when the origin is denied. Allowed:
 * no Origin header, the Worker's own origin (the deployed PWA), Chrome
 * extensions, and localhost during development.
 */
function corsHeadersFor(request: Request, url: URL): Record<string, string> | undefined {
  const origin = request.headers.get('origin');
  if (!origin) return {};
  const allowed =
    origin === url.origin ||
    /^chrome-extension:\/\/[a-p]{32}$/u.test(origin) ||
    /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/u.test(origin);
  if (!allowed) return undefined;
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type, X-App-Password, X-Summary-Job',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Expose-Headers': 'X-Request-Id, Retry-After',
  };
}

async function requestAccess(request: Request, env: WorkerEnv): Promise<QuotaAccess> {
  const supplied = request.headers.get('x-app-password');
  if (await passwordMatches(supplied, env.APP_PASSWORD)) return 'owner';
  if (supplied?.trim())
    throw new ProductError(
      401,
      'INVALID_PASSWORD',
      'Incorrect owner password. Fix it in Settings or leave it blank for guest access.',
    );
  return 'free';
}

export async function passwordMatches(
  supplied: string | null,
  expected: string | undefined,
): Promise<boolean> {
  if (!expected || expected.trim() === '') {
    throw new ProductError(
      500,
      'SERVER_MISCONFIGURED',
      'The app password is not configured on the server.',
    );
  }
  if (supplied === null) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(supplied)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

async function readJsonBody(request: Request): Promise<unknown> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new ProductError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json.');
  }
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  let size = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new ProductError(413, 'REQUEST_TOO_LARGE', 'Request body is too large.');
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ProductError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }
}

async function serveAsset(request: Request, env: WorkerEnv): Promise<Response> {
  const requestUrl = new URL(request.url);
  const assetUrl = new URL(requestUrl.pathname + requestUrl.search, 'https://assets.local');
  const assetRequest = new Request(assetUrl, { method: request.method });
  const assetResponse = await env.ASSETS.fetch(assetRequest);
  const response = new Response(assetResponse.body, assetResponse);
  const pathname = requestUrl.pathname;
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  response.headers.set('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
  response.headers.set('Strict-Transport-Security', 'max-age=31536000');
  if ((response.headers.get('content-type') ?? '').includes('text/html')) {
    response.headers.set('Cache-Control', 'no-cache');
    response.headers.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: https://i.ytimg.com; connect-src 'self' https://api.github.com; " +
        "manifest-src 'self'; " +
        "worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  } else if (pathname === '/sw.js' || pathname.endsWith('.webmanifest')) {
    response.headers.set('Cache-Control', 'no-cache');
  } else if (/^\/assets\/.+-[A-Za-z0-9_-]+\.(?:css|js)$/u.test(pathname)) {
    response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (pathname.startsWith('/icons/')) {
    response.headers.set('Cache-Control', 'public, max-age=604800');
  }
  return response;
}

type CaptionSource = 'supadata' | 'fetchtranscript';
type Balance = { remaining: number; checkedAt: number; limit?: number };
// The owner's free plan reports only a remaining balance, on transcript responses.
const FETCHTRANSCRIPT_MONTHLY_CREDITS = 100;
const balanceKey = (source: CaptionSource) => 'caption-balance:v2:' + source;

async function lastBalance(
  env: WorkerEnv,
  source: CaptionSource,
  ctx: RequestContext,
): Promise<Balance | undefined> {
  try {
    const raw = await withinDeadline(env.SUMMARIES.get(balanceKey(source)), ctx, 400);
    if (!raw) return;
    const record = JSON.parse(raw) as Balance;
    if (
      Number.isSafeInteger(record.remaining) &&
      record.remaining >= 0 &&
      Number.isSafeInteger(record.checkedAt)
    )
      return record;
  } catch {
    /* A balance read must never prevent a caption lookup. */
  }
}
function recordBalance(
  env: WorkerEnv,
  deps: WorkerDeps,
  source: CaptionSource,
  remaining: number,
  limit?: number,
) {
  const checkedAt = (deps.now ?? Date.now)();
  const write = env.SUMMARIES.put(
    balanceKey(source),
    JSON.stringify({ remaining, checkedAt, limit }),
    {
      expirationTtl: 35 * 86400,
    },
  ).catch(() => undefined);
  deps.waitUntil?.(write);
}
async function creditStatus(env: WorkerEnv, deps: WorkerDeps) {
  const key = env.SUPADATA_API_KEY?.trim();
  if (!key && !env.FETCHTRANSCRIPT_API_KEY?.trim()) return {};
  const run = createRequestContext(3500);
  try {
    const [live, ft, last, uncertainAt] = await Promise.all([
      key ? supadataBalance(key).catch(() => undefined) : undefined,
      env.FETCHTRANSCRIPT_API_KEY?.trim()
        ? lastBalance(env, 'fetchtranscript', run.context)
        : undefined,
      key ? lastBalance(env, 'supadata', run.context) : undefined,
      env.FETCHTRANSCRIPT_API_KEY?.trim()
        ? withinDeadline(env.SUMMARIES.get('caption-unconfirmed'), run.context, 400).catch(
            () => undefined,
          )
        : undefined,
    ]);
    const now = (deps.now ?? Date.now)();
    const today = new Date(now);
    const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1);
    const currentMonth = (record?: Balance): record is Balance =>
      !!record && record.checkedAt >= start && record.checkedAt <= now;
    if (
      live &&
      (live.remaining !== last?.remaining || live.limit !== last?.limit || !currentMonth(last))
    )
      recordBalance(env, deps, 'supadata', live.remaining, live.limit);
    // Sum only complete balances for this month. A missing provider is not
    // the same as an empty account or an unused allowance.
    const accounts = [
      ...(env.FETCHTRANSCRIPT_API_KEY?.trim()
        ? [
            currentMonth(ft)
              ? { remaining: ft.remaining, limit: FETCHTRANSCRIPT_MONTHLY_CREDITS }
              : undefined,
          ]
        : []),
      ...(key ? [live ?? (currentMonth(last) ? last : undefined)] : []),
    ];
    let used = 0,
      limit = 0;
    for (const account of accounts) {
      if (
        !account?.limit ||
        !Number.isSafeInteger(account.limit) ||
        account.remaining > account.limit
      ) {
        limit = 0;
        break;
      }
      used += account.limit - account.remaining;
      limit += account.limit;
    }
    return {
      monthlyCredits: limit
        ? {
            used,
            limit,
            ...((key && !live) || Number(uncertainAt) > (ft?.checkedAt ?? 0)
              ? { estimated: true }
              : {}),
          }
        : undefined,
      captionCredits: {
        supadata: live?.remaining ?? last?.remaining,
        fetchtranscript: ft?.remaining,
      },
      captionCheckedAt: {
        supadata: live === undefined ? last?.checkedAt : (deps.now ?? Date.now)(),
        fetchtranscript: ft?.checkedAt,
      },
    };
  } finally {
    run.dispose();
  }
}
function captionProvider(env: WorkerEnv, access: QuotaAccess, deps: WorkerDeps): CaptionProvider {
  const owner = env.FETCHTRANSCRIPT_API_KEY?.trim();
  const secondary = env.SUPADATA_API_KEY?.trim();
  function hosted(source: CaptionSource, key: string, backup?: CaptionProvider) {
    return new HostedCaptions(
      source,
      key,
      (remaining) => recordBalance(env, deps, source, remaining),
      backup,
      async (ctx) => {
        const record = await lastBalance(env, source, ctx);
        if (!record || record.remaining !== 0) return false;
        const now = (deps.now ?? Date.now)();
        // A zero balance is advisory. Recheck after a UTC month boundary or a day
        // in case the provider resets on the account anniversary or receives a top-up.
        return (
          now - record.checkedAt < 86400000 &&
          new Date(now).getUTCMonth() === new Date(record.checkedAt).getUTCMonth()
        );
      },
      () => {
        const task = env.SUMMARIES.put('caption-unconfirmed', String((deps.now ?? Date.now)()), {
          expirationTtl: 35 * 86400,
        }).catch(() => undefined);
        deps.waitUntil?.(task);
      },
    );
  }
  const supa = secondary ? hosted('supadata', secondary) : undefined;
  if (access === 'owner' && owner) return hosted('fetchtranscript', owner, supa);
  if (supa && (access === 'owner' || owner)) return supa;
  if (owner || supa) {
    // Leave saved summaries available. Guests may never draw on a lone owner's key.
    const unavailable = async (): Promise<never> => {
      throw new TranscriptError('Guest lookup unavailable.', 403);
    };
    return { name: 'unavailable', fetchTranscript: unavailable, fetchRawTranscript: unavailable };
  }
  const legacy = env.TRANSCRIPTAPI_API_KEY?.trim();
  if (!legacy)
    throw new ProductError(500, 'SERVER_MISCONFIGURED', 'Transcript service is unavailable.');
  return new TranscriptApiProvider(legacy);
}

function summaryRoute(env: WorkerEnv, access: QuotaAccess) {
  const model = env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  return access === 'owner' && env.OPENAI_API_KEY?.trim() && env.GENERATION_QUOTA
    ? LUNA_MODEL + '+' + model
    : model;
}

export function getService(
  env: WorkerEnv,
  access: QuotaAccess = 'free',
  deps: WorkerDeps = {},
): SummaryService {
  const geminiKey = env.GEMINI_API_KEY?.trim();
  if (!geminiKey) {
    throw new ProductError(
      500,
      'SERVER_MISCONFIGURED',
      'The API keys are not configured on the server.',
    );
  }
  const model = env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const gemini = new GeminiSummaryProvider(geminiKey, model);
  const lunaKey = access === 'owner' ? env.OPENAI_API_KEY?.trim() : undefined;
  const timeoutMs = configuredLimit(env.END_TO_END_TIMEOUT_MS) ?? DEFAULT_END_TO_END_TIMEOUT_MS;
  return new SummaryService({
    transcriptProvider: captionProvider(env, access, deps),
    summaryProvider:
      lunaKey && env.GENERATION_QUOTA
        ? new LunaFirstProvider(lunaKey, env.GENERATION_QUOTA, gemini, deps.requestId)
        : gemini,
    cache: transcriptCache,
    summaryCache: new KvSummaryCache(env.SUMMARIES),
    summaryModel: summaryRoute(env, access),
    summaryPromptVersion: GEMINI_PROMPT_VERSION,
    timeoutMs,
  });
}

function configuredLimit(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 100_000 ? parsed : undefined;
}

function secondsUntil(timestamp: string, now: number): number {
  return Math.max(1, Math.ceil((Date.parse(timestamp) - now) / 1000));
}

function json(
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
      'Strict-Transport-Security': 'max-age=31536000',
      ...extraHeaders,
    },
  });
}
