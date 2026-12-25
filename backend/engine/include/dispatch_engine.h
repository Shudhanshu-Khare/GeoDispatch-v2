#ifndef DISPATCH_ENGINE_H
#define DISPATCH_ENGINE_H

#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>

#include "point.h"
#include "dynamic_kd_tree.h"

class GridGraph;

// Synthetic (grid) dispatch path — preserved unchanged.
std::string handleDispatchRequest(int qx, int qy, const std::vector<point>& taxiPoints);
std::string handleDispatchMove(int qx, int qy, int taxiX, int taxiY, const std::vector<point>& taxiPoints);

// Geo dispatch path — H3 bucket filtering + weighted-Dijkstra road ranking.
//
// A taxi's identity is its driverId (multiple taxis may share the same snapped
// OSM road node). nodeId is the snapped road node used for Dijkstra scoring and
// is NOT used as a KD-tree key.
struct GeoTaxi {
    long long driverId;
    double lat;
    double lon;
    uint64_t cellId;
    long long nodeId;
};

// One-shot geo dispatch: Phase 2A filtering (per-cell KD-tree candidates) +
// Phase 2B ranking (weighted road distance decides). Returns candidates sorted
// by road distance. H3 buckets are rebuilt per request — no persistent state.
std::string handleDispatchRequestGeo(double paxLat,
                                     double paxLon,
                                     const std::vector<uint64_t>& candidateCells,
                                     const std::vector<GeoTaxi>& taxis,
                                     const GridGraph& graph,
                                     int k = 5);

// Phase 2B booking (stateless route calculation): run the same H3 + KD-tree
// filter, rank by weighted Dijkstra road distance, select the best taxi, and
// report its movement to the passenger — driverId, graphDistance, estimatedTime,
// road path, taxi location, passenger location.
//
// Does NOT mutate H3 buckets, delete/insert into any KD-tree, or update taxi
// position state. Persistent bucket maintenance is Phase 3.5.
std::string handleDispatchMoveGeo(double paxLat,
                                  double paxLon,
                                  const std::vector<uint64_t>& candidateCells,
                                  const std::vector<GeoTaxi>& taxis,
                                  const GridGraph& graph,
                                  int k = 5);

// ---------------------------------------------------------------------------
// Phase 3.5 — persistent per-H3-cell KD-tree index (stateful engine).
//
// The engine holds one long-lived GeoTaxiIndex across requests instead of
// rebuilding buckets per call. Postgres remains the source of truth; the index
// is an in-memory mirror re-synced (syncFleet) whenever the engine (re)starts.
//
// Invariants preserved from earlier phases:
//   - KD-tree point identity is driverId (point.id), never nodeId.
//   - nodeId is only for road-graph / Dijkstra scoring.
//   - H3 cell ids are opaque uint64 keys (h3-js owns H3 math in Node).
// ---------------------------------------------------------------------------
class GeoTaxiIndex {
public:
    // Idempotent full rebuild: clear all buckets, then insert every taxi.
    void syncFleet(const std::vector<GeoTaxi>& taxis);

    // Dynamic insert of a single taxi into its cell bucket.
    void addTaxi(const GeoTaxi& taxi);

    // Dynamic delete of a taxi (from whichever bucket currently holds it).
    // Returns false if the driverId is unknown.
    bool removeTaxi(long long driverId);

    // Dynamic move: delete from the old cell bucket, insert into the new one
    // (in-place update when the cell is unchanged). Returns false if unknown.
    bool moveTaxi(long long driverId, uint64_t newCellId,
                  double newLat, double newLon, long long newNodeId);

    std::size_t size() const { return taxiById.size(); }
    std::size_t bucketCount() const { return buckets.size(); }

    // Query the persistent buckets for the k nearest taxis to paxPoint, walking
    // the supplied cells in order (passenger cell first, then neighbor rings)
    // until at least k are gathered. Deduped by driverId. Non-const because the
    // KD-tree's kNearestNeighbors is non-const; it does not mutate the index.
    std::vector<GeoTaxi> gatherCandidates(const point& paxPoint,
                                          const std::vector<uint64_t>& candidateCells,
                                          int k);

private:
    std::unordered_map<uint64_t, DynamicKDTree> buckets;   // opaque cell id -> KD-tree
    std::unordered_map<long long, GeoTaxi> taxiById;       // driverId -> metadata

    void removeFromBucket(const GeoTaxi& taxi);
    void insertIntoBucket(const GeoTaxi& taxi);
};

// Stateful geo dispatch: passenger lat/lon + candidate cells only (no fleet
// payload). Filters against the persistent index, then ranks by weighted
// Dijkstra road distance (identical Phase 2B output shape as the one-shot path).
std::string handleDispatchRequestGeoStateful(double paxLat,
                                             double paxLon,
                                             const std::vector<uint64_t>& candidateCells,
                                             GeoTaxiIndex& index,
                                             const GridGraph& graph,
                                             int k = 5);

#endif
