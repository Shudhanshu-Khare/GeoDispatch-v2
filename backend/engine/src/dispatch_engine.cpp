#include "dispatch_engine.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <iomanip>
#include <limits>
#include <random>
#include <sstream>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#include "dynamic_kd_tree.h"
#include "geo.h"
#include "graph.h"
#include "taxi.h"

using namespace std;

namespace {
GridGraph buildRoadNetwork(int qx, int qy, const vector<point>& nearest) {
    GridGraph roadNetwork;
    vector<pair<int, int>> taxiLocations;
    for (const auto& taxi : nearest) {
        taxiLocations.push_back({static_cast<int>(taxi.x), static_cast<int>(taxi.y)});
    }

    int minX = qx, maxX = qx, minY = qy, maxY = qy;
    for (const auto& loc : taxiLocations) {
        minX = min(minX, loc.first);
        maxX = max(maxX, loc.first);
        minY = min(minY, loc.second);
        maxY = max(maxY, loc.second);
    }

    int rangeX = maxX - minX;
    int rangeY = maxY - minY;
    int expandX = max(rangeX / 2, 15);
    int expandY = max(rangeY / 2, 15);

    minX -= expandX;
    maxX += expandX;
    minY -= expandY;
    maxY += expandY;

    for (int x = minX; x <= maxX; x++) {
        for (int y = minY; y <= maxY; y++) {
            vector<pair<int, int>> neighbors;
            if (x > minX) neighbors.push_back({x - 1, y});
            if (x < maxX) neighbors.push_back({x + 1, y});
            if (y > minY) neighbors.push_back({x, y - 1});
            if (y < maxY) neighbors.push_back({x, y + 1});

            if (!neighbors.empty()) {
                shuffle(neighbors.begin(), neighbors.end(), mt19937(random_device{}()));
                int numConnections = 1 + (rand() % min(3, (int)neighbors.size()));
                for (int i = 0; i < numConnections; i++) {
                    roadNetwork.createManhattanPath({x, y}, neighbors[i]);
                }
            }
        }
    }

    roadNetwork.buildSparseGraph(taxiLocations, {qx, qy});
    return roadNetwork;
}

void writePointJson(ostringstream& out, const point& p) {
    out << "{\"x\":" << p.x << ",\"y\":" << p.y << "}";
}

void writePairJson(ostringstream& out, const pair<int, int>& p) {
    out << "{\"x\":" << p.first << ",\"y\":" << p.second << "}";
}
}

string handleDispatchMove(int qx, int qy, int taxiX, int taxiY, const vector<point>& taxiPoints) {
    if (taxiPoints.empty()) {
        ostringstream out;
        out << "{\"error\":\"No taxis available\"}";
        return out.str();
    }

    DynamicKDTree kdtree(taxiPoints);
    point query(qx, qy);
    vector<point> nearest = kdtree.kNearestNeighbors(query, 5);
    GridGraph roadNetwork = buildRoadNetwork(qx, qy, nearest);

    int distance = roadNetwork.dijkstra({taxiX, taxiY}, {qx, qy});
    double time = distance * 2.0;

    point oldPos(taxiX, taxiY);
    point newPos(qx, qy);
    bool removed = kdtree.deletePoint(oldPos);

    if (!removed) {
        ostringstream error;
        error << "{\"error\":\"Taxi is no longer available at requested location\"}";
        return error.str();
    }

    kdtree.insert(newPos);

    ostringstream out;
    out << fixed << setprecision(2);
    out << "{";
    out << "\"success\":true,";
    out << "\"movedFrom\":{\"x\":" << taxiX << ",\"y\":" << taxiY << "},";
    out << "\"movedTo\":{\"x\":" << qx << ",\"y\":" << qy << "},";
    out << "\"distance\":" << distance << ",";
    out << "\"time\":" << time << ",";
    out << "\"treeHeight\":" << kdtree.getHeight() << ",";
    out << "\"treeSize\":" << kdtree.size();
    out << "}";
    return out.str();
}

