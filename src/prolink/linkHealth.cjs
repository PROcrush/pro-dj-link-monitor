// Observe existing monitor traffic only. No sockets, polling, or per-read timers.
const ONLINE_MS = 10000;
const WINDOW_MS = 1000;
const EVENT_LIMIT = 24;
const DIAGNOSTIC_COMMANDS = new Set(['metadata', 'menu', 'waveform', 'beatGrid', 'cues', 'artwork']);
const DEVICE_TYPES = {1: 'CDJ/XDJ', 3: 'Mixer', 4: 'rekordbox'};

class LinkHealth {
  constructor() {
    this.reset();
  }

  reset() {
    this.received = 0;
    this.reads = 0;
    this.successes = 0;
    this.failures = 0;
    this.lastReadMs = null;
    this.events = [];
    this.emergency = new Set();
    this.pending = new WeakMap();
    this.dbCommands = 0;
    this.recentCommands = [];
    this.buckets = new Array(WINDOW_MS);
  }

  // Export only. Do not put per-command traffic on the UI or LAN stream.
  observeCommand(source, kind) {
    if (!Number.isInteger(source) || source <= 0 || source > 255 || !DIAGNOSTIC_COMMANDS.has(kind)) return;
    this.dbCommands++;
    this.recentCommands.push({time: new Date().toISOString(), source, kind});
    if (this.recentCommands.length > 64) this.recentCommands.shift();
  }

  observePacket(packet) {
    if (!packet?.valid) return;
    this.received++;
    // Keep a bounded one-second window, not a copy of every packet.
    const now = Date.now();
    const slot = now % WINDOW_MS;
    if (this.buckets[slot]?.time === now) this.buckets[slot].count++;
    else this.buckets[slot] = {time: now, count: 1};

    const status = packet.status;
    const id = status?.deviceId;
    if (!Number.isInteger(id) || id < 1 || id > 255) return;
    if (status.isEmergencyMode && !this.emergency.has(id)) {
      this.emergency.add(id);
      this.event('error', `${id} 号播放器进入紧急模式`);
    } else if (!status.isEmergencyMode && this.emergency.delete(id)) {
      this.event('info', `${id} 号播放器已退出紧急模式`);
    }
  }

  observeRead(track, state, error) {
    if (state === 'pending') {
      this.reads++;
      this.pending.set(track, {start: Date.now(), previous: track.data});
      return;
    }
    const request = this.pending.get(track);
    if (!request || (state !== 'ready' && state !== 'failed')) return;
    // A deck joining a track during a refresh receives its old cached object.
    // The queue replaces that object only when the new read actually completes.
    if (state === 'ready' && request.previous && track.data === request.previous) return;
    this.pending.delete(track);
    this.lastReadMs = Math.max(0, Date.now() - request.start);
    if (state === 'ready') {
      this.successes++;
    } else {
      this.failures++;
      const id = track.options?.targetPlayer;
      const source = Number.isInteger(id) && id > 0 && id <= 255 ? `${id} 号设备` : '';
      const reason = /timeout|timed out/i.test(error?.message) ? '超时' : '失败';
      const kept = error?.partialData ? '，已保留部分数据' : '';
      this.event('warn', `${source}曲库读取${reason}${kept}`);
    }
  }

  // Only pass application-authored status text, never packet data or errors.
  event(level, message) {
    if (typeof message !== 'string' || !message.trim()) return;
    const safeLevel = ['info', 'warn', 'error'].includes(level) ? level : 'info';
    const sensitive = /[\\/\r\n]|(?:\d{1,3}\.){3}\d{1,3}|(?:[\da-f]{2}[:-]){5}[\da-f]{2}|::|(?:[\da-f]{1,4}:){3}/i;
    const text = sensitive.test(message) ? '连接状态变化' : message.trim().slice(0, 100);
    this.events.unshift({time: new Date().toISOString(), level: safeLevel, message: text});
    if (this.events.length > EVENT_LIMIT) this.events.length = EVENT_LIMIT;
  }

  snapshot(monitor) {
    const now = Date.now();
    let packetsPerSecond = 0;
    for (const bucket of this.buckets) {
      if (bucket && bucket.time <= now && now - bucket.time < WINDOW_MS) packetsPerSecond += bucket.count;
    }
    const devices = [];
    for (const device of monitor.devices.values()) {
      const seen = Date.parse(device.lastSeen);
      const ageMs = Number.isFinite(seen) ? Math.max(0, now - seen) : null;
      const type = DEVICE_TYPES[device.type] || 'Unknown';
      devices.push({
        id: device.id, name: modelName(device.name, type), type, ageMs,
        online: monitor.running && ageMs !== null && ageMs <= ONLINE_MS
      });
    }
    devices.sort((a, b) => a.id - b.id);

    // A cancelled job has no terminal notification. Use live queue ownership
    // instead of deriving activity by subtracting historical counters.
    const queue = monitor.trackQueue;
    let active = 0;
    let queued = 0;
    for (const track of queue.tracks.values()) {
      const job = queue.sources.get(track.host)?.active;
      if (job?.track === track) {
        if (!job.controller.signal.aborted && this.pending.has(track)) active++;
      } else if (track.full || !track.modes.has(track.mode)) {
        queued++;
      }
    }
    return {
      devices, packetsPerSecond, received: this.received, reads: this.reads,
      successes: this.successes, failures: this.failures,
      active, queued, paused: queue.paused, lastReadMs: this.lastReadMs,
      events: this.events.map((entry) => ({...entry}))
    };
  }
}

// Software peers can advertise arbitrary personal names instead of a model.
function modelName(name, fallback) {
  const model = String(name || '').trim();
  if (/^(?:CDJ|XDJ|DJM|DDJ|DJS|RMX|OPUS|TORAIZ)-[a-z0-9-]{1,14}(?: (?:NXS2?|MK\d|NEXUS))?$/i.test(model)) return model;
  if (/^(?:rekordbox|beat-link|PDL-MONITOR|PRO DJ LINK Bridge)$/i.test(model)) return model;
  return fallback;
}

module.exports = {LinkHealth};
