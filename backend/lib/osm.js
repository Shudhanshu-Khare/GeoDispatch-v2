/**
 * OSM data loader (Manhattan).
 *
 * Loads the committed nodes.csv / edges.csv / meta.json once and exposes:
 *  - sampleNodes(n)             seed taxis on real road nodes
 *  - nearestNode(lat, lon)      persistence-side snapping (dispatch snapping stays in C++)
 *  - nearestNodeWithDistance    nearest road node + distance in meters
 *  - isWithinManhattan(lat,lon) rectangular Manhattan operating-region check
 *  - roadSegments()             road geometry for /api/map
 *  - getMeta()                  Manhattan bounds/center/rotation
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.OSM_DATA_DIR || path.join(__dirname, '..', '..', 'data');
const NODES_PATH = process.env.OSM_NODES || path.join(DATA_DIR, 'nodes.csv');
const EDGES_PATH = process.env.OSM_EDGES || path.join(DATA_DIR, 'edges.csv');
const META_PATH = process.env.OSM_META || path.join(DATA_DIR, 'meta.json');
const GRID_CELL_DEG = 0.0025; // ~275m lat x ~210m lon buckets for O(1) nearest-node snap

let nodes = null; // Map<string nodeId, {id, lat, lon}>
let nodeList = null; // [{id, lat, lon}]
let edges = null; // [{from, to, distance}]
let meta = null;
let spatialGrid = null; // Map<string "row|col", [{id, lat, lon}]>
let spatialLonScale = 1;

function load() {
  if (nodes) return;

  nodes = new Map();
  nodeList = [];
  const nodesRaw = fs.readFileSync(NODES_PATH, 'utf8').trim().split(/\r?\n/);
  for (let i = 1; i < nodesRaw.length; i += 1) {
    const line = nodesRaw[i];
    if (!line) continue;
    const [id, lat, lon] = line.split(',');
    const rec = { id, lat: Number(lat), lon: Number(lon) };
    nodes.set(id, rec);
    nodeList.push(rec);
  }

  edges = [];
  const edgesRaw = fs.readFileSync(EDGES_PATH, 'utf8').trim().split(/\r?\n/);
  for (let i = 1; i < edgesRaw.length; i += 1) {
    const line = edgesRaw[i];
    if (!line) continue;
    const [from, to, distance] = line.split(',');
    edges.push({ from, to, distance: Number(distance) });
  }

  meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));

  spatialLonScale = Math.cos((meta.centerLat * Math.PI) / 180);
  spatialGrid = new Map();
  for (const rec of nodeList) {
    const r = Math.floor(rec.lat / GRID_CELL_DEG);
    const c = Math.floor(rec.lon / GRID_CELL_DEG);
    const key = `${r}|${c}`;
    let bucket = spatialGrid.get(key);
    if (!bucket) {
      bucket = [];
      spatialGrid.set(key, bucket);
    }
    bucket.push(rec);
  }
}

/** Deterministic even sample of n road nodes (stable across restarts). */
function sampleNodes(n) {
  load();
  const step = Math.max(1, Math.floor(nodeList.length / n));
  const out = [];
  for (let i = 0; i < nodeList.length && out.length < n; i += step) {
    out.push(nodeList[i]);
  }
  return out;
}

/** Exact nearest road node + equirectangular distance in meters using O(1) spatial grid expansion. */
function nearestNodeWithDistance(lat, lon) {
  load();
  if (nodeList.length === 0) return null;

  const lonScale = spatialLonScale;
  const baseRow = Math.floor(lat / GRID_CELL_DEG);
  const baseCol = Math.floor(lon / GRID_CELL_DEG);
  let best = null;
  let bestD = Infinity;

  const scanBucket = (r, c) => {
    const bucket = spatialGrid.get(`${r}|${c}`);
    if (!bucket) return;
    for (const rec of bucket) {
      const dlat = rec.lat - lat;
      const dlon = (rec.lon - lon) * lonScale;
      const d = dlat * dlat + dlon * dlon;
      if (d < bestD) {
        bestD = d;
        best = rec;
      }
    }
  };

  for (let ring = 0; ring <= 40; ring += 1) {
    if (ring === 0) {
      scanBucket(baseRow, baseCol);
    } else {
      const minR = baseRow - ring;
      const maxR = baseRow + ring;
      const minC = baseCol - ring;
      const maxC = baseCol + ring;
      for (let c = minC; c <= maxC; c += 1) {
        scanBucket(minR, c);
        scanBucket(maxR, c);
      }
      for (let r = minR + 1; r < maxR; r += 1) {
        scanBucket(r, minC);
        scanBucket(r, maxC);
      }
    }

    if (best !== null && ring >= 1) {
      const minBoxDist = (ring - 1) * GRID_CELL_DEG * Math.min(1, lonScale);
      // Once the ring's inner square distance exceeds bestD, no outer bucket can beat best.
      if (minBoxDist * minBoxDist > bestD) {
        return { node: best, distanceMeters: Math.sqrt(bestD) * 111320 };
      }
    }
  }

  for (const rec of nodeList) {
    const dlat = rec.lat - lat;
    const dlon = (rec.lon - lon) * lonScale;
    const d = dlat * dlat + dlon * dlon;
    if (d < bestD) {
      bestD = d;
      best = rec;
    }
  }
  return best ? { node: best, distanceMeters: Math.sqrt(bestD) * 111320 } : null;
}

function nearestNode(lat, lon) {
  const res = nearestNodeWithDistance(lat, lon);
  return res ? res.node : null;
}

function isWithinManhattan(lat, lon) {
  load();
  const tol = 1e-6;
  return (
    lat >= meta.minLat - tol &&
    lat <= meta.maxLat + tol &&
    lon >= meta.minLon - tol &&
    lon <= meta.maxLon + tol
  );
}

/** Undirected road segments [{from:[lat,lon], to:[lat,lon]}], de-duplicated. */
function roadSegments(limit = Infinity) {
  load();
  const seen = new Set();
  const segs = [];
  for (const e of edges) {
    const key = e.from < e.to ? `${e.from}|${e.to}` : `${e.to}|${e.from}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (a && b) segs.push({ from: [a.lat, a.lon], to: [b.lat, b.lon] });
    if (segs.length >= limit) break;
  }
  return segs;
}

function getMeta() {
  load();
  return meta;
}

function getNode(id) {
  load();
  return nodes.get(String(id)) || null;
}

module.exports = {
  load,
  sampleNodes,
  nearestNode,
  nearestNodeWithDistance,
  isWithinManhattan,
  roadSegments,
  getMeta,
  getNode,
  NODES_PATH,
  EDGES_PATH
};
