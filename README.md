# No BS Summary

A phone-first YouTube summarizer with blunt `WATCH`, `SKIM`, or `SKIP` verdicts.

[Open the app](https://no-bs-summary.echonad3.workers.dev) ·
[Chrome extension](https://chromewebstore.google.com/detail/no-bs-summary/fnphiadakmbpimdclfohfpbbliejhnmc) ·
[Download the Android APK](https://github.com/echoNad3/no_bs_summary/releases/latest/download/app-debug.apk)

- Accepts pasted links and Android shares from YouTube or ReVanced.
- Uses existing captions. If automatic lookup fails, paste the video's transcript alongside its link.
- Copies the full caption text directly from a video link. A fresh caption lookup uses one existing usage allowance. Copying pasted captions uses no allowance. A repeated lookup can reuse captions in memory for up to ten minutes.
- Gives exactly three paragraphs for transcripts up to 800 words. Longer sources use three to five based on story count, teaching themes and the space needed for evidence and caveats, keeping related developments together and separate news stories represented.
- Reopens completed summaries from the shared Cloudflare cache.
- Allows five passwordless live summary attempts or uncached transcript lookups per network each month, inside a shared monthly pool of 50.
- Keeps provider keys and the shared password on the Worker.
- Updates the Android app from Settings and verifies every APK before installation.

## Caption providers

The production Wrangler configuration requires both `FETCHTRANSCRIPT_API_KEY` and `SUPADATA_API_KEY` in addition to the existing password and Gemini secrets. Supply both before deployment. Never include these keys in client builds. See `.dev.vars.example` for local settings.

- With both keys, owners use FetchTranscript. Supadata handles guests and takes over for owners on exhaustion, throttling, rejected credentials, timeouts or network and server errors. Supadata requests always use native captions.
- If the runtime only has one of these keys, guests can still open cached summaries or paste a transcript. Their automatic lookups cannot spend the owner's credits. If neither key is configured, the legacy TranscriptAPI key remains supported.
- Settings shows owners the remaining caption credits and last check time for each service. Supadata supports a live balance check. FetchTranscript updates on lookups. A recorded zero skips that service until the next UTC month or 24 hours, whichever comes first, unless a newer balance is available. These are separate from the app's daily and guest quotas.
- Paste transcript accepts 30 to 300,000 characters with optional YouTube timestamps. It uses a summary allowance but no caption credit. Keep the screen open. These requests skip durable jobs and shared caches. Editing the timestamp preserves your paste. Switching videos clears it.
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
