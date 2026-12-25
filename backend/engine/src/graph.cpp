#include "graph.h" 
#include "dynamic_kd_tree.h"

#include <algorithm>
#include <climits>
#include <cmath>
#include <fstream>
#include <iostream>
#include <limits>
#include <queue>      
#include <set>        
#include <sstream>
#include <stdexcept>

GridGraph::GridGraph() : rng(random_device{}()) {}

GridGraph::~GridGraph() = default;

GridGraph::GridGraph(GridGraph&&) noexcept = default;

bool GridGraph::isValid(int x, int y) const {
    return x >= MIN_COORD && x <= MAX_COORD && y >= MIN_COORD && y <= MAX_COORD;
}

void GridGraph::addEdge(const pair<int, int>& node1, const pair<int, int>& node2) {
    adjacencyList[node1].push_back(node2);
    adjacencyList[node2].push_back(node1);
}

bool GridGraph::hasEdge(const pair<int, int>& node1, const pair<int, int>& node2) const {
    auto it = adjacencyList.find(node1);
    if (it == adjacencyList.end()) return false;

    const auto& neighbors = it->second;
    return find(neighbors.begin(), neighbors.end(), node2) != neighbors.end();
}

void GridGraph::buildSparseGraph(const vector<pair<int,int>>& taxi_locations, pair<int,int> pickup) {
    for(const auto& taxi : taxi_locations) {
        createManhattanPath(pickup, taxi);
    }
}

void GridGraph::createManhattanPath(pair<int,int> from, pair<int,int> to) {
    int x = from.first;
    int y = from.second;

    while(x != to.first || y != to.second) {
        pair<int,int> current = {x, y};

        if(adjacencyList.find(current) == adjacencyList.end()) {
            adjacencyList[current] = vector<pair<int,int>>();
        }

        if(x < to.first) {
            pair<int,int> next = {x+1, y};
            if(!hasEdge(current, next)) addEdge(current, next);
            x++;
        } else if(x > to.first) {
            pair<int,int> next = {x-1, y};
            if(!hasEdge(current, next)) addEdge(current, next);
            x--;
        } else if(y < to.second) {
            pair<int,int> next = {x, y+1};
            if(!hasEdge(current, next)) addEdge(current, next);
            y++;
        } else if(y > to.second) {
            pair<int,int> next = {x, y-1};
            if(!hasEdge(current, next)) addEdge(current, next);
            y--;
        }
    }
}

vector<pair<pair<int,int>, pair<int,int>>> GridGraph::getAllEdges() const {
    vector<pair<pair<int,int>, pair<int,int>>> edges;
    set<pair<pair<int,int>, pair<int,int>>> seenEdges;
    
    for (const auto& entry : adjacencyList) {
        const auto& node = entry.first;
        for (const auto& neighbor : entry.second) {
            auto edge = (node < neighbor) ? make_pair(node, neighbor) : make_pair(neighbor, node);
            
            if (seenEdges.find(edge) == seenEdges.end()) {
                edges.push_back(edge);
                seenEdges.insert(edge);
            }
        }
    }
    return edges;
}

vector<pair<int, int>> GridGraph::dijkstraPath(pair<int, int> start, pair<int, int> end) {
    vector<pair<int, int>> path;
    if(start == end) {
        path.push_back(start);
        return path;
    }

    unordered_map<pair<int, int>, int, PairHash> distances;
    unordered_map<pair<int, int>, pair<int, int>, PairHash> previous;
    priority_queue<pair<int, pair<int, int>>,
                   vector<pair<int, pair<int, int>>>,
                   greater<pair<int, pair<int, int>>>> pq;

    distances[start] = 0;
    pq.push({0, start});

    while(!pq.empty()) {
        int currentDist = pq.top().first;
        pair<int, int> currentNode = pq.top().second;
        pq.pop();

        if(currentNode == end) {
            pair<int, int> current = end;
            while(current != start) {
                path.push_back(current);
                current = previous[current];
            }
            path.push_back(start);
            reverse(path.begin(), path.end());
            return path;
        }

        if(distances.count(currentNode) && currentDist > distances[currentNode]) {
            continue;
        }

        auto it = adjacencyList.find(currentNode);
        if(it == adjacencyList.end()) continue;

        for(const auto& neighbor : it->second) {
            int newDist = currentDist + 1;

            if(!distances.count(neighbor) || newDist < distances[neighbor]) {
                distances[neighbor] = newDist;
                previous[neighbor] = currentNode;
                pq.push({newDist, neighbor});
            }
        }
    }

    int x = start.first, y = start.second;
    path.push_back({x, y});
    
    while(x != end.first || y != end.second) {
        if(x < end.first) x++;
        else if(x > end.first) x--;
        else if(y < end.second) y++;
        else if(y > end.second) y--;
        path.push_back({x, y});
    }
    
    return path;
}

