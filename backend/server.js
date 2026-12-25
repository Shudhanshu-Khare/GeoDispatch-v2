require('dotenv').config();

const http = require('http');
const { execFile, spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const db = require('./lib/db');
const osm = require('./lib/osm');
const h3util = require('./lib/h3util');
const geoDispatch = require('./lib/geo_dispatch');
const { DriverRegistry } = require('./lib/driver_registry');

const config = {
  port: parseInt(process.env.PORT || '8002', 10),
  mapMode: process.env.MAP_MODE || 'manhattan',
  dbConnectRetries: parseInt(process.env.DB_CONNECT_RETRIES || '10', 10),
  dbConnectRetryMs: parseInt(process.env.DB_CONNECT_RETRY_MS || '1500', 10),
  allowedOrigins: (process.env.CORS_ORIGINS || '*')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  cppExecutable: process.env.CPP_EXECUTABLE || path.join(
    __dirname,
    process.platform === 'win32' ? 'main_graph.exe' : 'main_graph'
  ),
  cppServerExecutable: process.env.CPP_SERVER_EXECUTABLE || path.join(
    __dirname,
    process.platform === 'win32' ? 'dispatch_engine_server.exe' : 'dispatch_engine_server'
  ),
  osmNodesPath: process.env.OSM_NODES || osm.NODES_PATH,
  osmEdgesPath: process.env.OSM_EDGES || osm.EDGES_PATH,
  mapRoadLimit: parseInt(process.env.MAP_ROAD_LIMIT || '35000', 10),
  dispatchEngineMode: process.env.DISPATCH_ENGINE_MODE || 'persistent',
  cppMaxBufferBytes: parseInt(process.env.CPP_MAX_BUFFER_BYTES || String(16 * 1024 * 1024), 10),
  maxRoadNetworkEdges: parseInt(process.env.MAX_ROAD_NETWORK_EDGES || '2000', 10),
  requestBodyLimitBytes: parseInt(process.env.REQUEST_BODY_LIMIT_BYTES || '16384', 10),
  cppTimeoutMs: parseInt(process.env.CPP_TIMEOUT_MS || '5000', 10),
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
  rateLimitMaxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '60', 10),
  bookingRateLimitMaxRequests: parseInt(process.env.BOOKING_RATE_LIMIT_MAX_REQUESTS || '10', 10),
  mapRateLimitMaxRequests: parseInt(process.env.MAP_RATE_LIMIT_MAX_REQUESTS || '30', 10),
  idempotencyTtlMs: parseInt(process.env.IDEMPOTENCY_TTL_MS || '300000', 10),
  trustProxyHops: parseInt(process.env.TRUST_PROXY_HOPS || '1', 10),
  maxEngineQueue: parseInt(process.env.MAX_ENGINE_QUEUE || '100', 10),
  bookingLeaseMs: parseInt(process.env.BOOKING_LEASE_MS || '90000', 10),
  leaseSweepIntervalMs: parseInt(process.env.LEASE_SWEEP_INTERVAL_MS || '15000', 10),
  maxActiveRidesPerSession: parseInt(process.env.MAX_ACTIVE_RIDES_PER_SESSION || '1', 10),
  maxActiveRidesPerIp: parseInt(process.env.MAX_ACTIVE_RIDES_PER_IP || '3', 10),
  maxActiveRidesPerSubnet: parseInt(process.env.MAX_ACTIVE_RIDES_PER_SUBNET || '6', 10),
  surgePowThreshold: Number(process.env.SURGE_POW_THRESHOLD || '0.70'),
  powDifficultyBits: parseInt(process.env.POW_DIFFICULTY_BITS || '14', 10),
  maxSseClients: parseInt(process.env.MAX_SSE_CLIENTS || '500', 10),
  sessionSecret: process.env.SESSION_SECRET || crypto
    .createHash('sha256')
    .update(process.env.DATABASE_URL || `geodispatch-local-${process.pid}`)
    .digest('hex')
};

const metrics = {
  startedAt: Date.now(),
  totalRequests: 0,
  rejectedRequests: 0,
  cppCalls: 0,
  cppFailures: 0,
  routeRequests: 0,
  bookingRequests: 0,
  rideRequests: 0,
  rateLimitedRequests: 0,
  validationFailures: 0,
  idempotencyHits: 0,
  persistentFallbacks: 0,
  totalCppLatencyMs: 0
};

const rateLimitBuckets = new Map();
const idempotencyCache = new Map();
const idempotencyInFlight = new Map();
const eventQueue = [];
const pendingAssignedIds = new Set();
const activeBookings = new Map();
const usedPowNonces = new Map();
const recentRideResumes = new Map();
const sseClients = new Set();
const MAX_ABUSE_CACHE_ENTRIES = 10000;
let totalFleetCount = parseInt(process.env.DEMO_FLEET_SIZE || '50', 10);
let fleetMutationSeq = 0;

class DispatchEngineClient {
  constructor(executable) {
    this.executable = executable;
    this.process = null;
    this.queue = [];
    this.current = null;
    this.stdoutBuffer = '';
    this.disabled = false;
    this.onExit = null; // set by server: flag persistent index for resync
  }

  ensureStarted() {
    if (this.disabled) {
      throw new Error('Persistent dispatch engine is disabled after startup failure');
    }

    if (this.process && !this.process.killed) return;

    const child = spawn(this.executable, [config.osmNodesPath, config.osmEdgesPath], {
      cwd: __dirname,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, OSM_NODES: config.osmNodesPath, OSM_EDGES: config.osmEdgesPath }
    });
    this.process = child;
    this.stdoutBuffer = '';

    child.stdin.on('error', (error) => {
      log('warn', 'dispatch_engine_stdin_error', { error: error.message });
    });

    child.stdout.on('data', (chunk) => {
      if (this.process !== child) return;
      this.stdoutBuffer += chunk.toString();
      let newlineIndex = this.stdoutBuffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
        this.resolveCurrent(line);
        newlineIndex = this.stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk) => {
      log('warn', 'dispatch_engine_stderr', { stderr: chunk.toString().trim() });
    });

    child.on('exit', (code, signal) => {
      if (this.process !== child) return;
      const error = new Error(`Dispatch engine exited with code ${code || 'null'} signal ${signal || 'null'}`);
      if (this.current) {
        clearTimeout(this.current.timeout);
        this.current.reject(error);
        this.current = null;
      }

      while (this.queue.length > 0) {
        this.queue.shift().reject(error);
      }

      this.process = null;
      if (this.onExit) this.onExit();
    });

    child.on('error', (error) => {
      if (this.process !== child) return;
      this.disabled = true;
      this.process = null;
      if (this.current) {
        clearTimeout(this.current.timeout);
        this.current.reject(error);
        this.current = null;
      }
      while (this.queue.length > 0) {
        this.queue.shift().reject(error);
      }
    });
  }

  resolveCurrent(line) {
    if (!this.current) return;
    const pending = this.current;
    clearTimeout(pending.timeout);
    this.current = null;
    pending.resolve(line);
    this.pump();
  }

  request(command, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.disabled) {
        reject(new Error('Persistent dispatch engine is disabled after startup failure'));
        return;
      }
      if (this.queue.length >= config.maxEngineQueue) {
        reject(Object.assign(new Error('Dispatch engine is busy, please retry shortly'), { statusCode: 503 }));
        return;
      }
      this.queue.push({ command, timeoutMs, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.current || this.queue.length === 0) return;

    try {
      this.ensureStarted();
    } catch (error) {
      while (this.queue.length > 0) {
        this.queue.shift().reject(error);
      }
      return;
    }

    const activeProcess = this.process;
    if (!activeProcess || !activeProcess.stdin || activeProcess.stdin.destroyed) {
      while (this.queue.length > 0) {
        this.queue.shift().reject(new Error('Persistent dispatch engine stream unavailable'));
      }
      return;
    }

    const next = this.queue.shift();
    next.timeout = setTimeout(() => {
      if (this.current === next) {
        this.current = null;
        if (this.process === activeProcess) {
          this.process = null;
          if (this.onExit) this.onExit();
        }
        next.reject(new Error('Dispatch engine timed out'));
        if (activeProcess && !activeProcess.killed) activeProcess.kill();
        this.pump();
      }
    }, next.timeoutMs);

    this.current = next;
    try {
      activeProcess.stdin.write(`${next.command}\n`);
    } catch (error) {
      clearTimeout(next.timeout);
      this.current = null;
      if (this.process === activeProcess) {
        this.process = null;
        if (this.onExit) this.onExit();
      }
      next.reject(error);
      this.pump();
    }
  }

  runOneShot(command, timeoutMs) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, [config.osmNodesPath, config.osmEdgesPath], {
        cwd: __dirname,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, OSM_NODES: config.osmNodesPath, OSM_EDGES: config.osmEdgesPath }
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill();
          reject(new Error('One-shot geo dispatch engine timed out'));
        }
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        const nl = stdout.indexOf('\n');
        if (nl >= 0 && !settled) {
          settled = true;
          clearTimeout(timer);
          const line = stdout.slice(0, nl).trim();
          child.kill();
          resolve(line);
        }
      });

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });

      child.on('exit', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const firstLine = stdout.split(/\r?\n/)[0].trim();
          if (firstLine) resolve(firstLine);
          else reject(new Error(`One-shot geo engine exited (${code}): ${stderr.trim()}`));
        }
      });

      child.stdin.on('error', () => {});
      child.stdin.end(`${command}\nquit\n`);
    });
  }
}

const dispatchEngineClient = new DispatchEngineClient(config.cppServerExecutable);

// ---------------------------------------------------------------------------
// Phase 3.5 persistent-index synchronization.
//
// The engine holds long-lived per-H3-cell KD-tree buckets. Node keeps them in
// step with Postgres (the source of truth):
//   - syncfleet once whenever the engine (re)starts,
//   - movetaxi after a driver's location changes (book / start-ride),
//   - a stable UUID<->int driverId map for the engine session.
// ---------------------------------------------------------------------------
const driverRegistry = new DriverRegistry();
let geoIndexNeedsSync = config.mapMode === 'manhattan';
let geoSyncInFlight = null;

dispatchEngineClient.onExit = () => {
  // Engine died/restarted -> its in-memory buckets are gone; resync on next use.
  if (config.mapMode === 'manhattan') geoIndexNeedsSync = true;
};

function driverToGeoTaxi(driver) {
  return {
    driverId: driverRegistry.intFor(driver.id, driver.taxiId),
    lat: driver.lat,
    lon: driver.lon,
    cell: driver.cell,
    nodeId: driver.nodeId
  };
}

