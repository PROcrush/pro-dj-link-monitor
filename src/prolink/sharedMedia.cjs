'use strict';

// Key by the player serving the USB/SD, never by the deck doing the playback.
// A momentary empty track ID during a load must not lift an existing hold.
const IDLE_MS = 3000;
const STATUS_GAP_MS = 1500;
const PARKED = new Set([0x00, 0x05, 0x06, 0x0e, 0x11]);

function isParked(status, now) {
  if (!status) return false;
  const age = now - Date.parse(status.lastStatusSeen);
  return age >= 0 && age <= STATUS_GAP_MS && PARKED.has(status.playState) &&
    !status.isPlayingFlag && !status.isOnAir && !status.isEmergencyMode;
}

class SharedMedia {
  constructor() {
    this.borrowers = new Map();
    this.held = new Map();
    this.seen = new Map();
  }

  observe(status, statuses, now = Date.now()) {
    const {deviceId, trackDeviceId, trackSlot} = status;
    if (!deviceId) return;
    const gap = now - this.seen.get(deviceId) > STATUS_GAP_MS;
    this.seen.set(deviceId, now);
    if (trackDeviceId && trackDeviceId !== deviceId && (trackSlot === 2 || trackSlot === 3)) {
      this.borrowers.set(deviceId, trackDeviceId);
    } else if ((trackDeviceId && trackSlot && status.trackId) || status.playState === 0) {
      this.borrowers.delete(deviceId);
    }
    // Only fresh status packets qualify as evidence of idle time. Neither an
    // announcement nor a refresh click can release a hold after packet loss.
    const shared = new Set(this.borrowers.values());
    for (const id of new Set([...shared, ...this.held.keys()])) {
      const old = this.held.get(id);
      const discontinuity = gap && (id === deviceId || this.borrowers.get(deviceId) === id);
      if (shared.has(id) && (discontinuity || !this.idle(id, statuses, now))) {
        this.held.set(id, {since: null, seen: now});
      } else if (old) {
        if (old.since == null || now - old.seen > STATUS_GAP_MS) old.since = now;
        old.seen = now;
        if (now - old.since >= IDLE_MS) this.held.delete(id);
      }
    }
  }

  idle(id, statuses, now) {
    const owner = statuses.get(id);
    if (owner?.lastStatusSeen && !isParked(owner, now)) return false;
    for (const [deck, source] of this.borrowers) {
      if (source === id && !isParked(statuses.get(deck), now)) return false;
    }
    return true;
  }

  shared(id) {
    for (const source of this.borrowers.values()) if (source === id) return true;
    return false;
  }

  blocked(id, statuses, now = Date.now()) {
    return this.held.has(id) || (this.shared(id) && !this.idle(id, statuses, now));
  }
}

module.exports = {SharedMedia};
