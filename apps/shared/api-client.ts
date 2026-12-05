import { countDisplayWords, parseCurrentSummaryPoints } from './summary-format.js';

export type Verdict = 'WATCH' | 'SKIM' | 'SKIP';
export const CURRENT_SUMMARY_OUTPUT_VERSION = 3 as const;

export interface SummarizeInput {
  url: string;
  title?: string;
  language: string;
}

export interface SummaryResult {
  outputVersion: typeof CURRENT_SUMMARY_OUTPUT_VERSION;
  verdict: Verdict;
  reason: string;
  summary: string;
  startSeconds?: number[];
  videoId: string;
  language: string;
  source: 'LIVE' | 'CACHED';
  timing: {
    transcriptMs?: number;
    summaryMs: number;
    totalMs?: number;
  };
  retries: { transcript: number; summary: number };
  delivery?: { summaryCacheHit: boolean; requestMs: number };
}

export type StoredSummaryResult = SummaryResult | LegacySummaryResult;

export type LegacySummaryResult = Omit<SummaryResult, 'outputVersion'> & {
  outputVersion?: 1 | 2 | undefined;
};

export interface GenerationUsageStatus {
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string;
}

export interface FreeGenerationStatus {
  user: GenerationUsageStatus;
  shared: GenerationUsageStatus;
}

export interface VideoMetadata {
  title: string;
}

interface BackendStatusBase {
  status: 'ok';
  freeGeneration: FreeGenerationStatus;
}

export type BackendStatus = BackendStatusBase &
  (
    | { access: 'owner'; dailyGeneration: GenerationUsageStatus }
    | { access: 'free'; dailyGeneration: null }
  );

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly code = 'REQUEST_FAILED',
    readonly status?: number,
    readonly retryAfterSeconds?: number,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export interface SummarizeOptions {
  signal?: AbortSignal;
  /** Shared app password for the hosted backend. Sent only when non-empty. */
  password?: string;
  /** Client-side ceiling; keeps a 10-second transport buffer above the backend deadline. */
  timeoutMs?: number;
  /** Requests fresh model output while retaining the normal cache identity. */
  regenerate?: boolean;
}

export const DEFAULT_SUMMARY_REQUEST_TIMEOUT_MS = 70_000;
export const DEFAULT_METADATA_REQUEST_TIMEOUT_MS = 8_000;

