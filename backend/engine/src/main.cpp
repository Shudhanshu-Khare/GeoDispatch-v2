#include <cstdlib>
#include <iostream>
#include <vector>

#include "dispatch_engine.h"

using namespace std;

vector<point> parseFleet(int argc, char* argv[], int countIndex) {
    vector<point> taxiPoints;
    if (argc <= countIndex) return taxiPoints;

    int count = atoi(argv[countIndex]);
    int expectedArgs = countIndex + 1 + (count * 2);
    if (count < 0 || argc < expectedArgs) return taxiPoints;

    for (int i = 0; i < count; i++) {
        int offset = countIndex + 1 + (i * 2);
        taxiPoints.push_back(point(atoi(argv[offset]), atoi(argv[offset + 1])));
    }

    return taxiPoints;
}

int main(int argc, char* argv[]) {
    bool routeMode = false;
    bool moveMode = false;

    if (argc >= 4) {
        int routeCount = atoi(argv[3]);
        routeMode = routeCount >= 0 && argc == 4 + (routeCount * 2);
    }

    if (!routeMode && argc >= 6) {
        int moveCount = atoi(argv[5]);
        moveMode = moveCount >= 0 && argc == 6 + (moveCount * 2);
    }

    bool apiMode = routeMode || moveMode;

    if (!apiMode) {
        cerr << "Usage: main_graph <pickupX> <pickupY> [taxiX taxiY] <count> [taxiX taxiY ...]" << endl;
        return 1;
    }

    int qx = atoi(argv[1]);
    int qy = atoi(argv[2]);

    if (moveMode) {
        int taxiX = atoi(argv[3]);
        int taxiY = atoi(argv[4]);
        vector<point> taxiPoints = parseFleet(argc, argv, 5);
        cout << handleDispatchMove(qx, qy, taxiX, taxiY, taxiPoints) << endl;
        return 0;
    }

    vector<point> taxiPoints = parseFleet(argc, argv, 3);
    cout << handleDispatchRequest(qx, qy, taxiPoints) << endl;
    return 0;
}
