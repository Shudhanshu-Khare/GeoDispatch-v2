/**
 * Stable driverId registry (Phase 3.5).
 *
 * The C++ persistent GeoTaxiIndex identifies taxis by an integer driverId that
 * must stay stable for the whole engine session: syncfleet assigns it, stateful
 * routegeo returns it, and movetaxi/addtaxi/removetaxi reference it. Our drivers
 * use UUIDs (and unique taxiId plates like DEMO-001..DEMO-050), so this registry
 * holds a stable bidirectional UUID <-> int map plus taxiId lookup for the
 * lifetime of the Node process.
 */

class DriverRegistry {
  constructor() {
    this.intByUuid = new Map();
    this.uuidByInt = new Map();
    this.taxiIdByUuid = new Map();
    this.next = 1; // 1-based; keeps 0 free as a sentinel
  }

  /** Stable integer id for a UUID, assigning one on first sight. */
  intFor(uuid, taxiId = null) {
    if (taxiId) {
      this.taxiIdByUuid.set(uuid, taxiId);
    }
    let id = this.intByUuid.get(uuid);
    if (id === undefined) {
      id = this.next++;
      this.intByUuid.set(uuid, id);
      this.uuidByInt.set(id, uuid);
    }
    return id;
  }

  /** UUID for an engine integer id, or undefined if unknown. */
  uuidFor(intId) {
    return this.uuidByInt.get(Number(intId));
  }

  /** Human-readable unique taxiId (e.g. DEMO-001) for a UUID. */
  taxiIdFor(uuid) {
    return this.taxiIdByUuid.get(uuid) || (uuid ? `TX-${String(uuid).slice(0, 6).toUpperCase()}` : undefined);
  }
}

module.exports = { DriverRegistry };
