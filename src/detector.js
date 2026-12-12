'use strict';

const INK_THRESHOLD = 200;
const RULE_FRACTION = 0.5;

// Row projection: number of ink pixels per raster row.
function projectRows(gray, scratch) {
  const { width, height, pixels } = gray;
  const rowInk = scratch && scratch.length >= height ? scratch : new Uint32Array(height);
  for (let y = 0; y < height; y++) {
    let count = 0;
    let base = y * width;
    for (let x = 0; x < width; x++) {
      if (pixels[base + x] < INK_THRESHOLD) count++;
    }
    rowInk[y] = count;
  }
  return rowInk;
}

// Horizontal separators are the rows whose ink spans most of the receipt width.
function findRules(rowInk, height, width) {
  const minInk = Math.floor(width * RULE_FRACTION);
  const rules = [];
  let start = -1;

  for (let y = 0; y <= height; y++) {
    const isRule = y < height && rowInk[y] >= minInk;
    if (isRule && start === -1) start = y;
    if (!isRule && start !== -1) {
      rules.push((start + y - 1) / 2);
      start = -1;
    }
  }
  return rules;
}

// Column extent of the ink between two separator rows.
function bandColumns(gray, top, bottom) {
  const { width, height, pixels } = gray;
  const y0 = Math.max(0, Math.min(height - 1, top));
  const y1 = Math.max(y0, Math.min(height - 1, bottom));
  const columnInk = new Uint32Array(width);

  for (let y = y0; y <= y1; y++) {
    const base = y * width;
    for (let x = 0; x < width; x++) {
      if (pixels[base + x] < INK_THRESHOLD) columnInk[x]++;
    }
  }

  let first = -1;
  let last = -1;
  for (let x = 0; x < width; x++) {
    if (columnInk[x] > 0) {
      if (first === -1) first = x;
      last = x;
    }
  }
  if (first === -1) return null;
  return { first, last, ink: columnInk };
}

function buildBoxes(gray, ruleYs, scaleX, scaleY) {
  const boxes = [];
  for (let i = 0; i + 1 < ruleYs.length; i++) {
    const topRule = ruleYs[i];
    const bottomRule = ruleYs[i + 1];
    const bandTop = Math.round(topRule) + 1;
    const bandBottom = Math.round(bottomRule) - 1;
    if (bandBottom <= bandTop) continue;

    const columns = bandColumns(gray, bandTop, bandBottom);
    if (!columns) continue;

    const x0 = Math.round(columns.first * scaleX);
    const x1 = Math.round((columns.last + 1) * scaleX) - 1;
    const y0 = Math.round(bandTop * scaleY);
    const y1 = Math.round((bandBottom + 1) * scaleY) - 1;
    const coverage = columns.ink.reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0) / gray.width;

    boxes.push({
      rowIndex: boxes.length + 1,
      x0: Math.max(0, x0),
      y0: Math.max(0, y0),
      x1: Math.min(Math.round(gray.width * scaleX) - 1, x1),
      y1: Math.min(Math.round(gray.height * scaleY) - 1, y1),
      confidence: Math.min(0.999, 0.9 + coverage * 0.1)
    });
  }
  return boxes;
}

module.exports = { projectRows, findRules, buildBoxes, INK_THRESHOLD };
