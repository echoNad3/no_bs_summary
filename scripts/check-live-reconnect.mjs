import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'https://no-bs-summary.echonad3.workers.dev';
const fixtureVideoId = 'Gb9H4eozG7M';

try {
  if (process.argv.includes('--preflight')) {
    await requireFreeAllowance();
    console.log('Production is reachable and has one free summary allowance available.');
  } else {
    await verifyDeployment();
    await verifySummary();
  }
} catch (error) {
  console.error(error.cause?.code ?? error.message);
  process.exitCode = 1;
}

async function requireFreeAllowance() {
  const { freeGeneration } = await readJson(await request('/api/status'), 200);
  assert.ok(
    freeGeneration?.user.remaining > 0 && freeGeneration?.shared.remaining > 0,
    'One free generation is needed to verify the production release.',
  );
  return freeGeneration.user.remaining;
}

async function verifyDeployment() {
  const localWorker = await readFile(new URL('../dist/pwa/sw.js', import.meta.url), 'utf8');
  const expectedCache = localWorker.match(/\bnbs-shell-v\d+\b/u)?.[0];
  assert.ok(expectedCache, 'The built app is missing its service worker cache version.');

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const [health, worker, job] = await Promise.all([
      request('/api/health'),
      request('/sw.js'),
      request('/api/summary-job', { headers: { 'x-summary-job': crypto.randomUUID() } }),
    ]);
    const shell = worker.ok && (await worker.text()).includes(expectedCache);
    if (health.ok && shell && job.status === 404) {
      const jobError = await job.json();
      const service = await health.json();
      if (jobError.error?.code === 'JOB_NOT_FOUND' && service.status === 'ok') return;
    }
    await delay(2_000);
  }

  throw new Error('Production did not report the new web app and summary endpoint.');
}

async function verifySummary() {
  const remainingBefore = await requireFreeAllowance();
  const headers = { 'x-summary-job': crypto.randomUUID(), 'content-type': 'application/json' };
  const submit = () =>
    request('/api/summary-job', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: `https://youtu.be/${fixtureVideoId}`,
        language: 'en',
        regenerate: true,
      }),
    });

  const first = await submit();
  const queued = await readJson(first, 202);
  assert.ok(['queued', 'running'].includes(queued.status));
  const requestId = first.headers.get('x-request-id');
  assert.ok(requestId, 'The queued job is missing its request ID.');
  const repeated = await submit();
  await readJson(repeated, 202, 200);
  assert.equal(repeated.headers.get('x-request-id'), requestId);

  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    const response = await request('/api/summary-job', { headers });
    const payload = await response.json().catch(() => undefined);
    if (response.status === 202 || (response.status >= 500 && !payload?.error?.code)) {
      await delay(1_500);
      continue;
    }
    const job = requireStatus(response, payload, [200]);
    assert.equal(response.headers.get('x-request-id'), requestId);
    assert.equal(job.status, 'done');
    assert.equal(job.result.videoId, fixtureVideoId);
    assert.equal(job.result.source, 'LIVE');
    assert.ok(job.result.summary?.trim(), 'The real-video test returned an empty summary.');
    const { freeGeneration } = await readJson(await request('/api/status'), 200);
    assert.equal(freeGeneration.user.remaining, remainingBefore - 1);
    console.log(
      `Real YouTube summary succeeded after a repeat submission and used one free allowance. Request ID ${requestId}`,
    );
    return;
  }

  throw new Error(`The live summary timed out. Request ID ${requestId}`);
}

function request(path, options) {
  return fetch(new URL(path, origin), {
    ...options,
    cache: 'no-store',
    signal: AbortSignal.timeout(8_000),
  });
}

async function readJson(response, ...statuses) {
  const payload = await response.json().catch(() => undefined);
  return requireStatus(response, payload, statuses);
}

function requireStatus(response, payload, statuses) {
  const requestId = response.headers.get('x-request-id') ?? 'unavailable';
  assert.ok(
    statuses.includes(response.status) && payload,
    `Production returned HTTP ${response.status} ${payload?.error?.code ?? ''}. Request ID ${requestId}.`,
  );
  return payload;
}