string handleDispatchRequest(int qx, int qy, const vector<point>& taxiPoints) {
    DynamicKDTree kdtree(taxiPoints);
    point query(qx, qy);
    vector<point> nearest = kdtree.kNearestNeighbors(query, 5);

    if (nearest.empty()) {
        ostringstream out;
        out << "{\"pickup\":{\"x\":" << qx << ",\"y\":" << qy << "},\"error\":\"No taxis available\"}";
        return out.str();
    }

    GridGraph roadNetwork = buildRoadNetwork(qx, qy, nearest);
    vector<TaxiInfo> taxiInfos;
    int taxiCount = min((int)nearest.size(), 5);

    for (int i = 0; i < taxiCount; i++) {
        TaxiInfo info;
        info.node = nearest[i];
        info.euclideanDist = sqrt(nearest[i].distanceSquared(query));
        info.path = roadNetwork.dijkstraPath(
            {static_cast<int>(nearest[i].x), static_cast<int>(nearest[i].y)},
            {qx, qy}
        );
        info.graphDist = (int)info.path.size() - 1;
        taxiInfos.push_back(info);
    }

    sort(taxiInfos.begin(), taxiInfos.end(), [](const TaxiInfo& a, const TaxiInfo& b) {
        return a.graphDist < b.graphDist;
    });

    ostringstream out;
    out << fixed << setprecision(2);
    out << "{\"pickup\":{\"x\":" << qx << ",\"y\":" << qy << "},";

    out << "\"roadNetwork\":[";
    vector<pair<pair<int, int>, pair<int, int>>> edges = roadNetwork.getAllEdges();
    for (size_t i = 0; i < edges.size(); i++) {
        out << "{\"from\":";
        writePairJson(out, edges[i].first);
        out << ",\"to\":";
        writePairJson(out, edges[i].second);
        out << "}";
        if (i < edges.size() - 1) out << ",";
    }
    out << "],";

    out << "\"nearestTaxis\":[";
    for (size_t i = 0; i < taxiInfos.size(); i++) {
        double estimatedTime = taxiInfos[i].graphDist * 2.0;
        out << "{";
        out << "\"rank\":" << (i + 1) << ",";
        out << "\"location\":";
        writePointJson(out, taxiInfos[i].node);
        out << ",\"euclideanDistance\":" << taxiInfos[i].euclideanDist << ",";
        out << "\"graphDistance\":" << taxiInfos[i].graphDist << ",";
        out << "\"estimatedTime\":" << estimatedTime << ",";
        out << "\"path\":[";
        for (size_t j = 0; j < taxiInfos[i].path.size(); j++) {
            writePairJson(out, taxiInfos[i].path[j]);
            if (j < taxiInfos[i].path.size() - 1) out << ",";
        }
        out << "]}";
        if (i < taxiInfos.size() - 1) out << ",";
    }
    out << "],";

    const TaxiInfo& selectedTaxi = taxiInfos[0];
    out << "\"nearestTaxi\":{";
    out << "\"location\":";
    writePointJson(out, selectedTaxi.node);
    out << ",\"euclideanDistance\":" << selectedTaxi.euclideanDist << ",";
    out << "\"graphDistance\":" << selectedTaxi.graphDist << ",";
    out << "\"estimatedTime\":" << (selectedTaxi.graphDist * 2.0) << ",";
    out << "\"path\":[";
    for (size_t j = 0; j < selectedTaxi.path.size(); j++) {
        writePairJson(out, selectedTaxi.path[j]);
        if (j < selectedTaxi.path.size() - 1) out << ",";
    }
    out << "]}}";

    return out.str();
}

