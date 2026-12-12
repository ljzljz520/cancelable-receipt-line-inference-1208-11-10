'use strict';

const state = {
  receipts: [],
  activeReceiptId: null,
  result: null,          // { taskId, receiptId, rows }
  selectedIndex: null,
  taskId: null,
  running: false,
  token: 'ui-' + Math.random().toString(36).slice(2) + Date.now().toString(36)
};

const els = {
  list: document.getElementById('receipt-list'),
  img: document.getElementById('receipt-img'),
  canvas: document.getElementById('overlay'),
  viewer: document.getElementById('viewer'),
  rows: document.getElementById('row-list'),
  rowCount: document.getElementById('row-count'),
  empty: document.getElementById('result-empty'),
  runBtn: document.getElementById('run-btn'),
  cancelBtn: document.getElementById('cancel-btn'),
  batchSize: document.getElementById('batch-size'),
  seatCount: document.getElementById('seat-count'),
  taskState: document.getElementById('task-state'),
  datasetCount: document.getElementById('dataset-count'),
  viewerTitle: document.getElementById('viewer-title'),
  viewerMeta: document.getElementById('viewer-meta'),
  viewerHint: document.getElementById('viewer-hint')
};

function setState(text, cls) {
  els.taskState.textContent = text;
  els.taskState.className = 'state' + (cls ? ' ' + cls : '');
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const body = await res.json();
  return { status: res.status, body };
}

async function loadDataset() {
  const { body } = await fetchJson('/api/dataset');
  state.receipts = body.receipts;
  els.datasetCount.textContent = `${body.receipts.length} 张`;
  els.list.innerHTML = '';
  for (const receipt of body.receipts) {
    const li = document.createElement('li');
    li.dataset.id = receipt.id;
    li.innerHTML = `<span>${receipt.id}</span><span class="tag">${receipt.rowCount} 行</span>`;
    li.addEventListener('click', () => selectReceipt(receipt.id));
    els.list.appendChild(li);
  }
}

function selectReceipt(id) {
  state.activeReceiptId = id;
  for (const li of els.list.children) li.classList.toggle('active', li.dataset.id === id);
  const receipt = state.receipts.find((r) => r.id === id);
  els.img.src = `/api/image/${encodeURIComponent(id)}`;
  els.viewerTitle.textContent = id;
  els.viewerMeta.textContent = receipt ? `${receipt.width}×${receipt.height}` : '';
  els.img.onload = () => drawOverlay();
  state.selectedIndex = null;
  renderRows();
}

function activeRows() {
  if (!state.result) return [];
  const entry = state.result.receipts.find((r) => r.receiptId === state.activeReceiptId);
  return entry ? entry.rows : [];
}

function rowDescription(row) {
  const meta = state.receipts.find((r) => r.id === state.activeReceiptId);
  if (meta && meta.items && meta.items[row.row - 1]) return meta.items[row.row - 1].name;
  return `行 ${row.row}`;
}

function renderRows() {
  const rows = activeRows();
  els.rowCount.textContent = rows.length ? `${rows.length} 行` : '';
  els.rows.innerHTML = '';
  els.empty.style.display = state.result ? 'none' : 'block';

  rows.forEach((row, i) => {
    const li = document.createElement('li');
    li.dataset.index = String(i);
    li.innerHTML = `<span class="idx">${String(row.row).padStart(3, '0')}</span>` +
      `<span class="desc">${rowDescription(row)}</span>` +
      `<span class="amt">${row.confidence.toFixed(2)}</span>`;
    if (i === state.selectedIndex) li.classList.add('active');
    li.addEventListener('click', () => selectRow(i));
    els.rows.appendChild(li);
  });
}

function selectRow(index) {
  state.selectedIndex = index;
  renderRows();
  drawOverlay();
  scrollRowIntoView(index);
}