async function syncFleetToEngine(rid) {
  let taxis = [];
  for (let pass = 0; pass < 3; pass += 1) {
    const seqBefore = fleetMutationSeq;
    const availableDrivers = await db.getAvailableDriversGeo();
    const drivers = availableDrivers.filter((d) => !pendingAssignedIds.has(d.id));
    taxis = drivers.map(driverToGeoTaxi);
    if (fleetMutationSeq === seqBefore) break;
  }
  const command = geoDispatch.buildSyncFleetCommand(taxis);
  const stdout = await dispatchEngineClient.request(command, config.cppTimeoutMs);
  const ack = JSON.parse(stdout.trim());
  if (ack.error || ack.success === false) {
    throw new Error(ack.error || 'syncfleet returned failure');
  }
  log('info', 'syncfleet_completed', { requestId: rid, taxis: taxis.length });
  return taxis.length;
}

// Idempotent, single-flight resync: runs syncfleet before geo requests whenever
// the persistent buckets are known-stale (startup or after an engine restart).
async function ensureFleetSynced(rid) {
  if (config.mapMode !== 'manhattan' || !geoIndexNeedsSync) return;
  if (!geoSyncInFlight) {
    geoSyncInFlight = syncFleetToEngine(rid)
      .then(() => { geoIndexNeedsSync = false; })
      .catch((error) => {
        log('warn', 'syncfleet_failed', { requestId: rid, error: error.message });
        throw error;
      })
      .finally(() => { geoSyncInFlight = null; });
  }
  await geoSyncInFlight;
}

// Remove an assigned driver from the persistent index so /api/route never matches it.
async function removeTaxiInEngine(driverUuid, rid) {
  if (config.mapMode !== 'manhattan') return true;
  if (geoSyncInFlight) {
    await geoSyncInFlight.catch(() => {});
  }
  try {
    const driverInt = driverRegistry.intFor(driverUuid);
    const command = geoDispatch.buildRemoveTaxiCommand(driverInt);
    const stdout = await dispatchEngineClient.request(command, config.cppTimeoutMs);
    const ack = JSON.parse(stdout.trim());
    if (ack.error) {
      throw new Error(ack.error);
    }
    log('info', 'removetaxi_completed', { requestId: rid, driverId: driverUuid });
    return true;
  } catch (error) {
    log('warn', 'removetaxi_failed', { requestId: rid, driverId: driverUuid, error: error.message });
    geoIndexNeedsSync = true;
    return false;
  }
}

// Insert (or re-insert) an available driver into the persistent index at dropoff.
async function addTaxiInEngine(driverUuid, lat, lon, cell, nodeId, rid) {
  if (config.mapMode !== 'manhattan') return;
  if (geoSyncInFlight) {
    await geoSyncInFlight.catch(() => {});
  }
  try {
    const driverInt = driverRegistry.intFor(driverUuid);
    const command = geoDispatch.buildAddTaxiCommand({
      driverId: driverInt,
      lat,
      lon,
      cell,
      nodeId
    });
    const stdout = await dispatchEngineClient.request(command, config.cppTimeoutMs);
    const ack = JSON.parse(stdout.trim());
    if (ack.error || ack.success === false) {
      throw new Error(ack.error || 'addtaxi returned failure');
    }
    log('info', 'addtaxi_completed', { requestId: rid, driverId: driverUuid });
  } catch (error) {
    log('warn', 'addtaxi_failed', { requestId: rid, driverId: driverUuid, error: error.message });
    geoIndexNeedsSync = true;
  }
}

function requestId() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function log(level, message, context = {}) {
  console.log(JSON.stringify({
    level,
    time: nowIso(),
    message,
    ...context
  }));
}

function isOriginAllowed(origin) {
  return config.allowedOrigins.includes('*') || config.allowedOrigins.includes(origin);
}

function setCors(req, res) {
  const origin = req.headers.origin ? req.headers.origin.replace(/\/+$/, '') : '';
  const defaultOrigin = config.allowedOrigins[0] || '*';
  const allowOrigin = origin && isOriginAllowed(origin) ? origin : defaultOrigin;
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  if (allowOrigin !== '*') {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Idempotency-Key, X-Request-Id, X-Session-Token, X-Proof-Of-Work'
  );
  res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-Session-Token, X-Idempotency-Cache');
}

function sendJson(res, statusCode, payload, headers = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...headers
  });
  res.end(JSON.stringify(payload));
}

function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return 'unknown';
  return raw.trim().replace(/^::ffff:/i, '') || 'unknown';
}

function extractClientIp(req) {
  const rawXff = req.headers['x-forwarded-for'];
  if (config.trustProxyHops > 0 && rawXff) {
    const list = (Array.isArray(rawXff) ? rawXff.join(',') : rawXff)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length > 0) {
      const idx = Math.max(0, list.length - config.trustProxyHops);
      return normalizeIp(list[idx]);
    }
  }
  const realIp = req.headers['x-real-ip'];
  if (config.trustProxyHops > 0 && typeof realIp === 'string' && realIp.trim()) {
    return normalizeIp(realIp);
  }
  return normalizeIp(req.socket?.remoteAddress || 'unknown');
}

function subnetKey(ip) {
  if (!ip || ip === 'unknown') return 'unknown';
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean);
    return `${parts.slice(0, 3).join(':')}::/48`;
  }
  return ip;
}

function hmacHex(value) {
  return crypto.createHmac('sha256', config.sessionSecret).update(value).digest('hex');
}

function signSessionId(sid) {
  return `${sid}.${hmacHex(`sid:${sid}`).slice(0, 24)}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const sid = token.slice(0, dot).trim();
  const sig = token.slice(dot + 1).trim();
  if (!/^[a-f0-9-]{16,64}$/i.test(sid) || sig.length !== 24) return null;
  const expected = hmacHex(`sid:${sid}`).slice(0, 24);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return sid;
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const name = part.slice(0, eq).trim();
      const val = part.slice(eq + 1).trim();
      cookies[name] = decodeURIComponent(val);
    }
  }
  return cookies;
}

function resolveClientSession(req, res = null) {
  const headerToken = typeof req.headers['x-session-token'] === 'string' ? req.headers['x-session-token'].trim() : '';
  const cookieToken = parseCookies(req.headers.cookie).gd_sid || '';
  const candidate = headerToken || cookieToken;
  const verifiedSid = verifySessionToken(candidate);
  if (verifiedSid) {
    if (res) res.setHeader('X-Session-Token', candidate);
    return { sessionId: verifiedSid, token: candidate, verified: true };
  }

  const freshSid = requestId();
  const freshToken = signSessionId(freshSid);
  if (res) {
    res.setHeader('X-Session-Token', freshToken);
    res.setHeader('Set-Cookie', `gd_sid=${encodeURIComponent(freshToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
  }
  return { sessionId: null, token: freshToken, verified: false };
}

function hasLeadingZeroBits(buf, bits) {
  let remaining = bits;
  for (let i = 0; i < buf.length && remaining > 0; i += 1) {
    if (remaining >= 8) {
      if (buf[i] !== 0) return false;
      remaining -= 8;
    } else {
      const mask = (0xff << (8 - remaining)) & 0xff;
      return (buf[i] & mask) === 0;
    }
  }
  return true;
}

function createPowChallenge() {
  const salt = crypto.randomBytes(12).toString('hex');
  const expiresAt = Date.now() + 60000;
  const difficulty = config.powDifficultyBits;
  const sig = hmacHex(`pow:${salt}|${expiresAt}|${difficulty}`).slice(0, 32);
  return { salt, expiresAt, difficulty, sig };
}

function verifyPowHeader(rawHeader) {
  if (!rawHeader || typeof rawHeader !== 'string') return false;
  const parts = rawHeader.trim().split('.');
  if (parts.length !== 5) return false;
  const [salt, expStr, diffStr, sig, nonce] = parts;
  const expiresAt = Number(expStr);
  const difficulty = Number(diffStr);
  if (!salt || !nonce || !Number.isFinite(expiresAt) || !Number.isFinite(difficulty)) return false;
  if (expiresAt < Date.now() || difficulty < config.powDifficultyBits) return false;

  const expectedSig = hmacHex(`pow:${salt}|${expiresAt}|${difficulty}`).slice(0, 32);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return false;

  const replayKey = `${salt}:${nonce}`;
  if (usedPowNonces.has(replayKey)) return false;

  const digest = crypto.createHash('sha256').update(`${salt}:${nonce}`).digest();
  if (!hasLeadingZeroBits(digest, difficulty)) return false;

  if (usedPowNonces.size >= MAX_ABUSE_CACHE_ENTRIES) {
    const oldest = usedPowNonces.keys().next().value;
    if (oldest !== undefined) usedPowNonces.delete(oldest);
  }
  usedPowNonces.set(replayKey, expiresAt);
  return true;
}

function hasExpiredActiveBookings(now = Date.now()) {
  for (const hold of activeBookings.values()) {
    if (hold.expiresAtMs && hold.expiresAtMs <= now) {
      return true;
    }
  }
  return false;
}

function recordActiveHold({ driverId, rideId, sessionId, ip, expiresAtMs }) {
  if (!driverId) return;
  fleetMutationSeq += 1;
  activeBookings.set(driverId, {
    rideId,
    sessionId: sessionId || null,
    ip: ip || null,
    subnet: subnetKey(ip),
    expiresAtMs: expiresAtMs || (Date.now() + config.bookingLeaseMs)
  });
}

function clearActiveHold(driverId) {
  if (!driverId) return;
  fleetMutationSeq += 1;
  activeBookings.delete(driverId);
  pendingAssignedIds.delete(driverId);
}

function countActiveHoldsFor({ sessionId, ip, subnet }) {
  const now = Date.now();
  let sessionCount = 0;
  let ipCount = 0;
  let subnetCount = 0;
  let totalActive = 0;
  for (const hold of activeBookings.values()) {
    if (hold.expiresAtMs && hold.expiresAtMs <= now) continue;
    totalActive += 1;
    if (sessionId && hold.sessionId === sessionId) sessionCount += 1;
    if (ip && ip !== 'unknown' && hold.ip === ip) ipCount += 1;
    if (subnet && subnet !== 'unknown' && hold.subnet === subnet) subnetCount += 1;
  }
  return { sessionCount, ipCount, subnetCount, totalActive };
}

function currentUtilization() {
  if (totalFleetCount <= 0) return 0;
  const now = Date.now();
  let liveCount = 0;
  for (const hold of activeBookings.values()) {
    if (!hold.expiresAtMs || hold.expiresAtMs > now) liveCount += 1;
  }
  return liveCount / totalFleetCount;
}

function broadcastFleetEvent(payload) {
  if (sseClients.size === 0) return;
  const serialized = `event: fleet\ndata: ${JSON.stringify({ ...payload, ts: Date.now() })}\n\n`;
  for (const clientRes of sseClients) {
    try {
      clientRes.write(serialized);
    } catch {
      sseClients.delete(clientRes);
    }
  }
}

function clientKey(req, scope) {
  return `${scope}:${extractClientIp(req)}`;
}

function rateLimit(req, scope, maxRequests) {
  const key = clientKey(req, scope);
  const currentWindow = Math.floor(Date.now() / config.rateLimitWindowMs);

  const existing = rateLimitBuckets.get(key);
  if (!existing || existing.window !== currentWindow) {
    if (!existing && rateLimitBuckets.size >= MAX_ABUSE_CACHE_ENTRIES) {
      const oldest = rateLimitBuckets.keys().next().value;
      if (oldest !== undefined) rateLimitBuckets.delete(oldest);
    }
    rateLimitBuckets.set(key, { window: currentWindow, count: 1 });
    return { allowed: true, remaining: maxRequests - 1 };
  }

  existing.count += 1;
  return {
    allowed: existing.count <= maxRequests,
    remaining: Math.max(maxRequests - existing.count, 0)
  };
}

function cleanupCaches() {
  const now = Date.now();
  for (const [key, value] of idempotencyCache.entries()) {
    if (value.expiresAt <= now) idempotencyCache.delete(key);
  }
  const currentWindow = Math.floor(now / config.rateLimitWindowMs);
  for (const [key, bucket] of rateLimitBuckets.entries()) {
    if (bucket.window < currentWindow) rateLimitBuckets.delete(key);
  }
  for (const [key, expiresAt] of usedPowNonces.entries()) {
    if (expiresAt <= now) usedPowNonces.delete(key);
  }
  const resumeCutoff = now - Math.max(config.bookingLeaseMs * 4, 300000);
  for (const [rideId, entry] of recentRideResumes.entries()) {
    if ((entry.recordedAt || 0) <= resumeCutoff) recentRideResumes.delete(rideId);
  }
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload || {})).digest('hex');
}