// ---------------------------------------------------------------------------
// Geo dispatch (Phase 2A filtering + Phase 2B ranking).
//
//   H3 filter  ->  per-cell KD-tree candidates  ->  weighted Dijkstra decision
//
// H3 + the per-cell Dynamic KD-trees are the *filtering* layer only: they narrow
// the fleet to a handful of geometrically close candidates. The final ordering
// is decided by weighted road distance (meters) from each candidate's snapped
// OSM node to the passenger's snapped node. Buckets are rebuilt per request and
// never mutated — persistent/dynamic bucket maintenance is Phase 3.5.
// ---------------------------------------------------------------------------
namespace {
// Assumed average road speed for turning meters into an ETA (seconds).
constexpr double AVERAGE_SPEED_MPS = 30000.0 / 3600.0;  // 30 km/h

struct RankedCandidate {
    GeoTaxi taxi;
    double euclideanDistance;         // projected meters (KD-tree filter metric)
    double graphDistance;             // road meters (Dijkstra); inf if unreachable
    bool reachable;
    vector<long long> path;           // OSM node-id path, taxi node -> passenger node
};

// Gather up to k Euclidean-nearest candidates from per-cell KD-tree buckets.
// Completes each H3 ring (ring 0 = 1 cell, ring 1 = 6 cells, ring 2 = 12 cells,
// ...) before checking the count so closer taxis across a hex border in the
// same ring are never skipped.
vector<GeoTaxi> gatherFromBuckets(const point& paxPoint,
                                  const vector<uint64_t>& candidateCells,
                                  unordered_map<uint64_t, DynamicKDTree>& buckets,
                                  const unordered_map<long long, GeoTaxi>& taxiById,
                                  int k) {
    vector<GeoTaxi> candidates;
    unordered_set<long long> seenDrivers;

    size_t idx = 0;
    size_t ringSize = 1;
    while (idx < candidateCells.size() && (int)candidates.size() < k) {
        const size_t ringEnd = min(candidateCells.size(), idx + ringSize);
        for (; idx < ringEnd; idx++) {
            auto bucketIt = buckets.find(candidateCells[idx]);
            if (bucketIt == buckets.end()) continue;

            vector<point> nearest = bucketIt->second.kNearestNeighbors(paxPoint, k);
            for (const auto& p : nearest) {
                if (seenDrivers.count(p.id)) continue;
                seenDrivers.insert(p.id);
                auto taxiIt = taxiById.find(p.id);
                if (taxiIt != taxiById.end()) {
                    candidates.push_back(taxiIt->second);
                }
            }
        }
        ringSize = (ringSize == 1) ? 6 : ringSize + 6;
    }

    sort(candidates.begin(), candidates.end(), [&paxPoint](const GeoTaxi& a, const GeoTaxi& b) {
        ProjectedPoint pa = geo::project(a.lat, a.lon);
        ProjectedPoint pb = geo::project(b.lat, b.lon);
        double da = point(pa.x, pa.y).distanceSquared(paxPoint);
        double db = point(pb.x, pb.y).distanceSquared(paxPoint);
        if (da != db) return da < db;
        return a.driverId < b.driverId;
    });
    if ((int)candidates.size() > k) {
        candidates.resize(k);
    }
    return candidates;
}

// Phase 2A filter: bucket taxis into per-cell KD-trees and gather the k nearest
// (by projected distance) across expanding H3 rings. Dedupe by driverId.
vector<GeoTaxi> filterCandidates(const point& paxPoint,
                                 const vector<uint64_t>& candidateCells,
                                 const vector<GeoTaxi>& taxis,
                                 int k) {
    unordered_map<long long, GeoTaxi> taxiById;
    taxiById.reserve(taxis.size());

    unordered_map<uint64_t, DynamicKDTree> buckets;
    for (const auto& taxi : taxis) {
        taxiById[taxi.driverId] = taxi;
        ProjectedPoint projected = geo::project(taxi.lat, taxi.lon);
        // KD-tree point identity is the driverId (taxis can share a road node).
        buckets[taxi.cellId].insert(point(projected.x, projected.y, taxi.driverId));
    }

    return gatherFromBuckets(paxPoint, candidateCells, buckets, taxiById, k);
}

// Phase 2B ranking: score each filtered candidate by weighted road distance and
// sort ascending. Unreachable candidates sink to the bottom but are retained.
vector<RankedCandidate> rankByRoadDistance(double paxLat,
                                           double paxLon,
                                           const point& paxPoint,
                                           const vector<GeoTaxi>& candidates,
                                           const GridGraph& graph) {
    long long paxNode = graph.snapToNearestNode(paxLat, paxLon);

    vector<long long> startNodes;
    startNodes.reserve(candidates.size());
    for (const auto& taxi : candidates) {
        long long srcNode = (taxi.nodeId >= 0 && graph.hasNode(taxi.nodeId))
            ? taxi.nodeId
            : graph.snapToNearestNode(taxi.lat, taxi.lon);
        startNodes.push_back(srcNode);
    }

    // Single reverse multi-target Dijkstra on Reverse CSR from paxNode.
    vector<pair<double, vector<long long>>> paths =
        (paxNode >= 0 && !startNodes.empty())
            ? graph.multiTargetShortestPaths(startNodes, paxNode)
            : vector<pair<double, vector<long long>>>{};

    vector<RankedCandidate> ranked;
    ranked.reserve(candidates.size());
    for (size_t i = 0; i < candidates.size(); i++) {
        const auto& taxi = candidates[i];
        RankedCandidate rc;
        rc.taxi = taxi;
        ProjectedPoint tp = geo::project(taxi.lat, taxi.lon);
        rc.euclideanDistance = sqrt(point(tp.x, tp.y).distanceSquared(paxPoint));

        if (i < paths.size() && std::isfinite(paths[i].first)) {
            rc.graphDistance = paths[i].first;
            rc.reachable = true;
            rc.path = std::move(paths[i].second);
        } else {
            rc.graphDistance = numeric_limits<double>::infinity();
            rc.reachable = false;
        }
        ranked.push_back(std::move(rc));
    }

    sort(ranked.begin(), ranked.end(), [](const RankedCandidate& a, const RankedCandidate& b) {
        if (a.reachable != b.reachable) return a.reachable;  // reachable first
        return a.graphDistance < b.graphDistance;            // then nearer by road
    });
    return ranked;
}

// Emit the road path as [{"lat":..,"lon":..}, ...] using OSM node coordinates.
void writeGeoPath(ostringstream& out, const vector<long long>& path, const GridGraph& graph) {
    out << "[";
    for (size_t j = 0; j < path.size(); j++) {
        GeoCoordinate coord = graph.nodeLatLon(path[j]);
        out << "{\"lat\":" << coord.lat << ",\"lon\":" << coord.lon << "}";
        if (j + 1 < path.size()) out << ",";
    }
    out << "]";
}

// Shared routegeo response formatter — identical output for the one-shot
// (inline-fleet) and stateful (persistent-index) paths. Takes already-ranked
// candidates and emits the Phase 2B JSON (candidates + nearestTaxi).
string formatRoutegeoResponse(double paxLat, double paxLon,
                              vector<RankedCandidate>& ranked,
                              const GridGraph& graph, int k) {
    if ((int)ranked.size() > k) ranked.resize(k);

    ostringstream out;
    out << fixed << setprecision(6);
    out << "{\"pickup\":{\"lat\":" << paxLat << ",\"lon\":" << paxLon << "},";
    out << "\"candidates\":[";
    for (size_t i = 0; i < ranked.size(); i++) {
        const RankedCandidate& rc = ranked[i];
        out << "{";
        out << "\"rank\":" << (i + 1) << ",";
        out << "\"driverId\":" << rc.taxi.driverId << ",";
        out << "\"location\":{\"lat\":" << rc.taxi.lat
            << ",\"lon\":" << rc.taxi.lon
            << ",\"nodeId\":" << rc.taxi.nodeId << "},";
        out << "\"cellId\":" << rc.taxi.cellId << ",";
        out << "\"reachable\":" << (rc.reachable ? "true" : "false") << ",";
        out << fixed << setprecision(2);
        out << "\"euclideanDistance\":" << rc.euclideanDistance << ",";
        if (rc.reachable) {
            out << "\"graphDistance\":" << rc.graphDistance << ",";
            out << "\"estimatedTime\":" << (rc.graphDistance / AVERAGE_SPEED_MPS) << ",";
        } else {
            out << "\"graphDistance\":null,\"estimatedTime\":null,";
        }
        out << setprecision(6);
        out << "\"path\":";
        writeGeoPath(out, rc.path, graph);
        out << "}";
        if (i + 1 < ranked.size()) out << ",";
    }
    out << "]";

    // Top-level winner: min road distance decides (H3/KD-tree are filters only).
    if (!ranked.empty() && ranked.front().reachable) {
        const RankedCandidate& best = ranked.front();
        out << ",\"nearestTaxi\":{";
        out << "\"driverId\":" << best.taxi.driverId << ",";
        out << "\"location\":{\"lat\":" << best.taxi.lat
            << ",\"lon\":" << best.taxi.lon
            << ",\"nodeId\":" << best.taxi.nodeId << "},";
        out << fixed << setprecision(2);
        out << "\"graphDistance\":" << best.graphDistance << ",";
        out << "\"estimatedTime\":" << (best.graphDistance / AVERAGE_SPEED_MPS) << ",";
        out << setprecision(6);
        out << "\"path\":";
        writeGeoPath(out, best.path, graph);
        out << "}";
    }
    out << "}";
    return out.str();
}
}  // namespace

