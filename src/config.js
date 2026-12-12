'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VAR = path.join(ROOT, 'var');

module.exports = {
  root: ROOT,
  varDir: VAR,
  datasetDir: path.join(VAR, 'dataset'),
  manifestPath: path.join(VAR, 'dataset', 'manifest.json'),
  webDir: path.join(ROOT, 'web'),

  port: Number(process.env.PORT || 7800),
  host: '127.0.0.1',

  seatCount: Number(process.env.SEAT_COUNT || 4),

  maxBatch: 32,
  seatQueueMax: 96,
  resultBytes: Number(process.env.RESULT_BYTES || 512 * 1024),
  resultEntries: Number(process.env.RESULT_ENTRIES || 32),

  // Detection raster: PNG is 720px wide, source raster is half-size.
  grayWidth: 360,
  grayMaxHeight: 500,

  // Worker isolate heap cap. Keeping it small stops each seat's committed heap
  // from growing into a large high-water mark that never returns to the OS.
  workerHeapMb: Number(process.env.WORKER_HEAP_MB || 24),

  // Milliseconds a worker yields between pipeline stages so cancellation is deliverable mid-inference.
  stageYieldMs: Number(process.env.STAGE_YIELD_MS || 1),
  cancelGraceMs: 4000,

  inferenceCostLoop: Number(process.env.INFERENCE_COST_LOOP || 2)
};
