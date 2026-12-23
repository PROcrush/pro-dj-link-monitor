const test = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../src/prolink/waveformPainter.js');

// Exercise the same browser module without Chromium, network access or time.
function surface(width = 400, height = 80) {
  const buffers = [];
  let reads = 0;
  const rect = {width, height};
  function makeCanvas() {
    const ops = [];
    const ctx = {
      fillRect(...args) { ops.push(['rect', this.fillStyle, ...args]); },
      drawImage(_source, ...args) { ops.push(['copy', ...args]); },
      fillText(text, ...args) { ops.push(['label', text, ...args]); },
      measureText(text) { return {width: text.length * 6}; },
      beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, fill() {}, setTransform() {}
    };
    return {
      ownerDocument: {createElement() {
        const layer = makeCanvas();
        buffers.push(layer);
        return layer;
      }},
      getBoundingClientRect() { reads++; return rect; },
      getContext() { return ctx; },
      ops
    };
  }
  const canvas = makeCanvas();
  return {canvas, buffers, rect, painter: create(canvas), layouts: () => reads};
}

function deck(style = 'three-band', count = 6000) {
  return {
    trackKey: '2:3:1:654',
    totalMs: 240000,
    waveform: {style, points: Array.from({length: count}, () => [40, 100, 150])},
    beatGrid: {beats: Array.from({length: 480}, (_, i) => [i * 500, i % 4 + 1, 120])},
    cueList: {cues: [
      {positionMs: 111000, hotCueNumber: 0},
      {hotCueNumber: 1, label: 'A', positionMs: 111000, isLoop: true, loopMs: 113000},
      {hotCueNumber: 2, label: 'B', positionMs: 111100},
      {positionMs: 122000, color: '#0df'}
    ]}
  };
}

test('overview preserves narrow RGB peaks and restores only the old cursor strip', () => {
  const {painter, canvas, buffers, layouts} = surface(100, 40);
  const d = deck('rgb');
  d.waveform.points = Array.from({length: 6000}, () => [0, 255, 255, 0]);
  d.waveform.points[167] = [135, 2, 4, 235];
  painter.update(d, {}, 1);
  painter.draw(null);
  const ops = buffers[0].ops;
  const spike = ops.find(op => op[1] === 'rgb(2,4,235)');
  assert.equal(spike[2], 2);
  assert.ok(spike[5] > 34 && spike[5] <= 40);
  const total = ops.length;
  painter.draw(0);
  painter.draw(0.87654);
  painter.draw(null);
  assert.equal(ops.length, total);
  assert.equal(layouts(), 1);
  const copies = canvas.ops.filter(op => op[0] === 'copy');
  assert.equal(copies.length, 3);
  assert.deepEqual(copies[0], ['copy', 0, 0]);
  for (const op of copies.slice(1)) {
    assert.ok(op[3] <= 16);
    assert.deepEqual(op.slice(1, 5), op.slice(5));
  }
  const count = canvas.ops.length;
  painter.draw(null);
  assert.equal(canvas.ops.length, count);
});

test('follow mode glides by subpixels through cached samples, downbeats, loops and Cue labels', () => {
  const {painter, canvas, buffers, layouts} = surface();
  const d = deck();
  painter.update(d, {viewMode: 'follow'}, 'session/1');
  painter.draw(0.5);
  const ops = buffers[0].ops;
  assert.deepEqual(ops.filter(x => x[0] === 'label').map(x => x[1]), ['A LOOP', 'CUE']);
  assert.ok(ops.some(x => x[1] === '#f4ba58' && x[4] === 40));
  assert.ok(ops.some(x => x[1] === 'rgba(250,252,255,.83)'));
  assert.ok(ops.some(x => x[1] === 'rgb(47,108,240)'));
  const total = ops.length;
  // No new waveform reads, layout pass or label work for 4 s at 60 Hz.
  d.waveform.points = new Proxy(d.waveform.points, {get() { throw Error('rescanned samples'); }});
  for (let n = 1; n <= 240; n++) painter.draw(0.5 + n / (60 * 240));
  assert.equal(ops.length, total);
  const copies = canvas.ops.filter(op => op[0] === 'copy');
  assert.equal(copies.length, 241);
  assert.ok(Math.abs(copies[1][1] - copies[0][1] + 1 / 3) < 1e-7);
  assert.equal(layouts(), 1);
  assert.equal(buffers.length, 1);
  assert.equal(buffers[0].width, 600);
  const before = canvas.ops.length;
  painter.draw(0.5 + 4 / 240);
  assert.equal(canvas.ops.length, before);
});

test('follow mode reuses a bounded tile after seeks and falls back to a plain overview on lost timing', () => {
  const {painter, canvas, buffers} = surface(512, 100);
  const d = {...deck(), totalMs: 3600000};
  painter.update(d, {viewMode: 'follow'}, 1);
  for (const progress of [0, 0.92, 0.93, 0.15, 1]) {
    const before = buffers[0].ops.length;
    painter.draw(progress);
    assert.ok(buffers[0].ops.length > before);
    assert.equal(buffers[0].width, 768);
  }
  canvas.ops.length = 0;
  painter.draw(null);
  assert.deepEqual(canvas.ops, [['copy', 0, 0]]);
  assert.equal(buffers[0].width, 512);
  assert.equal(buffers.length, 1);
});

test('light snapshots are cache hits, while track, style, settings, revision and size invalidate the raster', () => {
  const {painter, canvas, buffers, rect} = surface(320, 64);
  const d = deck('blue', 40);
  function show(settings = {}, revision = 1) {
    const before = canvas.ops.length;
    painter.update(structuredClone(d), settings, revision);
    painter.draw(0.1);
    return canvas.ops.length > before;
  }
  assert.ok(show());
  assert.equal(show(), false);
  d.trackKey = '3:2:1:988';
  assert.ok(show());
  d.waveform.style = 'rgb';
  d.waveform.points = Array.from({length: 40}, () => [120, 255, 64, 0, 90, 0, 128, 255]);
  assert.ok(show());
  assert.ok(buffers[0].ops.some(op => op[1] === 'rgb(0,128,255)'));
  assert.ok(show({brightness: 0.8}));
  assert.ok(buffers[0].ops.some(op => op[1] === 'rgb(0,102,204)'));
  assert.ok(show({brightness: 0.8, heightScale: 1.1}));
  assert.ok(show({brightness: 0.8, heightScale: 1.1}, 2));
  rect.width = 0;
  assert.equal(show(), false);
  rect.width = 6000;
  rect.height = 1500;
  assert.ok(show());
  assert.ok(canvas.width <= 4096);
  assert.ok(canvas.width * canvas.height < 2010000);
  assert.equal(buffers.length, 1);
});
