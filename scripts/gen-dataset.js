#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const config = require('../src/config');
const { buildSpecs, datasetPaths } = require('../src/dataset');
const { encodeGrayPng } = require('../src/png');

const FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf';
const FONT_BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf';

function renderPng(spec, outPath) {
  const lines = [
    ['text', 40, 70, FONT_BOLD, 26, 0, spec.store],
    ['text', 46, 104, FONT, 15, 0, `RECEIPT ${spec.code}`],
    ['text', 46, 128, FONT, 15, 0, 'DATE 2026-12-12   TIME 09:41   LANE 03'],
    ['line', 40, spec.headerRuleY, 680, spec.headerRuleY],
    ['text', 46, 152, FONT, 13, 0, 'LINE  DESCRIPTION                      AMOUNT']
  ];

  for (const item of spec.items) {
    const x = item.labelBox.x0;
    lines.push(['text', x, item.baseline, FONT, 17, 0, item.lineNo]);
    lines.push(['text', x + 52, item.baseline, FONT, 17, 0, item.name]);
    lines.push(['text', 566, item.baseline, FONT, 17, 0, item.price.toFixed(2)]);
    lines.push(['line', 40, item.ruleY, 680, item.ruleY]);
  }

  const footerY = spec.items[spec.items.length - 1].ruleY + 52;
  lines.push(['text', 46, footerY, FONT_BOLD, 17, 0, `TOTAL ${(spec.items.reduce((a, b) => a + b.price, 0)).toFixed(2)}`]);
  lines.push(['text', 46, footerY + 30, FONT, 14, 0, `THANK YOU - ${spec.code}`]);

  const args = ['-size', `${spec.width}x${spec.height}`, 'xc:white'];
  for (const entry of lines) {
    if (entry[0] === 'text') {
      const [, x, y, font, size, gravity, label] = entry;
      args.push('-font', font, '-pointsize', String(size), '-fill', '#161616',
        '-gravity', 'NorthWest', '-annotate', `+${x}+${y - size}`, label);
    } else {
      const [, x0, y0, x1, y1] = entry;
      args.push('-stroke', 'none', '-fill', '#333333',
        '-draw', `rectangle ${x0},${y0} ${x1},${y0 + 1}`);
      void y1;
    }
  }
  args.push(outPath);

  execFileSync('convert', args, { stdio: 'pipe' });
}

// Downsample the rendered receipt to an 8-bit gray raster used by the detector.
function renderGray(spec, pngPath, grayPath) {
  const out = execFileSync('convert', [
    pngPath, '-colorspace', 'Gray', '-resize', '50%', '-depth', '8', 'gray:-'
  ], { maxBuffer: 64 * 1024 * 1024 });
  const srcW = Math.round(spec.width / 2);
  const srcH = Math.round(spec.height / 2);

  const width = Math.min(config.grayWidth, srcW);
  const height = Math.min(config.grayMaxHeight, srcH);
  const pixels = Buffer.alloc(width * height);

  for (let y = 0; y < height; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / width));
      pixels[y * width + x] = out[sy * srcW + sx];
    }
  }

  fs.writeFileSync(grayPath, Buffer.concat([
    Buffer.from('RSG1'),
    (() => { const b = Buffer.alloc(8); b.writeUInt32LE(width, 0); b.writeUInt32LE(height, 4); return b; })(),
    pixels
  ]));

  return { width, height };
}

function main() {
  fs.mkdirSync(config.datasetDir, { recursive: true });
  const specs = buildSpecs();

  for (const spec of specs) {
    const paths = datasetPaths(spec.id);
    if (!fs.existsSync(paths.png)) renderPng(spec, paths.png);
    const gray = renderGray(spec, paths.png, paths.gray);
    spec.gray = gray;
  }

  fs.writeFileSync(config.manifestPath, JSON.stringify({ version: 1, receipts: specs }, null, 0));
  console.log(`generated ${specs.length} receipts into ${config.datasetDir}`);
}

main();
