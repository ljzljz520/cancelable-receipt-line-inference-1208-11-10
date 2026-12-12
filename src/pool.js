'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const config = require('./config');

const WORKER_FILE = path.join(__dirname, 'worker.js');
const TOKEN = /^[A-Za-z0-9_-]{8,64}$/;

function validToken(token) {
  return typeof token === 'string' && TOKEN.test(token);
}

function abortReason() {
  const err = new Error('cancelled');
  err.name = 'AbortError';
  return err;
}

// One inference seat: a long-lived worker thread plus a bounded queue. A seat
// runs exactly one job at a time; queued jobs can still be cancelled before they
// start. Workers receive the shared raster table once and never load files under
// steady-state load, so per-job allocation (and RSS growth) stays flat.
class Seat {
  constructor(sharedRasterTable, index) {
    this.index = index;
    this.id = `seat-${index}`;
    this.sharedRasterTable = sharedRasterTable;
    this.worker = null;
    this.current = null;
    this.queue = [];
    this.completed = 0;
    this.cancelledRun = 0;
    this.cancelledQueued = 0;
    this.restarting = false;
    this.startWorker(sharedRasterTable);
  }

  startWorker(sharedRasterTable) {
    const worker = new Worker(WORKER_FILE, {
      stdout: false,
      stderr: false,
      workerData: sharedRasterTable,
      resourceLimits: { maxOldGenerationSizeMb: config.workerHeapMb }
    });
    worker.unref();
    worker.on('message', (msg) => this.onWorkerMessage(msg));
    worker.on('error', (err) => this.failAll(`worker error: ${err && err.message}`));
    worker.on('exit', (code) => {
      if (this.worker === worker && !this.restarting && code !== 0) {
        this.failAll(`worker exited with ${code}`);
      }
    });
    this.worker = worker;
  }

  onWorkerMessage(msg) {
    const job = this.current;
    if (!job || msg.taskId !== job.taskId) return; // stale message from a cancelled job

    if (msg.type === 'done') {
      this.current = null;
      this.completed++;
      job.resolve(msg.rows);
      this.pump();
      return;
    }

    if (msg.type === 'cancelled') {
      this.current = null;
      this.cancelledRun++;
      job.reject(abortReason());
      this.pump();
      return;
    }

    if (msg.type === 'error') {
      this.current = null;
      job.reject(new Error(msg.message || 'worker failure'));
      this.pump();
    }
  }

  failAll(reason) {
    const job = this.current;
    this.current = null;
    if (job) job.reject(new Error(reason));
    while (this.queue.length) this.queue.shift().reject(new Error(reason));
    if (!this.worker) return;
    this.restarting = true;
    const old = this.worker;
    this.worker = null;
    old.terminate().finally(() => {
      this.restarting = false;
      this.startWorker(this.sharedRasterTable);
    });
  }

  enqueue(task) {
    this.queue.push(task);
    this.pump();
  }

  pump() {
    if (!this.worker) return;
    while (!this.current && this.queue.length) {
      const task = this.queue.shift();
      if (task.cancelled) {
        this.cancelledQueued++;
        task.reject(abortReason());
        continue;
      }
      this.current = task;
      this.worker.postMessage({
        type: 'infer',
        taskId: task.taskId,
        seatId: this.id,
        token: task.token,
        items: task.items
      });
    }
  }

  cancel(taskId) {
    if (this.current && this.current.taskId === taskId) {
      if (!this.current.cancelled) {
        this.current.cancelled = true;
        this.worker.postMessage({ type: 'abort', taskId });
      }
      return 'running';
    }
    const idx = this.queue.findIndex((t) => t.taskId === taskId);
    if (idx >= 0) {
      const [task] = this.queue.splice(idx, 1);
      task.cancelled = true;
      task.reject(abortReason());
      this.cancelledQueued++;
      return 'queued';
    }
    return null;
  }

  stats() {
    return {
      id: this.id,
      queued: this.queue.length,
      running: this.current ? this.current.taskId : null,
      completed: this.completed,
      cancelledRun: this.cancelledRun,
      cancelledQueued: this.cancelledQueued
    };
  }

  settle() {
    if (!this.worker) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 500);
      const onMsg = (msg) => {
        if (msg && msg.type === 'settled' && msg.seatId === this.id) {
          clearTimeout(timer);
          this.worker.off('message', onMsg);
          resolve();
        }
      };
      this.worker.on('message', onMsg);
      this.worker.postMessage({ type: 'settle', seatId: this.id });
    });
  }

  shutdown() {
    if (this.worker) this.worker.terminate();
    this.worker = null;
  }
}

class SeatPool {
  constructor(sharedRasterTable, count = config.seatCount) {
    this.sharedRasterTable = sharedRasterTable;
    this.seats = Array.from({ length: count }, (_, i) => new Seat(sharedRasterTable, i));
    this.byTask = new Map();
    this.maxInFlight = count * config.seatQueueMax;
  }

  submit({ taskId, token, items }) {
    if (!validToken(token)) {
      const err = new Error('token must be 8-64 chars of [A-Za-z0-9_-]');
      err.code = 'BAD_TOKEN';
      return Promise.reject(err);
    }
    if (this.byTask.size >= this.maxInFlight) {
      const err = new Error('inference queue full');
      err.code = 'OVERLOADED';
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      const task = { taskId, token, items, cancelled: false, resolve, reject };
      this.byTask.set(taskId, task);
      const seat = this.seats.reduce((best, s) => {
        const load = s.queue.length + (s.current ? 1 : 0);
        const bestLoad = best.queue.length + (best.current ? 1 : 0);
        return load < bestLoad ? s : best;
      }, this.seats[0]);
      seat.enqueue(task);
    });
  }

  // Idempotent: "not_found" covers tasks that already finished or were cancelled.
  cancel(taskId) {
    const task = this.byTask.get(taskId);
    if (!task) return { status: 'not_found' };
    task.cancelled = true;
    let where = null;
    for (const seat of this.seats) {
      where = seat.cancel(taskId);
      if (where) break;
    }
    if (!where) {
      task.reject(abortReason());
      where = 'pending';
    }
    this.byTask.delete(taskId);
    return { status: 'cancelled', where };
  }

  claim(taskId) {
    const task = this.byTask.get(taskId);
    if (!task) return false;
    this.byTask.delete(taskId);
    return true;
  }

  inFlight() {
    return this.byTask.size;
  }

  canAccept() {
    return this.byTask.size < this.maxInFlight;
  }

  stats() {
    return {
      seats: this.seats.map((s) => s.stats()),
      inFlight: this.byTask.size
    };
  }

  async settle() {
    await Promise.all(this.seats.map((s) => s.settle()));
  }

  async shutdown() {
    await Promise.all(this.seats.map(async (s) => s.shutdown()));
  }
}

module.exports = { SeatPool, validToken };
