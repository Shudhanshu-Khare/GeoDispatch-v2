/**
 * H3 spatial-index helpers (Node side, via h3-js).
 *
 * H3 math lives entirely in Node. The C++ engine only ever sees the cell id as
 * an opaque uint64 decimal string (see cellKey) — no native libh3 dependency.
 *
 * h3-js v4 cell ids are 15-char hex strings; cellKey converts them to the
 * decimal uint64 the C++ `routegeo`/`movegeo` wire format expects.
 */

const h3 = require('h3-js');

const H3_RESOLUTION = parseInt(process.env.H3_RESOLUTION || '8', 10);
const H3_NEIGHBOR_RING_K = parseInt(process.env.H3_NEIGHBOR_RING_K || '2', 10);

/** H3 cell (hex string) for a lat/lon at the configured resolution. */
function cellFor(lat, lon) {
  return h3.latLngToCell(lat, lon, H3_RESOLUTION);
}

/**
 * Ordered search cells for a passenger: the origin cell first, then expanding
 * rings via gridDisk(k). h3.gridDisk already returns the origin as element 0.
 */
function searchCells(lat, lon, k = H3_NEIGHBOR_RING_K) {
  const origin = cellFor(lat, lon);
  return h3.gridDisk(origin, k);
}

/** Opaque uint64 decimal key for the C++ engine (hex cell id -> decimal). */
function cellKey(cell) {
  return BigInt(`0x${cell}`).toString();
}

/** [[lat,lon], ...] boundary polygon for rendering. */
function boundary(cell) {
  return h3.cellToBoundary(cell); // [lat, lon] pairs by default
}

/**
 * All res-8 cells whose center falls in the Manhattan bbox, as
 * [{ h3, boundary:[[lat,lon]...] }]. Used by /api/map.
 */
function cellsInBbox(minLat, minLon, maxLat, maxLon) {
  // polygonToCells expects a ring of [lat, lon] pairs (GeoJSON-less mode).
  const polygon = [[
    [minLat, minLon],
    [minLat, maxLon],
    [maxLat, maxLon],
    [maxLat, minLon],
    [minLat, minLon]
  ]];
  const cells = h3.polygonToCells(polygon, H3_RESOLUTION);
  return cells.map((cell) => ({ h3: cell, boundary: boundary(cell) }));
}

module.exports = {
  H3_RESOLUTION,
  H3_NEIGHBOR_RING_K,
  cellFor,
  searchCells,
  cellKey,
  boundary,
  cellsInBbox
};
