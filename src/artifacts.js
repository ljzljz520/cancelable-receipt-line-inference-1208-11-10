'use strict';

const fs = require('fs');
const path = require('path');
const config = require('./config');

// Official results are journaled as JSONL. A record is only appended after the
// job is completed and un-cancelled; streams are capped and rotated so the
// journal can never accumulate across a long soak.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ARCHIVES = 2;

class ArtifactLog {
  constructor(dir = config.varDir) {
    this.dir = dir;
    this.file = path.join(dir, 'results.jsonl');
    this.fd = null;
    this.bytes = 0;
    this.records = 0;
    this.rotations = 0;
    this.open();
  }

  open() {
    fs.mkdirSync(this.dir, { recursive: true });
    try {
      this.bytes = fs.statSync(this.file).size;
    } catch {
      this.bytes = 0;
    }
    this.fd = fs.openSync(this.file, 'a');
  }

  rotate() {
    if (this.fd !== null) fs.closeSync(this.fd);
    for (let i = MAX_ARCHIVES - 1; i >= 1; i--) {
      const from = `${this.file}.${i}`;
      const to = `${this.file}.${i + 1}`;
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
    if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.1`);
    this.bytes = 0;
    this.rotations++;
    this.open();
  }

  append(record) {
    const line = Buffer.from(JSON.stringify(record) + '\n');
    if (this.bytes + line.length > MAX_BYTES) this.rotate();
    fs.writeSync(this.fd, line);
    this.bytes += line.length;
    this.records++;
  }

  stats() {
    return { records: this.records, bytes: this.bytes, rotations: this.rotations, file: this.file };
  }

  close() {
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }
}

module.exports = { ArtifactLog, MAX_BYTES, MAX_ARCHIVES };
