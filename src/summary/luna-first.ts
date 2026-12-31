import { recordRetry, withinDeadline, type RequestContext } from '../request-context.js';
import type { GenerationQuotaNamespaceLike } from '../generation-quota.js';
import { GeminiSummaryProvider, LUNA_MODEL } from './gemini.js';
import { createLunaRequest } from './luna.js';
import { JobBudget } from './luna-budget.js';
import { SummaryValidationError, type SummaryProvider, type SummarySource } from './provider.js';

const BACKUP_RESERVE_MS = 23_000;
const MAX_LUNA_MS = 26_000;

/** Reuse the same captions and job. Only the provider and its attempt clock change. */
export class LunaFirstProvider implements SummaryProvider {
  readonly name = LUNA_MODEL;
  constructor(
    private readonly apiKey: string,
    private readonly namespace: GenerationQuotaNamespaceLike,
    private readonly backup: SummaryProvider,
    private readonly requestId?: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async summarize(text: string, ctx: RequestContext, source?: SummarySource) {
    const remaining = ctx.deadlineAt - Date.now();
    if (ctx.signal.aborted || remaining <= 0) throw new DOMException('Job expired', 'AbortError');
    const windowMs = Math.min(MAX_LUNA_MS, remaining - BACKUP_RESERVE_MS);
    if (windowMs < 8_000) return this.backup.summarize(text, ctx, source);

    const primary = new GeminiSummaryProvider(
      '',
      LUNA_MODEL,
      createLunaRequest(this.apiKey, new JobBudget(this.namespace), this.fetchFn),
    );
    const attempt: RequestContext = {
      ...ctx,
      deadlineAt: Date.now() + windowMs,
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(windowMs)]),
    };
    try {
      const result = await withinDeadline(primary.summarize(text, attempt, source), attempt);
      ctx.modelStatus = attempt.modelStatus;
      ctx.modelTokens = attempt.modelTokens;
      return result;
    } catch (error) {
      if (ctx.signal.aborted || Date.now() >= ctx.deadlineAt) throw error;
      const invalid = error instanceof SummaryValidationError;
      const reason = invalid
        ? 'validation'
        : error instanceof Error && error.name === 'LunaBudgetError'
          ? 'budget'
          : attempt.providerStatus
            ? 'upstream'
            : attempt.signal.aborted || (error instanceof Error && /Timeout|Abort/.test(error.name))
              ? 'timeout'
              : 'response';
      console.warn(
        JSON.stringify({
          event: 'luna_fallback',
          requestId: this.requestId,
          reason,
          providerStatus: attempt.providerStatus,
          attempts: attempt.modelAttempts,
        }),
      );
      attempt.retryReason = invalid ? 'repair' : 'transport';
    } finally {
      ctx.modelAttempts = attempt.modelAttempts;
      ctx.attemptedModel = attempt.attemptedModel;
      ctx.summaryRetries = attempt.summaryRetries;
      ctx.retryReason = attempt.retryReason;
    }
    recordRetry(ctx, 'summary');
    return this.backup.summarize(text, ctx, source);
  }
}