int GridGraph::dijkstra(pair<int, int> start, pair<int, int> end) {
    if(start == end) return 0;

    unordered_map<pair<int, int>, int, PairHash> distances;
    priority_queue<pair<int, pair<int, int>>,
                   vector<pair<int, pair<int, int>>>,
                   greater<pair<int, pair<int, int>>>> pq;

    distances[start] = 0;
    pq.push({0, start});

    while(!pq.empty()) {
        int currentDist = pq.top().first;
        pair<int, int> currentNode = pq.top().second;
        pq.pop();

        if(currentNode == end) {
            return currentDist;
        }

        if(distances.count(currentNode) && currentDist > distances[currentNode]) {
            continue;
        }

        auto it = adjacencyList.find(currentNode);
        if(it == adjacencyList.end()) continue;

        for(const auto& neighbor : it->second) {
            int newDist = currentDist + 1;

            if(!distances.count(neighbor) || newDist < distances[neighbor]) {
                distances[neighbor] = newDist;
                pq.push({newDist, neighbor});
            }
        }
    }

    return abs(end.first - start.first) + abs(end.second - start.second);
}

bool GridGraph::loadFromCsv(const string& nodesPath, const string& edgesPath) {
    nodeIndexById.clear();
    osmIdByIndex.clear();
    coordsByIndex.clear();
    rawEdges.clear();
    revHead.clear();
    revTo.clear();
    revWeight.clear();
    distStamp.clear();
    settledStamp.clear();
    targetStamp.clear();
    scratchDist.clear();
    scratchNextHop.clear();
    totalDirectedEdges = 0;
    csrBuilt = false;
    searchEpoch = 0;
    targetEpoch = 0;
    roadNodeIndex.reset();

    ifstream nodesFile(nodesPath);
    if (!nodesFile.is_open()) {
        return false;
    }

    string line;
    getline(nodesFile, line);
    while (getline(nodesFile, line)) {
        if (line.empty()) continue;

        string nodeIdText;
        string latText;
        string lonText;
        stringstream row(line);

        if (!getline(row, nodeIdText, ',') ||
            !getline(row, latText, ',') ||
            !getline(row, lonText, ',')) {
            return false;
        }

        long long nodeId = 0;
        double lat = 0.0;
        double lon = 0.0;
        try {
            nodeId = stoll(nodeIdText);
            lat = stod(latText);
            lon = stod(lonText);
        } catch (const exception&) {
            return false;
        }
        ensureNodeIndex(nodeId, {lat, lon});
    }

    ifstream edgesFile(edgesPath);
    if (!edgesFile.is_open()) {
        return false;
    }

    getline(edgesFile, line);
    while (getline(edgesFile, line)) {
        if (line.empty()) continue;

        string fromText;
        string toText;
        string distanceText;
        stringstream row(line);

        if (!getline(row, fromText, ',') ||
            !getline(row, toText, ',') ||
            !getline(row, distanceText, ',')) {
            return false;
        }

        long long from = 0;
        long long to = 0;
        double distance = 0.0;
        try {
            from = stoll(fromText);
            to = stoll(toText);
            distance = stod(distanceText);
        } catch (const exception&) {
            return false;
        }

        if (!hasNode(from) || !hasNode(to) || distance <= 0.0) {
            return false;
        }

        rawEdges.push_back({denseIndex(from), denseIndex(to), distance});
        totalDirectedEdges++;
    }

    ensureCsrReady();
    buildRoadNodeIndex();
    return true;
}

