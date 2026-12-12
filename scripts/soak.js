#!/usr/bin/env node
'use strict';

// Soak + leak check. Pins the server and load generator to two cores, drives a
// sustained request rate, stops, lets the process settle, and measures net RSS.
// Threshold is deliberately strict (24 MiB net growth after load stops).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Client, waitResult, sleep, token } = require('./lib/client');
const { tunedEnv } = require('./lib/env');

const PORT = Number(process.env.SOAK_PORT || 7812);
const BASE = `http://127.0.0.1:${PORT}`;
const CPS = Number(process.env.SOAK_CPS || 35);
const DURATION_S = Number(process.env.SOAK_SECONDS || 300);
const MEM_LIMIT_MIB = Number(process.env.SOAK_MEM_LIMIT_MIB || 24);
const CORES = process.env.SOAK_CORES || '0,1';
const SAMPLE_MS = 5000;
const VAR = path.join(__dirname, '..', 'var');

function readRssKb(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

function sampleHeap(pid) {
  // Trigger nothing; just read /proc. Node's own heap metrics come from /api/stats.
  return readRssKb(pid);
}

async function main() {
  const cores = CORES.split(',').map((c) => c.trim()).join(',');
  const serverProc = spawn('taskset', ['-c', cores, process.execPath, path.join(__dirname, '..', 'src', 'server.js')], {
    env: tunedEnv({ PORT: String(PORT) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  serverProc.stdout.on('data', (d) => { serverLog += d; });
  serverProc.stderr.on('data', (d) => { serverLog += d; });

  const client = new Client(BASE);
  try {
    await waitHealthy(client, 40);
    console.log(`soak: server pid=${serverProc.pid} cores=${cores} target=${CPS} rps for ${DURATION_S}s`);

    const dataset = (await client.get('/api/dataset')).json.receipts;
    const ids = dataset.map((r) => r.id);

    // Warm up the caches and JIT, then measure a settled baseline.
    await warmup(client, ids);
    await sleep(2000);
    const baselineRssKb = readRssKb(serverProc.pid);
    const baseStats = (await client.get('/api/stats')).json;
    console.log(`baseline rss=${(baselineRssKb / 1024).toFixed(1)} MiB heap=${(baseStats.memory.heapUsed / 1048576).toFixed(1)} MiB`);

    const counters = await runLoad(client, ids, { cps: CPS, durationS: DURATION_S });
    console.log(`load issued: ${counters.issued} tasks (${(counters.issued / DURATION_S).toFixed(1)}/s), ` +
      `completed=${counters.completed}, cancelled=${counters.cancelled}, errors=${counters.errors}`);

    // Stop load, drain in-flight work, then ask the server to release committed
    // heap / malloc arenas before measuring the quiescent footprint.
    await drain(client, 30000);
    await client.post('/api/settle', {});
    await sleep(2000);
    await client.post('/api/settle', {});
    await sleep(2000);
    const afterRssKb = readRssKb(serverProc.pid);
    const afterStats = (await client.get('/api/stats')).json;
    const netMiB = (afterRssKb - baselineRssKb) / 1024;

    console.log(`after-load rss=${(afterRssKb / 1024).toFixed(1)} MiB heap=${(afterStats.memory.heapUsed / 1048576).toFixed(1)} MiB`);
    console.log(`net RSS growth = ${netMiB.toFixed(2)} MiB (limit ${MEM_LIMIT_MIB} MiB)`);
    console.log(`store=${JSON.stringify(afterStats.store)} artifact=${JSON.stringify(afterStats.artifacts)}`);

    const pass = netMiB < MEM_LIMIT_MIB;
    console.log(`${pass ? 'PASS' : 'FAIL'} soak memory`);
    if (!pass) process.exitCode = 1;
  } catch (err) {
    console.error('soak failed:', err);
    console.error(serverLog.slice(-4000));
    process.exitCode = 1;
  } finally {
    serverProc.kill('SIGTERM');
    await sleep(400);
    serverProc.kill('SIGKILL');
  }
}

async function waitHealthy(client, attempts) {
  for (let i = 0; i < attempts; i++) {
    try {
      const { status } = await client.get('/api/health');
      if (status === 200) return;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('server did not become healthy');
}

async function warmup(client, ids) {
  for (let i = 0; i < 20; i++) {
    const chunk = ids.slice(0, 32);
    const { json } = await client.post('/api/infer', { items: chunk, token: token('warm') });
    await waitResult(client, json.taskId, { timeoutMs: 20000 });
  }
}

// Open-loop generator: issue submissions at a fixed rate on one core's worth of
// event loop, polling and occasional cancellations included.
async function runLoad(client, ids, { cps, durationS }) {
  const start = Date.now();
  const end = start + durationS * 1000;
  const interval = 1000 / cps;
  const counters = { issued: 0, completed: 0, cancelled: 0, errors: 0 };
  const pending = new Set();
  let next = start;

  const track = (taskId, items) => {
    const p = (async () => {
      const { state } = await waitResult(client, taskId, { timeoutMs: 60000, intervalMs: 120 });
      if (state === 'done') counters.completed++;
      else if (state === 'cancelled') counters.cancelled++;
      else counters.errors++;
    })().finally(() => pending.delete(p));
    pending.add(p);
  };

  while (Date.now() < end) {
    next += interval;
    const now = Date.now();
    if (next > now) await sleep(Math.min(next - now, interval));

    const size = 1 + Math.floor(Math.random() * 32);
    const offset = Math.floor(Math.random() * (ids.length - size));
    const chunk = ids.slice(offset, offset + size);
    try {
      const { status, json } = await client.post('/api/infer', { items: chunk, token: token('soak') });
      if (status !== 202) { counters.errors++; continue; }
      counters.issued++;
      const taskId = json.taskId;
      track(taskId, chunk);

      // ~10% of submissions are cancelled mid-flight.
      if (Math.random() < 0.1) {
        setTimeout(() => {
          client.post(`/api/infer/${taskId}/cancel`).catch(() => {});
        }, Math.random() * 40);
      }
    } catch {
      counters.errors++;
    }
  }

  // Let outstanding tasks finish so the next phase measures a quiescent process.
  await Promise.allSettled([...pending]);
  return counters;
}

async function drain(client, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { json } = await client.get('/api/stats');
    if (json && json.pool && json.pool.inFlight === 0) return;
    await sleep(200);
  }
}

main();
