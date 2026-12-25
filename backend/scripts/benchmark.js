const fs = require('fs');
const http = require('http');
const path = require('path');
const { performance } = require('perf_hooks');

const API_URL = process.env.API_URL || 'http://localhost:8002/api/route';
const MAP_MODE = process.env.MAP_MODE || 'manhattan';
const REQUESTS = parseInt(process.env.REQUESTS || '100', 10);
const CONCURRENCY = parseInt(process.env.CONCURRENCY || '10', 10);
const META_PATH = process.env.OSM_META || path.join(__dirname, '..', '..', 'data', 'meta.json');

const manhattanMeta = MAP_MODE === 'manhattan' && fs.existsSync(META_PATH)
  ? JSON.parse(fs.readFileSync(META_PATH, 'utf8'))
  : { minLat: 40.7015518, maxLat: 40.8778412, minLon: -74.0180549, maxLon: -73.9076185 };

function randomPoint() {
  if (MAP_MODE === 'synthetic') {
    return {
      x: Math.floor(Math.random() * 201) - 100,
      y: Math.floor(Math.random() * 201) - 100
    };
  }

  return {
    lat: Number((manhattanMeta.minLat + Math.random() * (manhattanMeta.maxLat - manhattanMeta.minLat)).toFixed(6)),
    lon: Number((manhattanMeta.minLon + Math.random() * (manhattanMeta.maxLon - manhattanMeta.minLon)).toFixed(6))
  };
}

function postJson(url, payload) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const body = JSON.stringify(payload);
    const startedAt = performance.now();

    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      res.resume();
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          latencyMs: performance.now() - startedAt
        });
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function worker(results) {
  while (results.started < REQUESTS) {
    results.started += 1;
    try {
      const result = await postJson(API_URL, { pickup: randomPoint() });
      results.completed += 1;
      results.latencies.push(result.latencyMs);
      if (result.statusCode >= 400) results.failed += 1;
    } catch {
      results.completed += 1;
      results.failed += 1;
    }
  }
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[index];
}

async function main() {
  const results = {
    started: 0,
    completed: 0,
    failed: 0,
    latencies: []
  };

  const startedAt = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(results)));
  const totalSeconds = (performance.now() - startedAt) / 1000;

  console.log(JSON.stringify({
    apiUrl: API_URL,
    requests: REQUESTS,
    concurrency: CONCURRENCY,
    failed: results.failed,
    throughputRps: Number((REQUESTS / totalSeconds).toFixed(2)),
    latencyMs: {
      p50: Number(percentile(results.latencies, 50).toFixed(2)),
      p95: Number(percentile(results.latencies, 95).toFixed(2)),
      p99: Number(percentile(results.latencies, 99).toFixed(2))
    }
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
