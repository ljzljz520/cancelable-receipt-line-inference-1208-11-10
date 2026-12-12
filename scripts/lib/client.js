'use strict';

const http = require('http');

class Client {
  constructor(base) {
    this.base = base;
  }

  request(method, path, body) {
    return new Promise((resolve, reject) => {
      const url = new URL(this.base + path);
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
        agent: false
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
          resolve({ status: res.statusCode, json, text });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  get(path) { return this.request('GET', path); }
  post(path, body) { return this.request('POST', path, body); }
}

function token(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitResult(client, taskId, { timeoutMs = 30000, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { status, json } = await client.get(`/api/infer/${taskId}`);
    if (status === 200 && json && json.receipts) return { state: 'done', body: json };
    if (status === 200 && json && json.status === 'cancelled') return { state: 'cancelled', body: json };
    if (status === 404) return { state: 'missing', body: json };
    await sleep(intervalMs);
  }
  return { state: 'timeout', body: null };
}

module.exports = { Client, waitResult, sleep, token };
