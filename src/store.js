'use strict';

const config = require('./config');

// LRU of finished results with hard byte and entry caps. Purely in-memory so a
// soak run cannot grow the heap without bound.
class ResultStore {
  constructor(maxEntries = config.resultEntries, maxBytes = config.resultBytes) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.map = new Map();
    this.bytes = 0;
    this.evictions = 0;
  }

  put(taskId, envelope) {
    const buf = Buffer.from(JSON.stringify(envelope));
    if (this.map.has(taskId)) {
      this.bytes -= this.map.get(taskId).length;
      this.map.delete(taskId);
    }
    this.map.set(taskId, buf);
    this.bytes += buf.length;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      const old = this.map.get(oldest);
      this.bytes -= old.length;
      this.map.delete(oldest);
      this.evictions++;
    }
  }

  get(taskId) {
    const buf = this.map.get(taskId);
    if (!buf) return null;
    this.map.delete(taskId);
    this.map.set(taskId, buf);
    return buf;
  }

  delete(taskId) {
    const buf = this.map.get(taskId);
    if (!buf) return false;
    this.bytes -= buf.length;
    this.map.delete(taskId);
    return true;
  }

  stats() {
    return { entries: this.map.size, bytes: this.bytes, evictions: this.evictions, maxEntries: this.maxEntries, maxBytes: this.maxBytes };
  }
}

module.exports = { ResultStore };
