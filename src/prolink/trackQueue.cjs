// One serial reader per physical source, even if several decks play from its USB.
const SETTLE_MS = 350;
const SOURCE_GAP_MS = 500;
const SHARED_SETTLE_MS = 1200;
const SHARED_GAP_MS = 2000;
const LOAD_GAP_MS = 2000;
const REFRESH_GAP_MS = 3000;
const RETRY_MS = 10000;
const MAX_FAILURES = 3;
const RETRY_HISTORY_LIMIT = 128;

class TrackQueue {
  constructor(read, notify, isCurrent, canDispatch = () => true) {
    this.canDispatch = canDispatch;
    this.isCurrent = isCurrent;
    this.read = read;
    this.notify = notify;
    this.sources = new Map();
    this.tracks = new Map();
    this.recent = new Map();
    this.retryHistory = new Map();
  }

  clear() {
    for (const source of this.sources.values()) {
      clearTimeout(source.timer);
      source.active?.controller.abort();
    }
    this.sources.clear();
    this.tracks.clear();
    this.recent.clear();
    this.retryHistory.clear();
  }

  // Keep the retry budget across an unload or retune, without keeping audio
  // analysis data. The key includes host, source player, slot, type and track.
  unload(track) {
    this.tracks.delete(track.key);
    const {key, failures, retryAt} = track;
    if (failures) {
      this.retryHistory.set(key, {failures, retryAt});
      if (this.retryHistory.size > RETRY_HISTORY_LIMIT) {
        this.retryHistory.delete(this.retryHistory.keys().next().value);
      }
    }
    const active = this.sources.get(track.host)?.active;
    if (active?.track === track) active.controller.abort();
  }

  // Bridge brief gaps in the track ID. Keep only one result per deck,
  // including completed steps of an interrupted read, until the key matches.
  remember(id, key) {
    const track = this.tracks.get(key);
    if (!track?.decks.includes(id)) return;
    const {data, partial, partialMode, mode, modes, completedReads} = track;
    if (!data && !partial && !completedReads) return;
    this.recent.set(id, {
      key, data, partial, partialMode, mode, modes: new Set(modes), completedReads,
      retryFull: track.full && Boolean(track.failures), until: Date.now() + LOAD_GAP_MS
    });
  }

  forget(id) {
    if (id == null) this.recent.clear();
    else this.recent.delete(id);
  }

  forgetMedia(player, slot) {
    // Keys end in player:slot:type:track. Keep the host-wide cooldown and
    // circuit breaker, even when a new drive is inserted during a read.
    const matches = key => key.split(':').slice(-4, -2).join(':') === player + ':' + slot;
    for (const track of this.tracks.values()) if (matches(track.key)) this.unload(track);
    for (const [id, item] of this.recent) if (matches(item.key)) this.recent.delete(id);
    for (const key of this.retryHistory.keys()) if (matches(key)) this.retryHistory.delete(key);
  }

  // Retain data only while somebody has that track loaded. A new deck can
  // share an existing result without polling or opening a second session.
  sync(wanted, mode, refresh = false) {
    const now = Date.now();
    for (const [id, item] of this.recent) if (now > item.until) this.recent.delete(id);
    for (const [key, track] of this.tracks) {
      if (!wanted.has(key)) this.unload(track);
    }
    let refreshed = 0;
    for (const [key, entry] of wanted) {
      const {host, decks} = entry;
      if (!this.sources.has(host)) {
        this.sources.set(host, {nextAt: 0, failures: 0, active: null, timer: null});
      }
      const source = this.sources.get(host);
      source.blocked = Boolean(entry.blocked);
      if (entry.shared && !source.shared) {
        source.nextAt = Math.max(source.nextAt, now + SHARED_SETTLE_MS,
          (source.lastFinished ?? -Infinity) + SHARED_GAP_MS);
      }
      source.shared = Boolean(entry.shared);
      if (source.blocked) {
        clearTimeout(source.timer);
        source.timer = null;
        source.active?.controller.abort();
      }
      const settle = source.shared ? SHARED_SETTLE_MS : SETTLE_MS;
      let track = this.tracks.get(key);
      if (!track) {
        track = {key, host, decks: [], modes: new Set(), full: true, due: now + settle, ...this.retryHistory.get(key)};
        this.retryHistory.delete(key);
        this.tracks.set(key, track);
      }
      if (track.mode !== mode) {
        track.mode = mode;
        track.completedReads = null;
        track.due = Math.max(now + settle, track.retryAt || 0);
      }
      for (const id of decks) {
        const cached = this.recent.get(id);
        if (!cached) continue;
        this.recent.delete(id);
        if (cached.key === key && !track.data && !track.partial && source.active?.track !== track) {
          track.data = cached.data;
          track.modes = cached.modes;
          track.partial = cached.partial;
          track.partialMode = cached.partialMode;
          if (cached.mode === mode) track.completedReads = cached.completedReads;
          track.full = !track.data || cached.retryFull;
        }
      }
      const added = decks.filter(id => !track.decks.includes(id));
      track.decks = decks;
      track.options = entry.options;
      if (added.length) {
        if (track.data) this.notify(track, 'ready', added);
        else if (track.partial) this.notify(track, 'partial', added);
      }
      if (refresh && !source.blocked && source.active?.track !== track && now >= (track.refreshAt || 0)) {
        if ((source.failures && now < source.nextAt) || now < (track.retryAt || 0)) continue;
        if (track.failures >= MAX_FAILURES) track.failures = 0;
        if (source.failures >= MAX_FAILURES) source.failures = 0;
        track.refreshAt = now + REFRESH_GAP_MS;
        track.completedReads = null;
        track.full = true;
        refreshed += decks.length;
      }
    }
    for (const [host, source] of this.sources) this.pump(host, source);
    return refreshed;
  }