function recordRideResume(rideId, resumedAt) {
  if (!recentRideResumes.has(rideId) && recentRideResumes.size >= 500) {
    const oldest = recentRideResumes.keys().next().value;
    if (oldest !== undefined) recentRideResumes.delete(oldest);
  }
  recentRideResumes.set(rideId, {
    resumedAt: Number.isFinite(resumedAt) && resumedAt > 0 ? resumedAt : Date.now(),
    recordedAt: Date.now()
  });
}

function scopedIdempotencyKey(req, key) {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const headerToken = typeof req.headers['x-session-token'] === 'string' ? req.headers['x-session-token'].trim() : '';
  const sid = verifySessionToken(headerToken) || verifySessionToken(parseCookies(req.headers.cookie).gd_sid || '');
  const scope = sid || extractClientIp(req);
  return `${scope}:${req.method}:${pathname}:${key}`;
}

function readIdempotentCache(scopedKey) {
  const local = idempotencyCache.get(scopedKey);
  if (local && local.expiresAt > Date.now()) return local;
  if (local) idempotencyCache.delete(scopedKey);
  return null;
}

function writeIdempotentCache(scopedKey, entry) {
  if (!idempotencyCache.has(scopedKey) && idempotencyCache.size >= MAX_ABUSE_CACHE_ENTRIES) {
    const oldest = idempotencyCache.keys().next().value;
    if (oldest !== undefined) idempotencyCache.delete(oldest);
  }
  idempotencyCache.set(scopedKey, entry);
}

async function runWithIdempotency(req, res, rid, body, handler) {
  const rawKey = req.headers['idempotency-key'];
  const trimmedKey = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!trimmedKey) {
    const result = await handler();
    return sendJson(res, result.statusCode, result.payload);
  }

  const scopedKey = scopedIdempotencyKey(req, trimmedKey);
  const payloadHash = hashPayload(body);

  const cached = readIdempotentCache(scopedKey);
  if (cached) {
    if (cached.payloadHash !== payloadHash) {
      return sendJson(res, 422, {
        error: 'Idempotency-Key reused with different request payload',
        requestId: rid
      });
    }
    metrics.idempotencyHits += 1;
    return sendJson(res, cached.statusCode, cached.payload, { 'X-Idempotency-Cache': 'HIT' });
  }

  if (idempotencyInFlight.has(scopedKey)) {
    const inFlight = idempotencyInFlight.get(scopedKey);
    if (inFlight.payloadHash !== payloadHash) {
      return sendJson(res, 422, {
        error: 'Idempotency-Key reused with different request payload',
        requestId: rid
      });
    }
    metrics.idempotencyHits += 1;
    const settled = await inFlight.promise;
    return sendJson(res, settled.statusCode, settled.payload, { 'X-Idempotency-Cache': 'HIT' });
  }

  const work = (async () => {
    const result = await handler();
    // Cache only committed 2xx/3xx successes so transient 429/409/5xx retries execute cleanly.
    if (result.statusCode >= 200 && result.statusCode < 400) {
      writeIdempotentCache(scopedKey, {
        statusCode: result.statusCode,
        payload: result.payload,
        payloadHash,
        expiresAt: Date.now() + config.idempotencyTtlMs
      });
    }
    return result;
  })();

  idempotencyInFlight.set(scopedKey, { payloadHash, promise: work });
  try {
    const result = await work;
    return sendJson(res, result.statusCode, result.payload);
  } finally {
    idempotencyInFlight.delete(scopedKey);
  }
}

setInterval(cleanupCaches, 60000).unref();

function enqueueEvent(type, payload) {
  if (eventQueue.length >= 2000) {
    eventQueue.shift();
  }
  eventQueue.push({
    id: requestId(),
    type,
    payload,
    createdAt: nowIso()
  });
}

setInterval(() => {
  if (eventQueue.length === 0) return;
  const batch = eventQueue.splice(0, 50);
  // This is the seam for Kafka/RabbitMQ/SQS. The current implementation keeps
  // the demo dependency-free while preserving the async event contract.
  for (const event of batch) {
    log('info', 'processed_async_event', event);
  }
}, 250).unref();

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;

    req.on('data', (chunk) => {
      if (tooLarge) return;
      body += chunk.toString();
      if (Buffer.byteLength(body) > config.requestBodyLimitBytes) {
        tooLarge = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
      }
    });

    req.on('end', () => {
      if (tooLarge) return;
      try {
        const parsed = body ? JSON.parse(body) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });

    req.on('error', reject);
  });
}

function parseCoordinate(value, fieldName) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw Object.assign(new Error(`${fieldName} must be a valid number`), { statusCode: 400 });
  }

  if (parsed < -100 || parsed > 100) {
    throw Object.assign(new Error(`${fieldName} must be between -100 and 100`), { statusCode: 400 });
  }

  return Math.round(parsed);
}

function parsePoint(payload, fieldName) {
  if (!payload || typeof payload !== 'object') {
    throw Object.assign(new Error(`${fieldName} is required`), { statusCode: 400 });
  }

  return {
    x: parseCoordinate(payload.x, `${fieldName}.x`),
    y: parseCoordinate(payload.y, `${fieldName}.y`)
  };
}

function parseTaxi(payload) {
  const point = parsePoint(payload, 'taxi');
  if (payload.driverId && typeof payload.driverId === 'string') {
    point.driverId = payload.driverId;
  }
  return point;
}

function fleetArgs(fleet) {
  const args = [String(fleet.length)];
  for (const driver of fleet) {
    args.push(String(driver.x), String(driver.y));
  }
  return args;
}

function fleetCommand(fleet) {
  return fleetArgs(fleet).join(' ');
}

function commandArgsFor(action, data) {
  if (action === 'route') {
    return [String(data.pickup.x), String(data.pickup.y), ...fleetArgs(data.fleet)];
  }

  if (action === 'book' || action === 'startRide') {
    const destination = action === 'book' ? data.pickup : data.dropoff;
    return [
      String(destination.x),
      String(destination.y),
      String(data.taxi.x),
      String(data.taxi.y),
      ...fleetArgs(data.fleet)
    ];
  }

  throw Object.assign(new Error(`Unsupported action: ${action}`), { statusCode: 500 });
}

function persistentCommandFor(action, data) {
  if (action === 'route') {
    return `route ${data.pickup.x} ${data.pickup.y} ${fleetCommand(data.fleet)}`;
  }

  if (action === 'book' || action === 'startRide') {
    const destination = action === 'book' ? data.pickup : data.dropoff;
    return `move ${destination.x} ${destination.y} ${data.taxi.x} ${data.taxi.y} ${fleetCommand(data.fleet)}`;
  }

  throw Object.assign(new Error(`Unsupported action: ${action}`), { statusCode: 500 });
}

function normalizeEngineResult(result) {
  if (Array.isArray(result.roadNetwork) && result.roadNetwork.length > config.maxRoadNetworkEdges) {
    result.roadNetworkEdgeCount = result.roadNetwork.length;
    result.roadNetwork = result.roadNetwork.slice(0, config.maxRoadNetworkEdges);
  }
  return result;
}

async function callPersistentBackend(action, data, rid) {
  const command = persistentCommandFor(action, data);
  const startedAt = Date.now();
  metrics.cppCalls += 1;

  try {
    const stdout = await dispatchEngineClient.request(command, config.cppTimeoutMs);
    const latencyMs = Date.now() - startedAt;
    metrics.totalCppLatencyMs += latencyMs;
    const result = normalizeEngineResult(JSON.parse(stdout.trim()));
    log('info', 'persistent_dispatch_engine_completed', { requestId: rid, action, latencyMs });
    return result;
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    metrics.cppFailures += 1;
    metrics.totalCppLatencyMs += latencyMs;
    log('error', 'persistent_dispatch_engine_failed', {
      requestId: rid,
      action,
      latencyMs,
      error: error.message
    });
    throw Object.assign(new Error('Failed to execute dispatch engine'), { statusCode: 502 });
  }
}

