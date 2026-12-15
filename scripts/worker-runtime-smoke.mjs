import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const output = await build({
  entryPoints: ['src/worker.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  external: ['node:*', 'cloudflare:*'],
});
let transcriptCalls = 0;
let modelCalls = 0;
let releaseModel;
const modelGate = new Promise((resolve) => {
  releaseModel = resolve;
});
const worker = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: output.outputFiles[0].text,
    compatibilityDate: '2026-08-29',
    compatibilityFlags: ['nodejs_compat'],
    bindings: {
      APP_PASSWORD: 'test-owner-password',
      GEMINI_API_KEY: 'test-gemini-key',
      FETCHTRANSCRIPT_API_KEY: 'test-owner-captions',
      SUPADATA_API_KEY: 'test-guest-captions',
    },
    durableObjects: {
      GENERATION_QUOTA: { className: 'GenerationQuota', useSQLite: true },
      SUMMARY_JOBS: { className: 'SummaryJob', useSQLite: true },
    },
    kvNamespaces: { SUMMARIES: 'smoke-summaries' },
    serviceBindings: {
      ASSETS: () =>
        new Response('<h1>No BS Summary</h1>', { headers: { 'Content-Type': 'text/html' } }),
    },
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.hostname === 'api.fetchtranscript.com') {
        assert.equal(request.headers.get('authorization'), 'Bearer test-owner-captions');
        assert.equal(url.pathname, '/v1/transcripts/abcdefghijk');
        return Response.json({}, { status: 402 });
      }
      if (url.hostname === 'api.supadata.ai') {
        assert.equal(request.headers.get('x-api-key'), 'test-guest-captions');
        if (url.pathname === '/v1/me') return Response.json({ maxCredits: 100, usedCredits: 7 });
        assert.equal(url.pathname, '/v1/transcript');
        assert.equal(url.searchParams.get('mode'), 'native');
        const id = url.searchParams.get('url')?.split('/').pop();
        if (id === 'abcdefghijk')
          return Response.json({
            lang: 'en',
            content: [{ text: 'Owner backup', offset: 0, duration: 2000 }],
          });
        transcriptCalls++;
        if (id === 'dQw4w9WgXcQ') return Response.json({}, { status: 404 });
        if (id === 'GkWPIssvVis')
          return Response.json(
            { error: 'limit-exceeded', details: 'Plan usage limit was exceeded.' },
            { status: 429 },
          );
        return Response.json({
          lang: 'en',
          content: [
            {
              text: 'A team discovered a water leak in the town library. The librarian closed the reading room while crews repaired the pipe. The reading room reopened on Monday after a successful inspection.',
              offset: 0,
              duration: 12000,
            },
          ],
        });
      }
      if (url.hostname === 'generativelanguage.googleapis.com') {
        const params = await request.json();
        assert.equal(params.model, 'gemini-3.5-flash-lite');
        assert.equal(params.generation_config.thinking_level, 'medium');
        modelCalls += 1;
        await modelGate;
        return Response.json({
          status: 'completed',
          steps: [
            { type: 'model_output', content: [{ type: 'text', text: JSON.stringify(facts()) }] },
          ],
        });
      }
      throw new Error(`Unexpected outbound host ${url.hostname}`);
    },
  }),
);

const dispatch = (path, init) => worker.dispatchFetch(`http://local${path}`, init);

