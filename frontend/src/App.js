import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MapContainer, Marker, Polygon, Polyline, Popup, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import {
  CarFront,
  CheckCircle2,
  LocateFixed,
  MapPin,
  Navigation,
  RotateCcw,
  Route,
  ShieldCheck,
  Zap
} from 'lucide-react';
import 'leaflet/dist/leaflet.css';

const API_BASE_URL = (process.env.REACT_APP_API_BASE_URL || 'http://localhost:8002/api').replace(/\/+$/, '');
const SESSION_TOKEN_KEY = 'geodispatch_session_token_v1';
const ACTIVE_RIDE_KEY = 'geodispatch_active_ride_v1';

// Manhattan fallback center & permissible bounds until /api/map responds.
const MANHATTAN_CENTER = [40.7896965, -73.9628367];
const FALLBACK_BOUNDS = {
  minLat: 40.7015518,
  maxLat: 40.8778412,
  minLon: -74.0180549,
  maxLon: -73.9076185
};

function formatLatLon(point) {
  if (!point) return 'Not selected';
  return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`;
}

function formatMeters(meters) {
  if (meters === null || meters === undefined) return '--';
  return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`;
}

function formatEta(seconds) {
  if (seconds === null || seconds === undefined) return '--';
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds - mins * 60);
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs}s`;
}

function formatCountdown(totalSeconds) {
  if (totalSeconds === null || totalSeconds === undefined) return '';
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function createDivIcon(className, html) {
  return L.divIcon({
    className,
    html,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
    popupAnchor: [0, -18]
  });
}

const pickupIcon = createDivIcon('geo-marker', '<div class="marker marker-pickup"><span></span></div>');
const dropoffIcon = createDivIcon('geo-marker', '<div class="marker marker-dropoff"><span></span></div>');
const taxiIcon = (rank, isPrimary) => createDivIcon(
  'geo-marker',
  `<div class="marker marker-taxi ${isPrimary ? 'marker-taxi-prime' : ''}"><span>${rank}</span></div>`
);

function isWithinBounds(point, bounds) {
  if (!bounds) return true;
  return (
    point.lat >= bounds.minLat &&
    point.lat <= bounds.maxLat &&
    point.lon >= bounds.minLon &&
    point.lon <= bounds.maxLon
  );
}

function createIdempotencyKey() {
  return `booking-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota/private mode issues.
  }
}

function safeStorageRemove(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage issues.
  }
}

function bufferHasLeadingZeroBits(bytes, bits) {
  let rem = bits;
  for (let i = 0; i < bytes.length && rem > 0; i += 1) {
    if (rem >= 8) {
      if (bytes[i] !== 0) return false;
      rem -= 8;
    } else {
      const mask = (0xff << (8 - rem)) & 0xff;
      return (bytes[i] & mask) === 0;
    }
  }
  return true;
}

async function solvePowChallenge(challenge) {
  if (!challenge || !window.crypto?.subtle) return null;
  const encoder = new TextEncoder();
  const { salt, expiresAt, difficulty, sig } = challenge;
  for (let nonce = 0; nonce < 1000000; nonce += 1) {
    const digest = await window.crypto.subtle.digest('SHA-256', encoder.encode(`${salt}:${nonce}`));
    if (bufferHasLeadingZeroBits(new Uint8Array(digest), difficulty)) {
      return `${salt}.${expiresAt}.${difficulty}.${sig}.${nonce}`;
    }
  }
  return null;
}