function callOneShotBackend(action, data, rid) {
  const args = commandArgsFor(action, data);
  const startedAt = Date.now();
  metrics.cppCalls += 1;

  return new Promise((resolve, reject) => {
    execFile(config.cppExecutable, args, {
      cwd: __dirname,
      timeout: config.cppTimeoutMs,
      windowsHide: true,
      maxBuffer: config.cppMaxBufferBytes
    }, (error, stdout, stderr) => {
      const latencyMs = Date.now() - startedAt;
      metrics.totalCppLatencyMs += latencyMs;

      if (error) {
        metrics.cppFailures += 1;
        log('error', 'cpp_backend_failed', {
          requestId: rid,
          action,
          latencyMs,
          error: error.message,
          stderr
        });
        reject(Object.assign(new Error('Failed to execute dispatch engine'), { statusCode: 502 }));
        return;
      }

      try {
        const result = normalizeEngineResult(JSON.parse(stdout.trim()));
        log('info', 'cpp_backend_completed', { requestId: rid, action, latencyMs });
        resolve(result);
      } catch (parseError) {
        metrics.cppFailures += 1;
        log('error', 'cpp_backend_parse_failed', {
          requestId: rid,
          action,
          latencyMs,
          error: parseError.message,
          stdout,
          stderr
        });
        reject(Object.assign(new Error('Dispatch engine returned invalid JSON'), { statusCode: 502 }));
      }
    });
  });
}

async function callCppBackend(action, data, rid) {
  if (config.dispatchEngineMode === 'persistent') {
    try {
      return await callPersistentBackend(action, data, rid);
    } catch (error) {
      log('warn', 'persistent_dispatch_engine_fallback_to_oneshot', {
        requestId: rid,
        action,
        error: error.message
      });
      metrics.persistentFallbacks += 1;
      return callOneShotBackend(action, data, rid);
    }
  }

  return callOneShotBackend(action, data, rid);
}

function prometheusMetrics() {
  const uptimeSeconds = Math.floor((Date.now() - metrics.startedAt) / 1000);
  const avgCppLatency = metrics.cppCalls
    ? metrics.totalCppLatencyMs / metrics.cppCalls
    : 0;

  return [
    `geodispatch_uptime_seconds ${uptimeSeconds}`,
    `geodispatch_requests_total ${metrics.totalRequests}`,
    `geodispatch_rejected_requests_total ${metrics.rejectedRequests}`,
    `geodispatch_rate_limited_requests_total ${metrics.rateLimitedRequests}`,
    `geodispatch_validation_failures_total ${metrics.validationFailures}`,
    `geodispatch_cpp_calls_total ${metrics.cppCalls}`,
    `geodispatch_cpp_failures_total ${metrics.cppFailures}`,
    `geodispatch_cpp_latency_average_ms ${avgCppLatency.toFixed(2)}`,
    `geodispatch_route_requests_total ${metrics.routeRequests}`,
    `geodispatch_booking_requests_total ${metrics.bookingRequests}`,
    `geodispatch_ride_requests_total ${metrics.rideRequests}`,
    `geodispatch_idempotency_hits_total ${metrics.idempotencyHits}`,
    `geodispatch_persistent_fallbacks_total ${metrics.persistentFallbacks}`,
    `geodispatch_async_queue_depth ${eventQueue.length}`
  ].join('\n');
}

async function handleRoute(req, res, rid) {
  const limit = await rateLimit(req, 'route', config.rateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Rate limit exceeded', requestId: rid });
  }

  const body = await parseBody(req);
  const pickup = parsePoint(body.pickup, 'pickup');
  metrics.routeRequests += 1;

  const fleet = await db.getAvailableDrivers();
  const result = await callCppBackend('route', { pickup, fleet }, rid);
  db.enrichEngineResultWithDrivers(result, fleet);
  enqueueEvent('ride.search.completed', { requestId: rid, pickup, candidateCount: result.nearestTaxis?.length || 0 });
  return sendJson(res, 200, { ...result, requestId: rid });
}

async function lockRequestedDriver(client, taxi) {
  if (taxi.driverId) {
    const selected = await client.query(`
      SELECT id, last_location_x AS x, last_location_y AS y, version
      FROM drivers
      WHERE id = $1 AND status = 'available'
      FOR UPDATE
    `, [taxi.driverId]);
    return selected.rows[0] || null;
  }

  const selected = await client.query(`
    SELECT id, last_location_x AS x, last_location_y AS y, version
    FROM drivers
    WHERE status = 'available'
      AND last_location_x = $1
      AND last_location_y = $2
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE
  `, [taxi.x, taxi.y]);
  return selected.rows[0] || null;
}

async function lockRideDriver(client, taxi, rideId) {
  if (rideId) {
    const selected = await client.query(`
      SELECT d.id, d.last_location_x AS x, d.last_location_y AS y, d.version
      FROM rides r
      JOIN drivers d ON d.id = r.driver_id
      WHERE r.id = $1
        AND r.status IN ('assigned', 'driver_arriving', 'in_progress')
      FOR UPDATE OF d, r
    `, [rideId]);
    return selected.rows[0] || null;
  }

  if (taxi.driverId) {
    const selected = await client.query(`
      SELECT id, last_location_x AS x, last_location_y AS y, version
      FROM drivers
      WHERE id = $1 AND status IN ('assigned', 'arriving', 'in_ride')
      FOR UPDATE
    `, [taxi.driverId]);
    return selected.rows[0] || null;
  }

  const selected = await client.query(`
    SELECT id, last_location_x AS x, last_location_y AS y, version
    FROM drivers
    WHERE status IN ('assigned', 'arriving', 'in_ride')
      AND last_location_x = $1
      AND last_location_y = $2
    ORDER BY updated_at DESC
    LIMIT 1
    FOR UPDATE
  `, [taxi.x, taxi.y]);
  return selected.rows[0] || null;
}

async function latestActiveRideForDriver(client, driverId) {
  const ride = await client.query(`
    SELECT id, client_session_id
    FROM rides
    WHERE driver_id = $1
      AND status IN ('assigned', 'driver_arriving', 'in_progress')
    ORDER BY requested_at DESC
    LIMIT 1
    FOR UPDATE
  `, [driverId]);
  return ride.rows[0] || null;
}

function normalizeDriverRow(row) {
  return {
    id: row.id,
    x: Number(row.x),
    y: Number(row.y),
    version: Number(row.version)
  };
}

function fleetWithSelected(selectedDriver, availableDrivers) {
  const selected = normalizeDriverRow(selectedDriver);
  return [
    selected,
    ...availableDrivers.filter((driver) => driver.id !== selected.id)
  ];
}

async function handleBook(req, res, rid) {
  const limit = await rateLimit(req, 'booking', config.bookingRateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Booking rate limit exceeded', requestId: rid });
  }

  const body = await parseBody(req);
  const pickup = parsePoint(body.pickup, 'pickup');
  const taxi = parseTaxi(body.taxi);
  metrics.bookingRequests += 1;

  return runWithIdempotency(req, res, rid, body, async () => {
    const rawIdem = req.headers['idempotency-key'];
    const idempotencyKey = typeof rawIdem === 'string' && rawIdem.trim() ? rawIdem.trim() : null;
    const payload = await db.withTransaction(async (client) => {
      const selectedDriver = await lockRequestedDriver(client, taxi);
      if (!selectedDriver) {
        return {
          statusCode: 409,
          payload: { error: 'Taxi is no longer available at requested location', requestId: rid }
        };
      }

      const fleet = await db.getAvailableDrivers(client);
      const result = await callCppBackend('book', {
        pickup,
        taxi: normalizeDriverRow(selectedDriver),
        fleet
      }, rid);

      if (result.error) {
        return {
          statusCode: 409,
          payload: { ...result, requestId: rid, driverId: selectedDriver.id }
        };
      }

      await client.query(`
        UPDATE drivers
        SET status = 'assigned',
            last_location = ST_SetSRID(ST_MakePoint($2, $3), 4326),
            last_location_x = $2,
            last_location_y = $3,
            version = version + 1,
            updated_at = now()
        WHERE id = $1
      `, [selectedDriver.id, pickup.x, pickup.y]);

      await client.query(`
        INSERT INTO driver_location_events (driver_id, location, x, y)
        VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326), $2, $3)
      `, [selectedDriver.id, pickup.x, pickup.y]);

      const ride = await client.query(`
        INSERT INTO rides (
          driver_id, status, pickup_x, pickup_y, dropoff_x, dropoff_y,
          estimated_distance, estimated_duration_seconds, idempotency_key, assigned_at
        )
        VALUES ($1, 'assigned', $2, $3, $2, $3, $4, $5, $6, now())
        RETURNING id
      `, [
        selectedDriver.id,
        pickup.x,
        pickup.y,
        result.distance ?? null,
        result.time ? Math.round(result.time * 60) : null,
        idempotencyKey
      ]);

      await client.query(`
        INSERT INTO ride_events (ride_id, event_type, payload)
        VALUES ($1, 'ride.booking.completed', $2::jsonb)
      `, [ride.rows[0].id, JSON.stringify({ requestId: rid, pickup, taxi })]);

      return {
        statusCode: 200,
        payload: {
          ...result,
          requestId: rid,
          rideId: ride.rows[0].id,
          driverId: selectedDriver.id,
          movedTo: { ...result.movedTo, driverId: selectedDriver.id }
        }
      };
    });

    enqueueEvent('ride.booking.completed', { requestId: rid, pickup, taxi, success: payload.statusCode === 200 });
    return payload;
  });
}

async function handleStartRide(req, res, rid) {
  const limit = await rateLimit(req, 'ride', config.bookingRateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Ride rate limit exceeded', requestId: rid });
  }

  const body = await parseBody(req);
  const dropoff = parsePoint(body.dropoff, 'dropoff');
  const taxi = parseTaxi(body.taxi);
  const rideId = typeof body.rideId === 'string' ? body.rideId : null;
  metrics.rideRequests += 1;

  const payload = await db.withTransaction(async (client) => {
    const selectedDriver = await lockRideDriver(client, taxi, rideId);
    if (!selectedDriver) {
      return {
        statusCode: 409,
        payload: { error: 'No assigned ride found for requested taxi', requestId: rid }
      };
    }

    const availableDrivers = await db.getAvailableDrivers(client);
    const fleet = fleetWithSelected(selectedDriver, availableDrivers);
    const result = await callCppBackend('startRide', {
      dropoff,
      taxi: normalizeDriverRow(selectedDriver),
      fleet
    }, rid);

    if (result.error) {
      return {
        statusCode: 409,
        payload: { ...result, requestId: rid, driverId: selectedDriver.id }
      };
    }

    await client.query(`
      UPDATE drivers
      SET status = 'available',
          last_location = ST_SetSRID(ST_MakePoint($2, $3), 4326),
          last_location_x = $2,
          last_location_y = $3,
          version = version + 1,
          updated_at = now()
      WHERE id = $1
    `, [selectedDriver.id, dropoff.x, dropoff.y]);

    await client.query(`
      INSERT INTO driver_location_events (driver_id, location, x, y)
      VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326), $2, $3)
    `, [selectedDriver.id, dropoff.x, dropoff.y]);

    const activeRide = rideId ? { id: rideId } : await latestActiveRideForDriver(client, selectedDriver.id);
    if (activeRide) {
      await client.query(`
        UPDATE rides
        SET status = 'completed',
            dropoff_x = $2,
            dropoff_y = $3,
            estimated_distance = COALESCE(estimated_distance, $4),
            estimated_duration_seconds = COALESCE(estimated_duration_seconds, $5),
            started_at = COALESCE(started_at, now()),
            completed_at = now()
        WHERE id = $1
      `, [
        activeRide.id,
        dropoff.x,
        dropoff.y,
        result.distance ?? null,
        result.time ? Math.round(result.time * 60) : null
      ]);

      await client.query(`
        INSERT INTO ride_events (ride_id, event_type, payload)
        VALUES ($1, 'ride.completed', $2::jsonb)
      `, [activeRide.id, JSON.stringify({ requestId: rid, dropoff, taxi })]);
    }

    return {
      statusCode: 200,
      payload: {
        ...result,
        requestId: rid,
        rideId: activeRide?.id,
        driverId: selectedDriver.id,
        movedTo: { ...result.movedTo, driverId: selectedDriver.id }
      }
    };
  });

  enqueueEvent('ride.completed', { requestId: rid, dropoff, taxi, success: payload.statusCode === 200 });
  return sendJson(res, payload.statusCode, payload.payload);
}

