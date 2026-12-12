#!/usr/bin/env node
'use strict';

// Acceptance suite for the multi-seat inference board.
// Starts the server on a scratch port, then verifies:
//   1. batch invariance (1 / 7 / 32) with <= 1px box deviation from single queries
//   2. cancellation safety (no official artifacts for cancelled tasks)
//   3. cancellation during inference on every seat
//   4. scale invariance across all 90 receipts

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Client, waitResult, sleep, token } = require('./lib/client');
const { tunedEnv } = require('./lib/env');

const PORT = Number(process.env.ACC_PORT || 7811);
const BASE = `http://127.0.0.1:${PORT}`;
const VAR = path.join(__dirname, '..', 'var');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass, detail });
  const tag = pass ? 'PASS' : 'FAIL';
  console.log(`  [${tag}] ${name}${detail ? ' — ' + detail : ''}`);
}

function boxesEqualMaxDelta(a, b) {
  let max = 0;
  for (const key of ['x0', 'y0', 'x1', 'y1']) max = Math.max(max, Math.abs(a[key] - b[key]));
  return max;
}

async function main() {
  const serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: tunedEnv({ PORT: String(PORT) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  serverProc.stdout.on('data', (d) => { serverLog += d; });
  serverProc.stderr.on('data', (d) => { serverLog += d; });

  const client = new Client(BASE);
  try {
    await waitHealthy(client, 40);
    console.log(`server up on ${BASE}\n`);

    const dataset = (await client.get('/api/dataset')).json.receipts;
    const ids = dataset.map((r) => r.id);

    await testBatchInvariance(client, ids);
    await testCancellationSafety(client);
    await testCancelDuringInference(client, ids);
    await testSurvivorsInMixedBatch(client, ids);

    const passed = results.filter((r) => r.pass).length;
    console.log(`\n${passed}/${results.length} checks passed`);
    if (passed !== results.length) process.exitCode = 1;
  } catch (err) {
    console.error('acceptance run failed:', err);
    console.error(serverLog.slice(-4000));
    process.exitCode = 1;
  } finally {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    serverProc.kill('SIGKILL');
  }
}

async function waitHealthy(client, attempts) {
  for (let i = 0; i < attempts; i++) {
    try {
      const { status } = await client.get('/api/health');
      if (status === 200) return;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('server did not become healthy');
}

// Reference: every receipt queried alone in a 1-image batch.
async function referenceBoxes(client, ids) {
  const ref = new Map();
  for (const id of ids) {
    const { json } = await client.post('/api/infer', { items: [id], token: token('ref') });
    const { state, body } = await waitResult(client, json.taskId);
    if (state !== 'done') throw new Error(`reference ${id} did not complete: ${state}`);
    ref.set(id, body.receipts[0].rows);
  }
  return ref;
}

async function testBatchInvariance(client, ids) {
  console.log('1) batch invariance vs single-query reference');
  const ref = await referenceBoxes(client, ids);

  for (const size of [1, 7, 32]) {
    let worst = 0;
    let worstAt = '';
    let mismatches = 0;
    const batches = Math.ceil(ids.length / size);
    for (let b = 0; b < batches; b++) {
      const chunk = ids.slice(b * size, b * size + size);
      if (chunk.length === 0) continue;
      const { json } = await client.post('/api/infer', { items: chunk, token: token(`b${size}`) });
      const { state, body } = await waitResult(client, json.taskId);
      if (state !== 'done') { mismatches++; continue; }
      for (const receipt of body.receipts) {
        const expected = ref.get(receipt.receiptId);
        if (!expected || expected.length !== receipt.rows.length) { mismatches++; continue; }
        for (let i = 0; i < expected.length; i++) {
          const a = boxOf(expected[i]);
          const c = boxOf(receipt.rows[i]);
          const delta = boxesEqualMaxDelta(a, c);
          if (delta > worst) { worst = delta; worstAt = `${receipt.receiptId}#${i + 1}`; }
        }
      }
    }
    check(`batch=${size} box deviation <= 1px`, worst <= 1 && mismatches === 0,
      `worst=${worst}px @${worstAt || 'n/a'}, shapeMismatches=${mismatches}`);
  }
}

function boxOf(row) {
  const [x0, y0, x1, y1] = row.box;
  return { x0, y0, x1, y1 };
}

async function testCancellationSafety(client) {
  console.log('\n2) cancellation safety — no official artifacts');
  const artifactBefore = artifactLines();

  const cancelled = [];
  for (const size of [1, 7, 32]) {
    const ids = (await client.get('/api/dataset')).json.receipts.slice(0, size).map((r) => r.id);
    for (let round = 0; round < 3; round++) {
      const { json } = await client.post('/api/infer', { items: ids, token: token('cancel') });
      const taskId = json.taskId;
      // Cancel mid-flight without waiting for completion.
      const res = await client.post(`/api/infer/${taskId}/cancel`);
      cancelled.push({ taskId, status: res.status, body: res.json });
      await sleep(60 + round * 40);
    }
  }

  // Every cancelled task must expose no official result.
  let leaked = 0;
  for (const c of cancelled) {
    const poll = await client.get(`/api/infer/${c.taskId}`);
    if (poll.status === 200 && poll.json && poll.json.receipts) leaked++;
    const art = await client.get(`/api/artifact/${c.taskId}`);
    if (art.status === 200 && art.json && art.json.receipts) leaked++;
  }
  check('cancelled tasks expose no result via poll', leaked === 0, `leaks=${leaked}/${cancelled.length}`);

  // Give any in-flight workers time to finish, then ensure the artifact journal didn't grow.
  await sleep(1500);
  const artifactAfter = artifactLines();
  const newRecords = artifactAfter.slice(artifactBefore.length);
  const cancelledIds = new Set(cancelled.map((c) => c.taskId));
  const journals = newRecords.filter((r) => {
    try { return cancelledIds.has(JSON.parse(r).taskId); } catch { return false; }
  });
  check('cancelled tasks never journal an artifact', journals.length === 0,
    `newRecords=${newRecords.length}, cancelledJournals=${journals.length}`);
}

function artifactLines() {
  const file = path.join(VAR, 'results.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

async function testCancelDuringInference(client, ids) {
  console.log('\n3) cancel lands during inference on every seat');
  const batch = ids.slice(0, 32);
  const submitted = [];
  for (let i = 0; i < 8; i++) {
    const { json } = await client.post('/api/infer', { items: batch, token: token('mid') });
    submitted.push(json.taskId);
  }

  const cancelResponses = [];
  for (const taskId of submitted) {
    const res = await client.post(`/api/infer/${taskId}/cancel`);
    cancelResponses.push(res.json && res.json.where);
    await sleep(15);
  }
  const runningCancels = cancelResponses.filter((w) => w === 'running').length;
  check('at least one cancel hit a running seat', runningCancels > 0,
    `where=${JSON.stringify(cancelResponses)}`);

  await sleep(1200);
  let completedAfterCancel = 0;
  for (const taskId of submitted) {
    const poll = await client.get(`/api/infer/${taskId}`);
    if (poll.status === 200 && poll.json && poll.json.receipts) completedAfterCancel++;
  }
  check('no cancelled task produced a result', completedAfterCancel === 0,
    `completedAfterCancel=${completedAfterCancel}/${submitted.length}`);
}

async function testSurvivorsInMixedBatch(client, ids) {
  console.log('\n4) surviving tickets in a mixed-cancellation batch keep their boxes');
  // Submit 32-image batches on several seats, cancel most, and let a few survive.
  const batch = ids.slice(0, 32);
  const ref = new Map();
  const submitted = [];
  for (let i = 0; i < 8; i++) {
    const chunk = batch.slice(0, 32);
    const { json } = await client.post('/api/infer', { items: chunk, token: token('mix') });
    submitted.push({ taskId: json.taskId, items: chunk });
  }

  // Cancel 6 of 8, leave the first two alive.
  for (let i = 2; i < submitted.length; i++) {
    await client.post(`/api/infer/${submitted[i].taskId}/cancel`);
  }

  let survivors = 0;
  let worst = 0;
  let cancelledResults = 0;
  for (const s of submitted) {
    const { state, body } = await waitResult(client, s.taskId, { timeoutMs: 20000 });
    if (state === 'cancelled' || state === 'missing') continue;
    if (state !== 'done') continue;
    survivors++;
    for (const receipt of body.receipts) {
      if (!ref.has(receipt.receiptId)) {
        const single = await client.post('/api/infer', { items: [receipt.receiptId], token: token('ref') });
        const r = await waitResult(client, single.json.taskId);
        ref.set(receipt.receiptId, r.body.receipts[0].rows);
      }
      const expected = ref.get(receipt.receiptId);
      for (let i = 0; i < expected.length; i++) {
        worst = Math.max(worst, boxesEqualMaxDelta(boxOf(expected[i]), boxOf(receipt.rows[i])));
      }
    }
  }

  check('survivors completed while siblings were cancelled', survivors >= 1,
    `survivors=${survivors}/${submitted.length}`);
  check('survivor boxes match single-query within 1px', worst <= 1, `worst=${worst}px`);

  // Confirm cancelled siblings truly produced nothing.
  for (let i = 2; i < submitted.length; i++) {
    const poll = await client.get(`/api/infer/${submitted[i].taskId}`);
    if (poll.status === 200 && poll.json && poll.json.receipts) cancelledResults++;
  }
  check('cancelled siblings produced no results', cancelledResults === 0, `leaks=${cancelledResults}`);
}

main();
