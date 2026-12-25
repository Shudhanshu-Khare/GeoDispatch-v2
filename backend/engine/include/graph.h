#ifndef GRAPH_H
#define GRAPH_H

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <random>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "geo.h"

using namespace std;

class DynamicKDTree;

struct PairHash {
    size_t operator()(const pair<int, int>& p) const {
        size_t h1 = hash<int>{}(p.first);
        size_t h2 = hash<int>{}(p.second);
        return h1 ^ (h2 << 1);
    }
};

class GridGraph {
private:
    struct RawEdge {
        int fromIdx;
        int toIdx;
        double weight;
    };

    // Legacy synthetic Manhattan grid state
    unordered_map<pair<int, int>, vector<pair<int, int>>, PairHash> adjacencyList;
    const int MIN_COORD = -100;
    const int MAX_COORD = 100;
    mt19937 rng;

    // Dense OSM road graph + Reverse CSR state (lazy-finalized on ad-hoc addEdge)
    unordered_map<long long, int> nodeIndexById;
    vector<long long> osmIdByIndex;
    vector<GeoCoordinate> coordsByIndex;
    vector<RawEdge> rawEdges;
    size_t totalDirectedEdges = 0;

    mutable bool csrBuilt = true;
    mutable vector<int> revHead;
    mutable vector<int> revTo;
    mutable vector<double> revWeight;

    // Reusable generation-stamped Dijkstra scratch buffers (zero per-query hash maps)
    mutable uint32_t searchEpoch = 0;
    mutable uint32_t targetEpoch = 0;
    mutable vector<uint32_t> distStamp;
    mutable vector<uint32_t> settledStamp;
    mutable vector<uint32_t> targetStamp;
    mutable vector<double> scratchDist;
    mutable vector<int> scratchNextHop;

    unique_ptr<DynamicKDTree> roadNodeIndex;

    bool isValid(int x, int y) const;
    void addEdge(const pair<int, int>& node1, const pair<int, int>& node2);
    bool hasEdge(const pair<int, int>& node1, const pair<int, int>& node2) const;

    int ensureNodeIndex(long long nodeId, GeoCoordinate coord);
    int denseIndex(long long nodeId) const;
    void ensureCsrReady() const;
    void ensureScratchCapacity(size_t nodeCount) const;
    void buildRoadNodeIndex();

public:
    GridGraph();
    ~GridGraph();

    GridGraph(const GridGraph&) = delete;
    GridGraph& operator=(const GridGraph&) = delete;
    GridGraph(GridGraph&&) noexcept;
    GridGraph& operator=(GridGraph&&) noexcept = delete;

    void buildSparseGraph(const vector<pair<int,int>>& taxi_locations, pair<int,int> pickup);
    void createManhattanPath(pair<int,int> from, pair<int,int> to);
    vector<pair<pair<int,int>, pair<int,int>>> getAllEdges() const;
    vector<pair<int, int>> dijkstraPath(pair<int, int> start, pair<int, int> end);
    int dijkstra(pair<int, int> start, pair<int, int> end);

    bool loadFromCsv(const string& nodesPath, const string& edgesPath);
    void addEdge(long long from, long long to, double distance);
    bool hasNode(long long nodeId) const;
    GeoCoordinate nodeLatLon(long long nodeId) const;
    long long snapToNearestNode(double lat, double lon) const;

    // Single reverse Dijkstra from `end` until all reachable `starts` are settled.
    vector<pair<double, vector<long long>>> multiTargetShortestPaths(
        const vector<long long>& starts, long long end) const;

    pair<double, vector<long long>> dijkstraWithPath(long long start, long long end) const;
    vector<long long> dijkstraPath(long long start, long long end) const;
    double dijkstra(long long start, long long end) const;
    size_t roadNodeCount() const;
    size_t roadEdgeCount() const;
};

#endif