// ---------------------------------------------------------------------------
// Geo dispatch (Manhattan / MAP_MODE=manhattan) — routegeo / movegeo over the
// persistent engine. routegeo/movegeo are persistent-only commands, so these
// call dispatchEngineClient directly (no one-shot fallback for the geo path).
// ---------------------------------------------------------------------------
async function callGeoEngine(verb, paxLat, paxLon, cells, fleet, rid, { forceOneShot = false } = {}) {
  const command = geoDispatch.buildGeoCommand(verb, paxLat, paxLon, cells, fleet);
  const startedAt = Date.now();
  metrics.cppCalls += 1;
  try {
    const stdout = forceOneShot || config.dispatchEngineMode !== 'persistent' || dispatchEngineClient.disabled
      ? await dispatchEngineClient.runOneShot(command, config.cppTimeoutMs)
      : await dispatchEngineClient.request(command, config.cppTimeoutMs);
    metrics.totalCppLatencyMs += Date.now() - startedAt;
    return JSON.parse(stdout.trim());
  } catch (error) {
    if (!forceOneShot && config.dispatchEngineMode === 'persistent' && !dispatchEngineClient.disabled) {
      try {
        metrics.persistentFallbacks += 1;
        const stdout = await dispatchEngineClient.runOneShot(command, config.cppTimeoutMs);
        metrics.totalCppLatencyMs += Date.now() - startedAt;
        return JSON.parse(stdout.trim());
      } catch (fallbackError) {
        error = fallbackError;
      }
    }
    metrics.cppFailures += 1;
    metrics.totalCppLatencyMs += Date.now() - startedAt;
    log('error', 'geo_dispatch_engine_failed', { requestId: rid, verb, error: error.message });
    throw Object.assign(new Error('Failed to execute dispatch engine'), { statusCode: 502 });
  }
}

/** Relabel engine integer driverIds back to { driverId (uuid), taxiId } using a resolver fn. */
function mapCandidatesToDrivers(result, resolveDriver) {
  const resolveMeta = (engineId) => {
    const resolved = resolveDriver(engineId);
    if (!resolved) return null;
    if (typeof resolved === 'string') {
      return { driverId: resolved, taxiId: driverRegistry.taxiIdFor(resolved) };
    }
    return {
      driverId: resolved.id || resolved.driverId,
      taxiId: resolved.taxiId || driverRegistry.taxiIdFor(resolved.id || resolved.driverId)
    };
  };

  const relabel = (taxi) => {
    if (!taxi || taxi.driverId === undefined) return taxi;
    const meta = resolveMeta(taxi.driverId);
    return meta
      ? { ...taxi, engineDriverId: taxi.driverId, driverId: meta.driverId, taxiId: meta.taxiId }
      : taxi;
  };
  if (result && result.driverId !== undefined) {
    const meta = resolveMeta(result.driverId);
    if (meta) {
      result.engineDriverId = result.driverId;
      result.driverId = meta.driverId;
      result.taxiId = meta.taxiId;
    }
  }
  if (Array.isArray(result.candidates)) result.candidates = result.candidates.map(relabel);
  if (result.nearestTaxi) result.nearestTaxi = relabel(result.nearestTaxi);
  return result;
}

function filterPendingAssigned(result) {
  if (!result || !Array.isArray(result.candidates) || pendingAssignedIds.size === 0) {
    return result;
  }
  const filtered = result.candidates.filter((c) => !pendingAssignedIds.has(c.driverId));
  if (filtered.length !== result.candidates.length) {
    result.candidates = filtered.map((c, idx) => ({ ...c, rank: idx + 1 }));
    const best = result.candidates.find((c) => c.reachable !== false) || null;
    result.nearestTaxi = best ? { ...best } : null;
  }
  return result;
}

function assertInsideManhattan(latlon, label) {
  if (config.mapMode !== 'manhattan') return;
  if (!osm.isWithinManhattan(latlon.lat, latlon.lon)) {
    throw Object.assign(
      new Error(`${label} must be inside Manhattan city only.`),
      { statusCode: 400 }
    );
  }
}

/** Snap any coordinate inside bounds onto the nearest OSM road node. */
function snapPointToRoad(latlon, label) {
  assertInsideManhattan(latlon, label);
  const nearest = osm.nearestNodeWithDistance(latlon.lat, latlon.lon);
  if (!nearest || !nearest.node) {
    throw Object.assign(new Error('OSM road nodes are unavailable'), { statusCode: 500 });
  }
  return {
    lat: nearest.node.lat,
    lon: nearest.node.lon,
    nodeId: nearest.node.id,
    requestedLat: latlon.lat,
    requestedLon: latlon.lon,
    snapDistanceMeters: Number(nearest.distanceMeters.toFixed(1))
  };
}

async function handleSnapGeo(req, res, rid) {
  const limit = rateLimit(req, 'snap', config.rateLimitMaxRequests * 2);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Rate limit exceeded', requestId: rid });
  }
  const url = new URL(req.url, 'http://localhost');
  const rawLat = url.searchParams.get('lat');
  const rawLon = url.searchParams.get('lon');
  const rawPoint = geoDispatch.parseLatLon(
    { lat: rawLat === null ? NaN : Number(rawLat), lon: rawLon === null ? NaN : Number(rawLon) },
    'point'
  );
  const snapped = snapPointToRoad(rawPoint, 'Point');
  return sendJson(res, 200, { ...snapped, requestId: rid });
}

async function handleRouteGeo(req, res, rid) {
  const limit = rateLimit(req, 'route', config.rateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Rate limit exceeded', requestId: rid });
  }
  const session = resolveClientSession(req, res);

  const body = await parseBody(req);
  const rawPickup = geoDispatch.parseLatLon(body.pickup, 'pickup');
  const pickup = snapPointToRoad(rawPickup, 'Pickup');
  const snappedDropoff = body.dropoff !== undefined && body.dropoff !== null
    ? snapPointToRoad(geoDispatch.parseLatLon(body.dropoff, 'dropoff'), 'Dropoff')
    : null;
  metrics.routeRequests += 1;

  const availableEstimate = Math.max(0, totalFleetCount - activeBookings.size);
  const targetCandidates = availableEstimate > 0 ? Math.min(5, availableEstimate) : 5;
  const ringSteps = Array.from(new Set([h3util.H3_NEIGHBOR_RING_K, 8, 16, 28])).sort((a, b) => a - b);

  // Phase 3.5: query the PERSISTENT buckets — routegeo with cells only, no fleet.
  // Expand H3 rings progressively when corner pickups need cross-river candidates.
  try {
    await ensureFleetSynced(rid);
    const runStateful = async (searchCellList) => {
      const command = geoDispatch.buildRouteGeoStatefulCommand(pickup.lat, pickup.lon, searchCellList);
      metrics.cppCalls += 1;
      const startedAt = Date.now();
      const stdout = await dispatchEngineClient.request(command, config.cppTimeoutMs);
      metrics.totalCppLatencyMs += Date.now() - startedAt;
      const parsed = JSON.parse(stdout.trim());
      mapCandidatesToDrivers(parsed, (id) => driverRegistry.uuidFor(id));
      filterPendingAssigned(parsed);
      return parsed;
    };

    let result = null;
    for (const ringK of ringSteps) {
      result = await runStateful(h3util.searchCells(pickup.lat, pickup.lon, ringK));
      const foundCount = result.candidates?.length || 0;
      if (foundCount >= targetCandidates || (availableEstimate > 0 && foundCount >= availableEstimate)) {
        break;
      }
    }
    result.pickup = pickup;
    if (snappedDropoff) result.dropoff = snappedDropoff;

    enqueueEvent('ride.search.completed', {
      requestId: rid, pickup, candidateCount: result.candidates?.length || 0
    });
    return sendJson(res, 200, { ...result, requestId: rid });
  } catch (error) {
    if (error.statusCode === 503) {
      throw error;
    }

    // True one-shot fallback: spawn a fresh engine process with inline fleet.
    metrics.cppFailures += 1;
    metrics.persistentFallbacks += 1;
    log('warn', 'routegeo_stateful_fallback_to_oneshot', { requestId: rid, error: error.message });

    const drivers = (await db.getAvailableDriversGeo()).filter((d) => !pendingAssignedIds.has(d.id));
    const driverByIndex = new Map(drivers.map((d, idx) => [idx, d]));
    const { fleet } = geoDispatch.buildFleet(drivers);
    const oneshotTarget = Math.min(5, drivers.length);
    let result = null;
    if (drivers.length === 0) {
      result = await callGeoEngine('routegeo', pickup.lat, pickup.lon, h3util.searchCells(pickup.lat, pickup.lon, ringSteps[0]), fleet, rid, { forceOneShot: true });
    } else {
      for (const ringK of ringSteps) {
        result = await callGeoEngine(
          'routegeo',
          pickup.lat,
          pickup.lon,
          h3util.searchCells(pickup.lat, pickup.lon, ringK),
          fleet,
          rid,
          { forceOneShot: true }
        );
        if ((result.candidates?.length || 0) >= oneshotTarget) break;
      }
    }
    mapCandidatesToDrivers(result, (id) => driverByIndex.get(Number(id)));
    filterPendingAssigned(result);
    result.pickup = pickup;
    if (snappedDropoff) result.dropoff = snappedDropoff;

    enqueueEvent('ride.search.completed', {
      requestId: rid, pickup, candidateCount: result.candidates?.length || 0
    });
    return sendJson(res, 200, { ...result, requestId: rid, degraded: 'oneshot' });
  }
}

