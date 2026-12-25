const { Pool } = require('pg');
const osm = require('./osm');
const h3util = require('./h3util');

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://geodispatch:geodispatch@localhost:5432/geodispatch';

// Phase 3 flips the default to Manhattan; the synthetic Delhi path stays
// available via MAP_MODE=synthetic.
const MAP_MODE = process.env.MAP_MODE || 'manhattan';
const DEMO_FLEET_SIZE = parseInt(process.env.DEMO_FLEET_SIZE || '50', 10);

const isLocalDb = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
const useSsl = process.env.DATABASE_SSL === 'true'
  || /sslmode=(require|verify-ca|verify-full)/i.test(DATABASE_URL)
  || (!isLocalDb && process.env.NODE_ENV === 'production');

const pool = new Pool({
  connectionString: DATABASE_URL,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  keepAlive: true,
  ...(useSsl ? { ssl: { rejectUnauthorized: process.env.DATABASE_SSL_STRICT === 'true' } } : {})
});

// Prevent unhandled 'error' events from crashing Node when serverless Postgres
// (e.g. Neon) closes an idle pooled connection.
pool.on('error', (err) => {
  console.error(JSON.stringify({
    level: 'warn',
    time: new Date().toISOString(),
    message: 'pg_pool_idle_client_error',
    error: err.message,
    code: err.code
  }));
});

function isTransientPgConnectionError(error) {
  if (!error) return false;
  const codes = new Set([
    '57P01', '57P02', '57P03',
    '08P01', '08000', '08003', '08006',
    'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'
  ]);
  if (codes.has(error.code)) return true;
  return /terminating connection due to administrator command|Connection terminated unexpectedly|Connection terminated due to connection timeout|server conn crashed|getaddrinfo/i.test(error.message || '');
}

const TRANSIENT_RETRY_DELAYS_MS = [150, 400];

const demoTaxiPoints = [
  [60, 99], [9, 50], [35, 36], [7, 30], [32, 23],
  [9, 13], [16, 44], [6, 47], [54, 23], [45, 15],
  [42, 17], [45, 30], [36, 25], [38, 71], [2, 86],
  [9, 70], [9, 69], [25, 67], [36, 91], [21, 97],
  [49, 72], [46, 67], [43, 68], [51, 76], [42, 79],
  [82, 48], [88, 12], [86, 7], [75, 0], [65, 5],
  [68, 3], [87, 2], [76, 35], [69, 23], [91, 40],
  [92, 33], [90, 40], [97, 45], [88, 45], [71, 99],
  [62, 58], [69, 56], [67, 55], [67, 69], [63, 64],
  [92, 76], [93, 66], [81, 49], [83, 79], [82, 97]
];