export async function fetchVideoMetadata(
  apiBase: string,
  videoId: string,
  options: Pick<SummarizeOptions, 'signal' | 'timeoutMs'> = {},
): Promise<VideoMetadata> {
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(
    () => controller.abort('timeout'),
    options.timeoutMs ?? DEFAULT_METADATA_REQUEST_TIMEOUT_MS,
  );
  const cancelFromCaller = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) cancelFromCaller();
  else options.signal?.addEventListener('abort', cancelFromCaller, { once: true });

  try {
    let response: Response;
    try {
      const normalizedBase = apiBase.replace(/\/+$/u, '');
      const query = new URLSearchParams({ id: videoId });
      response = await settleOnAbort(
        fetch(`${normalizedBase}/api/video-metadata?${query}`, {
          method: 'GET',
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch {
      if (options.signal?.aborted) {
        throw new ApiClientError('Title lookup cancelled.', 'REQUEST_CANCELLED');
      }
      if (controller.signal.aborted) {
        throw new ApiClientError('The title lookup took too long.', 'REQUEST_TIMEOUT');
      }
      throw new ApiClientError('The video title is unavailable.', 'BACKEND_UNREACHABLE');
    }

    let payload: unknown;
    try {
      payload = await settleOnAbort(readJson(response), controller.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        throw new ApiClientError('Title lookup cancelled.', 'REQUEST_CANCELLED');
      }
      if (controller.signal.aborted) {
        throw new ApiClientError('The title lookup took too long.', 'REQUEST_TIMEOUT');
      }
      throw error;
    }
    if (!response.ok) {
      const error = asObject(asObject(payload)?.error);
      throw new ApiClientError(
        typeof error?.message === 'string' ? error.message : 'The video title is unavailable.',
        typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED',
        response.status,
        retryAfterSeconds(response),
      );
    }
    if (!isVideoMetadata(payload)) {
      throw new ApiClientError('The backend returned an invalid video title.', 'INVALID_RESPONSE');
    }
    return payload;
  } finally {
    globalThis.clearTimeout(timeout);
    options.signal?.removeEventListener('abort', cancelFromCaller);
  }
}

export async function summarizeVideo(
  apiBase: string,
  input: SummarizeInput,
  options: SummarizeOptions = {},
): Promise<SummaryResult> {
  const payload = await requestVideoResult(
    apiBase,
    '/api/summarize',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Titles are presentation-only and do not enter the shared summary cache.
      body: JSON.stringify({
        url: input.url,
        language: input.language,
        ...(options.regenerate ? { regenerate: true } : {}),
      }),
    },
    options,
  );
  if (!isSummaryResult(payload)) {
    throw new ApiClientError('The backend returned an invalid response.', 'INVALID_RESPONSE');
  }
  return payload;
}

export type SummaryProgress = 'queued' | 'captions' | 'writing' | 'running' | 'reconnecting';

export async function requestSummaryJob(
  id: string,
  input: SummarizeInput | undefined,
  options: SummarizeOptions & { apiBase?: string; onProgress?: (stage: SummaryProgress) => void },
): Promise<SummaryResult | undefined> {
  const payload = asObject(
    await requestVideoResult(
      options.apiBase ?? '',
      '/api/summary-job',
      {
        method: input ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', 'x-summary-job': id },
        body:
          input &&
          JSON.stringify({
            url: input.url,
            language: input.language,
            regenerate: options.regenerate ?? false,
          }),
      },
      options,
    ),
  );
  if (payload?.status === 'queued' || payload?.status === 'running') {
    const stage = payload.stage;
    options.onProgress?.(stage === 'captions' || stage === 'writing' ? stage : payload.status);
    return undefined;
  }
  if (payload?.status === 'done' && isSummaryResult(payload.result)) return payload.result;
  throw new ApiClientError('The summary job returned an invalid response.', 'INVALID_RESPONSE');
}

export async function fetchRawTranscript(
  apiBase: string,
  videoId: string,
  options: Pick<SummarizeOptions, 'signal' | 'password'> = {},
): Promise<string> {
  const payload = asObject(
    await requestVideoResult(
      apiBase,
      `/api/transcript?${new URLSearchParams({ id: videoId })}`,
      {},
      { ...options, timeoutMs: 25_000 },
      'transcript',
    ),
  );
  if (typeof payload?.text !== 'string' || !payload.text.trim()) {
    throw new ApiClientError('The backend returned invalid caption text.', 'INVALID_RESPONSE');
  }
  return payload.text;
}

async function requestVideoResult(
  apiBase: string,
  path: string,
  init: RequestInit,
  options: SummarizeOptions,
  kind = 'summary',
): Promise<unknown> {
  const headers = { ...init.headers } as Record<string, string>;
  if (options.password) headers['x-app-password'] = options.password;
  const timeoutMessage = `The ${kind} took too long. Try again.`;

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUMMARY_REQUEST_TIMEOUT_MS;
  const timeout = globalThis.setTimeout(() => controller.abort('timeout'), timeoutMs);
  const cancelFromCaller = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) cancelFromCaller();
  else options.signal?.addEventListener('abort', cancelFromCaller, { once: true });

  try {
    let response: Response;
    try {
      const normalizedBase = apiBase.replace(/\/+$/u, '');
      response = await settleOnAbort(
        fetch(`${normalizedBase}${path}`, {
          ...init,
          headers,
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch {
      if (options.signal?.aborted) {
        throw new ApiClientError('Request cancelled.', 'REQUEST_CANCELLED');
      }
      if (controller.signal.aborted) {
        throw new ApiClientError(timeoutMessage, 'REQUEST_TIMEOUT');
      }
      throw new ApiClientError(
        `The ${kind} service is not reachable. Check your connection and try again.`,
        'BACKEND_UNREACHABLE',
      );
    }

    let payload: unknown;
    try {
      payload = await settleOnAbort(readJson(response), controller.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        throw new ApiClientError('Request cancelled.', 'REQUEST_CANCELLED');
      }
      if (controller.signal.aborted) {
        throw new ApiClientError(timeoutMessage, 'REQUEST_TIMEOUT');
      }
      throw error;
    }
    if (!response.ok) {
      const error = asObject(asObject(payload)?.error);
      throw new ApiClientError(
        typeof error?.message === 'string' ? error.message : `Request failed (${response.status}).`,
        typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED',
        response.status,
        retryAfterSeconds(response),
        response.headers.get('x-request-id') ?? undefined,
      );
    }
    return payload;
  } finally {
    globalThis.clearTimeout(timeout);
    options.signal?.removeEventListener('abort', cancelFromCaller);
  }
}

function settleOnAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(new DOMException('Aborted', 'AbortError')));
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

export async function checkBackend(
  apiBase: string,
  options: Pick<SummarizeOptions, 'password' | 'timeoutMs'> = {},
): Promise<BackendStatus> {
  const headers: Record<string, string> = {};
  if (options.password) headers['x-app-password'] = options.password;
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(
    () => controller.abort('timeout'),
    options.timeoutMs ?? DEFAULT_SUMMARY_REQUEST_TIMEOUT_MS,
  );

  try {
    let response: Response;
    try {
      const normalizedBase = apiBase.replace(/\/+$/u, '');
      response = await settleOnAbort(
        fetch(`${normalizedBase}/api/status`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch {
      if (controller.signal.aborted) {
        throw new ApiClientError('The connection test took too long.', 'REQUEST_TIMEOUT');
      }
      throw new ApiClientError(
        'The summary service is not reachable. Check your connection and try again.',
        'BACKEND_UNREACHABLE',
      );
    }

    let payload: unknown;
    try {
      payload = await settleOnAbort(readJson(response), controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ApiClientError('The connection test took too long.', 'REQUEST_TIMEOUT');
      }
      throw error;
    }
    if (!response.ok) {
      const error = asObject(asObject(payload)?.error);
      throw new ApiClientError(
        typeof error?.message === 'string' ? error.message : `Request failed (${response.status}).`,
        typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED',
        response.status,
        retryAfterSeconds(response),
      );
    }
    if (!isBackendStatus(payload)) {
      throw new ApiClientError('The backend returned an invalid status.', 'INVALID_RESPONSE');
    }
    return payload;
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new ApiClientError(
      'The backend returned invalid JSON.',
      'INVALID_RESPONSE',
      response.status,
      retryAfterSeconds(response),
      response.headers.get('x-request-id') ?? undefined,
    );
  }
}

export function isSummaryResult(value: unknown): value is SummaryResult {
  return isSummaryResultShape(value, false);
}

export function isStoredSummaryResult(value: unknown): value is StoredSummaryResult {
  return isSummaryResultShape(value, true);
}

function isSummaryResultShape(value: unknown, allowLegacy: boolean): value is StoredSummaryResult {
  const candidate = asObject(value);
  const timing = asObject(candidate?.timing);
  const retries = asObject(candidate?.retries);
  const delivery = asObject(candidate?.delivery);
  return (
    (candidate?.outputVersion === CURRENT_SUMMARY_OUTPUT_VERSION ||
      (allowLegacy &&
        (candidate?.outputVersion === 1 ||
          candidate?.outputVersion === 2 ||
          candidate?.outputVersion === undefined))) &&
    (candidate?.verdict === 'WATCH' ||
      candidate?.verdict === 'SKIM' ||
      candidate?.verdict === 'SKIP') &&
    isNonemptyString(candidate.reason) &&
    isNonemptyString(candidate.summary) &&
    typeof candidate.videoId === 'string' &&
    /^[A-Za-z0-9_-]{11}$/u.test(candidate.videoId) &&
    typeof candidate.language === 'string' &&
    /^(?:asr-)?[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(candidate.language) &&
    (candidate.source === 'LIVE' || candidate.source === 'CACHED') &&
    isNonnegativeInteger(timing?.summaryMs) &&
    isOptionalNonnegativeInteger(timing?.transcriptMs) &&
    isOptionalNonnegativeInteger(timing?.totalMs) &&
    isNonnegativeInteger(retries?.transcript) &&
    isNonnegativeInteger(retries?.summary) &&
    (candidate?.delivery === undefined ||
      (typeof delivery?.summaryCacheHit === 'boolean' &&
        isNonnegativeInteger(delivery.requestMs))) &&
    currentSummaryIsValid(candidate)
  );
}

function currentSummaryIsValid(candidate: Record<string, unknown> | undefined): boolean {
  if (candidate?.outputVersion !== CURRENT_SUMMARY_OUTPUT_VERSION) return true;
  if (
    typeof candidate.verdict !== 'string' ||
    typeof candidate.reason !== 'string' ||
    typeof candidate.summary !== 'string'
  ) {
    return false;
  }
  const points = parseCurrentSummaryPoints(candidate.summary);
  if (!points || countDisplayWords(candidate.reason) > 20) return false;
  return (
    countDisplayWords(
      [
        candidate.verdict,
        candidate.reason,
        ...points.flatMap(({ label, body }) => [label, body]),
      ].join(' '),
    ) <=
    70 * points.length
  );
}

function isVideoMetadata(value: unknown): value is VideoMetadata {
  const candidate = asObject(value);
  return isNonemptyString(candidate?.title) && candidate.title.length <= 200;
}

function isBackendStatus(value: unknown): value is BackendStatus {
  const candidate = asObject(value);
  const daily = asObject(candidate?.dailyGeneration);
  const free = asObject(candidate?.freeGeneration);
  const freeUser = asObject(free?.user);
  const freeShared = asObject(free?.shared);
  return (
    candidate?.status === 'ok' &&
    (candidate.access === 'owner' || candidate.access === 'free') &&
    (candidate.access === 'owner'
      ? isGenerationStatus(daily)
      : candidate.dailyGeneration === null) &&
    isGenerationStatus(freeUser) &&
    isGenerationStatus(freeShared)
  );
}

function isGenerationStatus(value: Record<string, unknown> | undefined): boolean {
  return (
    isNonnegativeInteger(value?.used) &&
    isPositiveInteger(value?.limit) &&
    isNonnegativeInteger(value?.remaining) &&
    value.remaining === Math.max(0, value.limit - value.used) &&
    typeof value.resetsAt === 'string' &&
    Number.isFinite(Date.parse(value.resetsAt))
  );
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isOptionalNonnegativeInteger(value: unknown): boolean {
  return value === undefined || isNonnegativeInteger(value);
}

function retryAfterSeconds(response: Response): number | undefined {
  const parsed = Number(response.headers.get('retry-after'));
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}