async function persistDriverMove(client, driverId, lat, lon, node, cell, status) {
  await client.query(`
    UPDATE drivers
    SET status = $6,
        last_location = ST_SetSRID(ST_MakePoint($3, $2), 4326),
        last_lat = $2,
        last_lon = $3,
        last_node_id = $4,
        current_h3_cell = $5,
        version = version + 1,
        updated_at = now()
    WHERE id = $1
  `, [driverId, lat, lon, node.id, cell, status]);

  await client.query(`
    INSERT INTO driver_location_events (driver_id, location, lat, lon, node_id)
    VALUES ($1, ST_SetSRID(ST_MakePoint($3, $2), 4326), $2, $3, $4)
  `, [driverId, lat, lon, node.id]);
}

async function handleBookGeo(req, res, rid) {
  const limit = rateLimit(req, 'booking', config.bookingRateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Booking rate limit exceeded', requestId: rid });
  }
  const session = resolveClientSession(req, res);
  const reqIp = extractClientIp(req);
  const reqSubnet = subnetKey(reqIp);

  const body = await parseBody(req);
  const rawPickup = geoDispatch.parseLatLon(body.pickup, 'pickup');
  const pickup = snapPointToRoad(rawPickup, 'Pickup');
  const requestedDriverId = typeof body.driverId === 'string' && body.driverId.trim() ? body.driverId.trim() : null;
  const allowFallback = body.allowFallback === true;
  metrics.bookingRequests += 1;

  return runWithIdempotency(req, res, rid, body, async () => {
    const rawIdem = req.headers['idempotency-key'];
    const idempotencyKey = typeof rawIdem === 'string' && rawIdem.trim() ? rawIdem.trim() : null;

    if (hasExpiredActiveBookings() || (totalFleetCount > 0 && activeBookings.size >= totalFleetCount)) {
      await sweepExpiredLeases('on-demand');
    }

    const holds = countActiveHoldsFor({ sessionId: session.sessionId, ip: reqIp, subnet: reqSubnet });
    if (session.sessionId && holds.sessionCount >= config.maxActiveRidesPerSession) {
      return {
        statusCode: 429,
        payload: {
          error: 'You already have an active vehicle hold — complete or cancel your current trip first',
          code: 'ACTIVE_HOLD_LIMIT',
          requestId: rid
        }
      };
    }
    if (reqIp !== 'unknown' && holds.ipCount >= config.maxActiveRidesPerIp) {
      return {
        statusCode: 429,
        payload: {
          error: 'Too many concurrent active trips from this network — please finish or wait for a hold to expire',
          code: 'IP_HOLD_LIMIT',
          requestId: rid
        }
      };
    }
    if (reqSubnet !== 'unknown' && holds.subnetCount >= config.maxActiveRidesPerSubnet) {
      return {
        statusCode: 429,
        payload: {
          error: 'Subnet active trip limit reached — please retry shortly',
          code: 'SUBNET_HOLD_LIMIT',
          requestId: rid
        }
      };
    }

    if (currentUtilization() >= config.surgePowThreshold && !verifyPowHeader(req.headers['x-proof-of-work'])) {
      return {
        statusCode: 429,
        payload: {
          error: 'High fleet demand — completing quick security verification',
          code: 'POW_REQUIRED',
          challenge: createPowChallenge(),
          requestId: rid
        }
      };
    }

    const bookSpecificDriver = async (targetDriverId, precomputedResult = null, precomputedNodeId = null) => {
      let result = precomputedResult;
      let expectedNodeId = precomputedNodeId;
      let resolvedTaxiId = precomputedResult?.taxiId || null;

      // Compute movegeo route outside the DB transaction so we never hold
      // Postgres FOR UPDATE locks while waiting on C++ engine I/O.
      if (!result) {
        const snapshot = await db.query(`
          SELECT d.id, d.last_lat, d.last_lon, d.last_node_id, d.current_h3_cell AS old_cell,
                 COALESCE(v.plate_number, 'TX-' || UPPER(LEFT(d.id::text, 6))) AS taxi_code
          FROM drivers d
          LEFT JOIN vehicles v ON v.driver_id = d.id
          WHERE d.id = $1 AND d.status = 'available'
        `, [targetDriverId]);
        if (!snapshot.rows[0]) {
          return {
            contended: true,
            statusCode: 409,
            payload: { error: 'Taxi is no longer available', code: 'DRIVER_UNAVAILABLE', driverId: targetDriverId, requestId: rid }
          };
        }
        const row = snapshot.rows[0];
        expectedNodeId = String(row.last_node_id);
        resolvedTaxiId = row.taxi_code;
        driverRegistry.intFor(row.id, resolvedTaxiId);
        const driverObj = {
          id: row.id,
          taxiId: resolvedTaxiId,
          lat: Number(row.last_lat),
          lon: Number(row.last_lon),
          nodeId: expectedNodeId,
          cell: row.old_cell
        };
        const { fleet } = geoDispatch.buildFleet([driverObj]);
        const targetCells = [driverObj.cell];
        result = await callGeoEngine('movegeo', pickup.lat, pickup.lon, targetCells, fleet, rid);
        mapCandidatesToDrivers(result, () => driverObj);
      }

      if (result.error || !result.driverId) {
        return { statusCode: 409, payload: { ...result, requestId: rid } };
      }

      return db.withTransaction(async (client) => {
        const locked = await client.query(`
          SELECT id, last_node_id
          FROM drivers
          WHERE id = $1 AND status = 'available'
          FOR UPDATE
        `, [targetDriverId]);

        if (!locked.rows[0] || (expectedNodeId && String(locked.rows[0].last_node_id) !== expectedNodeId)) {
          return {
            contended: true,
            statusCode: 409,
            payload: { error: 'Taxi is no longer available', code: 'DRIVER_UNAVAILABLE', driverId: targetDriverId, requestId: rid }
          };
        }

        const row = locked.rows[0];
        // Keep the driver's real road coordinates intact while assigned so a cancel
        // or lease expiry returns it to its actual Manhattan spot (only start-ride moves to dropoff).
        await client.query(`
          UPDATE drivers
          SET status = 'assigned',
              version = version + 1,
              updated_at = now()
          WHERE id = $1
        `, [row.id]);

        const ride = await client.query(`
          INSERT INTO rides (
            driver_id, status, pickup_lat, pickup_lon, dropoff_lat, dropoff_lon,
            estimated_distance, estimated_duration_seconds, idempotency_key,
            lease_expires_at, client_session_id, client_ip, assigned_at
          )
          VALUES (
            $1, 'assigned', $2, $3, $2, $3, $4, $5, $6,
            now() + ($7::bigint * interval '1 millisecond'), $8, $9, now()
          )
          RETURNING id, lease_expires_at,
                    EXTRACT(EPOCH FROM (lease_expires_at - now())) * 1000 AS lease_remaining_ms
        `, [
          row.id, pickup.lat, pickup.lon,
          result.graphDistance ?? null,
          result.estimatedTime ? Math.round(result.estimatedTime) : null,
          idempotencyKey,
          config.bookingLeaseMs,
          session.sessionId,
          reqIp !== 'unknown' ? reqIp : null
        ]);

        await client.query(`
          INSERT INTO ride_events (ride_id, event_type, payload)
          VALUES ($1, 'ride.booking.completed', $2::jsonb)
        `, [ride.rows[0].id, JSON.stringify({ requestId: rid, pickup, driverId: row.id })]);

        const taxiId = resolvedTaxiId || result.taxiId || driverRegistry.taxiIdFor(row.id);
        const rawLeaseRemaining = ride.rows[0].lease_remaining_ms;
        const leaseRemainingMs = rawLeaseRemaining !== undefined && rawLeaseRemaining !== null
          ? Math.max(0, Math.round(Number(rawLeaseRemaining)))
          : config.bookingLeaseMs;
        const leaseExpiresAt = ride.rows[0].lease_expires_at
          ? new Date(ride.rows[0].lease_expires_at).toISOString()
          : new Date(Date.now() + leaseRemainingMs).toISOString();

        return {
          statusCode: 200,
          driverId: row.id,
          expiresAtMs: Date.now() + leaseRemainingMs,
          payload: {
            ...result,
            requestId: rid,
            rideId: ride.rows[0].id,
            driverId: row.id,
            taxiId,
            leaseExpiresAt,
            leaseRemainingMs
          }
        };
      });
    };

    const runFallbackLoop = async (excludedDriverId = null) => {
      const ringSteps = Array.from(new Set([h3util.H3_NEIGHBOR_RING_K, 8, 16, 28])).sort((a, b) => a - b);
      const excludedIds = new Set(excludedDriverId ? [excludedDriverId] : []);
      let attemptOutcome = {
        statusCode: 409,
        payload: { error: 'No reachable taxi available', code: 'NO_FLEET_AVAILABLE', requestId: rid }
      };

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const drivers = (await db.getAvailableDriversGeo()).filter(
          (d) => !excludedIds.has(d.id) && !pendingAssignedIds.has(d.id)
        );
        if (drivers.length === 0) {
          attemptOutcome = {
            statusCode: 409,
            payload: { error: 'All Manhattan vehicles are currently on active trips', code: 'NO_FLEET_AVAILABLE', requestId: rid }
          };
          break;
        }
        const driverByIndex = new Map(drivers.map((d, idx) => [idx, d]));
        const { fleet } = geoDispatch.buildFleet(drivers);
        let result = null;
        for (const ringK of ringSteps) {
          result = await callGeoEngine(
            'movegeo',
            pickup.lat,
            pickup.lon,
            h3util.searchCells(pickup.lat, pickup.lon, ringK),
            fleet,
            rid
          );
          if (!result.error && result.driverId !== undefined) break;
        }
        mapCandidatesToDrivers(result, (id) => driverByIndex.get(Number(id)));

        if (result.error || typeof result.driverId !== 'string') {
          attemptOutcome = { statusCode: 409, payload: { ...result, requestId: rid } };
          break;
        }

        const selectedFallbackDriver = drivers.find((d) => d.id === result.driverId);
        attemptOutcome = await bookSpecificDriver(
          result.driverId,
          result,
          selectedFallbackDriver ? selectedFallbackDriver.nodeId : null
        );
        if (!attemptOutcome.contended) break;
        excludedIds.add(result.driverId);
      }

      if (attemptOutcome.statusCode === 200 && excludedDriverId) {
        attemptOutcome.payload.reassignedFrom = excludedDriverId;
      }
      return attemptOutcome;
    };

    let outcome;
    if (requestedDriverId) {
      outcome = await bookSpecificDriver(requestedDriverId);
      if (outcome.contended && allowFallback) {
        outcome = await runFallbackLoop(requestedDriverId);
      }
    } else {
      outcome = await runFallbackLoop();
    }

    // Track in-memory hold & hide immediately during the ~1ms Postgres->C++ gap.
    if (outcome.statusCode === 200) {
      pendingAssignedIds.add(outcome.driverId);
      recordActiveHold({
        driverId: outcome.driverId,
        rideId: outcome.payload.rideId,
        sessionId: session.sessionId,
        ip: reqIp,
        expiresAtMs: outcome.expiresAtMs
      });
      const removed = await removeTaxiInEngine(outcome.driverId, rid);
      if (removed) {
        pendingAssignedIds.delete(outcome.driverId);
      }
      broadcastFleetEvent({
        action: 'assigned',
        driverId: outcome.driverId,
        taxiId: outcome.payload.taxiId,
        availableCount: Math.max(0, totalFleetCount - activeBookings.size),
        totalCount: totalFleetCount
      });
    }

    enqueueEvent('ride.booking.completed', { requestId: rid, pickup, success: outcome.statusCode === 200 });
    return { statusCode: outcome.statusCode, payload: outcome.payload };
  });
}