try {
  const healthResponse = await dispatch('/api/health');
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.provider, 'fetchtranscript');
  assert.equal(typeof health.promptVersion, 'string');

  const freeResponse = await dispatch('/api/status');
  assert.equal(freeResponse.status, 200);
  const free = await freeResponse.json();
  assert.equal(free.access, 'free');
  assertCounter(free.freeGeneration.user, { used: 0, limit: 5, remaining: 5 });
  assertCounter(free.freeGeneration.shared, { used: 0, limit: 50, remaining: 50 });

  const ownerResponse = await dispatch('/api/status', {
    headers: { 'x-app-password': 'test-owner-password' },
  });
  assert.equal(ownerResponse.status, 200);
  const owner = await ownerResponse.json();
  assert.equal(owner.access, 'owner');
  assert.equal(owner.captionCredits.supadata, 93);
  assert.equal(free.captionCredits, undefined);
  assertCounter(owner.dailyGeneration, { used: 0, limit: 100, remaining: 100 });

  const pageResponse = await dispatch('/');
  assert.equal(pageResponse.status, 200);
  assert.match(pageResponse.headers.get('content-security-policy') ?? '', /default-src 'self'/u);

  const id = crypto.randomUUID();
  const jobPath = '/api/summary-job';
  const jobHeaders = { 'x-summary-job': id };
  const post = {
    method: 'POST',
    headers: { ...jobHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=Gb9H4eozG7M' }),
  };
  assert.equal((await dispatch(jobPath, { headers: jobHeaders })).status, 404);
  const submitted = await dispatch(jobPath, post);
  assert.equal(submitted.status, 202);
  const requestId = submitted.headers.get('x-request-id');
  assert.ok(requestId);
  const duplicates = await Promise.all([dispatch(jobPath, post), dispatch(jobPath, post)]);
  for (const duplicate of duplicates) {
    assert.equal(duplicate.status, 202);
    assert.equal(duplicate.headers.get('x-request-id'), requestId);
    await duplicate.json();
  }
  await poll(async () => modelCalls === 1);
  const running = await dispatch(jobPath, { headers: jobHeaders });
  assert.deepEqual(await running.json(), { status: 'running', stage: 'writing' });
  releaseModel();
  let completed;
  await poll(async () => {
    const status = await dispatch(jobPath, {
      headers: { ...jobHeaders, 'cf-connecting-ip': '203.0.113.22' },
    });
    completed = await status.json();
    assert.ok(status.status === 200 || status.status === 202, JSON.stringify(completed));
    return status.status === 200;
  });
  assert.equal(completed.status, 'done');
  assert.equal(completed.result.videoId, 'Gb9H4eozG7M');
  assert.deepEqual(completed.result.startSeconds, [0, 0, 0]);
  assert.match(completed.result.summary, /reopened on Monday/iu);
  assert.equal((await dispatch(jobPath, post)).status, 200);
  assert.equal(transcriptCalls, 1);
  assert.equal(modelCalls, 1);
  const after = await (await dispatch('/api/status')).json();
  assertCounter(after.freeGeneration.user, { used: 1, limit: 5, remaining: 4 });

  const missingHeaders = { ...jobHeaders, 'x-summary-job': crypto.randomUUID() };
  const missingStart = await dispatch(jobPath, {
    ...post,
    headers: { ...post.headers, ...missingHeaders },
    body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
  });
  assert.equal(missingStart.status, 202);
  const missingRequestId = missingStart.headers.get('x-request-id');
  await poll(async () => {
    const response = await dispatch(jobPath, { headers: missingHeaders });
    const payload = await response.json();
    if (response.status === 202) return false;
    assert.equal(response.status, 502);
    assert.equal(payload.error.message, 'No captions are available for this video.');
    return true;
  });
  const quotas = await worker.getDurableObjectNamespace('GENERATION_QUOTA');
  const repeatedRefund = await quotas.getByName('generation-quota').fetch(
    new Request('https://generation-quota.internal/refund-free', {
      method: 'POST',
      body: JSON.stringify({ action: 'refund-free', reservationId: missingRequestId }),
    }),
  );
  assert.equal(repeatedRefund.status, 200);
  const afterRefund = await (await dispatch('/api/status')).json();
  assertCounter(afterRefund.freeGeneration.user, { used: 1, limit: 5, remaining: 4 });
  assertCounter(afterRefund.freeGeneration.shared, { used: 2, limit: 50, remaining: 48 });
  const afterOwner = await (
    await dispatch('/api/status', {
      headers: { 'x-app-password': 'test-owner-password' },
    })
  ).json();
  assertCounter(afterOwner.dailyGeneration, { used: 2, limit: 100, remaining: 98 });
  assert.equal(modelCalls, 1);

  const ownerHeaders = { 'x-app-password': 'test-owner-password' };
  const backup = await dispatch('/api/transcript?id=abcdefghijk', { headers: ownerHeaders });
  assert.equal((await backup.json()).text, 'Owner backup');
  await poll(
    async () =>
      (await (await dispatch('/api/status', { headers: ownerHeaders })).json()).captionCredits
        .fetchtranscript === 0,
  );

  const exhaustedHeaders = { ...jobHeaders, 'x-summary-job': crypto.randomUUID() };
  const exhaustedStart = await dispatch(jobPath, {
    ...post,
    headers: { ...post.headers, ...exhaustedHeaders },
    body: JSON.stringify({ url: 'https://youtu.be/GkWPIssvVis' }),
  });
  assert.equal(exhaustedStart.status, 202);
  await poll(async () => {
    const response = await dispatch(jobPath, { headers: exhaustedHeaders });
    if (response.status === 202) return false;
    await assertCaptionCreditsError(response);
    return true;
  });
  const kv = await worker.getKVNamespace('SUMMARIES');
  await poll(async () => (await kv.get('caption-balance:v2:supadata', 'json'))?.remaining === 0);
  await assertCaptionCreditsError(await dispatch('/api/transcript?id=GkWPIssvVis'));
  const afterExhaustion = await (await dispatch('/api/status')).json();
  assertCounter(afterExhaustion.freeGeneration.user, { used: 1, limit: 5, remaining: 4 });
  assertCounter(afterExhaustion.freeGeneration.shared, { used: 4, limit: 50, remaining: 46 });
  assert.equal(transcriptCalls, 3);
  assert.equal(modelCalls, 1);

  const paste = (transcript) =>
    dispatch('/api/summarize-transcript', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/Gb9H4eozG7M', transcript }),
    });
  assert.equal((await paste('0:00')).status, 400);
  const before = await kv.list();
  const manual = await paste(
    '0:00\nA team discovered a water leak in the town library. The librarian closed the reading room while crews repaired the pipe. The reading room reopened on Monday after a successful inspection.',
  );
  assert.equal(manual.status, 200);
  assert.equal(modelCalls, 2);
  assert.equal(transcriptCalls, 3);
  assert.deepEqual((await kv.list()).keys, before.keys);
  assert.equal((await dispatch('/api/summarize', post)).status, 200);
  assert.equal(modelCalls, 2);
  const afterPaste = await (await dispatch('/api/status')).json();
  assertCounter(afterPaste.freeGeneration.user, { used: 2, limit: 5, remaining: 3 });

  console.log(
    'Worker runtime smoke: progress, timestamp mapping, reconnect, and one-time allowance refunds passed.',
  );
} finally {
  releaseModel();
  await worker.dispose();
}

