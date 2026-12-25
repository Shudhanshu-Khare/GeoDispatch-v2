#ifndef POINT_H
#define POINT_H

#include <cmath>

struct point {
    double x;
    double y;
    long long id;

    point(double x, double y, long long id = -1) : x(x), y(y), id(id) {}

    double distanceSquared(const point& other) const {
        double dx = x - other.x;
        double dy = y - other.y;
        return dx * dx + dy * dy;
    }

    bool operator==(const point& other) const {
        if (id != -1 || other.id != -1) {
            return id == other.id;
        }
        return (x == other.x) && (y == other.y);
    }
    
    double distance(const point& other) const {
        return std::sqrt(distanceSquared(other));
    }
};

#endif 
