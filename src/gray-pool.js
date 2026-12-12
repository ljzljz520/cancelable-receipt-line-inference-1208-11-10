'use strict';

const fs = require('fs');
const config = require('./config');
const { loadManifest, datasetPaths } = require('./dataset');

const MAGIC = 'RSG1';

// Loads every detection raster once into SharedArrayBuffers. Workers receive
// read-only views over the same memory, so sustained inference performs no file
// I/O and allocates no per-job buffers. This is the main lever that keeps RSS
// flat under load.
function buildSharedGrayPool() {
  const manifest = loadManifest();
  const byId = new Map();

  for (const receipt of manifest.receipts) {
    const raw = fs.readFileSync(datasetPaths(receipt.id).gray);
    if (raw.toString('ascii', 0, 4) !== MAGIC) throw new Error(`bad raster ${receipt.id}`);
    const width = raw.readUInt32LE(4);
    const height = raw.readUInt32LE(8);
    const pixels = raw.subarray(12);
    if (pixels.length !== width * height) throw new Error(`raster size mismatch ${receipt.id}`);

    const sab = new SharedArrayBuffer(width * height);
    new Uint8Array(sab).set(pixels);
    byId.set(receipt.id, { width, height, sab });
  }

  return { byId, receipts: manifest.receipts };
}

function poolBytes(pool) {
  let total = 0;
  for (const { width, height } of pool.byId.values()) total += width * height;
  return total;
}

module.exports = { buildSharedGrayPool, poolBytes };