async function handleStartRideGeo(req, res, rid) {
  const limit = rateLimit(req, 'ride', config.bookingRateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Ride rate limit exceeded', requestId: rid });
  }
  const session = resolveClientSession(req, res);

  const body = await parseBody(req);
  const rawDropoff = geoDispatch.parseLatLon(body.dropoff, 'dropoff');
  const snappedDropoff = snapPointToRoad(rawDropoff, 'Dropoff');
  const driverId = typeof body.driverId === 'string' && body.driverId.trim() ? body.driverId.trim() : null;
  const rideId = typeof body.rideId === 'string' && body.rideId.trim() ? body.rideId.trim() : null;
  metrics.rideRequests += 1;

  if (!driverId && !rideId) {
    return sendJson(res, 400, { error: 'driverId or rideId is required', requestId: rid });
  }

  const node = { id: snappedDropoff.nodeId, lat: snappedDropoff.lat, lon: snappedDropoff.lon };
  const cell = h3util.cellFor(node.lat, node.lon);

  const payload = await db.withTransaction(async (client) => {
    const selected = rideId
      ? await client.query(`
          SELECT d.id, d.current_h3_cell AS old_cell,
                 r.id AS ride_id, r.client_session_id
          FROM rides r JOIN drivers d ON d.id = r.driver_id
          WHERE r.id = $1 AND r.status IN ('assigned','driver_arriving','in_progress') FOR UPDATE OF d, r
        `, [rideId])
      : await client.query(`
          SELECT id, current_h3_cell AS old_cell FROM drivers
          WHERE id = $1 AND status IN ('assigned','arriving','in_ride') FOR UPDATE
        `, [driverId]);

    if (!selected.rows[0]) {
      return { statusCode: 409, payload: { error: 'No assigned ride found for driver', requestId: rid } };
    }
    const chosenId = selected.rows[0].id;
    if (driverId && chosenId !== driverId) {
      return { statusCode: 409, payload: { error: 'No assigned ride found for driver', requestId: rid } };
    }

    const activeRide = rideId
      ? { id: selected.rows[0].ride_id || rideId, client_session_id: selected.rows[0].client_session_id }
      : (await latestActiveRideForDriver(client, chosenId));
    if (activeRide?.client_session_id && activeRide.client_session_id !== session.sessionId) {
      return { statusCode: 403, payload: { error: 'Trip belongs to another session', requestId: rid } };
    }

    // Park the taxi strictly on its snapped OSM road node (never on off-road grass/buildings).
    await persistDriverMove(client, chosenId, node.lat, node.lon, node, cell, 'available');
    if (activeRide) {
      const completedRide = await client.query(`
        UPDATE rides
        SET status = 'completed', dropoff_lat = $2, dropoff_lon = $3,
            started_at = COALESCE(started_at, now()), completed_at = now()
        WHERE id = $1
          AND driver_id = $4
          AND status IN ('assigned', 'driver_arriving', 'in_progress')
        RETURNING id
      `, [activeRide.id, node.lat, node.lon, chosenId]);

      if (completedRide.rows[0]) {
        await client.query(`
          INSERT INTO ride_events (ride_id, event_type, payload)
          VALUES ($1, 'ride.completed', $2::jsonb)
        `, [activeRide.id, JSON.stringify({ requestId: rid, dropoff: snappedDropoff, driverId: chosenId })]);
      }
    }

    const taxiId = driverRegistry.taxiIdFor(chosenId);
    return {
      statusCode: 200,
      chosenId,
      payload: {
        success: true,
        requestId: rid,
        rideId: activeRide?.id,
        driverId: chosenId,
        taxiId,
        dropoff: snappedDropoff,
        taxiLocation: { lat: node.lat, lon: node.lon, nodeId: node.id }
      }
    };
  });

  if (payload.statusCode === 200) {
    clearActiveHold(payload.chosenId);
    await addTaxiInEngine(payload.chosenId, node.lat, node.lon, cell, node.id, rid);
    broadcastFleetEvent({
      action: 'available',
      driverId: payload.chosenId,
      taxiId: payload.payload.taxiId,
      availableCount: Math.max(0, totalFleetCount - activeBookings.size),
      totalCount: totalFleetCount
    });
  } else if (payload.statusCode === 409 && driverId) {
    clearActiveHold(driverId);
  }

  enqueueEvent('ride.completed', { requestId: rid, dropoff: snappedDropoff, success: payload.statusCode === 200 });
  return sendJson(res, payload.statusCode, payload.payload);
}

async function handleCancelRideGeo(req, res, rid) {
  const limit = rateLimit(req, 'ride', config.bookingRateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Rate limit exceeded', requestId: rid });
  }
  const session = resolveClientSession(req, res);

  const body = await parseBody(req);
  const rideId = typeof body.rideId === 'string' && body.rideId.trim() ? body.rideId.trim() : null;
  const driverId = typeof body.driverId === 'string' && body.driverId.trim() ? body.driverId.trim() : null;
  const tokenParam = typeof body.sessionToken === 'string' ? verifySessionToken(body.sessionToken) : null;
  const ownerSession = session.sessionId || tokenParam;

  if (!rideId && !driverId) {
    return sendJson(res, 400, { error: 'rideId or driverId is required', requestId: rid });
  }

  const outcome = await db.cancelActiveRide({ rideId, driverId, sessionId: ownerSession });
  if (outcome.forbidden) {
    return sendJson(res, 403, { error: 'Cannot cancel a trip held by another session', requestId: rid });
  }

  if (outcome.cancelled && outcome.driver) {
    const d = outcome.driver;
    clearActiveHold(d.id);
    await addTaxiInEngine(d.id, d.lat, d.lon, d.cell, d.nodeId, rid);
    broadcastFleetEvent({
      action: 'available',
      driverId: d.id,
      taxiId: d.taxiId,
      availableCount: Math.max(0, totalFleetCount - activeBookings.size),
      totalCount: totalFleetCount
    });
  }

  return sendJson(res, 200, {
    success: true,
    cancelled: Boolean(outcome.cancelled),
    rideId: outcome.rideId || rideId,
    requestId: rid
  });
}

async function handleRideLeaseGeo(req, res, rid) {
  const limit = rateLimit(req, 'ride', config.bookingRateLimitMaxRequests * 2);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Rate limit exceeded', requestId: rid });
  }
  const session = resolveClientSession(req, res);

  const body = await parseBody(req);
  const rideId = typeof body.rideId === 'string' && body.rideId.trim() ? body.rideId.trim() : null;
  const mode = body.mode === 'shorten' ? 'shorten' : 'resume';
  const tokenParam = typeof body.sessionToken === 'string' ? verifySessionToken(body.sessionToken) : null;
  const ownerSession = session.sessionId || tokenParam;
  const issuedAt = Number(body.issuedAt);
  const resumedAt = Number(body.resumedAt);

  if (!rideId) {
    return sendJson(res, 400, { error: 'rideId is required', requestId: rid });
  }

  if (mode === 'shorten' && Number.isFinite(issuedAt)) {
    const recentResume = recentRideResumes.get(rideId);
    if (recentResume && issuedAt <= recentResume.resumedAt) {
      return sendJson(res, 200, { active: true, ignoredStaleShorten: true, rideId, requestId: rid });
    }
  } else if (mode === 'resume') {
    recordRideResume(rideId, resumedAt);
  }

  const leaseMs = mode === 'shorten' ? 12000 : config.bookingLeaseMs;
  const updated = await db.updateRideLease({
    rideId,
    sessionId: ownerSession,
    mode,
    leaseMs
  });
  if (updated.forbidden) {
    return sendJson(res, 403, { error: 'Ride belongs to another session', requestId: rid });
  }
  if (!updated.active) {
    return sendJson(res, 200, { active: false, rideId, requestId: rid });
  }

  const remainingMs = updated.leaseRemainingMs ?? leaseMs;
  if (activeBookings.has(updated.driverId)) {
    activeBookings.get(updated.driverId).expiresAtMs = Date.now() + remainingMs;
  }

  return sendJson(res, 200, {
    ...updated,
    leaseRemainingMs: remainingMs,
    requestId: rid
  });
}

async function handleRideStatusGeo(req, res, rid) {
  const limit = rateLimit(req, 'ride', config.bookingRateLimitMaxRequests * 2);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Rate limit exceeded', requestId: rid });
  }
  const session = resolveClientSession(req, res);

  const url = new URL(req.url, 'http://localhost');
  const rideId = (url.searchParams.get('rideId') || '').trim();
  const resumedAtParam = Number(url.searchParams.get('resumedAt'));
  if (!rideId) {
    return sendJson(res, 400, { error: 'rideId query parameter is required', requestId: rid });
  }

  recordRideResume(rideId, resumedAtParam);

  const status = await db.updateRideLease({
    rideId,
    sessionId: session.sessionId,
    mode: 'resume',
    leaseMs: config.bookingLeaseMs
  });
  if (status.forbidden) {
    return sendJson(res, 403, { error: 'Ride belongs to another session', requestId: rid });
  }
  if (!status.active) {
    return sendJson(res, 200, { active: false, rideId, requestId: rid });
  }

  const remainingMs = status.leaseRemainingMs ?? config.bookingLeaseMs;
  if (activeBookings.has(status.driverId)) {
    activeBookings.get(status.driverId).expiresAtMs = Date.now() + remainingMs;
  }

  return sendJson(res, 200, {
    ...status,
    leaseRemainingMs: remainingMs,
    requestId: rid
  });
}

