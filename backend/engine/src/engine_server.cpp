#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

#include "dispatch_engine.h"
#include "graph.h"

using namespace std;

namespace {
bool readFleet(istringstream& input, vector<point>& taxiPoints) {
    int count;
    input >> count;
    if (input.fail() || count < 0) return false;

    for (int i = 0; i < count; i++) {
        int x, y;
        input >> x >> y;
        if (input.fail()) return false;
        taxiPoints.push_back(point(x, y));
    }

    return true;
}

// Reads a geo fleet block: <count> (<driverId> <lat> <lon> <cellId> <nodeId>)...
bool readGeoFleet(istringstream& input, vector<GeoTaxi>& taxis) {
    int count;
    input >> count;
    if (input.fail() || count < 0) return false;
    for (int i = 0; i < count; i++) {
        GeoTaxi taxi;
        input >> taxi.driverId >> taxi.lat >> taxi.lon >> taxi.cellId >> taxi.nodeId;
        if (input.fail()) return false;
        taxis.push_back(taxi);
    }
    return true;
}

// routegeo <paxLat> <paxLon> <cellCount> <cell...> [<taxiCount> (<driverId> <lat> <lon> <cellId> <nodeId>)...]
//
// The taxi fleet is OPTIONAL:
//   - present  -> one-shot (Phase 2A/2B, inline fleet)      hasFleet = true
//   - absent   -> stateful (Phase 3.5, persistent buckets)  hasFleet = false
bool readGeoRequest(istringstream& input,
                    double& paxLat,
                    double& paxLon,
                    vector<uint64_t>& cells,
                    vector<GeoTaxi>& taxis,
                    bool& hasFleet) {
    input >> paxLat >> paxLon;
    if (input.fail()) return false;

    int cellCount;
    input >> cellCount;
    if (input.fail() || cellCount < 0) return false;
    for (int i = 0; i < cellCount; i++) {
        uint64_t cell;
        input >> cell;
        if (input.fail()) return false;
        cells.push_back(cell);
    }

    // Optional fleet: no trailing tokens means stateful (persistent buckets);
    // any trailing non-EOF tokens must parse as a valid <taxiCount> ... block.
    input >> ws;
    if (input.eof()) {
        hasFleet = false;
        return true;
    }

    int taxiCount;
    if (!(input >> taxiCount) || taxiCount < 0) {
        return false;
    }

    hasFleet = true;
    for (int i = 0; i < taxiCount; i++) {
        GeoTaxi taxi;
        input >> taxi.driverId >> taxi.lat >> taxi.lon >> taxi.cellId >> taxi.nodeId;
        if (input.fail()) return false;
        taxis.push_back(taxi);
    }
    return true;
}

string envOr(const char* name, const string& fallback) {
    const char* value = getenv(name);
    return value ? string(value) : fallback;
}
}

