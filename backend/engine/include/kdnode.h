#ifndef KDNODE_H
#define KDNODE_H

#include <cstdint>
#include "point.h"

class KDNode {
public:
    point p;
    KDNode* left;
    KDNode* right;
    KDNode* parent;
    int height;
    int size;
    int liveSize;
    bool deleted;
    uint64_t nodeSeq;

    KDNode()
        : p(0, 0), left(nullptr), right(nullptr), parent(nullptr),
          height(1), size(1), liveSize(1), deleted(false), nodeSeq(0) {}

    KDNode(int x, int y)
        : p(x, y), left(nullptr), right(nullptr), parent(nullptr),
          height(1), size(1), liveSize(1), deleted(false), nodeSeq(0) {}

    KDNode(const point& pt, uint64_t seq = 0)
        : p(pt), left(nullptr), right(nullptr), parent(nullptr),
          height(1), size(1), liveSize(1), deleted(false), nodeSeq(seq) {}

    bool operator==(const KDNode& other) const {
        return p == other.p && height == other.height;
    }
};

#endif