async function query(text, params) {
  let attempt = 0;
  while (true) {
    try {
      return await pool.query(text, params);
    } catch (error) {
      if (isTransientPgConnectionError(error) && attempt < TRANSIENT_RETRY_DELAYS_MS.length) {
        const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt];
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
}

async function withTransaction(fn) {
  const runOnce = async () => {
    const client = await pool.connect();
    let releaseError;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      releaseError = isTransientPgConnectionError(error) ? error : undefined;
      if (!releaseError) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  };

  let attempt = 0;
  while (true) {
    try {
      return await runOnce();
    } catch (error) {
      if (isTransientPgConnectionError(error) && attempt < TRANSIENT_RETRY_DELAYS_MS.length) {
        const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt];
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
}

async function checkReady() {
  await query('SELECT 1');
}

/**
 * Idempotently initialize base PostGIS schema (if empty DB) + Manhattan geo
 * columns so a fresh Postgres database only needs DATABASE_URL to boot.
 */
async function ensureGeoSchema() {
  const existing = await query(`SELECT to_regclass('public.drivers') AS tbl`);
  if (!existing.rows[0].tbl) {
    await query(`
      CREATE EXTENSION IF NOT EXISTS postgis;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;

      DO $$ BEGIN
        CREATE TYPE driver_status AS ENUM ('offline', 'available', 'assigned', 'arriving', 'in_ride');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;

      DO $$ BEGIN
        CREATE TYPE ride_status AS ENUM (
          'requested', 'matching', 'assigned', 'driver_arriving',
          'in_progress', 'completed', 'cancelled', 'failed'
        );
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;

      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        email TEXT UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS drivers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        status driver_status NOT NULL DEFAULT 'offline',
        last_location GEOMETRY(Point, 4326),
        last_location_x INTEGER,
        last_location_y INTEGER,
        version INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS vehicles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id UUID NOT NULL REFERENCES drivers(id),
        plate_number TEXT NOT NULL UNIQUE,
        vehicle_type TEXT NOT NULL DEFAULT 'standard',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS rides (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        rider_id UUID REFERENCES users(id),
        driver_id UUID REFERENCES drivers(id),
        status ride_status NOT NULL DEFAULT 'requested',
        pickup_x INTEGER,
        pickup_y INTEGER,
        dropoff_x INTEGER,
        dropoff_y INTEGER,
        estimated_distance NUMERIC(10, 2),
        estimated_duration_seconds INTEGER,
        idempotency_key TEXT UNIQUE,
        requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        assigned_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        cancelled_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS ride_events (
        id BIGSERIAL PRIMARY KEY,
        ride_id UUID REFERENCES rides(id),
        event_type TEXT NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS driver_location_events (
        id BIGSERIAL PRIMARY KEY,
        driver_id UUID NOT NULL REFERENCES drivers(id),
        location GEOMETRY(Point, 4326),
        x INTEGER,
        y INTEGER,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS pricing_quotes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID REFERENCES rides(id),
        base_fare NUMERIC(10, 2) NOT NULL,
        distance_fare NUMERIC(10, 2) NOT NULL,
        surge_multiplier NUMERIC(4, 2) NOT NULL DEFAULT 1.0,
        total_fare NUMERIC(10, 2) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS regions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        boundary GEOGRAPHY(Polygon, 4326),
        active_driver_count INTEGER NOT NULL DEFAULT 0,
        demand_score NUMERIC(10, 2) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_drivers_status ON drivers(status);
      CREATE INDEX IF NOT EXISTS idx_drivers_last_location ON drivers USING GIST(last_location);
      CREATE INDEX IF NOT EXISTS idx_rides_rider_status ON rides(rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_rides_driver_status ON rides(driver_id, status);
      CREATE INDEX IF NOT EXISTS idx_ride_events_ride_time ON ride_events(ride_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_driver_location_events_driver_time ON driver_location_events(driver_id, recorded_at DESC);
      CREATE INDEX IF NOT EXISTS idx_driver_location_events_geo ON driver_location_events USING GIST(location);
    `);
  }

  if (MAP_MODE !== 'manhattan') return;
  await query(`
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS last_lat DOUBLE PRECISION;
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS last_lon DOUBLE PRECISION;
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS last_node_id BIGINT;
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS current_h3_cell TEXT;
    ALTER TABLE rides ADD COLUMN IF NOT EXISTS pickup_lat DOUBLE PRECISION;
    ALTER TABLE rides ADD COLUMN IF NOT EXISTS pickup_lon DOUBLE PRECISION;
    ALTER TABLE rides ADD COLUMN IF NOT EXISTS dropoff_lat DOUBLE PRECISION;
    ALTER TABLE rides ADD COLUMN IF NOT EXISTS dropoff_lon DOUBLE PRECISION;
    ALTER TABLE rides ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;
    ALTER TABLE rides ADD COLUMN IF NOT EXISTS client_session_id TEXT;
    ALTER TABLE rides ADD COLUMN IF NOT EXISTS client_ip TEXT;
    ALTER TABLE rides ALTER COLUMN pickup_x DROP NOT NULL;
    ALTER TABLE rides ALTER COLUMN pickup_y DROP NOT NULL;
    ALTER TABLE rides ALTER COLUMN dropoff_x DROP NOT NULL;
    ALTER TABLE rides ALTER COLUMN dropoff_y DROP NOT NULL;
    ALTER TABLE driver_location_events ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
    ALTER TABLE driver_location_events ADD COLUMN IF NOT EXISTS lon DOUBLE PRECISION;
    ALTER TABLE driver_location_events ADD COLUMN IF NOT EXISTS node_id BIGINT;
    ALTER TABLE driver_location_events ALTER COLUMN x DROP NOT NULL;
    ALTER TABLE driver_location_events ALTER COLUMN y DROP NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_drivers_h3_cell ON drivers(current_h3_cell);
    CREATE INDEX IF NOT EXISTS idx_drivers_status_updated ON drivers(status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_rides_active_lease
      ON rides(status, lease_expires_at)
      WHERE status IN ('assigned', 'driver_arriving', 'in_progress');
  `);
}

async function seedDemoDriversIfEmpty(log = () => {}) {
  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(742026)');
    const existing = await client.query('SELECT COUNT(*)::int AS count FROM drivers');
    const existingCount = existing.rows[0].count;
    const allowTopUp = Boolean(process.env.DEMO_FLEET_SIZE) && MAP_MODE === 'manhattan';

    if (existingCount > 0 && (!allowTopUp || existingCount >= DEMO_FLEET_SIZE)) {
      return { seeded: false, count: existingCount };
    }

    if (MAP_MODE === 'manhattan') {
      return seedManhattanDrivers(log, client, existingCount);
    }

    for (let i = 0; i < demoTaxiPoints.length; i += 1) {
      const [x, y] = demoTaxiPoints[i];
      const driver = await client.query(`
        INSERT INTO drivers (name, status, last_location, last_location_x, last_location_y)
        VALUES ($1, 'available', ST_SetSRID(ST_MakePoint($2, $3), 4326), $2, $3)
        RETURNING id
      `, [`Demo Driver ${i + 1}`, x, y]);

      await client.query(`
        INSERT INTO vehicles (driver_id, plate_number, vehicle_type)
        VALUES ($1, $2, 'standard')
      `, [driver.rows[0].id, `DEMO-${String(i + 1).padStart(3, '0')}`]);

      await client.query(`
        INSERT INTO driver_location_events (driver_id, location, x, y)
        VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326), $2, $3)
      `, [driver.rows[0].id, x, y]);
    }

    log('info', 'seeded_demo_drivers', { count: demoTaxiPoints.length });
    return { seeded: true, count: demoTaxiPoints.length };
  });
}

/** Seed (or top up) drivers on Manhattan OSM road nodes with unique plates. */
async function seedManhattanDrivers(log = () => {}, txClient = null, startIndex = 0) {
  const seedNodes = osm.sampleNodes(DEMO_FLEET_SIZE);
  const run = async (client) => {
    for (let i = startIndex; i < seedNodes.length; i += 1) {
      const node = seedNodes[i];
      const cell = h3util.cellFor(node.lat, node.lon);
      const driver = await client.query(`
        INSERT INTO drivers (
          name, status, last_location, last_lat, last_lon, last_node_id, current_h3_cell
        )
        VALUES ($1, 'available', ST_SetSRID(ST_MakePoint($3, $2), 4326), $2, $3, $4, $5)
        RETURNING id
      `, [`Demo Driver ${i + 1}`, node.lat, node.lon, node.id, cell]);

      await client.query(`
        INSERT INTO vehicles (driver_id, plate_number, vehicle_type)
        VALUES ($1, $2, 'standard')
      `, [driver.rows[0].id, `DEMO-${String(i + 1).padStart(3, '0')}`]);

      await client.query(`
        INSERT INTO driver_location_events (driver_id, location, lat, lon, node_id)
        VALUES ($1, ST_SetSRID(ST_MakePoint($3, $2), 4326), $2, $3, $4)
      `, [driver.rows[0].id, node.lat, node.lon, node.id]);
    }
  };

  if (txClient) {
    await run(txClient);
  } else {
    await withTransaction(run);
  }

  const inserted = Math.max(0, seedNodes.length - startIndex);
  log('info', 'seeded_manhattan_drivers', { count: inserted, totalTarget: seedNodes.length });
  return { seeded: inserted > 0, count: seedNodes.length };
}

async function getAvailableDrivers(client = pool) {
  const result = await client.query(`
    SELECT id, last_location_x AS x, last_location_y AS y, version
    FROM drivers
    WHERE status = 'available'
      AND last_location_x IS NOT NULL
      AND last_location_y IS NOT NULL
    ORDER BY created_at ASC
  `);

  return result.rows.map((row) => ({
    id: row.id,
    x: Number(row.x),
    y: Number(row.y),
    version: Number(row.version)
  }));
}

/** Available drivers with real lat/lon/node_id/h3 cell and unique taxiId (manhattan path). */
async function getAvailableDriversGeo(client = pool) {
  const result = await client.query(`
    SELECT d.id, d.last_lat, d.last_lon, d.last_node_id, d.current_h3_cell, d.version,
           COALESCE(v.plate_number, 'TX-' || UPPER(LEFT(d.id::text, 6))) AS taxi_code
    FROM drivers d
    LEFT JOIN vehicles v ON v.driver_id = d.id
    WHERE d.status = 'available'
      AND d.last_lat IS NOT NULL
      AND d.last_lon IS NOT NULL
      AND d.last_node_id IS NOT NULL
      AND d.current_h3_cell IS NOT NULL
    ORDER BY d.created_at ASC
  `);

  return result.rows.map((row) => ({
    id: row.id,
    taxiId: row.taxi_code,
    lat: Number(row.last_lat),
    lon: Number(row.last_lon),
    nodeId: String(row.last_node_id),
    cell: row.current_h3_cell,
    version: Number(row.version)
  }));
}

function findDriverByPoint(drivers, point) {
  if (!point) return null;
  return drivers.find((driver) => driver.x === point.x && driver.y === point.y) || null;
}

function enrichEngineResultWithDrivers(result, drivers) {
  if (Array.isArray(result.nearestTaxis)) {
    result.nearestTaxis = result.nearestTaxis.map((taxi) => {
      const driver = findDriverByPoint(drivers, taxi.location);
      return driver ? { ...taxi, driverId: driver.id } : taxi;
    });
  }

  if (result.nearestTaxi) {
    const driver = findDriverByPoint(drivers, result.nearestTaxi.location);
    if (driver) {
      result.nearestTaxi = { ...result.nearestTaxi, driverId: driver.id };
    }
  }

  return result;
}

async function getFleetCounts(client = pool) {
  const result = await client.query(`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'available')::int AS available
    FROM drivers
  `);
  return {
    total: Number(result.rows[0]?.total || 0),
    available: Number(result.rows[0]?.available || 0)
  };
}

/** Snap any drivers outside bounds, off-road, or with stale/mismatched node_id strictly onto OSM road nodes. */
async function repairOutOfBoundsDrivers(log = () => {}) {
  if (MAP_MODE !== 'manhattan') return 0;
  const rowsRes = await query(`
    SELECT id, last_lat, last_lon, last_node_id, current_h3_cell
    FROM drivers
    WHERE last_lat IS NOT NULL AND last_lon IS NOT NULL
  `);
  let repaired = 0;
  for (const row of rowsRes.rows) {
    const lat = Number(row.last_lat);
    const lon = Number(row.last_lon);
    const existingNode = row.last_node_id !== null && row.last_node_id !== undefined
      ? osm.getNode(String(row.last_node_id))
      : null;
    const expectedCell = existingNode ? h3util.cellFor(existingNode.lat, existingNode.lon) : null;
    const strictlyOnRoadNode =
      osm.isWithinManhattan(lat, lon) &&
      Boolean(existingNode) &&
      Math.abs(lat - existingNode.lat) <= 1e-5 &&
      Math.abs(lon - existingNode.lon) <= 1e-5 &&
      row.current_h3_cell === expectedCell;
    if (strictlyOnRoadNode) continue;

    const snapped = osm.nearestNode(lat, lon);
    if (!snapped) continue;
    const cell = h3util.cellFor(snapped.lat, snapped.lon);
    await query(`
      UPDATE drivers
      SET last_location = ST_SetSRID(ST_MakePoint($3, $2), 4326),
          last_lat = $2,
          last_lon = $3,
          last_node_id = $4,
          current_h3_cell = $5,
          version = version + 1,
          updated_at = now()
      WHERE id = $1
    `, [row.id, snapped.lat, snapped.lon, snapped.id, cell]);
    repaired += 1;
  }
  if (repaired > 0) {
    log('info', 'repaired_out_of_bounds_drivers', { count: repaired });
  }
  return repaired;
}

async function getActiveHoldSummary(client = pool) {
  const result = await client.query(`
    SELECT r.id AS ride_id,
           r.driver_id,
           r.client_session_id,
           r.client_ip,
           r.lease_expires_at,
           EXTRACT(EPOCH FROM (r.lease_expires_at - now())) * 1000 AS remaining_ms,
           COALESCE(v.plate_number, 'TX-' || UPPER(LEFT(d.id::text, 6))) AS taxi_code
    FROM rides r
    JOIN drivers d ON d.id = r.driver_id
    LEFT JOIN vehicles v ON v.driver_id = d.id
    WHERE r.status IN ('assigned', 'driver_arriving', 'in_progress')
      AND d.status IN ('assigned', 'arriving', 'in_ride')
  `);
  return result.rows.map((row) => ({
    rideId: row.ride_id,
    driverId: row.driver_id,
    taxiId: row.taxi_code,
    sessionId: row.client_session_id || null,
    ip: row.client_ip || null,
    expiresAtMs: row.remaining_ms !== undefined && row.remaining_ms !== null
      ? Date.now() + Math.max(0, Math.round(Number(row.remaining_ms)))
      : (row.lease_expires_at ? new Date(row.lease_expires_at).getTime() : null)
  }));
}

async function releaseExpiredLeases(leaseMs = 90000) {
  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(742027)');

    const expiredRides = await client.query(`
      UPDATE rides
      SET status = 'cancelled',
          cancelled_at = now()
      WHERE id IN (
        SELECT id
        FROM rides
        WHERE status IN ('assigned', 'driver_arriving', 'in_progress')
          AND (
            (lease_expires_at IS NOT NULL AND lease_expires_at < now())
            OR (
              lease_expires_at IS NULL
              AND COALESCE(assigned_at, requested_at) < now() - ($1::bigint * interval '1 millisecond')
            )
          )
        ORDER BY requested_at ASC
        LIMIT 500
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, driver_id
    `, [leaseMs]);

    const expiredRideDriverIds = expiredRides.rows
      .map((r) => r.driver_id)
      .filter(Boolean);

    const releasedDrivers = await client.query(`
      UPDATE drivers d
      SET status = 'available',
          version = d.version + 1,
          updated_at = now()
      WHERE d.status IN ('assigned', 'arriving', 'in_ride')
        AND NOT EXISTS (
          SELECT 1 FROM rides r
          WHERE r.driver_id = d.id
            AND r.status IN ('assigned', 'driver_arriving', 'in_progress')
        )
        AND (
          (array_length($1::uuid[], 1) IS NOT NULL AND d.id = ANY($1::uuid[]))
          OR d.updated_at < now() - ($2::bigint * interval '1 millisecond')
        )
      RETURNING d.id, d.last_lat, d.last_lon, d.last_node_id, d.current_h3_cell
    `, [expiredRideDriverIds, leaseMs]);

    for (const r of expiredRides.rows) {
      await client.query(`
        INSERT INTO ride_events (ride_id, event_type, payload)
        VALUES ($1, 'ride.lease_expired', $2::jsonb)
      `, [r.id, JSON.stringify({ driverId: r.driver_id, reason: 'lease_expired' })]);
    }

    if (releasedDrivers.rows.length === 0) {
      return [];
    }

    const ids = releasedDrivers.rows.map((d) => d.id);
    const plates = await client.query(`
      SELECT driver_id, plate_number
      FROM vehicles
      WHERE driver_id = ANY($1::uuid[])
    `, [ids]);
    const plateByDriver = new Map(plates.rows.map((p) => [p.driver_id, p.plate_number]));

    return releasedDrivers.rows.map((row) => ({
      id: row.id,
      taxiId: plateByDriver.get(row.id) || `TX-${String(row.id).slice(0, 6).toUpperCase()}`,
      lat: Number(row.last_lat),
      lon: Number(row.last_lon),
      nodeId: String(row.last_node_id),
      cell: row.current_h3_cell
    }));
  });
}