int GridGraph::ensureNodeIndex(long long nodeId, GeoCoordinate coord) {
    auto it = nodeIndexById.find(nodeId);
    if (it != nodeIndexById.end()) {
        coordsByIndex[it->second] = coord;
        return it->second;
    }
    int idx = static_cast<int>(osmIdByIndex.size());
    nodeIndexById[nodeId] = idx;
    osmIdByIndex.push_back(nodeId);
    coordsByIndex.push_back(coord);
    return idx;
}

int GridGraph::denseIndex(long long nodeId) const {
    auto it = nodeIndexById.find(nodeId);
    return (it == nodeIndexById.end()) ? -1 : it->second;
}

void GridGraph::ensureScratchCapacity(size_t nodeCount) const {
    if (distStamp.size() >= nodeCount) return;
    distStamp.assign(nodeCount, 0);
    settledStamp.assign(nodeCount, 0);
    targetStamp.assign(nodeCount, 0);
    scratchDist.assign(nodeCount, 0.0);
    scratchNextHop.assign(nodeCount, -1);
}

void GridGraph::ensureCsrReady() const {
    if (csrBuilt) return;

    const size_t n = osmIdByIndex.size();
    const size_t m = rawEdges.size();

    revHead.assign(n + 1, 0);
    for (const auto& e : rawEdges) {
        revHead[static_cast<size_t>(e.toIdx) + 1]++;
    }
    for (size_t i = 0; i < n; i++) {
        revHead[i + 1] += revHead[i];
    }

    revTo.resize(m);
    revWeight.resize(m);
    vector<int> writeOffset(revHead.begin(), revHead.begin() + n);

    for (const auto& e : rawEdges) {
        int pos = writeOffset[static_cast<size_t>(e.toIdx)]++;
        revTo[static_cast<size_t>(pos)] = e.fromIdx;
        revWeight[static_cast<size_t>(pos)] = e.weight;
    }

    ensureScratchCapacity(n);
    csrBuilt = true;
}

void GridGraph::addEdge(long long from, long long to, double distance) {
    if (distance <= 0.0) return;
    int fromIdx = denseIndex(from);
    if (fromIdx < 0) fromIdx = ensureNodeIndex(from, {0.0, 0.0});
    int toIdx = denseIndex(to);
    if (toIdx < 0) toIdx = ensureNodeIndex(to, {0.0, 0.0});
    rawEdges.push_back({fromIdx, toIdx, distance});
    totalDirectedEdges++;
    csrBuilt = false;
}

bool GridGraph::hasNode(long long nodeId) const {
    return nodeIndexById.find(nodeId) != nodeIndexById.end();
}

GeoCoordinate GridGraph::nodeLatLon(long long nodeId) const {
    int idx = denseIndex(nodeId);
    if (idx < 0) {
        throw out_of_range("Unknown OSM road node id");
    }
    return coordsByIndex[static_cast<size_t>(idx)];
}

void GridGraph::buildRoadNodeIndex() {
    vector<point> points;
    points.reserve(osmIdByIndex.size());
    for (size_t i = 0; i < osmIdByIndex.size(); i++) {
        ProjectedPoint projected = geo::project(coordsByIndex[i].lat, coordsByIndex[i].lon);
        points.push_back(point(projected.x, projected.y, osmIdByIndex[i]));
    }
    roadNodeIndex = make_unique<DynamicKDTree>(points);
}

long long GridGraph::snapToNearestNode(double lat, double lon) const {
    if (!roadNodeIndex || osmIdByIndex.empty()) {
        return -1;
    }

    ProjectedPoint projected = geo::project(lat, lon);
    vector<point> nearest = roadNodeIndex->kNearestNeighbors(point(projected.x, projected.y), 1);
    if (nearest.empty()) {
        return -1;
    }

    return nearest.front().id;
}