function handleEvents(req, res) {
  if (sseClients.size >= config.maxSseClients) {
    return sendJson(res, 503, { error: 'Live event stream busy' });
  }
  resolveClientSession(req, res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  res.write(`event: snapshot\ndata: ${JSON.stringify({
    availableCount: Math.max(0, totalFleetCount - activeBookings.size),
    totalCount: totalFleetCount,
    ts: Date.now()
  })}\n\n`);

  sseClients.add(res);
  req.on('close', () => {
    sseClients.delete(res);
  });
}

setInterval(() => {
  if (sseClients.size === 0) return;
  for (const clientRes of sseClients) {
    try {
      clientRes.write(': ping\n\n');
    } catch {
      sseClients.delete(clientRes);
    }
  }
}, 25000).unref();

let cachedMapPayload = null;
let cachedMapJsonBuffer = null;
let cachedMapGzipBuffer = null;
let cachedMapEtag = null;

function getMapPayload() {
  if (!cachedMapPayload) {
    const meta = osm.getMeta();
    const roads = osm.roadSegments(config.mapRoadLimit);
    // Cover the full max-zoomed-out (minZoom=11.5 / maxMapBounds) viewport with H3 hexagons
    // while keeping roads and operating bounds strictly inside the rectangle.
    const hexagons = h3util.cellsInBbox(
      meta.minLat - 0.14,
      meta.minLon - 0.22,
      meta.maxLat + 0.14,
      meta.maxLon + 0.22
    );
    cachedMapPayload = {
      bounds: { minLat: meta.minLat, maxLat: meta.maxLat, minLon: meta.minLon, maxLon: meta.maxLon },
      center: { lat: meta.centerLat, lon: meta.centerLon },
      rotationDeg: meta.rotationDeg,
      roads,
      hexagons
    };
    cachedMapJsonBuffer = Buffer.from(JSON.stringify(cachedMapPayload), 'utf8');
    cachedMapGzipBuffer = zlib.gzipSync(cachedMapJsonBuffer, { level: 6 });
    cachedMapEtag = `"${crypto.createHash('sha256').update(cachedMapJsonBuffer).digest('hex').slice(0, 16)}"`;
  }
  return cachedMapPayload;
}

async function handleMap(req, res, rid) {
  const limit = rateLimit(req, 'map', config.mapRateLimitMaxRequests);
  if (!limit.allowed) {
    metrics.rateLimitedRequests += 1;
    return sendJson(res, 429, { error: 'Map rate limit exceeded', requestId: rid });
  }
  getMapPayload();
  if (req.headers['if-none-match'] === cachedMapEtag) {
    res.writeHead(304, {
      ETag: cachedMapEtag,
      'Cache-Control': 'public, max-age=300',
      Vary: 'Origin, Accept-Encoding'
    });
    res.end();
    return;
  }

  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const useGzip = /\bgzip\b/i.test(acceptEncoding);
  const bodyBuf = useGzip ? cachedMapGzipBuffer : cachedMapJsonBuffer;
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=300',
    ETag: cachedMapEtag,
    Vary: 'Origin, Accept-Encoding',
    'Content-Length': String(bodyBuf.length)
  };
  if (useGzip) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(bodyBuf);
}

let leaseSweepInFlight = null;

async function sweepExpiredLeases(source = 'interval') {
  if (config.mapMode !== 'manhattan') return [];
  if (leaseSweepInFlight) return leaseSweepInFlight;
  leaseSweepInFlight = (async () => {
    try {
      const released = await db.releaseExpiredLeases(config.bookingLeaseMs);
      for (const driver of released) {
        clearActiveHold(driver.id);
        await addTaxiInEngine(driver.id, driver.lat, driver.lon, driver.cell, driver.nodeId, `lease-${source}`);
        broadcastFleetEvent({
          action: 'expired',
          driverId: driver.id,
          taxiId: driver.taxiId,
          availableCount: Math.max(0, totalFleetCount - activeBookings.size),
          totalCount: totalFleetCount
        });
      }
      if (released.length > 0) {
        log('info', 'expired_leases_released', { source, count: released.length });
      } else if (hasExpiredActiveBookings()) {
        await syncActiveHoldsFromDb();
      }
      return released;
    } catch (error) {
      log('warn', 'lease_sweep_failed', { source, error: error.message });
      return [];
    } finally {
      leaseSweepInFlight = null;
    }
  })();
  return leaseSweepInFlight;
}

async function syncActiveHoldsFromDb() {
  try {
    const counts = await db.getFleetCounts();
    if (counts.total > 0) totalFleetCount = counts.total;
    const holds = await db.getActiveHoldSummary();
    const liveIds = new Set();
    for (const h of holds) {
      liveIds.add(h.driverId);
      recordActiveHold(h);
    }
    for (const id of activeBookings.keys()) {
      if (!liveIds.has(id)) activeBookings.delete(id);
    }
  } catch (error) {
    log('warn', 'sync_active_holds_failed', { error: error.message });
  }
}

const server = http.createServer(async (req, res) => {
  const rid = req.headers['x-request-id'] || requestId();
  metrics.totalRequests += 1;
  setCors(req, res);
  res.setHeader('X-Request-Id', rid);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return sendJson(res, 400, { error: 'Invalid request URL', requestId: rid });
    }

    if (pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'geodispatch-api',
        dispatchEngine: 'c++ dynamic-kd-tree',
        dispatchEngineMode: config.dispatchEngineMode,
        requestId: rid
      });
    }

    if (pathname === '/ready' && req.method === 'GET') {
      await db.checkReady();
      return sendJson(res, 200, {
        status: 'ready',
        mapMode: config.mapMode,
        cppExecutable: config.cppExecutable,
        cppServerExecutable: config.cppServerExecutable,
        dispatchEngineMode: config.dispatchEngineMode,
        database: 'ready',
        availableDrivers: Math.max(0, totalFleetCount - activeBookings.size),
        totalDrivers: totalFleetCount,
        requestId: rid
      });
    }

    if (pathname === '/metrics' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(`${prometheusMetrics()}\n`);
      return;
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      return handleEvents(req, res);
    }

    if (pathname === '/api/map' && req.method === 'GET') {
      return await handleMap(req, res, rid);
    }

    if (pathname === '/api/snap' && req.method === 'GET') {
      return config.mapMode === 'manhattan'
        ? await handleSnapGeo(req, res, rid)
        : sendJson(res, 404, { error: 'Snap endpoint available only in geo mode', requestId: rid });
    }

    if (pathname === '/api/route' && req.method === 'POST') {
      return config.mapMode === 'manhattan'
        ? await handleRouteGeo(req, res, rid)
        : await handleRoute(req, res, rid);
    }

    if (pathname === '/api/book-taxi' && req.method === 'POST') {
      return config.mapMode === 'manhattan'
        ? await handleBookGeo(req, res, rid)
        : await handleBook(req, res, rid);
    }

    if ((pathname === '/api/start-ride' || pathname === '/api/move-taxi') && req.method === 'POST') {
      return config.mapMode === 'manhattan'
        ? await handleStartRideGeo(req, res, rid)
        : await handleStartRide(req, res, rid);
    }

    if (pathname === '/api/cancel-ride' && req.method === 'POST') {
      return await handleCancelRideGeo(req, res, rid);
    }

    if (pathname === '/api/ride-lease' && req.method === 'POST') {
      return await handleRideLeaseGeo(req, res, rid);
    }

    if (pathname === '/api/ride-status' && req.method === 'GET') {
      return await handleRideStatusGeo(req, res, rid);
    }

    metrics.rejectedRequests += 1;
    return sendJson(res, 404, { error: 'Not found', requestId: rid });
  } catch (error) {
    const isTransientDb = db.isTransientPgConnectionError(error);
    const statusCode = isTransientDb
      ? 503
      : (error.code === '23505'
        ? 409
        : (error.code === '22P02' ? 400 : (error.statusCode || 500)));
    if (statusCode === 400) metrics.validationFailures += 1;
    if (statusCode >= 400) metrics.rejectedRequests += 1;

    log(statusCode >= 500 ? 'error' : 'warn', 'request_failed', {
      requestId: rid,
      method: req.method,
      url: req.url,
      statusCode,
      error: error.message
    });

    const clientMessage = isTransientDb
      ? 'Database connection temporarily unavailable — please retry.'
      : (error.message || 'Internal server error');

    return sendJson(res, statusCode, {
      error: clientMessage,
      requestId: rid
    });
  }
});

async function waitForDatabase() {
  let lastError = null;
  for (let attempt = 1; attempt <= config.dbConnectRetries; attempt += 1) {
    try {
      await db.checkReady();
      return;
    } catch (error) {
      lastError = error;
      log('warn', 'database_not_ready_retrying', {
        attempt,
        maxAttempts: config.dbConnectRetries,
        error: error.message
      });
      if (attempt < config.dbConnectRetries) {
        await new Promise((resolve) => setTimeout(resolve, config.dbConnectRetryMs));
      }
    }
  }
  throw lastError;
}

async function start() {
  if (config.mapMode === 'manhattan') {
    osm.load(); // fail fast if OSM data is missing
  }
  await waitForDatabase();
  await db.ensureGeoSchema();
  await db.seedDemoDriversIfEmpty(log);
  await sweepExpiredLeases('startup');
  await db.repairOutOfBoundsDrivers(log);
  await syncActiveHoldsFromDb();

  setInterval(() => {
    // Only poll Postgres when at least one hold is active so serverless Neon can sleep when idle.
    if (activeBookings.size === 0) return;
    sweepExpiredLeases('interval').catch(() => {});
  }, config.leaseSweepIntervalMs).unref();

  server.listen(config.port, () => {
    log('info', 'geodispatch_api_started', {
      port: config.port,
      mapMode: config.mapMode,
      cppExecutable: config.cppExecutable,
      cppServerExecutable: config.cppServerExecutable,
      dispatchEngineMode: config.dispatchEngineMode,
      corsOrigins: config.allowedOrigins,
      bookingLeaseMs: config.bookingLeaseMs
    });
  });

  // Phase 3.5: prime the persistent engine index once at startup. Best-effort —
  // ensureFleetSynced() also lazily resyncs before the first geo request and
  // after any engine restart, so a failure here is non-fatal.
  if (config.mapMode === 'manhattan') {
    ensureFleetSynced('startup').catch((error) => {
      log('warn', 'startup_syncfleet_failed', { error: error.message });
    });
  }
}

start().catch((err) => {
  console.error("geodispatch_api_start_failed", err);
  process.exit(1);
});