string handleDispatchRequestGeo(double paxLat,
                                double paxLon,
                                const vector<uint64_t>& candidateCells,
                                const vector<GeoTaxi>& taxis,
                                const GridGraph& graph,
                                int k) {
    ProjectedPoint paxProjected = geo::project(paxLat, paxLon);
    point paxPoint(paxProjected.x, paxProjected.y);

    const int poolK = max(k, k * 4);
    vector<GeoTaxi> filtered = filterCandidates(paxPoint, candidateCells, taxis, poolK);
    vector<RankedCandidate> ranked = rankByRoadDistance(paxLat, paxLon, paxPoint, filtered, graph);
    return formatRoutegeoResponse(paxLat, paxLon, ranked, graph, k);
}

string handleDispatchMoveGeo(double paxLat,
                             double paxLon,
                             const vector<uint64_t>& candidateCells,
                             const vector<GeoTaxi>& taxis,
                             const GridGraph& graph,
                             int k) {
    ProjectedPoint paxProjected = geo::project(paxLat, paxLon);
    point paxPoint(paxProjected.x, paxProjected.y);

    // Same filter + Dijkstra pipeline as routegeo, but this is a booking: select
    // the single best taxi and report its movement. No bucket/KD-tree mutation
    // and no position-state update (Phase 3.5 owns persistent dynamics).
    const int poolK = max(k, k * 4);
    vector<GeoTaxi> filtered = filterCandidates(paxPoint, candidateCells, taxis, poolK);
    vector<RankedCandidate> ranked = rankByRoadDistance(paxLat, paxLon, paxPoint, filtered, graph);

    if (ranked.empty() || !ranked.front().reachable) {
        return string("{\"error\":\"No reachable taxi available\"}");
    }

    const RankedCandidate& best = ranked.front();

    ostringstream out;
    out << fixed << setprecision(6);
    out << "{\"success\":true,";
    out << "\"driverId\":" << best.taxi.driverId << ",";
    out << "\"taxiLocation\":{\"lat\":" << best.taxi.lat
        << ",\"lon\":" << best.taxi.lon
        << ",\"nodeId\":" << best.taxi.nodeId << "},";
    out << "\"passengerLocation\":{\"lat\":" << paxLat << ",\"lon\":" << paxLon << "},";
    out << fixed << setprecision(2);
    out << "\"graphDistance\":" << best.graphDistance << ",";
    out << "\"estimatedTime\":" << (best.graphDistance / AVERAGE_SPEED_MPS) << ",";
    out << setprecision(6);
    out << "\"path\":";
    writeGeoPath(out, best.path, graph);
    out << "}";

    return out.str();
}

