/**
 * Geo dispatch glue: lat/lon validation + routegeo/movegeo command builders.
 *
 * Bridges the Node lat/lon world to the C++ engine's Phase 2B wire format:
 *   routegeo <paxLat> <paxLon> <cellCount> <cell...> <taxiCount>
 *            (<driverId> <lat> <lon> <cellId> <nodeId>)...
 *   movegeo  <same shape>
 *
 * The engine identifies taxis by an integer driverId. Our drivers use UUIDs, so
 * each dispatch call assigns fleet-local integer ids and returns the map back to
 * the UUIDs (see buildFleet).
 */

const h3util = require('./h3util');
const osm = require('./osm');

function parseLatLon(payload, fieldName) {
  if (!payload || typeof payload !== 'object') {
    throw Object.assign(new Error(`${fieldName} is required`), { statusCode: 400 });
  }

  const lat = Number(payload.lat);
  const lon = Number(payload.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw Object.assign(new Error(`${fieldName} must have numeric lat/lon`), { statusCode: 400 });
  }

  const meta = osm.getMeta();
  if (lat < meta.minLat || lat > meta.maxLat || lon < meta.minLon || lon > meta.maxLon) {
    throw Object.assign(
      new Error(`${fieldName} is outside the Manhattan bounds`),
      { statusCode: 400 }
    );
  }

  return { lat, lon };
}

/**
 * Turn DB drivers into an engine fleet with integer driverIds.
 * drivers: [{ id(uuid), lat, lon, nodeId, cell }]
 * returns { fleet:[{driverId,lat,lon,cellKey,nodeId}], idByIndex:Map<int,uuid> }
 */
function buildFleet(drivers) {
  const idByIndex = new Map();
  const fleet = [];
  drivers.forEach((driver, index) => {
    idByIndex.set(index, driver.id);
    fleet.push({
      driverId: index,
      lat: driver.lat,
      lon: driver.lon,
      cellKey: h3util.cellKey(driver.cell),
      nodeId: driver.nodeId
    });
  });
  return { idByIndex, fleet };
}

function fleetTokens(fleet) {
  const tokens = [String(fleet.length)];
  for (const t of fleet) {
    tokens.push(String(t.driverId), String(t.lat), String(t.lon), String(t.cellKey), String(t.nodeId));
  }
  return tokens.join(' ');
}

function cellTokens(cells) {
  const keys = cells.map((cell) => h3util.cellKey(cell));
  return `${keys.length} ${keys.join(' ')}`;
}

/**
 * Build a routegeo/movegeo command string for a passenger + inline fleet.
 * This is the Phase 2A/2B one-shot form (kept as a fallback). verb: 'routegeo' | 'movegeo'
 */
function buildGeoCommand(verb, paxLat, paxLon, cells, fleet) {
  return `${verb} ${paxLat} ${paxLon} ${cellTokens(cells)} ${fleetTokens(fleet)}`;
}

// --- Phase 3.5 persistent-index command builders ---------------------------
//
// These target the stateful engine (persistent GeoTaxiIndex). Each geo taxi is
// { driverId(int), lat, lon, cell(h3 hex), nodeId }; cell is converted to the
// opaque uint64 key the engine expects.

/** syncfleet <count> (<driverId> <lat> <lon> <cellId> <nodeId>)... */
function buildSyncFleetCommand(taxis) {
  const tokens = ['syncfleet', String(taxis.length)];
  for (const t of taxis) {
    tokens.push(String(t.driverId), String(t.lat), String(t.lon), h3util.cellKey(t.cell), String(t.nodeId));
  }
  return tokens.join(' ');
}

/** Stateful routegeo: passenger lat/lon + H3 cells ONLY (no fleet payload). */
function buildRouteGeoStatefulCommand(paxLat, paxLon, cells) {
  return `routegeo ${paxLat} ${paxLon} ${cellTokens(cells)}`;
}

/** addtaxi <driverId> <lat> <lon> <cellId> <nodeId> */
function buildAddTaxiCommand(taxi) {
  return `addtaxi ${taxi.driverId} ${taxi.lat} ${taxi.lon} ${h3util.cellKey(taxi.cell)} ${taxi.nodeId}`;
}

/** removetaxi <driverId> */
function buildRemoveTaxiCommand(driverId) {
  return `removetaxi ${driverId}`;
}

/** movetaxi <driverId> <oldCell> <newCell> <newLat> <newLon> <newNodeId> */
function buildMoveTaxiCommand(driverId, oldCell, newCell, newLat, newLon, newNodeId) {
  return `movetaxi ${driverId} ${h3util.cellKey(oldCell)} ${h3util.cellKey(newCell)} ${newLat} ${newLon} ${newNodeId}`;
}

module.exports = {
  parseLatLon,
  buildFleet,
  buildGeoCommand,
  buildSyncFleetCommand,
  buildRouteGeoStatefulCommand,
  buildAddTaxiCommand,
  buildRemoveTaxiCommand,
  buildMoveTaxiCommand
};
