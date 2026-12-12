'use strict';

const fs = require('fs');
const path = require('path');
const config = require('./config');

const BRANDS = [
  'NORTHFIELD', 'GREENROW', 'BLUEPINE', 'HARBOR', 'CEDAR',
  'MAPLE', 'SUNCREST', 'RIVERBEND', 'OAKLINE', 'STONEGATE',
  'CLEARWATER', 'HILLSIDE', 'LANTERN', 'MERIDIAN', 'PRAIRIE',
  'QUARRY', 'SUMMIT', 'TIDELINE', 'UPLAND', 'WESTBROOK'
];
const ITEMS = [
  'MILK 1L', 'SOUR CREAM 400G', 'ROLLED OATS 900G', 'SPARKLING WATER 6PK',
  'OLIVE OIL 500ML', 'SOURDOUGH LOAF', 'CHEDDAR BLOCK 250G', 'GREEK YOGURT 500G',
  'ALMONDS 300G', 'COLD BREW 750ML', 'RICE 2KG', 'FREE RANGE EGGS 12CT'
];
const VARIANTS = ['', 'LIGHT', 'FAMILY'];
const STORES = [
  'NORTHSIDE MARKET', 'HARBOR FRESH', 'CEDAR CO-OP', 'SUNCREST GROCERY',
  'RIVERBEND FOODS', 'OAKLINE MART', 'STONEGATE SUPPLIES', 'PRAIRIE PANTRY',
  'SUMMIT GOODS', 'WESTBROOK DEPOT'
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(list, rand) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function buildSpecs() {
  const rand = mulberry32(0x20261212);
  const catalog = [];
  for (const brand of BRANDS) {
    for (const item of ITEMS) {
      for (const variant of VARIANTS) {
        catalog.push(variant ? `${brand} ${item} ${variant}` : `${brand} ${item}`);
      }
    }
  }
  const names = shuffled(catalog, rand);
  const receipts = [];

  for (let i = 0; i < 90; i++) {
    const seq = i + 1;
    const height = 940 + (i % 4) * 20;
    const verticalJitter = ((i * 5) % 7) - 3;      // -3..3 px
    const horizontalJitter = ((i * 3) % 5) - 2;    // -2..2 px
    const items = [];

    for (let k = 0; k < 8; k++) {
      const lineNo = String(k + 1).padStart(3, '0');
      const name = names[i * 8 + k];
      const priceCents = 129 + ((i * 137 + k * 89) % 3400);
      const baseline = 190 + verticalJitter + k * 44;
      const textX = 46 + horizontalJitter;

      items.push({
        lineNo,
        name,
        price: priceCents / 100,
        baseline,
        ruleY: baseline + 10,
        labelBox: { x0: textX, y0: baseline - 16, x1: 680, y1: baseline + 2 }
      });
    }

    receipts.push({
      id: `R${String(seq).padStart(4, '0')}`,
      seq,
      code: `RC-${String(seq).padStart(4, '0')}-${((seq * 7919) % 9973).toString().padStart(4, '0')}`,
      store: STORES[i % STORES.length],
      width: 720,
      height,
      headerRuleY: 160,
      verticalJitter,
      horizontalJitter,
      items
    });
  }

  return receipts;
}

function loadManifest() {
  if (!fs.existsSync(config.manifestPath)) {
    throw new Error(`dataset manifest missing at ${config.manifestPath}; run npm run gen`);
  }
  return JSON.parse(fs.readFileSync(config.manifestPath, 'utf8'));
}

function datasetPaths(id) {
  return {
    png: path.join(config.datasetDir, `${id}.png`),
    gray: path.join(config.datasetDir, `${id}.gray`)
  };
}

module.exports = { buildSpecs, loadManifest, datasetPaths, mulberry32 };
