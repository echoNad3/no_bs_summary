# No BS Summary

A phone-first YouTube summarizer with blunt `WATCH`, `SKIM`, or `SKIP` verdicts.

[Open the app](https://no-bs-summary.echonad3.workers.dev) ·
[Chrome extension](https://chromewebstore.google.com/detail/no-bs-summary/fnphiadakmbpimdclfohfpbbliejhnmc) ·
[Download the Android APK](https://github.com/echoNad3/no_bs_summary/releases/latest/download/app-debug.apk)

- Accepts pasted links and Android shares from YouTube or ReVanced.
- Uses the video's original captions, including auto-generated tracks, and writes the summary in English. No English caption track is needed.
- Copies the full caption text directly from a video link. A fresh caption lookup uses one existing usage allowance. A repeated lookup can reuse captions in memory for up to ten minutes.
- Shows one short line for a tiny single-point clip and three to five paragraphs for most videos. Large news roundups can show an individual heading for each story. Earlier clients can still read the three-to-five paragraph version.
- Combines overlapping summary jobs from the same network and access level for the same video and language. Regeneration is a separate operation. Failed regeneration keeps the previous result on screen.
- Reopens completed summaries from the shared Cloudflare cache.
- Allows five guest video uses per network each month. Copy and the first regular summary of that video share one use for ten minutes in either order. The shared monthly pool of 50 and daily safety limit count each uncached operation. Regeneration is a new use.
- Save a changed password with Done after verification. Clearing it and pressing Done returns to guest access. Closing Settings discards unconfirmed edits.
- Keeps provider keys and the shared password on the Worker.
- Updates the Android app from Settings and verifies every APK before installation.

## Summary models

Set the optional Worker secret `OPENAI_API_KEY` with `npx wrangler secret put OPENAI_API_KEY` for owner requests. Use a project key with Responses write access and a monthly spending limit. Keep all secrets out of client builds. Rotate the key before expiry. Removing it routes new requests to Gemini.

Owners with a configured key use GPT-6 Luna Standard with low reasoning. Guest requests use Gemini. If Luna is unavailable, runs out of time, exceeds the cost allowance or fails validation after a correction, the same job continues with Gemini using the captions already in memory. The two routes have separate summary cache keys. Gemini keeps its own backup for temporary failures.

The Worker counts the prompt before each paid call and reserves the maximum token cost. Drafts and corrections share a $0.0099 limit. The quota object also caps total reservations between successful owner generations at that amount, including failed attempts. Unknown charges keep their full reservation. A successful owner generation on either provider opens the next allowance. Check the rates in `src/summary/luna.ts` against [OpenAI pricing](https://developers.openai.com/api/docs/pricing) when changing models. This covers model tokens only.

## Caption providers

The production Wrangler configuration requires both `FETCHTRANSCRIPT_API_KEY` and `SUPADATA_API_KEY` in addition to the existing password and Gemini secrets. Supply both before deployment. Never include these keys in client builds. See `.dev.vars.example` for local settings.

- With both keys, owners use FetchTranscript. Supadata handles guests and takes over for owners on exhaustion, throttling, rejected credentials or explicit server failures. A slow primary has up to 18 seconds. A timeout or interrupted connection can still cost a credit, so the app marks the total as estimated and skips automatic failover until a new request. Supadata requests always use native captions.
- If the runtime only has one of these keys, guests can still open cached summaries. Their automatic lookups cannot spend the owner's credits. If neither key is configured, the legacy TranscriptAPI key remains supported.
- With a valid password, Settings shows monthly transcript credits used across both services, including guest consumption. The total uses FetchTranscript's 100-credit plan and the plan size reported by Supadata. It needs a current-month balance for each configured service. FetchTranscript updates on lookups. Supadata supports a live balance check.
- Guests see their network's monthly usage. Owner requests bypass both guest limits. The daily safety limit still applies.
- A recorded zero skips that caption service until the next UTC month or 24 hours, whichever comes first, unless a newer balance is available.
- A wrong owner password stops a request. Clear the password to deliberately use guest access.

## Android

Install the latest APK. Leave Settings password blank for limited free access, or enter the shared
app password for owner access. The native app registers directly with Android, so it appears under
**Share → More → No BS Summary**.

The Chrome installation uses a separate PWA share target. The native wrapper passes shared text and titles in the URL fragment so they stay out of the web request.

## Development

Requires Node.js 24.

```sh
npm install
copy .dev.vars.example .dev.vars
npm run dev
npm test
npm run typecheck
npm run build
```

Useful maintenance commands:

```sh
npm run assets
npm run smoke:a11y
npm run smoke:extension
npm run smoke:worker
npm run package:extension
npm run android:sync
```

Change the server password with `npx.cmd wrangler secret put APP_PASSWORD` on Windows or
`npx wrangler secret put APP_PASSWORD` on other shells. Enter the same password in app Settings.

The `GENERATION_QUOTA` Durable Object reserves generation attempts atomically. The defaults are 100
total attempts per UTC day, five passwordless attempts per network per UTC month, and 50
passwordless attempts shared per UTC month. Missing captions and confirmed service failures return
the network's passwordless allowance. The daily and shared monthly limits still count the work
attempted. Cached summaries are free. Configure the limits in `wrangler.jsonc`.

The web app and API deploy with `npm run deploy`. The unpacked extension builds to
`dist/extension`; its Chrome Web Store ZIP is `dist/no-bs-summary-extension.zip`.
