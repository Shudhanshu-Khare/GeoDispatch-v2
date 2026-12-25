#ifndef GEO_H
#define GEO_H

#include <cmath>

struct GeoCoordinate {
    double lat;
    double lon;
};

struct ProjectedPoint {
    double x;
    double y;
};

namespace geo {
    constexpr double PI = 3.14159265358979323846;
    constexpr double EARTH_RADIUS_METERS = 6371000.0;
    constexpr double MANHATTAN_CENTER_LAT = 40.7896965;
    constexpr double MANHATTAN_CENTER_LON = -73.9628367;

    inline double degToRad(double degrees) {
        return degrees * PI / 180.0;
    }

    inline ProjectedPoint project(double lat, double lon) {
        const double centerLatRad = degToRad(MANHATTAN_CENTER_LAT);
        return {
            EARTH_RADIUS_METERS * degToRad(lon - MANHATTAN_CENTER_LON) * std::cos(centerLatRad),
            EARTH_RADIUS_METERS * degToRad(lat - MANHATTAN_CENTER_LAT)
        };
    }
}

#endif