// ---------------------------------------------------------------------------
// Phase 3.5 — GeoTaxiIndex: persistent per-cell KD-tree buckets.
// Reuses the untouched DynamicKDTree (insert / deletePoint / kNearestNeighbors)
// with point.id = driverId. Deletes reconstruct the exact stored projected
// point so the KD-tree can navigate to it by coordinate.
// ---------------------------------------------------------------------------
void GeoTaxiIndex::insertIntoBucket(const GeoTaxi& taxi) {
    ProjectedPoint p = geo::project(taxi.lat, taxi.lon);
    buckets[taxi.cellId].insert(point(p.x, p.y, taxi.driverId));
}

void GeoTaxiIndex::removeFromBucket(const GeoTaxi& taxi) {
    auto it = buckets.find(taxi.cellId);
    if (it == buckets.end()) return;
    ProjectedPoint p = geo::project(taxi.lat, taxi.lon);
    it->second.deletePoint(point(p.x, p.y, taxi.driverId));
    // Drop empty buckets so bucketCount() reflects live cells.
    if (it->second.size() == 0) buckets.erase(it);
}

void GeoTaxiIndex::syncFleet(const vector<GeoTaxi>& taxis) {
    buckets.clear();
    taxiById.clear();
    for (const auto& taxi : taxis) {
        taxiById[taxi.driverId] = taxi;
        insertIntoBucket(taxi);
    }
}

