// Shared by the desktop renderer and the self-contained LAN viewer.
(function (root) {
  'use strict';

  const followWaveformWindowMs = 20000;
  const background = '#0d1014';
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const level = v => clamp(Number(v) || 0, 0, 255);

  function getWaveformViewport(model, progress) {
    const position = Number.isFinite(progress) ? clamp(progress, 0, 1) : null;
    const follow = model.follow && position !== null && model.totalMs > 0;
    const length = follow ? Math.max(model.width, Math.round(model.width * model.totalMs / followWaveformWindowMs)) : model.width;
    const head = follow ? model.width / 2 : position === null ? null : model.width * position;
    return {follow, length, head, left: follow ? length * position - head : 0};
  }

  // A narrow transient must survive downscaling. Keep RGB values paired with
  // the tallest sample, instead of constructing a new colour from three peaks.
  function paintBody(ctx, m, view, start, end) {
    const {points, style} = m.wave;
    const step = points.length / view.length;
    const bands = style === 'three-band';
    const rgb = style === 'rgb';
    const twoLayers = rgb && points[0]?.length >= 8;
    const middle = view.follow ? m.height / 2 : m.height;
    const limit = middle * 0.97;
    const scale = middle * 0.88 * m.heightScale / m.peak;
    function color(r, g, b) {
      return 'rgb(' + [r, g, b].map(c => Math.round(level(c * m.brightness))).join(',') + ')';
    }
    const low = color(47, 108, 240);
    const mid = color(255, 172, 62);
    const high = color(245, 248, 255);
    let previousOuter, previousInner, outerColor, innerColor;
    function bar(x, value, fill) {
      if (!(value > 0)) return;
      const height = Math.min(limit, value * scale);
      ctx.fillStyle = fill;
      ctx.fillRect(x - start, middle - height, 1, view.follow ? 2 * height : height);
    }

    for (let x = Math.max(0, start); x < Math.min(view.length, end); x++) {
      const first = Math.floor(x * points.length / view.length);
      const last = Math.floor((x + 1) * points.length / view.length);
      const a = points[first] || [];
      let outer = a, inner = a;
      let lo = a[0], md = a[1], hi = a[2], front = a[4];
      if (step < 1) {
        // Interpolate only between real samples. Anchor each peak to one
        // physical column so a 1-sample kick keeps its full height.
        const b = points[Math.min(points.length - 1, first + 1)] || a;
        const firstColumn = Math.floor((x - 1) * points.length / view.length) < first;
        const mix = firstColumn ? 0 : x * step - first;
        lo += (b[0] - lo) * mix;
        if (bands) {
          md += (b[1] - md) * mix;
          hi += (b[2] - hi) * mix;
        }
        if (twoLayers) front += (b[4] - front) * mix;
        if (mix > 0.5) outer = inner = b;
      } else {
        for (let i = first + 1; i < last; i++) {
          const b = points[i];
          if (!b) continue;
          if (b[0] > lo) { lo = b[0]; outer = b; }
          if (bands) {
            md = Math.max(md, b[1]);
            hi = Math.max(hi, b[2]);
          }
          if (twoLayers && b[4] > front) { front = b[4]; inner = b; }
        }
      }
      if (bands) {
        bar(x, hi, high);
        bar(x, md, mid);
        bar(x, lo, low);
      } else {
        if (outer !== previousOuter) {
          const intensity = level(outer[1]) / 255;
          outerColor = rgb ? color(outer[1], outer[2], outer[3]) :
            color(32 + 202 * intensity, 101 + 149 * intensity, 255);
          previousOuter = outer;
        }
        bar(x, lo, outerColor);
        if (twoLayers) {
          if (inner !== previousInner) {
            innerColor = color(inner[5], inner[6], inner[7]);
            previousInner = inner;
          }
          bar(x, front, innerColor);
        }
      }
    }
  }

  function paintGrid(ctx, m, view, start, end) {
    const beats = m.beats;
    if (!beats.length || !m.totalMs) return;
    const perMs = view.length / m.totalMs;
    // Beat times are sorted. Jump directly to the visible part after a seek.
    let lo = 0, hi = beats.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (beats[mid][0] * perMs < start) lo = mid + 1;
      else hi = mid;
    }
    const detail = view.length / beats.length >= 6 * m.dpr;
    const stride = Math.max(1, Math.ceil(5 * m.dpr * beats.length / (4 * view.length)));
    for (let i = lo; i < beats.length; i++) {
      const beat = beats[i];
      const x = Math.round(beat[0] * perMs);
      if (x >= end) break;
      const downbeat = beat[1] === 1;
      if (downbeat ? Math.floor(i / 4) % stride : !detail) continue;
      const tick = Math.min(m.height * 0.28, m.dpr * (downbeat ? 14 : 6));
      if (view.follow) {
        ctx.fillStyle = downbeat ? 'rgba(231,241,255,.24)' : 'rgba(231,241,255,.09)';
        ctx.fillRect(x - start, 0, 1, m.height);
      }
      ctx.fillStyle = downbeat ? 'rgba(250,252,255,.83)' : 'rgba(250,252,255,.43)';
      ctx.fillRect(x - start, m.height - tick, Math.max(1, Math.round(m.dpr)), tick);
    }
  }

  function paintCues(ctx, m, view, start, end) {
    if (!m.totalMs || !m.cues.length) return;
    const perMs = view.length / m.totalMs;
    const unit = m.dpr;
    const badgeHeight = Math.round(14 * unit);
    ctx.font = 'bold ' + Math.round(10 * unit) + 'px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const badges = [];
    for (const cue of m.cues) {
      if (!Number.isFinite(cue.positionMs)) continue;
      const x = Math.round(cue.positionMs * perMs) - start;
      const color = /^#(?:[a-f0-9]{3}|[a-f0-9]{6})$/i.test(cue.color) ? cue.color : cue.isLoop ? '#f4ba58' : '#5af2bd';
      ctx.fillStyle = color;
      if (cue.isLoop && Number.isFinite(cue.loopMs)) {
        const finish = Math.round(cue.loopMs * perMs) - start;
        if (finish > x && finish >= 0 && x < end - start) {
          ctx.globalAlpha = 0.19;
          ctx.fillRect(x, 0, finish - x, m.height);
          ctx.globalAlpha = 1;
          ctx.fillRect(finish, 0, unit, m.height);
          ctx.fillRect(x, 0, finish - x, 2 * unit);
        }
      }
      if (x < -65 * unit || x > end - start + 65 * unit) continue;
      ctx.fillRect(x, 0, (cue.hotCueNumber ? 1.7 : 1) * unit, m.height);
      const code = cue.hotCueNumber ? String(cue.label || 'H').slice(0, 2) : '';
      const label = cue.isLoop ? (code ? code + ' ' : '') + 'LOOP' : code || 'CUE';
      const w = Math.ceil(ctx.measureText(label).width + 7 * unit);
      if (m.height < badgeHeight * 2) continue;
      const left = Math.min(x, view.length - start - w);
      const priority = cue.hotCueNumber ? 2 : cue.isLoop ? 1 : 0;
      // The sorted cue list can contain memory and hot cues at the exact
      // same time. Retain every line, but give the named hot cue the badge.
      let index = badges.length;
      while (index && badges[index - 1].right > left && badges[index - 1].priority < priority) index--;
      if (index && badges[index - 1].right > left) continue;
      badges.length = index;
      badges.push({left, right: left + w + 2 * unit, w, color, label, priority});
    }
    for (const {left, w, color, label} of badges) {
      ctx.fillStyle = '#111820';
      ctx.fillRect(left, 0, w, badgeHeight);
      ctx.fillStyle = color;
      ctx.fillRect(left, 0, w, 1.5 * unit);
      ctx.fillText(label, left + 3 * unit, badgeHeight * 0.55);
    }
  }

  function paintHead(ctx, x, height, unit) {
    if (x === null) return;
    ctx.fillStyle = 'rgba(6,11,16,.72)';
    ctx.fillRect(x - 2 * unit, 0, 4 * unit, height);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x - unit, 0, 2 * unit, height);
    ctx.beginPath();
    ctx.moveTo(x - 5 * unit, 0);
    ctx.lineTo(x + 5 * unit, 0);
    ctx.lineTo(x, 6 * unit);
    ctx.closePath();
    ctx.fill();
  }

  function create(canvas) {
    const doc = canvas.ownerDocument || root.document;
    const ctx = canvas.getContext('2d');
    const tile = doc.createElement('canvas');
    const copy = tile.getContext('2d');
    let model = null, cached = null, previous = null;

    function update(deck, settings = {}, revision) {
      const wave = deck.waveform;
      const rect = canvas.getBoundingClientRect();
      if (!wave?.points?.length || !(rect.width > 0 && rect.height > 0)) {
        model = cached = previous = null;
        return;
      }
      // Keep only a single raster per deck. Its size depends on the viewport,
      // never on the full track duration or the number of tracks played.
      const dpr = Math.min(root.devicePixelRatio || 1, 2.5, 4096 / Math.max(rect.width, rect.height),
        Math.sqrt(2000000 / (rect.width * rect.height)));
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      const duration = deck.totalMs || wave.totalTimeMs;
      const totalMs = Number.isFinite(duration) && duration > 0 ? duration : 0;
      const beats = deck.beatGrid?.beats || [];
      const cues = deck.cueList?.cues || [];
      const key = [revision, deck.trackKey, wave.trackId, wave.dbKey, wave.lastSeen, wave.kind, wave.style,
        wave.points.length, totalMs, beats.length, cues.length, width, height, dpr,
        settings.heightScale, settings.brightness, settings.viewMode].join('|');
      if (key === model?.key && canvas.width === width && canvas.height === height) return;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      let peak = 1;
      for (const point of wave.points) {
        if (!point) continue;
        peak = Math.max(peak, level(point[0]));
        if (wave.style === 'three-band') peak = Math.max(peak, level(point[1]), level(point[2]));
        if (wave.style === 'rgb' && point.length >= 8) peak = Math.max(peak, level(point[4]));
      }
      model = {key, wave, peak, width, height, dpr, totalMs, beats, cues,
        brightness: settings.brightness || 1, heightScale: settings.heightScale || 1, follow: settings.viewMode === 'follow'};
      cached = previous = null;
    }

    function draw(progress) {
      const m = model;
      if (!m) return;
      const view = getWaveformViewport(m, progress);
      if (previous && previous.head === view.head && previous.left === view.left) return;
      const pan = view.follow;
      // Overscan on both sides makes a continuous 20 s view reusable for
      // another five seconds in either direction, including reverse seeks.
      if (!cached || cached.pan !== pan || view.left < cached.start || view.left + m.width > cached.end) {
        const margin = pan ? Math.ceil(m.width / 4) : 0;
        const start = Math.floor(view.left) - margin;
        const end = start + m.width + 2 * margin;
        if (tile.width !== end - start) tile.width = end - start;
        if (tile.height !== m.height) tile.height = m.height;
        copy.fillStyle = background;
        copy.fillRect(0, 0, tile.width, m.height);
        paintBody(copy, m, view, start, end);
        paintGrid(copy, m, view, start, end);
        paintCues(copy, m, view, start, end);
        cached = {start, end, pan};
        previous = null;
      }
      if (pan || !previous) {
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(tile, cached.start - view.left, 0);
      } else {
        // Restore only the old cursor in the static overview, even on a seek.
        if (previous.head !== null) {
          const radius = Math.ceil(6 * m.dpr + 1);
          const x = Math.max(0, Math.floor(previous.head) - radius);
          const w = Math.min(m.width - x, 2 * radius + 2);
          ctx.drawImage(tile, x, 0, w, m.height, x, 0, w, m.height);
        }
      }
      paintHead(ctx, view.head, m.height, m.dpr);
      previous = view;
    }
    return {update, draw};
  }

  const api = {create};
  root.LinkWaveformPainter = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