function rowRectsPx() {
  const img = els.img;
  const naturalW = img.naturalWidth || 1;
  const naturalH = img.naturalHeight || 1;
  const scale = els.viewer.clientWidth / naturalW;
  const rows = activeRows();
  return rows.map((row) => {
    const [x0, y0, x1, y1] = row.box;
    return {
      x: x0 * scale,
      y: y0 * scale,
      w: (x1 - x0 + 1) * scale,
      h: (y1 - y0 + 1) * scale,
      natural: row.box,
      scale
    };
  });
}

function drawOverlay() {
  const img = els.img;
  const canvas = els.canvas;
  const naturalW = img.naturalWidth;
  const naturalH = img.naturalHeight;
  if (!naturalW || !naturalH) return;

  const scale = els.viewer.clientWidth / naturalW;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(naturalW * scale * dpr);
  canvas.height = Math.round(naturalH * scale * dpr);
  canvas.style.width = `${naturalW * scale}px`;
  canvas.style.height = `${naturalH * scale}px`;
  els.viewer.style.width = `${naturalW * scale}px`;
  els.viewer.style.height = `${naturalH * scale}px`;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const rects = rowRectsPx();
  rects.forEach((rect, i) => {
    const active = i === state.selectedIndex;
    ctx.lineWidth = active ? 2.5 : 1;
    ctx.strokeStyle = active ? '#ffb454' : 'rgba(77,163,255,.55)';
    ctx.fillStyle = active ? 'rgba(255,180,84,.16)' : 'rgba(77,163,255,.07)';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1);

    if (active) {
      ctx.fillStyle = '#ffb454';
      ctx.font = '600 12px sans-serif';
      ctx.fillText(`#${i + 1}`, rect.x + 3, rect.y - 3);
    }
  });
}

function scrollRowIntoView(index) {
  const rects = rowRectsPx();
  const rect = rects[index];
  if (!rect) return;
  const wrap = els.viewer.parentElement;
  const top = els.viewer.offsetTop + rect.y;
  wrap.scrollTo({ top: Math.max(0, top - wrap.clientHeight / 2 + rect.h / 2), behavior: 'smooth' });
}

async function runBatch() {
  if (state.running) return;
  const batchSize = Number(els.batchSize.value);
  if (batchSize > state.receipts.length) {
    setState('样本不足', 'bad');
    return;
  }

  state.running = true;
  state.result = null;
  state.selectedIndex = null;
  els.runBtn.disabled = true;
  els.cancelBtn.disabled = false;
  setState('下发中…', 'running');
  renderRows();

  const items = state.receipts.slice(0, batchSize).map((r) => r.id);
  const { status, body } = await fetchJson('/api/infer', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items, token: state.token })
  });

  if (status !== 202) {
    finishRun('下发失败', 'bad');
    return;
  }

  state.taskId = body.taskId;
  setState('推理中…', 'running');

  const poll = async () => {
    const { status: s, body: b } = await fetchJson(`/api/infer/${state.taskId}`);
    if (state.result) return;
    if (s === 202) {
      setTimeout(poll, 80);
      return;
    }
    if (s === 200 && b.receipts) {
      state.result = b;
      setState('已完成', 'ok');
      const first = b.receipts[0];
      if (first) selectReceipt(first.receiptId);
      finishRun(null, null, true);
      return;
    }
    if (s === 200 && b.status === 'cancelled') {
      finishRun('已取消', 'bad');
      return;
    }
    finishRun('无结果', 'bad');
  };
  setTimeout(poll, 60);
}

function finishRun(text, cls, keep) {
  state.running = false;
  els.runBtn.disabled = false;
  els.cancelBtn.disabled = true;
  if (text) setState(text, cls);
  if (keep) renderRows();
}

async function cancelRun() {
  if (!state.taskId) return;
  els.cancelBtn.disabled = true;
  setState('取消中…', 'running');
  await fetchJson(`/api/infer/${state.taskId}/cancel`, { method: 'POST' });
  state.result = null;
  state.selectedIndex = null;
  renderRows();
  drawOverlay();
  finishRun('已取消', 'bad');
}

els.runBtn.addEventListener('click', runBatch);
els.cancelBtn.addEventListener('click', cancelRun);
window.addEventListener('resize', drawOverlay);

loadDataset();