async function poll(check) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for the durable summary job.');
}

async function assertCaptionCreditsError(response) {
  assert.equal(response.status, 503);
  const { error } = await response.json();
  assert.equal(error.code, 'CAPTION_SERVICE_CREDITS_EXHAUSTED');
  assert.match(error.message, /caption service is out of credits/u);
}

function facts() {
  const topics = [
    ['Water leak', 'A team discovered a water leak in the town library.'],
    ['Reading room closes', 'The librarian closed the reading room while crews repaired the pipe.'],
    ['Library reopens', 'The reading room reopened on Monday after a successful inspection.'],
  ];
  return {
    content_type: 'simple_story',
    coverage_groups: [{ id: 1, subject: 'Library water leak', kind: 'story' }],
    excluded: [],
    qualifications: [],
    topics: topics.map(([label, text], index) => ({
      id: index + 1,
      coverage_group_id: 1,
      kind: 'event',
      evidence: [1],
      label,
      text,
    })),
    verdict: 'SKIM',
    reason: 'The repair and reopening are useful, but the short account adds little detail.',
  };
}

function assertCounter(actual, expected) {
  assert.deepEqual(
    { used: actual.used, limit: actual.limit, remaining: actual.remaining },
    expected,
  );
  assert.equal(Number.isFinite(Date.parse(actual.resetsAt)), true);
}
