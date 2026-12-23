'use strict';

// Sources are player numbers. The owner, every borrower, and any other
// playing deck using the same physical endpoint must all be accounted for.
const IDLE_MS = 3000;
const STATUS_GAP_MS = 1500;
const PARKED = new Set([0x00, 0x05, 0x06, 0x0e, 0x11]);
const SHARED_SLOTS = new Set([2, 3, 7]); // SD, USB and USB 2

function fresh(status, now) {
  const age = now - Date.parse(status?.lastStatusSeen);
  return age >= 0 && age <= STATUS_GAP_MS;
}

function parked(status, now) {
  return fresh(status, now) && PARKED.has(status.playState) &&
    !status.isPlayingFlag && !status.isOnAir && !status.isEmergencyMode;
}

// Some players always report zero. For advancing counters use unsigned
// arithmetic across wrap and allow a restarted player to resync after a gap.
function isLateStatus(previous, status, now = Date.now()) {
  if (status.isEmergencyMode || !fresh(previous, now) ||
      !Number.isInteger(previous.packetNum) || !Number.isInteger(status.packetNum)) return false;
  return ((status.packetNum - previous.packetNum) >>> 0) > 0x80000000;
}

class SharedMedia {
  constructor(aliases = id => [id]) {
    this.aliases = aliases;
    this.borrowers = new Map();
    this.held = new Map();
    this.seen = new Map();
  }

  observe(status, statuses, now = Date.now()) {
    const {deviceId, trackDeviceId, trackSlot} = status;
    if (!deviceId) return;
    const gap = now - this.seen.get(deviceId) > STATUS_GAP_MS;
    this.seen.set(deviceId, now);
    const previous = this.borrowers.get(deviceId);
    if (trackDeviceId && trackDeviceId !== deviceId && SHARED_SLOTS.has(trackSlot)) {
      this.borrowers.set(deviceId, trackDeviceId);
    } else if ((trackDeviceId && trackSlot && status.trackId) || status.playState === 0) {
      this.borrowers.delete(deviceId);
    }
    // A single late empty packet must not let unrelated players count down
    // the hold. Require continued reports from the player that just left.
    const current = this.borrowers.get(deviceId);
    if (previous && previous !== current) this.held.get(previous)?.leaving.add(deviceId);
    if (current) this.held.get(current)?.leaving.delete(deviceId);

    const shared = new Set(this.borrowers.values());
    for (const id of new Set([...shared, ...this.held.keys()])) {
      const hold = this.held.get(id);
      const discontinuity = gap && (this.aliases(id).includes(deviceId) || current === id || hold?.leaving.has(deviceId));
      const missing = hold && [...hold.leaving].some(deck => !fresh(statuses.get(deck), now));
      if (missing || (shared.has(id) && !this.idle(id, statuses, now))) {
        if (hold) hold.since = null;
        else this.held.set(id, {since: null, leaving: new Set()});
      } else if (hold) {
        if (hold.since == null || discontinuity) hold.since = now;
        if (now - hold.since >= IDLE_MS) this.held.delete(id);
      }
    }
  }

  idle(id, statuses, now) {
    // A device announcement, beat or position update is not a parked report.
    if (!parked(statuses.get(id), now)) return false;
    for (const alias of this.aliases(id)) {
      const peer = statuses.get(alias);
      if (alias !== id && peer?.lastStatusSeen && !parked(peer, now)) return false;
    }
    for (const [deck, source] of this.borrowers) {
      if (source === id && !parked(statuses.get(deck), now)) return false;
    }
    return true;
  }

  blocked(id, statuses, now = Date.now()) {
    return this.held.has(id) || !this.idle(id, statuses, now);
  }
}

module.exports = {SharedMedia, isLateStatus};
