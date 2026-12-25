# GeoDispatch

Real-time spatial fleet dispatch and directed street routing over OpenStreetMap road data, powered by a persistent **C++17 spatial/graph engine**, **Node.js**, **PostgreSQL + PostGIS**, and **React + Leaflet**.

---

## Table of Contents

- [Why This Architecture](#why-this-architecture)
- [Mathematical Design & Time Complexity](#mathematical-design--time-complexity)
- [Concurrency, Leases & Abuse Protection](#concurrency-leases--abuse-protection)
- [Road Network & Snapping Invariants](#road-network--snapping-invariants)
- [System Architecture & Lifecycle](#system-architecture--lifecycle)
- [API Reference](#api-reference)
- [Project Structure](#project-structure)
- [Environment Variables](#environment-variables)
- [Local Setup & Benchmarking](#local-setup--benchmarking)
- [Production Deployment (Neon + Render + Vercel)](#production-deployment-neon--render--vercel)

---

## Why This Architecture

- **Persistent C++17 child process + Node.js gateway (`stdin/stdout`)** instead of in-JS routing or third-party distance APIs: Keeps a `22,153`-vertex / `40,135`-edge street graph and per-cell dynamic KD-trees resident in flat C++ memory with zero GC pauses and zero per-request CSV reloads, while Node.js owns HTTP, H3 math, SSE fan-out, and transactional Postgres calls (falling back automatically to one-shot subprocess execution if the persistent child exits).
- **PostgreSQL + PostGIS without Redis**: Row-level `SELECT ... FOR UPDATE` transactions enforce single-winner booking directly in the database, removing Redis operational overhead while keeping durable ride state, lease timestamps, and PostGIS audit logs in one store.
- **Two-stage filtering (H3 + Dynamic KD-Tree → CSR Multi-Target Dijkstra)** instead of ranking by Euclidean distance or scanning the whole fleet: Straight-line distance regularly misranks vehicles across rivers, bridges, and Manhattan's dense one-way grid (for example, a taxi parked along FDR Drive must loop west to Clinton/Delancey to enter the Williamsburg Bridge ramp). Spatial bucketing narrows the fleet first; weighted Dijkstra decides the final order over true legal driving paths, evaluating an expanded spatial pool (`4 × k = 20`) so a slightly farther straight-line vehicle on the right side of a river/ramp still beats a trapped nearer one.

---

## Mathematical Design & Time Complexity

| Component | Data Structure / Algorithm | Complexity & Optimality Guarantee |
|---|---|---|
| **Coarse Spatial Bucketing** | Resolution-8 H3 `gridDisk` progressive rings (`k ∈ {2, 8, 16, 28}`) | $O(1)$ per cell lookup; handles dense Midtown requests at `k = 2` (`19` cells) while still reaching outer NJ/Brooklyn/Queens corners when fewer than 5 free vehicles exist nearby. |
| **Per-Cell Fleet Index** | **Dual-Buffer Weight-Balanced Lazy-Delete KD-Tree** (`backend/engine/src/dynamic_kd_tree.cpp`) | $O(1)$ driver lookup via `unordered_map<id, KDNode*>` + $O(\log n)$ `liveSize` parent updates on delete. Weight rule $\alpha = 0.70$ strictly bounds height to $\le \log_{1/0.7} n \approx 1.94 \log_2 n$; tombstone rule $\beta = 0.50$ guarantees $\ge 50\%$ live nodes per subtree so kNN stays $O(\log n + k)$ average. |
| **De-Amortized Rebuilds** | `std::nth_element` ($\le 256$ live nodes) + 4-phase incremental `ShadowRebuildJob` ($> 256$) | Avoids $O(n \log n)$ stop-the-world stalls by spreading `COLLECTING → SORTING → BUILDING → CATCHING_UP` across bounded `stepBudget` slices (`max(128, 32 * bitWidth(n))`) and replaying concurrent delta ops before pointer swap. |
| **Shortest-Path Ranking** | **Dense Reverse CSR + Single Reverse Multi-Target Dijkstra** (`backend/engine/src/graph.cpp`) | Replaces $k$ independent forward searches and per-query hash maps with flat CSR arrays (`revHead`, `revTo`, `revWeight`) and $O(1)$ generation-stamped scratch arrays (`searchEpoch`, `targetEpoch`). Runs **one backward search** from `paxNode` and stops as soon as all `remainingTargets` settle. |
| **Road-Node Snapping** | `0.0025°` Uniform Spatial Grid (`backend/lib/osm.js`) & Static `DynamicKDTree` (C++) | Concentric grid scan terminates once `(ring - 1) · Δ · min(1, cos φ) > bestDist`, achieving exact parity with linear scan in **$O(1)$ expected time** (`0.024 ms` per lookup vs scanning `22,153` vertices). |
| **Map Payload & Rendering** | Pre-compressed `zlib` Buffer + `ETag` `304` + Leaflet HTML5 Canvas (`preferCanvas`) | Eliminates per-request `2.68 MB` `JSON.stringify` CPU on `/api/map` (`677.3 KB` gzipped once on startup; `0 B` on cache hit) and avoids rebuilding ~33k SVG DOM path strings during pan/zoom or 500ms hold timer ticks (`React.memo`). |

### Observed Benchmark (`backend/scripts/benchmark.js` against Neon + `22,153`-node graph)
At concurrency `5` (`40` live `/api/route` requests): **`187.2 req/s`**, **`0` failures**, **`p50 = 23.81 ms`**, **`p95 = 43.29 ms`**, **`p99 = 43.76 ms`**.

---

## Concurrency, Leases & Abuse Protection

Because all users share a finite live pool (`50` default vehicles) with no sign-in barrier, every booking path is guarded across Postgres, Node memory, and browser state:

1. **Zero Double-Booking + Seamless Contention Handling**:
   - `POST /api/book-taxi` executes `SELECT ... WHERE id = $1 AND status = 'available' FOR UPDATE` inside a transaction checking `expectedNodeId`. Only one concurrent client commits; losers receive `409 DRIVER_UNAVAILABLE` (prompting silent UI refresh) or automatically fail over via `runFallbackLoop` (up to `5` attempts) when `allowFallback: true` (`reassignedFrom`).
   - Right on commit, `pendingAssignedIds` hides the claimed `driverId` from `/api/route` during the sub-millisecond window before `removetaxi` updates the C++ index, while **Server-Sent Events (`GET /api/events`)** push live `assigned` / `available` / `expired` transitions so other open consoles refresh stale candidates and free/total counts (`49/50 free`) without polling or refreshing.

2. **Monotonic Refresh-Safe `90s` Holds & Idle-Smart Cleanup**:
   - Bookings set `assigned_at = now()` and `lease_expires_at = now() + 90s`. On tab unload (`pagehide`), the UI fires a `keepalive` `POST /api/ride-lease` (`mode: 'shorten'`) trimming the hold to `12s` so abandoned tabs release quickly.
   - On reload, `GET /api/ride-status` restores the trip via `LEAST(COALESCE(assigned_at, now()) + 90s, now() + 90s)` — **resuming from the original deadline instead of resetting back to 90s** — while ignoring stale out-of-order `pagehide` beacons whose `issuedAt <= resumedAt`.
   - A `15s` background sweeper cancels expired leases in Postgres and re-inserts released drivers into C++, automatically **skipping DB polls when `activeBookings.size === 0`** so serverless Postgres (Neon) can sleep when idle. On startup, `sweepExpiredLeases('startup')` cleans up anything left over from restarts.

3. **Rate Limiting, Idempotency & Surge PoW**:
   - **Proxy-safe IP extraction**: Reads the rightmost trusted hop (`TRUST_PROXY_HOPS = 1`) of `X-Forwarded-For` so forged leftmost headers cannot spoof IP rate limits.
   - **Idempotency**: Payload SHA-256 verification on `Idempotency-Key` prevents accidental double-clicks (`X-Idempotency-Cache: HIT`) and rejects payload mismatches (`422`), caching committed `2xx` outcomes only.
   - **Anti-Hoarding & Bot Backpressure**: HMAC-signed `X-Session-Token` (plus `HttpOnly` cookie fallback) limits concurrent holds per session (`1`), IP (`3`), and `/24` or `/48` subnet (`6`). C++ command queue depth (`MAX_ENGINE_QUEUE = 100`) fails fast with `503`, async event logging drains in bounded batches, and `>= 70%` fleet utilization activates a browser-solved SHA-256 Proof-of-Work challenge (`POW_DIFFICULTY_BITS = 14`) on bookings.

---

## Road Network & Snapping Invariants

- **Strict Operating Bounds**: Covers OpenStreetMap drivable roadways (`motorway` through `residential` and `living_street`, excluding `service`/pedestrian/private ways unless `taxi=yes`) clipped strictly inside `[40.7015518..40.8778412] × [-74.0180549..-73.9076185]` (Manhattan, Brooklyn, Queens, NJ, plus the George Washington, Queensboro, Williamsburg, Manhattan, and Brooklyn Bridges and Lincoln Tunnel).
- **Graph Scale & Connectivity**: Filtered to the largest strongly connected component (`82,333` → simplified via curvature-aware degree-2 contraction with `<= 2.0 m` deviation and `<= 150 m` spans) yielding **`22,153` vertices** (`nodes.csv`), **`40,135` directed edges** preserving OSM `oneway` rules (`edges.csv`), and **`29,803` unique undirected road segments** rendered on the map overlay. *(Note: OSM turn-restriction relations are not modeled as turn-expanded edges.)*
- **Road-Only Rule**: All pickups, dropoffs (`GET /api/snap` + backend validation), route geometry, displayed distances (road ETA and road meters only — no Euclidean "direct" clutter), and completed taxi positions sit on exact OSM vertices. On startup, `repairOutOfBoundsDrivers()` repairs any driver whose coordinates or `node_id` drift `> 1e-5°` from its graph vertex.

---

## System Architecture & Lifecycle

```text
React Console (Vercel, Leaflet Canvas + SSE)
   │  GET /api/map (gzip + ETag), GET /api/snap, GET /api/events
   │  POST /api/route, /api/book-taxi, /api/cancel-ride, /api/start-ride
   ▼
Node.js API Server (backend/server.js — Single Render Instance)
   ├── Validation, Road Snap Grid, Progressive H3 rings (h3-js)
   ├── Session / IP Rate Limits, Idempotency, Lease Sweeper, PoW Gate
   ├──── stdin / stdout JSON ────▶ C++17 Engine (dispatch_engine_server)
   │                                 • GeoTaxiIndex (per-H3 Dual-Buffer KD-Trees)
   │                                 • Reverse CSR Multi-Target Dijkstra (30 km/h ETA)
   └──── pg + PostGIS ───────────▶ Neon PostgreSQL
                                     • FOR UPDATE row locks, leases, ride/location logs
```

---

## API Reference

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness check returning service status and engine mode |
| `GET` | `/ready` | Postgres readiness check (`SELECT 1`) plus `availableDrivers` / `totalDrivers` counts |
| `GET` | `/metrics` | Prometheus metrics (requests, rate-limits, validation errors, C++ latency, fallbacks) |
| `GET` | `/api/map` | Pre-gzipped operating `bounds`, `29,803` clipped road segments, and `3,171` viewport H3 hex cells (`ETag` `304`) |
| `GET` | `/api/snap` | Snaps `?lat=...&lon=...` within bounds to nearest OSM vertex (`nodeId`, `lat`, `lon`, `snapDistanceMeters`) |
| `GET` | `/api/events` | SSE stream sending initial `snapshot` and live `assigned` / `available` / `expired` updates |
| `POST` | `/api/route` | Snaps `pickup` (and optional `dropoff`) to road vertices and returns top-5 vehicles ranked by road distance |
| `POST` | `/api/book-taxi` | Atomically assigns selected or fallback vehicle with `Idempotency-Key`, `90s` lease, and surge PoW check |
| `POST` | `/api/cancel-ride` | Releases an active held vehicle back to its pre-booking road node and notifies SSE clients |
| `POST` | `/api/ride-lease` | Handles `mode: 'shorten'` (`12s` unload trim) and `mode: 'resume'` bounded to `assigned_at + 90s` |
| `GET` | `/api/ride-status` | Restores an active held ride (`?rideId=...&resumedAt=...`) with exact remaining lease ms |
| `POST` | `/api/start-ride` | Completes trip at snapped road dropoff, moves driver in Postgres + C++ `addtaxi`, and returns `taxiLocation` |
| `POST` | `/api/move-taxi` | Alias for `/api/start-ride` |

---

## Project Structure

```text
GeoDispatch v2/
├── README.md
├── .gitignore
├── backend/
│   ├── server.js                      # HTTP router, SSE, concurrency/security middleware, engine IPC
│   ├── package.json
│   ├── .env.example
│   ├── lib/
│   │   ├── db.js                      # PG pool, retry/SSL logic, auto-schema, fleet seeding & road repair
│   │   ├── driver_registry.js         # Bidirectional UUID <-> C++ int driverId + DEMO plate mapping
│   │   ├── geo_dispatch.js            # Bounds validation and C++ wire command builders
│   │   ├── h3util.js                  # H3 res-8 lookups, gridDisk rings, uint64 conversion, hex polygons
│   │   └── osm.js                     # CSV loader, 0.0025° O(1) snap grid, road segments
│   ├── engine/
│   │   ├── include/                   # C++17 headers (DynamicKDTree, GridGraph CSR, GeoTaxiIndex, geo projection)
│   │   └── src/                       # Dual-buffer KD-tree, CSR Multi-Target Dijkstra, persistent server, CLI
│   └── scripts/
│       └── benchmark.js               # Concurrent load generator reporting RPS & p50/p95/p99 latency
├── frontend/
│   ├── package.json
│   ├── .env.example
│   ├── public/index.html
│   └── src/
│       ├── App.js                     # React dispatch console, Leaflet Canvas map, SSE & lease countdown UI
│       └── index.css                  # Responsive two-column layout and map marker styling
└── data/
    ├── nodes.csv                      # 22,153 clipped OSM vertices (node_id,lat,lon)
    ├── edges.csv                      # 40,135 weighted directed road segments (from,to,distance)
    └── meta.json                      # Rectangle bounds & projection center
```

---

## Environment Variables

### Backend (`backend/.env`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8002` | HTTP port (`PORT` injected automatically by Render) |
| `DATABASE_URL` | `postgres://geodispatch:geodispatch@localhost:5432/geodispatch` | Postgres/PostGIS connection string |
| `DATABASE_SSL` | *(auto)* | Forces TLS when `true`, `sslmode=require`, or non-local `production` |
| `DATABASE_SSL_STRICT` | `false` | Set `true` to enforce strict CA verification (`rejectUnauthorized: true`) |
| `CORS_ORIGINS` | `*` | Comma-separated allowed frontend origins |
| `MAP_MODE` | `manhattan` | `manhattan` (OSM + H3) or `synthetic` (legacy grid) |
| `DISPATCH_ENGINE_MODE` | `persistent` | `persistent` (`dispatch_engine_server`) or `oneshot` |
| `CPP_EXECUTABLE` | `./main_graph` (`.exe` on Win) | One-shot CLI binary path |
| `CPP_SERVER_EXECUTABLE` | `./dispatch_engine_server` (`.exe` on Win) | Persistent stdin/stdout engine path |
| `MAP_ROAD_LIMIT` | `35000` | Max undirected segments included in `/api/map` |
| `DEMO_FLEET_SIZE` | `50` | Target fleet size; raising it tops up `DEMO-051+` automatically on boot |
| `H3_RESOLUTION` / `H3_NEIGHBOR_RING_K` | `8` / `2` | Default H3 resolution and initial search ring radius |
| `CPP_TIMEOUT_MS` / `MAX_ENGINE_QUEUE` | `5000` / `100` | Engine request timeout and queue cap (`503` when exceeded) |
| `BOOKING_LEASE_MS` / `LEASE_SWEEP_INTERVAL_MS` | `90000` / `15000` | Max hold lease duration and active-hold sweep interval |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding window duration (ms) |
| `RATE_LIMIT_MAX_REQUESTS` | `60` | `/api/route` requests per IP per window (`snap` gets `2×`) |
| `BOOKING_RATE_LIMIT_MAX_REQUESTS` / `MAP_RATE_LIMIT_MAX_REQUESTS` | `10` / `30` | `/api/book-taxi` & `/api/start-ride` limit; `/api/map` limit |
| `MAX_ACTIVE_RIDES_PER_SESSION` / `_IP` / `_SUBNET` | `1` / `3` / `6` | Concurrent hold caps per session, IP, and subnet |
| `SURGE_POW_THRESHOLD` / `POW_DIFFICULTY_BITS` | `0.70` / `14` | Fleet utilization triggering SHA-256 PoW and bit difficulty |
| `TRUST_PROXY_HOPS` | `1` | Right-side proxy hops stripped when reading `X-Forwarded-For` |
| `SESSION_SECRET` | *(derived)* | HMAC secret for signing session and PoW tokens |
| `MAX_SSE_CLIENTS` / `IDEMPOTENCY_TTL_MS` | `500` / `300000` | Concurrent SSE cap and `Idempotency-Key` TTL |

### Frontend (`frontend/.env`)

| Variable | Default | Description |
|---|---|---|
| `REACT_APP_API_BASE_URL` | `http://localhost:8002/api` | Backend `/api` base URL |

---

## Local Setup & Benchmarking

Requires **Node.js `>= 18`**, **g++** (C++17), and **PostgreSQL with PostGIS**. On startup, `ensureGeoSchema()` and `seedDemoDriversIfEmpty()` create all tables, extensions, and 50 road-snapped `DEMO-001`..`DEMO-050` vehicles automatically.

```powershell
# 1. Compile C++ binaries (Windows; use `npm run build:cpp` on Linux/macOS)
cd backend
g++ -std=c++17 -O2 -I engine/include -o main_graph.exe engine/src/main.cpp engine/src/graph.cpp engine/src/dynamic_kd_tree.cpp engine/src/dispatch_engine.cpp
g++ -std=c++17 -O2 -I engine/include -o dispatch_engine_server.exe engine/src/engine_server.cpp engine/src/graph.cpp engine/src/dynamic_kd_tree.cpp engine/src/dispatch_engine.cpp

# 2. Configure & start API (http://localhost:8002)
copy .env.example .env   # set DATABASE_URL
npm install
npm start
```

```powershell
# 3. Configure & start React UI (http://localhost:3000)
cd frontend
copy .env.example .env
npm install
npm start

# 4. Run concurrent route benchmark
cd ..\backend
$env:REQUESTS='40'; $env:CONCURRENCY='5'; npm run benchmark
```

---

## Production Deployment (Neon + Render + Vercel)

1. **Neon Database**: Create a PostgreSQL database and run `CREATE EXTENSION IF NOT EXISTS postgis;` once. Note its cloud region (e.g. `ap-southeast-1` Singapore).
2. **Render Web Service (keep 1 instance)**:
   - Connect GitHub repo with **Root Directory** blank, **Runtime** `Node`, and pick the **same region as Neon**.
   - **Build Command**: `cd backend && npm install && npm run build:cpp`
   - **Start Command**: `cd backend && node server.js`
   - **Health Check Path**: `/health`
   - **Env Vars**: `NODE_ENV=production`, `DATABASE_URL=<neon_url>`, `CPP_EXECUTABLE=./main_graph`, `CPP_SERVER_EXECUTABLE=./dispatch_engine_server`, `DISPATCH_ENGINE_MODE=persistent`, `TRUST_PROXY_HOPS=1`, `MAP_ROAD_LIMIT=35000`, `SESSION_SECRET=<random_32+_chars>`, and initially `CORS_ORIGINS=*`.
3. **Vercel Frontend**:
   - Import the repo with **Root Directory** `frontend` (`Create React App`, `npm run build`, output `build`).
   - Set `REACT_APP_API_BASE_URL=https://<your-render-service>.onrender.com/api` and deploy.
4. **Lock CORS**: Once Vercel gives your live domain, set Render's `CORS_ORIGINS=https://<your-vercel-app>.vercel.app` (no trailing slash) and save to redeploy.
