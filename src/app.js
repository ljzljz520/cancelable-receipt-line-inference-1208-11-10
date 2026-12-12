'use strict';

const fsp = require('fs').promises;
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const config = require('./config');
const { loadManifest, datasetPaths } = require('./dataset');
const { buildSharedGrayPool, poolBytes } = require('./gray-pool');
const { SeatPool, validToken } = require('./pool');
const { ResultStore } = require('./store');
const { ArtifactLog } = require('./artifacts');
const { mallocTrim } = require('./trim');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8'
};

class Tombstones {
  constructor(cap = 512) { this.cap = cap; this.map = new Map(); }
  add(id, value) {
    this.map.set(id, value);
    while (this.map.size > this.cap) this.map.delete(this.map.keys().next().value);
  }
  get(id) { return this.map.get(id); }
}

function createApp(overrides = {}) {
  const manifest = loadManifest();
  const receipts = new Map(manifest.receipts.map((r) => [r.id, r]));
  const grayPool = overrides.grayPool || buildSharedGrayPool();
  const rasterTable = {
    rasters: Object.fromEntries(
      [...grayPool.byId.entries()].map(([id, v]) => [id, { width: v.width, height: v.height, sab: v.sab }])
    ),
    receipts: grayPool.receipts.map((r) => ({ id: r.id, width: r.width, height: r.height }))
  };
  const pool = overrides.pool || new SeatPool(rasterTable, config.seatCount);
  const store = overrides.store || new ResultStore();
  const artifacts = overrides.artifacts || new ArtifactLog(config.varDir);
  const tombstones = new Tombstones();
  const counters = { submitted: 0, committed: 0, cancelled: 0, failed: 0, rejected: 0 };

  // Periodically hand freed arenas back to the OS so RSS tracks live data, not
  // the high-water mark of transient response buffers.
  const trimTimer = setInterval(mallocTrim, 2000);
  trimTimer.unref();

  function send(res, status, body, headers = {}) {
    const isBuffer = Buffer.isBuffer(body);
    const payload = isBuffer ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, {
      'content-type': isBuffer ? 'application/octet-stream' : 'application/json; charset=utf-8',
      'content-length': payload.length,
      'cache-control': 'no-store',
      ...headers
    });
    res.end(payload);
  }

  async function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          reject(Object.assign(new Error('body too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch {
          reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  async function serveStatic(res, relPath) {
    const safe = path.normalize(relPath).replace(/^([.][.][/\\])+/, '');
    const full = path.join(config.webDir, safe);
    if (!full.startsWith(config.webDir)) return send(res, 403, { error: 'forbidden' });
    try {
      const data = await fsp.readFile(full);
      send(res, 200, data, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
    } catch {
      send(res, 404, { error: 'not found' });
    }
  }

  function commit(taskId, token, rows) {
    const envelope = {
      taskId,
      token,
      createdAt: new Date().toISOString(),
      receipts: rows
    };
    store.put(taskId, envelope);
    const digest = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
    artifacts.append({
      taskId,
      token,
      ts: envelope.createdAt,
      receiptCount: rows.length,
      rowCount: rows.reduce((a, r) => a + r.rows.length, 0),
      digest
    });
    counters.committed++;
  }

  async function handleInfer(req, res) {
    const body = await readJson(req);
    const items = Array.isArray(body.items) ? body.items : null;
    const token = body.token;

    if (!items || items.length === 0 || items.length > config.maxBatch) {
      counters.rejected++;
      return send(res, 400, { error: `items must be an array of 1..${config.maxBatch}` });
    }
    if (!validToken(token)) {
      counters.rejected++;
      return send(res, 400, { error: 'token must be 8-64 chars of [A-Za-z0-9_-]' });
    }
    for (const id of items) {
      if (typeof id !== 'string' || !receipts.has(id)) {
        counters.rejected++;
        return send(res, 400, { error: `unknown receipt: ${String(id)}` });
      }
    }

    if (!pool.canAccept()) {
      counters.rejected++;
      return send(res, 429, { error: 'inference queue full, retry shortly' });
    }

    const taskId = crypto.randomUUID();
    counters.submitted++;

    pool.submit({ taskId, token, items: items.slice() }).then((rows) => {
      // Atomic commit gate: claim() removes the task from the live map. A cancel
      // that already ran removed it first, so claim fails and nothing is written.
      if (!pool.claim(taskId)) return;
      commit(taskId, token, rows);
    }).catch((err) => {
      if (err && (err.name === 'AbortError' || err.code === 'BAD_TOKEN')) return;
      if (err && err.code === 'OVERLOADED') {
        counters.rejected++;
        return;
      }
      if (pool.claim(taskId)) counters.failed++;
    });

    send(res, 202, { taskId, status: 'accepted' });
  }

  async function handleCancel(res, taskId) {
    const stored = store.get(taskId);
    if (stored) return send(res, 200, { taskId, status: 'already_completed' });
    const result = pool.cancel(taskId);
    if (result.status === 'cancelled') {
      tombstones.add(taskId, { status: 'cancelled', where: result.where, at: Date.now() });
      counters.cancelled++;
      return send(res, 200, { taskId, status: 'cancelled', where: result.where });
    }
    const existing = tombstones.get(taskId);
    if (existing) return send(res, 200, { taskId, ...existing });
    return send(res, 404, { taskId, status: 'not_found' });
  }

  async function handlePoll(res, taskId) {
    const stored = store.get(taskId);
    if (stored) {
      return send(res, 200, stored, { 'content-type': 'application/json; charset=utf-8' });
    }
    if (pool.byTask.has(taskId)) return send(res, 202, { taskId, status: 'pending' });
    const tomb = tombstones.get(taskId);
    if (tomb) return send(res, 200, { taskId, ...tomb });
    return send(res, 404, { taskId, status: 'unknown' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const { pathname } = url;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return serveStatic(res, 'index.html');
      }
      if (req.method === 'GET' && pathname.startsWith('/static/')) {
        return serveStatic(res, pathname.slice('/static/'.length));
      }
      if (req.method === 'GET' && pathname === '/api/health') {
        return send(res, 200, { ok: true, uptimeMs: Math.round(process.uptime() * 1000) });
      }
      if (req.method === 'GET' && pathname === '/api/dataset') {
        const list = manifest.receipts.map((r) => ({
          id: r.id, width: r.width, height: r.height, rowCount: r.items.length,
          store: r.store, code: r.code,
          items: r.items.map((item) => ({ lineNo: item.lineNo, name: item.name, price: item.price }))
        }));
        return send(res, 200, { receipts: list });
      }
      if (req.method === 'GET' && pathname.startsWith('/api/image/')) {
        const id = decodeURIComponent(pathname.slice('/api/image/'.length));
        if (!receipts.has(id)) return send(res, 404, { error: 'unknown receipt' });
        const png = await fsp.readFile(datasetPaths(id).png);
        return send(res, 200, png, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' });
      }
      if (req.method === 'POST' && pathname === '/api/infer') {
        return await handleInfer(req, res);
      }
      if (req.method === 'POST' && pathname.startsWith('/api/infer/') && pathname.endsWith('/cancel')) {
        const taskId = decodeURIComponent(pathname.slice('/api/infer/'.length, -'/cancel'.length));
        return await handleCancel(res, taskId);
      }
      if (req.method === 'GET' && pathname.startsWith('/api/infer/')) {
        const taskId = decodeURIComponent(pathname.slice('/api/infer/'.length));
        return await handlePoll(res, taskId);
      }
      if (req.method === 'POST' && pathname === '/api/settle') {
        for (let i = 0; i < 3; i++) {
          if (typeof global.gc === 'function') global.gc();
          mallocTrim();
        }
        await pool.settle();
        mallocTrim();
        return send(res, 200, { ok: true, memory: process.memoryUsage() });
      }
      if (req.method === 'GET' && pathname === '/api/stats') {
        const mem = process.memoryUsage();
        return send(res, 200, {
          counters,
          pool: pool.stats(),
          store: store.stats(),
          artifacts: artifacts.stats(),
          memory: {
            rss: mem.rss,
            heapUsed: mem.heapUsed,
            heapTotal: mem.heapTotal,
            external: mem.external,
            arrayBuffers: mem.arrayBuffers
          },
          rasters: { bytes: poolBytes(grayPool) }
        });
      }
      if (req.method === 'GET' && pathname === '/api/artifact') {
        return send(res, 404, { status: 'not_found' });
      }
      if (req.method === 'GET' && pathname.startsWith('/api/artifact/')) {
        const taskId = decodeURIComponent(pathname.slice('/api/artifact/'.length));
        const stored = store.get(taskId);
        if (!stored) return send(res, 404, { status: 'not_found' });
        return send(res, 200, stored);
      }

      send(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err && err.status ? err.status : 500;
      if (status >= 500) console.error('request failure:', err);
      send(res, status, { error: String(err && err.message || err) });
    }
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return { server, pool, store, artifacts, counters };
}

module.exports = { createApp };