async function requestJson(url, options = {}, onSessionToken = null) {
  const response = await fetch(url, options);
  const nextToken = response.headers.get('X-Session-Token');
  if (nextToken && onSessionToken) {
    onSessionToken(nextToken);
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const err = new Error((data && data.error) || `HTTP ${response.status}`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

function MapClickHandler({ selectMode, onSelect }) {
  useMapEvents({
    click(event) {
      // Leaflet gives {lat, lng}; convert to the backend's {lat, lon} contract.
      onSelect(selectMode, { lat: event.latlng.lat, lon: event.latlng.lng });
    }
  });
  return null;
}

// Fits the map to the Manhattan bounds returned by /api/map (once available).
function FitBounds({ bounds }) {
  const map = useMap();
  useEffect(() => {
    if (!bounds) return;
    const latLngBounds = L.latLngBounds(
      [bounds.minLat, bounds.minLon],
      [bounds.maxLat, bounds.maxLon]
    );
    map.fitBounds(latLngBounds, { padding: [12, 12] });
  }, [bounds, map]);
  return null;
}

const ROAD_PATH_OPTIONS = { color: '#64748b', weight: 0.85, opacity: 0.48, interactive: false };
const HEX_PATH_OPTIONS = { color: '#ec4899', weight: 0.7, opacity: 0.45, fill: true, fillOpacity: 0.02, interactive: false };
const BOUNDARY_PATH_OPTIONS = {
  color: '#374151',
  weight: 1.5,
  opacity: 0.65,
  dashArray: '6 6',
  fill: false,
  interactive: false
};
const ROUTE_PRIMARY_OPTIONS = { color: '#10b981', weight: 5, opacity: 0.95 };
const ROUTE_ALT_OPTIONS = { color: '#2563eb', weight: 2.5, opacity: 0.35 };

const DispatchMap = React.memo(function DispatchMap({ mapData, pickupGeo, dropoffGeo, result, bookResult, rideResult, selectedDriverId, stage, selectMode, onSelect }) {
  // Real taxi positions (lat/lon) + backend route paths from the geo API.
  const taxis = useMemo(() => {
    if (stage === 'completed') {
      const parkedLoc = rideResult?.taxiLocation || rideResult?.dropoff;
      if (!rideResult?.success || !parkedLoc) return [];
      return [{
        rank: 1,
        parked: true,
        driverId: rideResult.driverId,
        taxiId: rideResult.taxiId,
        location: parkedLoc,
        pathLatLng: []
      }];
    }
    if (stage === 'booked' && bookResult?.taxiLocation) {
      return [{
        rank: 1,
        driverId: bookResult.driverId,
        taxiId: bookResult.taxiId,
        location: bookResult.taxiLocation,
        estimatedTime: bookResult.estimatedTime,
        graphDistance: bookResult.graphDistance,
        pathLatLng: (bookResult.path || []).map((p) => [p.lat, p.lon])
      }];
    }
    if (!result?.candidates) return [];
    return result.candidates
      .filter((taxi) => taxi.location)
      .map((taxi) => ({
        ...taxi,
        pathLatLng: (taxi.path || []).map((p) => [p.lat, p.lon])
      }));
  }, [result, bookResult, rideResult, stage]);

  // All road segments as a single multi-polyline (one Leaflet layer, fast).
  const roadSegments = useMemo(
    () => (mapData?.roads || []).map((road) => [road.from, road.to]),
    [mapData]
  );

  // All H3 cell boundaries as a single multi-polygon overlay.
  const hexPolygons = useMemo(
    () => (mapData?.hexagons || []).map((hex) => [hex.boundary]),
    [mapData]
  );

  const activeBounds = mapData?.bounds || FALLBACK_BOUNDS;
  const maxMapBounds = useMemo(
    () => [
      [activeBounds.minLat - 0.035, activeBounds.minLon - 0.045],
      [activeBounds.maxLat + 0.035, activeBounds.maxLon + 0.045]
    ],
    [activeBounds]
  );
  const permissibleBoundary = useMemo(
    () => [
      [activeBounds.minLat, activeBounds.minLon],
      [activeBounds.minLat, activeBounds.maxLon],
      [activeBounds.maxLat, activeBounds.maxLon],
      [activeBounds.maxLat, activeBounds.minLon]
    ],
    [activeBounds]
  );

  return (
    <div className="map-shell">
      <MapContainer
        center={MANHATTAN_CENTER}
        zoom={13}
        minZoom={11.5}
        maxZoom={18}
        zoomSnap={0.5}
        zoomDelta={0.5}
        preferCanvas
        maxBounds={maxMapBounds}
        maxBoundsViscosity={0.92}
        className="dispatch-map"
      >
        <TileLayer
          attribution="&copy; OpenStreetMap contributors"
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        <FitBounds bounds={mapData?.bounds} />
        <MapClickHandler selectMode={selectMode} onSelect={onSelect} />

        {/* Layer 1: Manhattan road graph */}
        {roadSegments.length > 0 && (
          <Polyline positions={roadSegments} pathOptions={ROAD_PATH_OPTIONS} />
        )}

        {/* Layer 2: H3 hexagon overlay */}
        {hexPolygons.length > 0 && (
          <Polygon positions={hexPolygons} pathOptions={HEX_PATH_OPTIONS} />
        )}

        {/* Layer 2b: Permissible Manhattan operating boundary */}
        <Polygon positions={permissibleBoundary} pathOptions={BOUNDARY_PATH_OPTIONS} />

        {/* Layer 3: passenger pickup / dropoff */}
        {pickupGeo && (
          <Marker position={[pickupGeo.lat, pickupGeo.lon]} icon={pickupIcon}>
            <Popup>Pickup: {formatLatLon(pickupGeo)}</Popup>
          </Marker>
        )}
        {dropoffGeo && (
          <Marker position={[dropoffGeo.lat, dropoffGeo.lon]} icon={dropoffIcon}>
            <Popup>Dropoff: {formatLatLon(dropoffGeo)}</Popup>
          </Marker>
        )}

        {/* Layer 4: taxi markers at real lat/lon */}
        {taxis.map((taxi, index) => {
          const isPrimary = selectedDriverId ? taxi.driverId === selectedDriverId : index === 0;
          return (
            <Marker
              key={`taxi-${taxi.driverId ?? taxi.rank}`}
              position={[taxi.location.lat, taxi.location.lon]}
              icon={taxiIcon(taxi.rank, isPrimary)}
            >
              <Popup>
                {taxi.taxiId ? `${taxi.taxiId}${taxi.parked ? '' : ` (#${taxi.rank})`}` : `Vehicle #${taxi.rank}`}<br />
                {taxi.parked ? (
                  <>
                    Available on road dropoff<br />
                    {formatLatLon(taxi.location)}
                  </>
                ) : (
                  <>
                    ETA: {formatEta(taxi.estimatedTime)}<br />
                    Road distance: {formatMeters(taxi.graphDistance)}
                  </>
                )}
              </Popup>
            </Marker>
          );
        })}

        {/* Layer 5: Weighted Dijkstra road-only route paths */}
        {taxis.map((taxi, index) => {
          const isPrimary = selectedDriverId ? taxi.driverId === selectedDriverId : index === 0;
          return (
            <React.Fragment key={`route-group-${taxi.driverId ?? taxi.rank}`}>
              {taxi.pathLatLng.length > 1 && (
                <Polyline
                  positions={taxi.pathLatLng}
                  pathOptions={isPrimary ? ROUTE_PRIMARY_OPTIONS : ROUTE_ALT_OPTIONS}
                />
              )}
            </React.Fragment>
          );
        })}
      </MapContainer>

      <div className="map-overlay top-left">
        <span className="pulse-dot" />
        Live dispatch over Manhattan
      </div>

      <div className="map-overlay bottom-right">
        Click map to set <strong>{selectMode === 'pickup' ? 'pickup' : 'dropoff'}</strong>
      </div>
    </div>
  );
});

function LocationPanel({ title, icon: Icon, geo, active, onUseMode }) {
  return (
    <button type="button" className={`location-panel ${active ? 'active' : ''}`} onClick={onUseMode}>
      <div className="location-icon">
        <Icon size={15} />
      </div>
      <div className="location-meta">
        <span>{title}</span>
        <strong>{geo ? `${geo.lat.toFixed(4)}, ${geo.lon.toFixed(4)}` : 'Not selected'}</strong>
      </div>
    </button>
  );
}

function CandidateList({ result, selectedDriverId, onSelectDriver, onBookTaxi, booking, stage }) {
  if (!result?.candidates) {
    return (
      <div className="empty-state">
        <strong>No dispatch query yet</strong>
        <span>Select pickup/dropoff and run matching.</span>
      </div>
    );
  }

  if (result.candidates.length === 0) {
    return (
      <div className="empty-state">
        <strong>No available vehicles found</strong>
        <span>Wait a few seconds for an active hold to free or try another pickup.</span>
      </div>
    );
  }

  const reachableSelected = result.candidates.find(
    (c) => c.driverId === selectedDriverId && c.reachable !== false
  ) || result.nearestTaxi;

  return (
    <div className="candidate-list">
      {result.candidates.map((taxi, index) => {
        const isReachable = taxi.reachable !== false;
        const isSelected = reachableSelected?.driverId
          ? taxi.driverId === reachableSelected.driverId
          : index === 0;
        const canPick = stage === 'search' && isReachable && Boolean(taxi.driverId);

        return (
          <div
            key={`${taxi.driverId ?? taxi.rank}`}
            role={canPick ? 'button' : undefined}
            tabIndex={canPick ? 0 : undefined}
            onClick={() => { if (canPick) onSelectDriver(taxi.driverId); }}
            onKeyDown={(e) => {
              if (canPick && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                onSelectDriver(taxi.driverId);
              }
            }}
            className={`candidate ${isSelected && isReachable ? 'best' : ''} ${canPick ? 'selectable' : ''}`}
          >
            <div className="candidate-rank">#{taxi.rank}</div>
            <div className="candidate-main">
              <strong>{taxi.taxiId ? `${taxi.taxiId} · ` : ''}{taxi.location.lat.toFixed(4)}, {taxi.location.lon.toFixed(4)}</strong>
              <span>
                {isReachable
                  ? `${formatEta(taxi.estimatedTime)} · ${formatMeters(taxi.graphDistance)} road`
                  : 'Unreachable by road'}
              </span>
            </div>
            {index === 0 && isReachable && <span className="best-badge">Best</span>}
            {index !== 0 && isSelected && isReachable && <span className="best-badge">Selected</span>}
          </div>
        );
      })}

      {stage === 'search' && reachableSelected?.driverId && (
        <button type="button" className="primary-action" onClick={onBookTaxi} disabled={booking}>
          <CarFront size={18} />
          {booking ? 'Assigning vehicle...' : 'Assign selected vehicle'}
        </button>
      )}
    </div>
  );
}

function RideState({
  bookResult,
  rideResult,
  notice,
  leaseRemainingSec,
  onStartRide,
  onCancelRide,
  riding,
  canceling,
  stage,
  onReset
}) {
  if (!bookResult && !rideResult && !notice) return null;

  return (
    <div className="ride-state">
      {notice && !bookResult?.error && !rideResult?.error && (
        <div className="state-line info">{notice}</div>
      )}

      {bookResult?.success && (
        <div className="state-line success">
          <CheckCircle2 size={16} />
          <span>
            {bookResult.taxiId || 'Vehicle'} assigned · {formatMeters(bookResult.graphDistance)} ({formatEta(bookResult.estimatedTime)})
          </span>
          {stage === 'booked' && leaseRemainingSec !== null && (
            <span className="hold-timer">Hold {formatCountdown(leaseRemainingSec)}</span>
          )}
        </div>
      )}

      {stage === 'booked' && (
        <div className="ride-action-row">
          <button
            type="button"
            className="secondary-action"
            onClick={onStartRide}
            disabled={riding || canceling}
          >
            <Navigation size={16} />
            {riding ? 'Completing...' : 'Start trip to dropoff'}
          </button>
          <button
            type="button"
            className="cancel-action"
            onClick={onCancelRide}
            disabled={riding || canceling}
          >
            {canceling ? 'Canceling...' : 'Cancel'}
          </button>
        </div>
      )}

      {rideResult?.success && (
        <>
          <div className="state-line success">
            <Route size={16} />
            <span>
              Trip completed{rideResult.taxiId ? ` · ${rideResult.taxiId} now on road` : ''}
              {rideResult.dropoff ? ` (${rideResult.dropoff.lat.toFixed(4)}, ${rideResult.dropoff.lon.toFixed(4)}).` : '.'}
            </span>
          </div>
          <button type="button" className="secondary-action" onClick={onReset}>
            <RotateCcw size={16} />
            New dispatch
          </button>
        </>
      )}

      {(bookResult?.error || rideResult?.error) && (
        <div className="state-line error">
          {bookResult?.error || rideResult?.error}
        </div>
      )}
    </div>
  );
}

export default function GeoDispatchApp() {
  // Default pickup/dropoff are real Manhattan lat/lon inside the OSM bounds.
  const [pickupGeo, setPickupGeo] = useState({ lat: 40.7681, lon: -73.9819 });
  const [dropoffGeo, setDropoffGeo] = useState({ lat: 40.7580, lon: -73.9855 });
  const [selectMode, setSelectMode] = useState('pickup');
  const [selectionError, setSelectionError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [mapData, setMapData] = useState(null);
  const [mapStatus, setMapStatus] = useState('loading');
  const [fleetCounts, setFleetCounts] = useState(null);
  const [selectedDriverId, setSelectedDriverId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [booking, setBooking] = useState(false);
  const [riding, setRiding] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [result, setResult] = useState(null);
  const [bookResult, setBookResult] = useState(null);
  const [rideResult, setRideResult] = useState(null);
  const [stage, setStage] = useState('search');
  const [leaseExpiresAtMs, setLeaseExpiresAtMs] = useState(null);
  const [leaseRemainingSec, setLeaseRemainingSec] = useState(null);

  const mapLoaded = useRef(false);
  const restoreAttempted = useRef(false);
  const sseRefreshTimerRef = useRef(null);
  const cancelingRef = useRef(false);
  const bookingInFlightRef = useRef(null);
  const snapSeqRef = useRef({ pickup: 0, dropoff: 0 });
  const idempotencyKeyRef = useRef(createIdempotencyKey());
  const sessionTokenRef = useRef(safeStorageGet(SESSION_TOKEN_KEY) || '');

  const stageRef = useRef(stage);
  const resultRef = useRef(result);
  const pickupRef = useRef(pickupGeo);
  stageRef.current = stage;
  resultRef.current = result;
  pickupRef.current = pickupGeo;

  const updateSessionToken = useCallback((token) => {
    if (!token) return;
    sessionTokenRef.current = token;
    safeStorageSet(SESSION_TOKEN_KEY, token);
  }, []);

  const authHeaders = useCallback(() => (
    sessionTokenRef.current ? { 'X-Session-Token': sessionTokenRef.current } : {}
  ), []);

  const postWithSession = useCallback((url, payload, extraHeaders = {}) => (
    requestJson(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(), ...extraHeaders },
        body: JSON.stringify(payload)
      },
      updateSessionToken
    )
  ), [authHeaders, updateSessionToken]);

  const refreshRouteSilently = useCallback(async (targetPickup, infoMessage = null) => {
    if (!targetPickup) return;
    try {
      const data = await postWithSession(`${API_BASE_URL}/route`, {
        pickup: { lat: targetPickup.lat, lon: targetPickup.lon }
      });
      if (stageRef.current !== 'search') return;
      setResult(data);
      setSelectedDriverId(data?.nearestTaxi?.driverId || null);
      if (infoMessage) setNotice(infoMessage);
    } catch {
      // Ignore silent background refresh errors.
    }
  }, [postWithSession]);

  // Fetch the Manhattan map once on mount and align initial pins onto OSM road nodes.
  useEffect(() => {
    if (mapLoaded.current) return;
    mapLoaded.current = true;
    (async () => {
      try {
        const data = await requestJson(`${API_BASE_URL}/map`, {}, updateSessionToken);
        setMapData(data);
        setMapStatus('ready');
        try {
          const [pSnap, dSnap] = await Promise.all([
            requestJson(`${API_BASE_URL}/snap?lat=40.7681&lon=-73.9819`),
            requestJson(`${API_BASE_URL}/snap?lat=40.7580&lon=-73.9855`)
          ]);
          if (snapSeqRef.current.pickup === 0 && pSnap?.lat !== undefined) {
            setPickupGeo({ lat: pSnap.lat, lon: pSnap.lon });
          }
          if (snapSeqRef.current.dropoff === 0 && dSnap?.lat !== undefined) {
            setDropoffGeo({ lat: dSnap.lat, lon: dSnap.lon });
          }
        } catch {
          // Keep fallback coordinates if snap fails during startup.
        }
      } catch (error) {
        console.error('Failed to load /api/map:', error);
        setMapStatus('error');
      }
    })();
  }, [updateSessionToken]);

  // Restore active ride hold after an accidental browser refresh.
  useEffect(() => {
    if (restoreAttempted.current) return;
    restoreAttempted.current = true;
    const raw = safeStorageGet(ACTIVE_RIDE_KEY);
    if (!raw) return;

    let saved = null;
    try {
      saved = JSON.parse(raw);
    } catch {
      safeStorageRemove(ACTIVE_RIDE_KEY);
      return;
    }

    if (!saved?.rideId) {
      safeStorageRemove(ACTIVE_RIDE_KEY);
      return;
    }

    (async () => {
      try {
        const status = await requestJson(
          `${API_BASE_URL}/ride-status?rideId=${encodeURIComponent(saved.rideId)}&resumedAt=${Date.now()}`,
          { headers: authHeaders() },
          updateSessionToken
        );
        const remMs = typeof status?.leaseRemainingMs === 'number'
          ? Math.max(0, status.leaseRemainingMs)
          : 0;
        if (status?.active && remMs > 0) {
          if (saved.pickupGeo) {
            snapSeqRef.current.pickup += 1;
            setPickupGeo(saved.pickupGeo);
          }
          if (saved.dropoffGeo) {
            snapSeqRef.current.dropoff += 1;
            setDropoffGeo(saved.dropoffGeo);
          }
          const restoredBook = {
            ...(saved.bookResult || {}),
            success: true,
            rideId: status.rideId,
            driverId: status.driverId,
            taxiId: status.taxiId,
            taxiLocation: status.taxiLocation || saved.bookResult?.taxiLocation
          };
          const nextExpiresAtMs = Date.now() + remMs;
          setBookResult(restoredBook);
          setSelectedDriverId(status.driverId);
          setStage('booked');
          setLeaseExpiresAtMs(nextExpiresAtMs);
          setLeaseRemainingSec(Math.ceil(remMs / 1000));
          safeStorageSet(ACTIVE_RIDE_KEY, JSON.stringify({
            ...saved,
            bookResult: restoredBook,
            expiresAtMs: nextExpiresAtMs
          }));
          setNotice('Restored your active vehicle hold.');
        } else {
          safeStorageRemove(ACTIVE_RIDE_KEY);
        }
      } catch {
        safeStorageRemove(ACTIVE_RIDE_KEY);
      }
    })();
  }, [authHeaders, updateSessionToken]);

  // Real-time SSE updates: keep available count fresh and refresh stale candidates live.
  useEffect(() => {
    if (typeof EventSource === 'undefined') return undefined;
    const source = new EventSource(`${API_BASE_URL}/events`);

    const onSnapshot = (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (typeof payload.availableCount === 'number' && typeof payload.totalCount === 'number') {
          setFleetCounts({ availableCount: payload.availableCount, totalCount: payload.totalCount });
        }
      } catch {
        // Ignore malformed SSE packet.
      }
    };

    const onFleet = (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (typeof payload.availableCount === 'number' && typeof payload.totalCount === 'number') {
          setFleetCounts({ availableCount: payload.availableCount, totalCount: payload.totalCount });
        }
        const ignoreSelfAssign =
          payload.action === 'assigned' &&
          bookingInFlightRef.current &&
          (bookingInFlightRef.current.driverId === payload.driverId || bookingInFlightRef.current.allowFallback);
        if (
          !ignoreSelfAssign &&
          stageRef.current === 'search' && (
            (payload.action === 'assigned' && resultRef.current?.candidates?.some((c) => c.driverId === payload.driverId)) ||
            ((payload.action === 'available' || payload.action === 'expired') && resultRef.current?.candidates?.length === 0)
          )
        ) {
          if (sseRefreshTimerRef.current) clearTimeout(sseRefreshTimerRef.current);
          const msg = payload.action === 'assigned'
            ? `${payload.taxiId || 'A candidate vehicle'} was just booked — candidates refreshed.`
            : `${payload.taxiId || 'A vehicle'} is now available — candidates refreshed.`;
          sseRefreshTimerRef.current = setTimeout(() => {
            refreshRouteSilently(pickupRef.current, msg);
          }, 220);
        }
      } catch {
        // Ignore malformed SSE packet.
      }
    };

    source.addEventListener('snapshot', onSnapshot);
    source.addEventListener('fleet', onFleet);
    return () => {
      if (sseRefreshTimerRef.current) clearTimeout(sseRefreshTimerRef.current);
      source.close();
    };
  }, [refreshRouteSilently]);

  // Live lease countdown while a taxi hold is active.
  useEffect(() => {
    if (stage !== 'booked' || !leaseExpiresAtMs) {
      setLeaseRemainingSec(null);
      return undefined;
    }

    const syncTick = () => {
      const remMs = leaseExpiresAtMs - Date.now();
      if (remMs <= 0) {
        safeStorageRemove(ACTIVE_RIDE_KEY);
        setLeaseExpiresAtMs(null);
        setLeaseRemainingSec(0);
        setBookResult(null);
        setStage('search');
        refreshRouteSilently(pickupRef.current, 'Vehicle hold expired — candidates refreshed.');
        return;
      }
      setLeaseRemainingSec(Math.ceil(remMs / 1000));
    };

    syncTick();
    const timer = setInterval(syncTick, 500);
    return () => clearInterval(timer);
  }, [stage, leaseExpiresAtMs, refreshRouteSilently]);

  // On tab hide / close, shorten active lease to 12s (refresh resumes within 12s; tab close frees quickly).
  useEffect(() => {
    if (stage !== 'booked' || !bookResult?.rideId) {
      return undefined;
    }
    const handlePageHide = () => {
      if (cancelingRef.current) return;
      const body = JSON.stringify({
        rideId: bookResult.rideId,
        mode: 'shorten',
        issuedAt: Date.now(),
        sessionToken: sessionTokenRef.current || undefined
      });
      const url = `${API_BASE_URL}/ride-lease`;
      try {
        fetch(url, {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body
        }).catch(() => {});
        return;
      } catch {
        // Fallback to sendBeacon if keepalive fetch fails synchronously.
      }
      if (typeof navigator.sendBeacon === 'function') {
        navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }));
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [stage, bookResult, authHeaders]);

  const activeBounds = mapData?.bounds || FALLBACK_BOUNDS;
  const activeBoundsRef = useRef(activeBounds);
  activeBoundsRef.current = activeBounds;

  const handleMapSelect = useCallback(async (mode, latlon) => {
    setSelectionError(null);
    const seq = (snapSeqRef.current[mode] += 1);
    if (mode === 'pickup') {
      setPickupGeo(latlon);
      if (stageRef.current !== 'booked') {
        setResult(null);
        setBookResult(null);
        setRideResult(null);
        setNotice(null);
        setSelectedDriverId(null);
        setStage('search');
      }
    } else {
      setDropoffGeo(latlon);
      if (stageRef.current === 'completed') {
        setResult(null);
        setBookResult(null);
        setRideResult(null);
        setNotice(null);
        setSelectedDriverId(null);
        setStage('search');
      }
    }

    if (!isWithinBounds(latlon, activeBoundsRef.current)) return;
    try {
      const snapped = await requestJson(
        `${API_BASE_URL}/snap?lat=${encodeURIComponent(latlon.lat)}&lon=${encodeURIComponent(latlon.lon)}`
      );
      if (snapSeqRef.current[mode] !== seq) return;
      if (snapped?.lat !== undefined && snapped?.lon !== undefined) {
        if (mode === 'pickup') setPickupGeo({ lat: snapped.lat, lon: snapped.lon });
        else setDropoffGeo({ lat: snapped.lat, lon: snapped.lon });
        if (snapped.snapDistanceMeters >= 5 && (mode === 'dropoff' || stageRef.current !== 'booked')) {
          setNotice(`Snapped off-road ${mode} (${Math.round(snapped.snapDistanceMeters)} m) to nearest road point.`);
        }
      }
    } catch {
      // /api/route and /api/start-ride also enforce authoritative road snapping on the backend.
    }
  }, []);

  const runDispatch = async () => {
    const pickupOk = isWithinBounds(pickupGeo, activeBounds);
    const dropoffOk = isWithinBounds(dropoffGeo, activeBounds);
    if (!pickupOk || !dropoffOk) {
      const target = !pickupOk && !dropoffOk
        ? 'Pickup and dropoff'
        : (!pickupOk ? 'Pickup' : 'Dropoff');
      setSelectionError(`${target} must be inside Manhattan city only.`);
      return;
    }

    setSelectionError(null);
    setNotice(null);
    setLoading(true);
    setResult(null);
    setBookResult(null);
    setRideResult(null);
    setSelectedDriverId(null);
    setStage('search');
    idempotencyKeyRef.current = createIdempotencyKey();

    try {
      const data = await postWithSession(`${API_BASE_URL}/route`, {
        pickup: { lat: pickupGeo.lat, lon: pickupGeo.lon },
        dropoff: { lat: dropoffGeo.lat, lon: dropoffGeo.lon }
      });
      const snapNotes = [];
      if (data?.pickup?.lat !== undefined && data?.pickup?.lon !== undefined) {
        snapSeqRef.current.pickup += 1;
        setPickupGeo({ lat: data.pickup.lat, lon: data.pickup.lon });
        if (data.pickup.snapDistanceMeters >= 5) {
          snapNotes.push(`pickup ${Math.round(data.pickup.snapDistanceMeters)} m`);
        }
      }
      if (data?.dropoff?.lat !== undefined && data?.dropoff?.lon !== undefined) {
        snapSeqRef.current.dropoff += 1;
        setDropoffGeo({ lat: data.dropoff.lat, lon: data.dropoff.lon });
        if (data.dropoff.snapDistanceMeters >= 5) {
          snapNotes.push(`dropoff ${Math.round(data.dropoff.snapDistanceMeters)} m`);
        }
      }
      if (snapNotes.length > 0) {
        setNotice(`Snapped ${snapNotes.join(' & ')} to nearest road point.`);
      }
      setResult(data);
      setSelectedDriverId(data?.nearestTaxi?.driverId || null);
    } catch (error) {
      setResult({ error: error.message });
    } finally {
      setLoading(false);
    }
  };

  const bookTaxi = async () => {
    if (bookingInFlightRef.current) return;
    const targetDriverId = selectedDriverId || result?.nearestTaxi?.driverId;
    if (!targetDriverId) return;

    const isDefaultBest = !selectedDriverId || selectedDriverId === result?.nearestTaxi?.driverId;
    bookingInFlightRef.current = { driverId: targetDriverId, allowFallback: isDefaultBest };
    setBooking(true);
    setBookResult(null);
    setNotice(null);

    const sendBooking = (extraHeaders = {}) => postWithSession(
      `${API_BASE_URL}/book-taxi`,
      {
        pickup: { lat: pickupGeo.lat, lon: pickupGeo.lon },
        driverId: targetDriverId,
        allowFallback: isDefaultBest
      },
      { 'Idempotency-Key': idempotencyKeyRef.current, ...extraHeaders }
    );

    try {
      let data;
      try {
        data = await sendBooking();
      } catch (err) {
        if (err.status === 429 && err.data?.code === 'POW_REQUIRED' && err.data?.challenge) {
          const powToken = await solvePowChallenge(err.data.challenge);
          if (!powToken) throw err;
          data = await sendBooking({ 'X-Proof-Of-Work': powToken });
        } else {
          throw err;
        }
      }

      setBookResult(data);
      if (data.success) {
        const expiresAtMs = Date.now() + (data.leaseRemainingMs ?? 90000);
        setSelectedDriverId(data.driverId);
        setLeaseExpiresAtMs(expiresAtMs);
        setStage('booked');
        safeStorageSet(ACTIVE_RIDE_KEY, JSON.stringify({
          rideId: data.rideId,
          driverId: data.driverId,
          pickupGeo,
          dropoffGeo,
          bookResult: data,
          expiresAtMs
        }));
        if (data.reassignedFrom) {
          setNotice(`Selected vehicle was just taken — assigned ${data.taxiId} instead.`);
        }
      }
    } catch (error) {
      if (error.status === 409 && error.data?.code === 'DRIVER_UNAVAILABLE') {
        idempotencyKeyRef.current = createIdempotencyKey();
        await refreshRouteSilently(
          pickupGeo,
          'Selected vehicle was just booked by another rider — candidate list refreshed.'
        );
      } else {
        setBookResult({ error: error.message });
      }
    } finally {
      bookingInFlightRef.current = null;
      setBooking(false);
    }
  };

  const cancelRide = async () => {
    if (!bookResult?.rideId && !bookResult?.driverId) return;
    cancelingRef.current = true;
    setCanceling(true);
    try {
      await postWithSession(`${API_BASE_URL}/cancel-ride`, {
        rideId: bookResult.rideId,
        driverId: bookResult.driverId
      });
      safeStorageRemove(ACTIVE_RIDE_KEY);
      setLeaseExpiresAtMs(null);
      setLeaseRemainingSec(null);
      setBookResult(null);
      setRideResult(null);
      setStage('search');
      idempotencyKeyRef.current = createIdempotencyKey();
      await refreshRouteSilently(pickupGeo, 'Hold cancelled — vehicle returned to fleet.');
    } catch (error) {
      setBookResult((prev) => (prev ? { ...prev, error: error.message } : { error: error.message }));
    } finally {
      cancelingRef.current = false;
      setCanceling(false);
    }
  };

  const startRide = async () => {
    if (!bookResult?.driverId) return;
    if (!isWithinBounds(dropoffGeo, activeBounds)) {
      setSelectionError('Dropoff must be inside Manhattan city only.');
      return;
    }
    setSelectionError(null);
    setNotice(null);
    setRiding(true);
    setRideResult(null);

    try {
      const data = await postWithSession(`${API_BASE_URL}/start-ride`, {
        dropoff: { lat: dropoffGeo.lat, lon: dropoffGeo.lon },
        driverId: bookResult.driverId,
        rideId: bookResult.rideId
      });
      setRideResult(data);
      if (data.success) {
        if (data?.dropoff?.lat !== undefined && data?.dropoff?.lon !== undefined) {
          snapSeqRef.current.dropoff += 1;
          setDropoffGeo({ lat: data.dropoff.lat, lon: data.dropoff.lon });
          if (data.dropoff.snapDistanceMeters >= 5) {
            setNotice(`Vehicle parked on nearest road point (${Math.round(data.dropoff.snapDistanceMeters)} m from off-road pin).`);
          }
        }
        safeStorageRemove(ACTIVE_RIDE_KEY);
        setLeaseExpiresAtMs(null);
        setLeaseRemainingSec(null);
        setStage('completed');
      }
    } catch (error) {
      setRideResult({ error: error.message });
    } finally {
      setRiding(false);
    }
  };

  const reset = () => {
    safeStorageRemove(ACTIVE_RIDE_KEY);
    setSelectionError(null);
    setNotice(null);
    setLeaseExpiresAtMs(null);
    setLeaseRemainingSec(null);
    setSelectedDriverId(null);
    setResult(null);
    setBookResult(null);
    setRideResult(null);
    setStage('search');
    idempotencyKeyRef.current = createIdempotencyKey();
  };

  const defaultHeadingMeta = mapStatus === 'ready'
    ? `${fleetCounts ? `${fleetCounts.availableCount}/${fleetCounts.totalCount} free · ` : ''}${mapData?.roads?.length || 0} roads`
    : mapStatus === 'error'
      ? 'Map overlay offline'
      : 'Loading map...';

  return (
    <main className="app-shell">
      <section className="control-rail">
        <div className="brand-block">
          <h1>GeoDispatch</h1>
        </div>

        <div className="engine-pills">
          <span className="engine-pill">
            <Zap size={12} />
            Index: <strong>H3 + KD-tree</strong>
          </span>
          <span className="engine-pill blue">
            <ShieldCheck size={12} />
            Routing: <strong>Weighted Dijkstra</strong>
          </span>
        </div>

        <div className="selection-card">
          <div className="section-heading">
            <span>Dispatch inputs</span>
          </div>

          <div className="location-row">
            <LocationPanel
              title="Pickup"
              icon={MapPin}
              geo={pickupGeo}
              active={selectMode === 'pickup'}
              onUseMode={() => setSelectMode('pickup')}
            />
            <LocationPanel
              title="Dropoff"
              icon={LocateFixed}
              geo={dropoffGeo}
              active={selectMode === 'dropoff'}
              onUseMode={() => setSelectMode('dropoff')}
            />
          </div>

          <button type="button" className="primary-action" onClick={runDispatch} disabled={loading}>
            {loading ? 'Matching fleet...' : 'Run dispatch match'}
          </button>

          {(selectionError || result?.error) && (
            <div className="state-line error">{selectionError || result.error}</div>
          )}
        </div>

        <div className="selection-card">
          <div className="section-heading">
            <span>Candidate vehicles</span>
            <small>
              {result?.candidates
                ? `${result.candidates.length} found${result.nearestTaxi ? ` · Best ${formatEta(result.nearestTaxi.estimatedTime)}` : ''}`
                : defaultHeadingMeta}
            </small>
          </div>

          <CandidateList
            result={result}
            selectedDriverId={selectedDriverId}
            onSelectDriver={setSelectedDriverId}
            onBookTaxi={bookTaxi}
            booking={booking}
            stage={stage}
          />
          <RideState
            bookResult={bookResult}
            rideResult={rideResult}
            notice={notice}
            leaseRemainingSec={leaseRemainingSec}
            onStartRide={startRide}
            onCancelRide={cancelRide}
            riding={riding}
            canceling={canceling}
            stage={stage}
            onReset={reset}
          />
        </div>
      </section>

      <section className="map-stage">
        <div className="map-header">
          <div>
            <span>OpenStreetMap · H3 · KD-tree · Dijkstra</span>
            <h2>Manhattan operating region</h2>
          </div>
          <div className="map-legend">
            <span><i className="legend-dot pickup" />Pickup</span>
            <span><i className="legend-dot dropoff" />Dropoff</span>
            <span><i className="legend-dot vehicle" />Vehicles</span>
          </div>
        </div>

        <DispatchMap
          mapData={mapData}
          pickupGeo={pickupGeo}
          dropoffGeo={dropoffGeo}
          result={result}
          bookResult={bookResult}
          rideResult={rideResult}
          selectedDriverId={selectedDriverId}
          stage={stage}
          selectMode={selectMode}
          onSelect={handleMapSelect}
        />
      </section>
    </main>
  );
}