async function cancelActiveRide({ rideId = null, driverId = null, sessionId = null }) {
  return withTransaction(async (client) => {
    const rideRow = rideId
      ? await client.query(`
          SELECT r.id AS ride_id, r.driver_id, r.client_session_id,
                 d.last_lat, d.last_lon, d.last_node_id, d.current_h3_cell
          FROM rides r
          JOIN drivers d ON d.id = r.driver_id
          WHERE r.id = $1
            AND r.status IN ('assigned', 'driver_arriving', 'in_progress')
          FOR UPDATE OF r, d
        `, [rideId])
      : await client.query(`
          SELECT r.id AS ride_id, d.id AS driver_id, r.client_session_id,
                 d.last_lat, d.last_lon, d.last_node_id, d.current_h3_cell
          FROM drivers d
          LEFT JOIN LATERAL (
            SELECT id, client_session_id
            FROM rides
            WHERE driver_id = d.id
              AND status IN ('assigned', 'driver_arriving', 'in_progress')
            ORDER BY requested_at DESC
            LIMIT 1
          ) r ON true
          WHERE d.id = $1
            AND d.status IN ('assigned', 'arriving', 'in_ride')
          FOR UPDATE OF d
        `, [driverId]);

    const row = rideRow.rows[0];
    if (!row) {
      return { cancelled: false };
    }

    if (row.client_session_id && row.client_session_id !== sessionId) {
      return { cancelled: false, forbidden: true };
    }

    if (row.ride_id) {
      await client.query(`
        UPDATE rides
        SET status = 'cancelled',
            cancelled_at = now()
        WHERE id = $1
      `, [row.ride_id]);

      await client.query(`
        INSERT INTO ride_events (ride_id, event_type, payload)
        VALUES ($1, 'ride.cancelled', $2::jsonb)
      `, [row.ride_id, JSON.stringify({ driverId: row.driver_id, reason: 'user_cancelled' })]);
    }

    await client.query(`
      UPDATE drivers
      SET status = 'available',
          version = version + 1,
          updated_at = now()
      WHERE id = $1
    `, [row.driver_id]);

    const plateRes = await client.query(
      'SELECT plate_number FROM vehicles WHERE driver_id = $1 LIMIT 1',
      [row.driver_id]
    );
    const taxiId = plateRes.rows[0]?.plate_number || `TX-${String(row.driver_id).slice(0, 6).toUpperCase()}`;

    return {
      cancelled: true,
      rideId: row.ride_id,
      driver: {
        id: row.driver_id,
        taxiId,
        lat: Number(row.last_lat),
        lon: Number(row.last_lon),
        nodeId: String(row.last_node_id),
        cell: row.current_h3_cell
      }
    };
  });
}

