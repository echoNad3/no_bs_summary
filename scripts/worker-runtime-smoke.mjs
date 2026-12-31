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
const caption =
  'Pilsētas bibliotēkā atklāja ūdens noplūdi. Kamēr meistari laboja cauruli, bibliotekāre slēdza lasītavu. Pēc veiksmīgas pārbaudes lasītavu pirmdien atkal atvēra.';
const route = [];
let overloadLuna = false;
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
      OPENAI_API_KEY: 'test-owner-model',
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
      if (url.hostname === 'api.fetchtranscript.com' || url.hostname === 'api.supadata.ai')
        assert.equal(url.searchParams.has('lang'), false);
      if (url.hostname === 'api.fetchtranscript.com') {
        assert.equal(request.headers.get('authorization'), 'Bearer test-owner-captions');
        const id = url.pathname.split('/').pop();
        if (id === 'LunaSummary' || id === 'LunaRecover') {
          route.push('fetchtranscript');
          return Response.json({
            video_id: id,
            language: 'lv',
            segments: [{ text: caption, start: 0, duration: 12 }],
          });
        }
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
        route.push('supadata');
        if (id === 'dQw4w9WgXcQ') return Response.json({}, { status: 404 });
        if (id === 'GkWPIssvVis')
          return Response.json(
            { error: 'limit-exceeded', details: 'Plan usage limit was exceeded.' },
            { status: 429 },
          );
        return Response.json({
          lang: 'lv',
          content: [{ text: caption, offset: 0, duration: 12000 }],
        });
      }
      if (url.hostname === 'api.openai.com') {
        assert.equal(request.headers.get('authorization'), 'Bearer test-owner-model');
        const params = await request.json();
        assert.equal(params.model, 'gpt-6-luna');
        assert.match(params.input, /Pilsētas bibliotēkā atklāja ūdens noplūdi/);
        if (url.pathname === '/v1/responses/input_tokens') {
          route.push('count');
          return Response.json({ input_tokens: 2000 });
        }
        assert.equal(url.pathname, '/v1/responses');
        assert.equal(params.store, false);
        assert.equal(params.service_tier, 'default');
        route.push('luna');
        if (overloadLuna) return Response.json({}, { status: 503 });
        return Response.json({
          model: params.model,
          service_tier: 'default',
          status: 'completed',
          usage: {
            input_tokens: 2000,
            output_tokens: 300,
            total_tokens: 2300,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 20 },
          },
          output: [
            { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(facts()) }] },
          ],
        });
      }
      if (url.hostname === 'generativelanguage.googleapis.com') {
        route.push('gemini');
        const params = await request.json();
        assert.equal(params.model, 'gemini-3.5-flash-lite');
        assert.equal(params.generation_config.thinking_level, 'low');
        assert.match(params.input, /SOURCE TRANSCRIPT LANGUAGE:\nlv/);
        assert.match(params.input, /Pilsētas bibliotēkā atklāja ūdens noplūdi/);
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
  assert.equal(free.monthlyCredits, undefined);
  assert.equal(owner.monthlyCredits, undefined);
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
  assert.deepEqual(await running.json(), {
    status: 'running',
    stage: 'writing',
    waitForChange: true,
  });
  // Separate tabs use different capability IDs. They must share the work.
  const second = { 'x-summary-job': crypto.randomUUID() };
  assert.equal(
    (await dispatch(jobPath, { ...post, headers: { ...post.headers, ...second } })).status,
    202,
  );
  await poll(
    async () => (await (await dispatch(jobPath, { headers: second })).json()).stage === 'writing',
  );
  const progress = await dispatch(jobPath + '?after=captions', { headers: jobHeaders });
  assert.equal((await progress.json()).stage, 'writing');
  let returned = false;
  const waiting = dispatch(jobPath + '?after=writing', { headers: jobHeaders }).then((response) => {
    returned = true;
    return response;
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(returned, false, 'A waiting read must stay open while the draft is pending');
  const releasedAt = Date.now();
  releaseModel();
  const immediate = await waiting;
  assert.equal(immediate.status, 200);
  assert.equal((await immediate.json()).status, 'done');
  const deliveryMs = Date.now() - releasedAt;
  console.log('Time from local model release to client response (ms)', deliveryMs);
  assert.ok(
    deliveryMs < 2300,
    'The waiting client must wake before its three-second timer expires',
  );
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
  assert.deepEqual(await (await dispatch(jobPath, { headers: second })).json(), completed);
  assert.equal(completed.result.language, 'lv');
  assert.equal(completed.result.videoId, 'Gb9H4eozG7M');
  assert.equal(completed.result.retries.summary, 0);
  assert.deepEqual(completed.result.startSeconds, [0, 0, 0]);
  assert.match(completed.result.summary, /reopened on Monday/iu);
  assert.equal((await dispatch(jobPath, post)).status, 200);
  assert.equal(transcriptCalls, 1);
  assert.equal(modelCalls, 1);
  assert.deepEqual(route, ['supadata', 'gemini'], 'Guests must not use the paid provider');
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
    assert.equal(response.status, 404);
    assert.equal(payload.error.code, 'NO_CAPTIONS');
    assert.equal(payload.error.message, 'Couldn’t find readable captions for this video.');
    return true;
  });
  const quotas = await worker.getDurableObjectNamespace('GENERATION_QUOTA');
  for (const [first, next] of [
    ['copy', 'summary'],
    ['summary', 'copy'],
  ]) {
    const target = quotas.getByName('video-pair-' + first);
    const rpc = async (cmd) => {
      const response = await target.fetch(
        new Request('https://generation-quota.internal/', {
          method: 'POST',
          body: JSON.stringify(cmd),
        }),
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const take = (action, reservationId = crypto.randomUUID(), key = 'b', limits = {}) =>
      rpc({
        action: 'consume-free',
        day: '2026-12-20',
        month: '2026-12',
        dailyResetsAt: '2026-12-21T00:00:00.000Z',
        monthlyResetsAt: '2027-01-01T00:00:00.000Z',
        userKey: 'a'.repeat(64),
        globalLimit: 10,
        userLimit: 1,
        dailyLimit: 12,
        reservationId,
        pair: { key: key.repeat(64), action },
        ...limits,
      });
    const reservationId = crypto.randomUUID();
    assert.equal((await take(first, reservationId)).allowed, true);
    assert.equal((await take(next)).allowed, false);
    await rpc({ action: 'complete-free', reservationId });
    assert.equal((await take(first)).allowed, false);
    assert.equal((await take(next, undefined, 'c')).allowed, false);
    assert.equal((await take(next, undefined, 'b', { dailyLimit: 1 })).blockedBy, 'daily');
    assert.equal((await take(next, undefined, 'b', { globalLimit: 1 })).blockedBy, 'global');
    const pairId = crypto.randomUUID();
    const pair = await take(next, pairId);
    assert.equal(pair.allowed, true);
    assert.equal(pair.status.free.user.used, 1);
    assert.equal(pair.status.free.shared.used, 2);
    assert.equal((await take(next, pairId)).status.daily.used, 2);
    assert.equal((await take(next)).allowed, false);
    await rpc({ action: 'refund-free', reservationId: pairId });
    assert.equal((await take(next)).allowed, true);
  }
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
  for (const videoId of ['LunaSummary', 'LunaRecover']) {
    route.length = 0;
    overloadLuna = videoId === 'LunaRecover';
    const headers = { ...ownerHeaders, 'x-summary-job': crypto.randomUUID() };
    const start = await dispatch(jobPath, {
      ...post,
      headers: { ...post.headers, ...headers },
      body: JSON.stringify({ url: 'https://youtu.be/' + videoId }),
    });
    assert.equal(start.status, 202);
    await poll(async () => {
      const response = await dispatch(jobPath, { headers });
      const payload = await response.json();
      if (response.status === 202) return false;
      assert.equal(response.status, 200, JSON.stringify(payload));
      assert.equal(payload.result.videoId, videoId);
      assert.equal(payload.result.retries.summary, overloadLuna ? 1 : 0);
      assert.match(payload.result.summary, /reopened on Monday/iu);
      return true;
    });
    assert.deepEqual(route, [
      'fetchtranscript',
      'count',
      'luna',
      ...(overloadLuna ? ['gemini'] : []),
    ]);
  }
  const ownerQuota = await (await dispatch('/api/status', { headers: ownerHeaders })).json();
  assertCounter(ownerQuota.dailyGeneration, { used: 4, limit: 100, remaining: 96 });
  console.log('Owner Luna, guest Gemini and 503 recovery with one caption lookup per job passed.');
  const backup = await dispatch('/api/transcript?id=abcdefghijk', { headers: ownerHeaders });
  assert.equal((await backup.json()).text, 'Owner backup');
  await poll(
    async () =>
      (await (await dispatch('/api/status', { headers: ownerHeaders })).json()).captionCredits
        .fetchtranscript === 0,
  );

  const ownerUsage = await (await dispatch('/api/status', { headers: ownerHeaders })).json();
  assert.deepEqual(ownerUsage.monthlyCredits, { used: 107, limit: 200 });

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
  assert.equal(modelCalls, 2);

  assert.equal((await dispatch('/api/summarize-transcript', post)).status, 404);
  const cached = await dispatch('/api/summarize', post);
  assert.equal(cached.status, 200);
  assert.equal((await cached.json()).language, 'lv');
  assert.equal(modelCalls, 2);
  assert.equal(transcriptCalls, 3);
  const afterReplay = await (await dispatch('/api/status')).json();
  assertCounter(afterReplay.freeGeneration.user, { used: 1, limit: 5, remaining: 4 });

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
