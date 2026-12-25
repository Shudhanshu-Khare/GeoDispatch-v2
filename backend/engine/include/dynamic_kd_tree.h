#ifndef DYNAMIC_KD_TREE_H
#define DYNAMIC_KD_TREE_H

#include "kdnode.h"
#include <cstdint>
#include <iostream>
#include <memory>
#include <queue>
#include <unordered_map>
#include <utility>
#include <vector>
using namespace std;

class DynamicKDTree {
public:
    struct ShadowRebuildJob;

private:
    static constexpr double WEIGHT_ALPHA = 0.70;
    static constexpr double TOMBSTONE_BETA = 0.50;
    static constexpr int SHADOW_REBUILD_THRESHOLD = 256;

    KDNode* root;
    int totalCount;
    int liveCount;
    uint64_t nextNodeSeq;
    unordered_map<long long, KDNode*> nodeById;
    unique_ptr<ShadowRebuildJob> shadowJob;
    vector<KDNode*> garbageRoots;

    struct NodeDist {
        KDNode* node;
        double distSq;
        NodeDist(KDNode* n, double dSq);
        bool operator<(const NodeDist& other) const;
    };

    static int getHeight(KDNode* node);
    static int getSize(KDNode* node);
    static int getLiveSize(KDNode* node);
    static void updateNodeStats(KDNode* node);
    static int bitWidth(int n);
    static bool needsRebuild(KDNode* node);
    static bool sameExactPoint(const point& a, const point& b);

    static bool compareXY(const point& a, const point& b);
    static bool compareYX(const point& a, const point& b);
    static bool compare(const point& a, const point& b, int depth);
    static bool comp_xy_points(int a, int b, const vector<point>& data);
    static bool comp_yx_points(int a, int b, const vector<point>& data);

    KDNode* searchByCoords(KDNode* node, const point& p, int depth) const;
    KDNode* findExactNode(const point& p, int& depthOut) const;
    KDNode* rebuildSubtree(KDNode* node, int depth, KDNode* parent);
    static void collectLivePoints(KDNode* node, vector<point>& points);
    KDNode* buildSubtreeNth(vector<point>& points, int depth, int start, int end,
                            KDNode* parent, unordered_map<long long, KDNode*>* idMap);
    KDNode* buildKDTreeFromVector(vector<int>& xy_superKey_temp, vector<int>& yx_superKey_temp,
                                  bool div_x, const vector<point>& data,
                                  KDNode* parent, unordered_map<long long, KDNode*>* idMap);

    void rebuildSubtreeImmediate(KDNode* scapegoat, int depth);
    bool insertDirect(KDNode*& targetRoot, unordered_map<long long, KDNode*>& idMap,
                      int& targetTotal, int& targetLive, const point& p,
                      uint64_t seq, bool trackScapegoat, bool allowImmediateRebuild);
    bool deleteDirect(KDNode*& targetRoot, unordered_map<long long, KDNode*>& idMap,
                      int& targetTotal, int& targetLive, const point& p,
                      bool trackScapegoat, bool allowImmediateRebuild);

    void startShadowRebuild();
    void stepShadowRebuild(int budget);
    void stepGarbageCleanup(int budget);
    void cancelShadowRebuild();
    int stepBudget() const;

    static void deleteTree(KDNode* node);
    void knnHelper(KDNode* node, const point& query, int depth,
                   priority_queue<NodeDist>& pq, int k) const;
    void nearestNeighbor(KDNode* node,
                         const point& query,
                         int depth,
                         KDNode*& best,
                         double& bestDistSq) const;

public:
    DynamicKDTree();
    DynamicKDTree(const vector<point>& initialPoints);
    ~DynamicKDTree();

    // Rule of Five: owns raw KDNode* pointers in root, nodeById, and garbageRoots.
    DynamicKDTree(const DynamicKDTree&) = delete;
    DynamicKDTree& operator=(const DynamicKDTree&) = delete;
    DynamicKDTree(DynamicKDTree&& other) noexcept;
    DynamicKDTree& operator=(DynamicKDTree&& other) noexcept;

    void buildFromVector(const vector<point>& points);
    void insert(const point& p);
    bool deletePoint(const point& p);
    bool search(const point& p);
    vector<point> kNearestNeighbors(const point& query, int k);
    int getHeight();
    int size();
    void countNodes(KDNode* node, int& count);
    void inorder();
    void inorderHelper(KDNode* node);
    void getAllPoints(vector<point>& points);
    void getAllPointsHelper(KDNode* node, vector<point>& points);
};

#endif
