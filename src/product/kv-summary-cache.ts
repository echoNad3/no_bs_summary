import {
  cachedSummaryEntrySchema,
  legacyCachedSummaryEntrySchema,
  legacySummaryCacheKey,
  summaryCacheIdentitySchema,
  summaryCacheKey,
} from './summary-store.js';
import type { SummaryCache, SummaryCacheIdentity } from './summary-store.js';
import type { SummarizeResponse } from './schema.js';
import { sameLanguageFamily } from '../transcript/provider.js';

export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export class KvSummaryCache implements SummaryCache {
  constructor(private readonly kv: KvNamespaceLike) {}

  async read(rawIdentity: SummaryCacheIdentity): Promise<SummarizeResponse | undefined> {
    const identity = summaryCacheIdentitySchema.parse(rawIdentity);
    const raw = await this.kv.get(summaryCacheKey(identity));
    if (raw !== null) {
      try {
        const cached = cachedSummaryEntrySchema.parse(JSON.parse(raw));
        if (currentEntryMatches(cached, identity)) return cached.response;
      } catch {
        // Try the legacy key.
      }
    }

    // Older clients requested English captions for every video. Reuse those
    // completed summaries without charging for a new lookup.
    if (identity.language === 'auto') return this.read({ ...identity, language: 'en' });
    const legacyRaw = await this.kv.get(legacySummaryCacheKey(identity));
    if (legacyRaw !== null) {
      try {
        const cached = legacyCachedSummaryEntrySchema.parse(JSON.parse(legacyRaw));
        if (
          cached.identity.videoId === identity.videoId &&
          cached.identity.model === identity.model &&
          cached.identity.promptVersion === identity.promptVersion &&
          cached.response.videoId === identity.videoId &&
          sameLanguageFamily(cached.response.language, identity.language)
        ) {
          return cached.response;
        }
      } catch {
        // Cache miss.
      }
    }
    return undefined;
  }

  async write(rawIdentity: SummaryCacheIdentity, response: SummarizeResponse): Promise<void> {
    const entry = cachedSummaryEntrySchema.parse({ identity: rawIdentity, response });
    await this.kv.put(summaryCacheKey(entry.identity), JSON.stringify(entry));
  }
}

function currentEntryMatches(
  cached: ReturnType<typeof cachedSummaryEntrySchema.parse>,
  identity: SummaryCacheIdentity,
): boolean {
  return (
    cached.identity.videoId === identity.videoId &&
    cached.identity.language.toLowerCase() === identity.language.toLowerCase() &&
    cached.identity.model === identity.model &&
    cached.identity.promptVersion === identity.promptVersion &&
    cached.response.videoId === identity.videoId &&
    (identity.language === 'auto' ||
      sameLanguageFamily(cached.response.language, identity.language))
  );
}