  pump(host, source) {
    if (source.active || this.sources.get(host) !== source) return;
    const tracks = [...this.tracks.values()].filter(track => track.host === host);
    const track = tracks.filter(item => !(item.failures >= MAX_FAILURES) && (item.full || !item.modes.has(item.mode)))
      .sort((a, b) => a.due - b.due)[0];
    if (source.blocked || !track || source.failures >= MAX_FAILURES) {
      clearTimeout(source.timer);
      source.timer = null;
      if (!tracks.length && Date.now() >= source.nextAt && !source.failures) this.sources.delete(host);
      return;
    }
    const at = Math.max(source.nextAt, track.due);
    if (source.timer && source.wakeAt === at) return;
    clearTimeout(source.timer);
    source.wakeAt = at;
    source.timer = setTimeout(() => {
      source.timer = null;
      // Re-evaluate the demand after a track change or a cancelled refresh.
      if (this.tracks.get(track.key) !== track || track.due > Date.now() ||
          (!track.full && track.modes.has(track.mode))) {
        this.pump(host, source);
        return;
      }
      // Recheck freshness at dispatch. The computer may have been asleep
      // or the device may have vanished during the retry interval.
      track.decks = track.decks.filter(id => this.isCurrent(id, track.key));
      if (!track.decks.length) {
        this.unload(track);
        this.pump(host, source);
        return;
      }
      // Playback can start after scheduling, or the last positive idle
      // status can expire. A fresh status will pump the queue again.
      if (source.blocked || !this.canDispatch(track.options.targetPlayer)) return;
      this.run(source, track);
    }, Math.max(0, at - Date.now()));
  }

  async run(source, track) {
    const controller = new AbortController();
    const {signal} = controller;
    const {mode, full} = track;
    // When a late step (typically Cue) fails, keep earlier, complete replies
    // for the same loaded track. Retrying should not re-download a waveform.
    const saved = full ? track.partial : null;
    // A successful empty response is also final for this automatic retry.
    const completed = full ? track.completedReads : null;
    const reuseWaveform = saved?.waveforms?.length > 0 &&
      (track.partialMode === mode || mode === 'auto' || saved.waveform?.style === mode);
    source.active = {track, controller};
    try {
      this.notify(track, 'pending', track.decks);
      // A session may span several status intervals. Check again after each
      // network await, just before the next write, even if timers ran late.
      const assertReadable = () => {
        if (!this.canDispatch(track.options.targetPlayer) ||
            !track.decks.some(id => this.isCurrent(id, track.key))) controller.abort();
        signal.throwIfAborted();
      };
      const data = await this.read({
        ...track.options, host: track.host, waveformMode: mode, waveformFallback: full,
        waveform: !reuseWaveform && !completed?.has('waveform'),
        metadata: full && !saved?.metadata && !completed?.has('metadata'),
        cues: full && !saved?.cues && !completed?.has('cues'),
        beatGrid: full && !saved?.beatGrid && !completed?.has('beatGrid'), artwork: false, signal, assertReadable
      });
      if (signal.aborted) return;
      if (!data) throw new Error('碟机曲库服务暂不可用');
      source.failures = 0;
      track.failures = 0;
      track.retryAt = 0;
      track.completedReads = null;
      track.full = false;
      if (full) {
        track.modes.clear();
        track.data = saved ? {
          ...data,
          metadata: saved.metadata || data.metadata, beatGrid: saved.beatGrid || data.beatGrid,
          cues: saved.cues || data.cues,
          waveform: reuseWaveform ? saved.waveform : data.waveform,
          waveforms: reuseWaveform ? saved.waveforms : data.waveforms
        } : data;
        track.partial = null;
      } else {
        const previous = track.data.waveforms || [];
        const next = data.waveforms || [];
        const keep = previous.filter(old => !next.some(item => item.style === old.style));
        track.data = {...track.data, waveforms: [...keep, ...next]};
      }
      track.modes.add(mode);
      track.modes.add('auto');
      if (full && !track.data.waveforms?.length) {
        // A complete fallback search exhausted every representation.
        for (const style of ['three-band', 'rgb', 'blue']) track.modes.add(style);
      }
      for (const wave of track.data.waveforms || []) track.modes.add(wave.style);
      this.notify(track, 'ready', track.decks);
    } catch (error) {
      if (signal.aborted) return;
      if (full && mode === track.mode && error.completedReads?.length) {
        track.completedReads = new Set([...(completed || []), ...error.completedReads]);
      }
      if (full && error.partialData) {
        track.partial = {...saved, ...error.partialData};
        if (error.partialData.waveform) track.partialMode = mode;
      }
      source.failures++;
      source.nextAt = Date.now() + RETRY_MS * source.failures;
      // Give another track on the same USB the next slot after backoff.
      // Another song succeeding must not reset a broken track's retry budget.
      track.failures = (track.failures || 0) + 1;
      track.retryAt = Math.max(source.nextAt, Date.now() + RETRY_MS * track.failures);
      track.due = track.retryAt;
      this.notify(track, 'failed', track.decks, error);
    } finally {
      source.active = null;
      source.lastFinished = Date.now();
      const gap = source.shared ? SHARED_GAP_MS : SOURCE_GAP_MS;
      source.nextAt = Math.max(source.nextAt, Date.now() + gap);
      this.pump(track.host, source);
    }
  }

  get paused() {
    return [...this.tracks.values()].some(track => track.failures >= MAX_FAILURES || this.sources.get(track.host).failures >= MAX_FAILURES);
  }
}

module.exports = {TrackQueue};
