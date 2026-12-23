// One serial reader per physical source, even if several decks play from its USB.
const SETTLE_MS = 350;
const SOURCE_GAP_MS = 500;
const REFRESH_GAP_MS = 3000;
const RETRY_MS = 10000;
const MAX_FAILURES = 3;

class TrackQueue {
  constructor(read, notify, isCurrent) {
    this.isCurrent = isCurrent;
    this.read = read;
    this.notify = notify;
    this.sources = new Map();
    this.tracks = new Map();
  }

  clear() {
    for (const source of this.sources.values()) {
      clearTimeout(source.timer);
      source.active?.controller.abort();
    }
    this.sources.clear();
    this.tracks.clear();
  }

  // Retain data only while somebody is playing that track. A new deck can
  // share an existing result without polling or opening a second session.
  sync(wanted, mode, refresh = false) {
    const now = Date.now();
    for (const [key, track] of this.tracks) {
      if (!wanted.has(key)) {
        this.tracks.delete(key);
        const active = this.sources.get(track.host)?.active;
        if (active?.track === track) active.controller.abort();
      }
    }
    let refreshed = 0;
    for (const [key, entry] of wanted) {
      const {host, decks} = entry;
      if (!this.sources.has(host)) {
        this.sources.set(host, {nextAt: 0, failures: 0, active: null, timer: null});
      }
      const source = this.sources.get(host);
      let track = this.tracks.get(key);
      if (!track) {
        track = {key, host, decks: [], modes: new Set(), due: now + SETTLE_MS, full: true};
        this.tracks.set(key, track);
      }
      const added = decks.filter(id => !track.decks.includes(id));
      track.decks = decks;
      track.options = entry.options;
      if (track.mode !== mode) {
        track.mode = mode;
        track.due = now + SETTLE_MS;
      }
      if (added.length) {
        if (track.data) this.notify(track, 'ready', added);
        else if (track.partial) this.notify(track, 'partial', added);
      }
      if (refresh && source.active?.track !== track && now >= (track.refreshAt || 0)) {
        if (source.failures && now < source.nextAt) continue;
        if (source.failures >= MAX_FAILURES) source.failures = 0;
        track.refreshAt = now + REFRESH_GAP_MS;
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
    const track = tracks.filter(item => item.full || !item.modes.has(item.mode))
      .sort((a, b) => a.due - b.due)[0];
    if (!track || source.failures >= MAX_FAILURES) {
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
        this.tracks.delete(track.key);
        this.pump(host, source);
        return;
      }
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
    const reuseWaveform = saved?.waveforms?.length > 0 &&
      (track.partialMode === mode || mode === 'auto' || saved.waveform?.style === mode);
    source.active = {track, controller};
    try {
      this.notify(track, 'pending', track.decks);
      const data = await this.read({
        ...track.options, host: track.host, waveformMode: mode, waveform: !reuseWaveform,
        waveformFallback: full, metadata: full && !saved?.metadata, cues: full && !saved?.cues,
        beatGrid: full && !saved?.beatGrid, artwork: false, signal
      });
      if (signal.aborted) return;
      if (!data) throw new Error('碟机曲库服务暂不可用');
      source.failures = 0;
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
      if (full && error.partialData) {
        track.partial = {...saved, ...error.partialData};
        if (error.partialData.waveform) track.partialMode = mode;
      }
      source.failures++;
      source.nextAt = Date.now() + RETRY_MS * source.failures;
      // Give another track on the same USB the next slot after backoff.
      track.due = source.nextAt;
      this.notify(track, 'failed', track.decks, error);
    } finally {
      source.active = null;
      source.nextAt = Math.max(source.nextAt, Date.now() + SOURCE_GAP_MS);
      this.pump(track.host, source);
    }
  }

  get paused() {
    return [...this.tracks.values()].some(track => this.sources.get(track.host).failures >= MAX_FAILURES);
  }
}

module.exports = {TrackQueue};