int main(int argc, char* argv[]) {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    // Load the OSM road graph + node-snapping index once at startup.
    // Paths come from argv (nodes edges) or the OSM_NODES / OSM_EDGES env vars.
    // Failure is non-fatal: the synthetic route/move path stays usable.
    string nodesPath = argc > 1 ? argv[1] : envOr("OSM_NODES", "data/nodes.csv");
    string edgesPath = argc > 2 ? argv[2] : envOr("OSM_EDGES", "data/edges.csv");

    GridGraph graph;
    bool graphLoaded = graph.loadFromCsv(nodesPath, edgesPath);
    if (!graphLoaded && argc <= 1 && !getenv("OSM_NODES") && !getenv("OSM_EDGES")) {
        nodesPath = "../data/nodes.csv";
        edgesPath = "../data/edges.csv";
        graphLoaded = graph.loadFromCsv(nodesPath, edgesPath);
    }
    if (!graphLoaded) {
        cerr << "[engine] warning: failed to load OSM graph from "
             << nodesPath << " / " << edgesPath
             << " (routegeo unavailable; synthetic route/move still work)" << endl;
    }

    // Phase 3.5 persistent session state: per-H3-cell KD-tree buckets maintained
    // across requests. Rebuilt by syncfleet on (re)start; mutated by add/remove/
    // movetaxi as taxis change state.
    GeoTaxiIndex geoIndex;

    string line;
    while (getline(cin, line)) {
        if (line == "quit") {
            cout << "{\"success\":true,\"message\":\"shutdown\"}" << endl;
            break;
        }

        istringstream input(line);
        string command;
        input >> command;

        try {
            if (command == "route") {
                int qx, qy;
                input >> qx >> qy;
                vector<point> taxiPoints;
                if (input.fail() || !readFleet(input, taxiPoints)) {
                    cout << "{\"error\":\"Invalid route command\"}" << endl;
                    continue;
                }
                cout << handleDispatchRequest(qx, qy, taxiPoints) << endl;
                continue;
            }

            if (command == "move") {
                int qx, qy, taxiX, taxiY;
                input >> qx >> qy >> taxiX >> taxiY;
                vector<point> taxiPoints;
                if (input.fail() || !readFleet(input, taxiPoints)) {
                    cout << "{\"error\":\"Invalid move command\"}" << endl;
                    continue;
                }
                cout << handleDispatchMove(qx, qy, taxiX, taxiY, taxiPoints) << endl;
                continue;
            }

            if (command == "routegeo") {
                if (!graphLoaded) {
                    cout << "{\"error\":\"OSM graph not loaded\"}" << endl;
                    continue;
                }
                double paxLat, paxLon;
                vector<uint64_t> cells;
                vector<GeoTaxi> taxis;
                bool hasFleet = false;
                if (!readGeoRequest(input, paxLat, paxLon, cells, taxis, hasFleet)) {
                    cout << "{\"error\":\"Invalid routegeo command\"}" << endl;
                    continue;
                }
                // Fleet present -> one-shot (inline). Absent -> stateful buckets.
                if (hasFleet) {
                    cout << handleDispatchRequestGeo(paxLat, paxLon, cells, taxis, graph) << endl;
                } else {
                    cout << handleDispatchRequestGeoStateful(paxLat, paxLon, cells, geoIndex, graph) << endl;
                }
                continue;
            }

            if (command == "movegeo") {
                if (!graphLoaded) {
                    cout << "{\"error\":\"OSM graph not loaded\"}" << endl;
                    continue;
                }
                double paxLat, paxLon;
                vector<uint64_t> cells;
                vector<GeoTaxi> taxis;
                bool hasFleet = false;
                if (!readGeoRequest(input, paxLat, paxLon, cells, taxis, hasFleet) || !hasFleet) {
                    cout << "{\"error\":\"Invalid movegeo command\"}" << endl;
                    continue;
                }
                cout << handleDispatchMoveGeo(paxLat, paxLon, cells, taxis, graph) << endl;
                continue;
            }

            // ---- Phase 3.5 persistent-index maintenance commands ----
            if (command == "syncfleet") {
                vector<GeoTaxi> taxis;
                if (!readGeoFleet(input, taxis)) {
                    cout << "{\"error\":\"Invalid syncfleet command\"}" << endl;
                    continue;
                }
                geoIndex.syncFleet(taxis);
                cout << "{\"success\":true,\"command\":\"syncfleet\",\"taxis\":"
                     << geoIndex.size() << ",\"buckets\":" << geoIndex.bucketCount() << "}" << endl;
                continue;
            }

            if (command == "addtaxi") {
                GeoTaxi taxi;
                input >> taxi.driverId >> taxi.lat >> taxi.lon >> taxi.cellId >> taxi.nodeId;
                if (input.fail()) {
                    cout << "{\"error\":\"Invalid addtaxi command\"}" << endl;
                    continue;
                }
                geoIndex.addTaxi(taxi);
                cout << "{\"success\":true,\"command\":\"addtaxi\",\"driverId\":" << taxi.driverId
                     << ",\"taxis\":" << geoIndex.size() << "}" << endl;
                continue;
            }

            if (command == "removetaxi") {
                long long driverId;
                input >> driverId;
                if (input.fail()) {
                    cout << "{\"error\":\"Invalid removetaxi command\"}" << endl;
                    continue;
                }
                bool removed = geoIndex.removeTaxi(driverId);
                cout << "{\"success\":" << (removed ? "true" : "false")
                     << ",\"command\":\"removetaxi\",\"driverId\":" << driverId
                     << ",\"taxis\":" << geoIndex.size() << "}" << endl;
                continue;
            }

            if (command == "movetaxi") {
                long long driverId, newNodeId;
                uint64_t oldCell, newCell;
                double newLat, newLon;
                input >> driverId >> oldCell >> newCell >> newLat >> newLon >> newNodeId;
                if (input.fail()) {
                    cout << "{\"error\":\"Invalid movetaxi command\"}" << endl;
                    continue;
                }
                // oldCell is accepted for wire-format compatibility; the index
                // tracks each taxi's current cell internally, so the delete uses
                // the stored location regardless.
                (void)oldCell;
                bool moved = geoIndex.moveTaxi(driverId, newCell, newLat, newLon, newNodeId);
                cout << "{\"success\":" << (moved ? "true" : "false")
                     << ",\"command\":\"movetaxi\",\"driverId\":" << driverId
                     << ",\"newCell\":" << newCell
                     << ",\"buckets\":" << geoIndex.bucketCount() << "}" << endl;
                continue;
            }

            cout << "{\"error\":\"Unknown command\"}" << endl;
        } catch (const exception& error) {
            cout << "{\"error\":\"Dispatch engine exception\"}" << endl;
        }
    }

    return 0;
}