async function updateRideLease({ rideId, sessionId = null, mode = 'resume', leaseMs = 90000 }) {
  return withTransaction(async (client) => {
    const res = await client.query(`
      SELECT r.id AS ride_id, r.driver_id, r.status, r.assigned_at, r.lease_expires_at, r.client_session_id,
             EXTRACT(EPOCH FROM (r.lease_expires_at - now())) * 1000 AS initial_remaining_ms,
             EXTRACT(EPOCH FROM (COALESCE(r.assigned_at, now()) + ($2::bigint * interval '1 millisecond') - now())) * 1000 AS original_remaining_ms,
             d.last_lat, d.last_lon, d.last_node_id, d.current_h3_cell,
             COALESCE(v.plate_number, 'TX-' || UPPER(LEFT(d.id::text, 6))) AS taxi_code
      FROM rides r
      JOIN drivers d ON d.id = r.driver_id
      LEFT JOIN vehicles v ON v.driver_id = d.id
      WHERE r.id = $1
      FOR UPDATE OF r
    `, [rideId, leaseMs]);

    const row = res.rows[0];
    if (!row || !['assigned', 'driver_arriving', 'in_progress'].includes(row.status)) {
      return { active: false };
    }
    const isExpired = row.lease_expires_at
      ? (row.initial_remaining_ms !== undefined && row.initial_remaining_ms !== null
          ? Number(row.initial_remaining_ms) <= 0
          : new Date(row.lease_expires_at).getTime() <= Date.now())
      : false;
    const isOriginalWindowExpired = mode === 'resume' && (
      row.original_remaining_ms !== undefined && row.original_remaining_ms !== null
        ? Number(row.original_remaining_ms) <= 0
        : (row.assigned_at ? (new Date(row.assigned_at).getTime() + leaseMs) <= Date.now() : false)
    );
    if (isExpired || isOriginalWindowExpired) {
      return { active: false };
    }
    if (row.client_session_id && row.client_session_id !== sessionId) {
      return { active: false, forbidden: true };
    }

    // Resume restores ONLY the remaining portion of the original (assigned_at + leaseMs)
    // hold window, so refreshing the page never resets the 90s timer back to full.
    const updated = mode === 'shorten'
      ? await client.query(`
          UPDATE rides
          SET lease_expires_at = LEAST(
            COALESCE(lease_expires_at, now() + ($2::bigint * interval '1 millisecond')),
            now() + ($2::bigint * interval '1 millisecond')
          )
          WHERE id = $1
          RETURNING lease_expires_at,
                    EXTRACT(EPOCH FROM (lease_expires_at - now())) * 1000 AS lease_remaining_ms
        `, [rideId, leaseMs])
      : await client.query(`
          UPDATE rides
          SET lease_expires_at = LEAST(
            COALESCE(assigned_at, now()) + ($2::bigint * interval '1 millisecond'),
            now() + ($2::bigint * interval '1 millisecond')
          )
          WHERE id = $1
          RETURNING lease_expires_at,
                    EXTRACT(EPOCH FROM (lease_expires_at - now())) * 1000 AS lease_remaining_ms
        `, [rideId, leaseMs]);

    const updRow = updated.rows[0] || {};
    const leaseExpiresAt = updRow.lease_expires_at || row.lease_expires_at;
    const leaseRemainingMs = updRow.lease_remaining_ms !== undefined && updRow.lease_remaining_ms !== null
      ? Math.max(0, Math.round(Number(updRow.lease_remaining_ms)))
      : (leaseExpiresAt ? Math.max(0, new Date(leaseExpiresAt).getTime() - Date.now()) : leaseMs);

    return {
      active: true,
      rideId: row.ride_id,
      driverId: row.driver_id,
      taxiId: row.taxi_code,
      leaseExpiresAt,
      leaseRemainingMs,
      taxiLocation: {
        lat: Number(row.last_lat),
        lon: Number(row.last_lon),
        nodeId: String(row.last_node_id)
      }
    };
  });
}

module.exports = {
  pool,
  MAP_MODE,
  query,
  withTransaction,
  isTransientPgConnectionError,
  checkReady,
  ensureGeoSchema,
  seedDemoDriversIfEmpty,
  getAvailableDrivers,
  getAvailableDriversGeo,
  getFleetCounts,
  repairOutOfBoundsDrivers,
  getActiveHoldSummary,
  releaseExpiredLeases,
  cancelActiveRide,
  updateRideLease,
  findDriverByPoint,
  enrichEngineResultWithDrivers
};