vector<pair<double, vector<long long>>> GridGraph::multiTargetShortestPaths(
    const vector<long long>& starts, long long end) const {
    vector<pair<double, vector<long long>>> results(
        starts.size(), {numeric_limits<double>::infinity(), {}});

    int endIdx = denseIndex(end);
    if (endIdx < 0 || starts.empty()) {
        return results;
    }

    ensureCsrReady();
    const size_t n = osmIdByIndex.size();
    ensureScratchCapacity(n);

    if (++searchEpoch == 0) {
        searchEpoch = 1;
        fill(distStamp.begin(), distStamp.end(), 0);
        fill(settledStamp.begin(), settledStamp.end(), 0);
    }
    if (++targetEpoch == 0) {
        targetEpoch = 1;
        fill(targetStamp.begin(), targetStamp.end(), 0);
    }

    const uint32_t epoch = searchEpoch;
    const uint32_t tgtEpoch = targetEpoch;

    vector<int> startIndices(starts.size(), -1);
    int remainingTargets = 0;
    for (size_t i = 0; i < starts.size(); i++) {
        int idx = denseIndex(starts[i]);
        startIndices[i] = idx;
        if (idx >= 0 && targetStamp[static_cast<size_t>(idx)] != tgtEpoch) {
            targetStamp[static_cast<size_t>(idx)] = tgtEpoch;
            remainingTargets++;
        }
    }

    if (remainingTargets == 0) {
        return results;
    }

    struct HeapItem {
        double dist;
        int nodeIdx;
        bool operator>(const HeapItem& other) const {
            return dist > other.dist;
        }
    };

    priority_queue<HeapItem, vector<HeapItem>, greater<HeapItem>> pq;
    distStamp[static_cast<size_t>(endIdx)] = epoch;
    scratchDist[static_cast<size_t>(endIdx)] = 0.0;
    scratchNextHop[static_cast<size_t>(endIdx)] = -1;
    pq.push({0.0, endIdx});

    while (!pq.empty()) {
        const double currentDist = pq.top().dist;
        const int u = pq.top().nodeIdx;
        pq.pop();

        if (settledStamp[static_cast<size_t>(u)] == epoch) {
            continue;
        }
        settledStamp[static_cast<size_t>(u)] = epoch;

        if (targetStamp[static_cast<size_t>(u)] == tgtEpoch) {
            remainingTargets--;
            if (remainingTargets == 0) {
                break;
            }
        }

        const int edgeBegin = revHead[static_cast<size_t>(u)];
        const int edgeEnd = revHead[static_cast<size_t>(u) + 1];
        for (int e = edgeBegin; e < edgeEnd; e++) {
            const int prevNode = revTo[static_cast<size_t>(e)];
            if (settledStamp[static_cast<size_t>(prevNode)] == epoch) {
                continue;
            }
            const double newDist = currentDist + revWeight[static_cast<size_t>(e)];
            if (distStamp[static_cast<size_t>(prevNode)] != epoch ||
                newDist < scratchDist[static_cast<size_t>(prevNode)]) {
                distStamp[static_cast<size_t>(prevNode)] = epoch;
                scratchDist[static_cast<size_t>(prevNode)] = newDist;
                scratchNextHop[static_cast<size_t>(prevNode)] = u;
                pq.push({newDist, prevNode});
            }
        }
    }

    for (size_t i = 0; i < starts.size(); i++) {
        const int srcIdx = startIndices[i];
        if (srcIdx < 0 || settledStamp[static_cast<size_t>(srcIdx)] != epoch) {
            continue;
        }

        results[i].first = scratchDist[static_cast<size_t>(srcIdx)];
        vector<long long>& outPath = results[i].second;
        int cur = srcIdx;
        outPath.push_back(osmIdByIndex[static_cast<size_t>(cur)]);
        while (cur != endIdx && outPath.size() <= n) {
            cur = scratchNextHop[static_cast<size_t>(cur)];
            if (cur < 0) {
                outPath.clear();
                results[i].first = numeric_limits<double>::infinity();
                break;
            }
            outPath.push_back(osmIdByIndex[static_cast<size_t>(cur)]);
        }
    }

    return results;
}

pair<double, vector<long long>> GridGraph::dijkstraWithPath(long long start, long long end) const {
    auto res = multiTargetShortestPaths({start}, end);
    return std::move(res.front());
}

vector<long long> GridGraph::dijkstraPath(long long start, long long end) const {
    return dijkstraWithPath(start, end).second;
}

double GridGraph::dijkstra(long long start, long long end) const {
    return dijkstraWithPath(start, end).first;
}

size_t GridGraph::roadNodeCount() const {
    return osmIdByIndex.size();
}

size_t GridGraph::roadEdgeCount() const {
    return totalDirectedEdges;
}
