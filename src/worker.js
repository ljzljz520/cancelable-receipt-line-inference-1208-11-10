'use strict';

const { parentPort, workerData } = require('worker_threads');

const config = require('./config');
const detector = require('./detector');
const { mallocTrim } = require('./trim');

// Worker receives the shared raster table once; every receipt's pixels are a
// read-only view over SharedArrayBuffer memory owned by the main thread.
const { rasters, receipts } = workerData;
const byId = new Map();

for (const receipt of receipts) {
  const shared = rasters[receipt.id];
  byId.set(receipt.id, {
    id: receipt.id,
    width: receipt.width,
    height: receipt.height,
    raster: {
      width: shared.width,
      height: shared.height,
      pixels: new Uint8Array(shared.sab)
    }
  });
}

function abortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

// Burn a little CPU inside every stage so cancellation can land mid-inference,
// not just between jobs.
function inferencePadding() {
  let acc = 0;
  for (let i = 0; i < 4096 * config.inferenceCostLoop; i++) acc = (acc + i * 2654435761) >>> 0;
  return acc;
}

function runStages(receipt, jobToken) {
  return new Promise((resolve, reject) => {
    const { raster } = receipt;
    const scaleX = receipt.width / raster.width;
    const scaleY = receipt.height / raster.height;
    let stage = 0;
    let rowInk = null;
    let rules = null;

    const step = () => {
      if (jobToken.cancelled) return reject(abortError());

      try {
        if (stage === 0) {
          inferencePadding();
          rowInk = detector.projectRows(raster);
        } else if (stage === 1) {
          inferencePadding();
          rules = detector.findRules(rowInk, raster.height, raster.width);
        } else {
          inferencePadding();
          const boxes = detector.buildBoxes(raster, rules, scaleX, scaleY);
          return resolve({
            receiptId: receipt.id,
            width: receipt.width,
            height: receipt.height,
            rows: boxes.map((box) => ({
              row: box.rowIndex,
              box: [box.x0, box.y0, box.x1, box.y1],
              confidence: Number(box.confidence.toFixed(3))
            }))
          });
        }
        stage++;
        setTimeout(step, config.stageYieldMs);
      } catch (err) {
        reject(err);
      }
    };

    setTimeout(step, 0);
  });
}

const inFlight = new Map();

parentPort.on('message', async (msg) => {
  if (!msg) return;
  const { type, taskId, seatId, items, token } = msg;

  if (type === 'abort' && taskId) {
    const jobToken = inFlight.get(taskId);
    if (jobToken) jobToken.cancelled = true;
    return;
  }

  // After a load phase, release committed heap and malloc arenas so the process
  // returns to a quiescent footprint instead of its high-water mark.
  if (type === 'settle') {
    for (let i = 0; i < 3; i++) {
      if (typeof global.gc === 'function') global.gc();
      mallocTrim();
    }
    parentPort.postMessage({ type: 'settled', seatId });
    return;
  }

  if (type !== 'infer' || !taskId) return;

  const jobToken = { cancelled: false };
  inFlight.set(taskId, jobToken);

  try {
    const rows = [];
    for (const item of items) {
      if (jobToken.cancelled) throw abortError();
      const receipt = byId.get(item);
      if (!receipt) throw new Error(`unknown receipt ${item}`);
      rows.push(await runStages(receipt, jobToken));
    }
    if (jobToken.cancelled) throw abortError();
    parentPort.postMessage({ type: 'done', taskId, seatId, token, rows });
    // Return freed arenas to the OS between jobs so a worker's footprint does
    // not ratchet up across thousands of inferences.
    mallocTrim();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      parentPort.postMessage({ type: 'cancelled', taskId, seatId, token });
    } else {
      parentPort.postMessage({ type: 'error', taskId, seatId, token, message: String(err && err.message || err) });
    }
  } finally {
    inFlight.delete(taskId);
  }
});