void GeoTaxiIndex::addTaxi(const GeoTaxi& taxi) {
    // Idempotent: if the driver already exists, remove the stale point first.
    auto existing = taxiById.find(taxi.driverId);
    if (existing != taxiById.end()) {
        removeFromBucket(existing->second);
    }
    taxiById[taxi.driverId] = taxi;
    insertIntoBucket(taxi);
}

bool GeoTaxiIndex::removeTaxi(long long driverId) {
    auto it = taxiById.find(driverId);
    if (it == taxiById.end()) return false;
    removeFromBucket(it->second);
    taxiById.erase(it);
    return true;
}

bool GeoTaxiIndex::moveTaxi(long long driverId, uint64_t newCellId,
                            double newLat, double newLon, long long newNodeId) {
    auto it = taxiById.find(driverId);
    if (it == taxiById.end()) return false;

    // Delete the taxi from whichever bucket currently holds it (using its stored
    // old cell/coords), then insert the updated taxi into the new cell bucket.
    // When newCellId == old cell this is an in-place same-bucket update.
    removeFromBucket(it->second);

    GeoTaxi updated;
    updated.driverId = driverId;
    updated.lat = newLat;
    updated.lon = newLon;
    updated.cellId = newCellId;
    updated.nodeId = newNodeId;

    it->second = updated;
    insertIntoBucket(updated);
    return true;
}

vector<GeoTaxi> GeoTaxiIndex::gatherCandidates(const point& paxPoint,
                                               const vector<uint64_t>& candidateCells,
                                               int k) {
    return gatherFromBuckets(paxPoint, candidateCells, buckets, taxiById, k);
}

string handleDispatchRequestGeoStateful(double paxLat,
                                        double paxLon,
                                        const vector<uint64_t>& candidateCells,
                                        GeoTaxiIndex& index,
                                        const GridGraph& graph,
                                        int k) {
    ProjectedPoint paxProjected = geo::project(paxLat, paxLon);
    point paxPoint(paxProjected.x, paxProjected.y);

    // Query the PERSISTENT buckets — no rebuild — gather extra spatial candidates
    // so weighted Dijkstra decides true top-k by road distance across bridges/rivers.
    const int poolK = max(k, k * 4);
    vector<GeoTaxi> filtered = index.gatherCandidates(paxPoint, candidateCells, poolK);
    vector<RankedCandidate> ranked = rankByRoadDistance(paxLat, paxLon, paxPoint, filtered, graph);
    return formatRoutegeoResponse(paxLat, paxLon, ranked, graph, k);
}
