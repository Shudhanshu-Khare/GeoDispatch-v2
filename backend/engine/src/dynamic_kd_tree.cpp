#include "dynamic_kd_tree.h"

#include <algorithm>
#include <climits>
#include <numeric>

namespace {
enum class RebuildPhase {
    COLLECTING,
    SORTING,
    BUILDING,
    CATCHING_UP
};

struct DeltaOp {
    bool isInsert;
    point p;
    uint64_t seq;
};

struct BuildFrame {
    vector<int> xy;
    vector<int> yx;
    int depth = 0;
    KDNode* parent = nullptr;
    bool isLeft = false;
    bool nodeAllocated = false;
    int mid = 0;
    int pivotIdx = -1;
    int scanCursor = 0;
    KDNode* createdNode = nullptr;
    vector<int> leftXy;
    vector<int> rightXy;
    vector<int> leftYx;
    vector<int> rightYx;
};
}  // namespace

struct DynamicKDTree::ShadowRebuildJob {
    RebuildPhase phase = RebuildPhase::COLLECTING;
    uint64_t cutoffSeq = 0;

    vector<KDNode*> collectStack;
    vector<point> snapshotPoints;

    vector<int> xyIdx;
    vector<int> yxIdx;
    vector<int> sortBufA;
    vector<int> sortBufB;
    int sortWhich = 0;
    int mergeWidth = 1;
    int segStart = 0;
    int segMid = 0;
    int segR = 0;
    int mergeI = 0;
    int mergeJ = 0;
    int mergeK = 0;

    vector<BuildFrame> buildStack;

    KDNode* newRoot = nullptr;
    unordered_map<long long, KDNode*> newNodeById;
    int newTotalCount = 0;
    int newLiveCount = 0;

    vector<DeltaOp> pendingOps;
    size_t deltaCursor = 0;

    void setupSegment() {
        int m = static_cast<int>(snapshotPoints.size());
        while (sortWhich < 2) {
            if (segStart >= m) {
                sortBufA.swap(sortBufB);
                mergeWidth *= 2;
                segStart = 0;
                if (mergeWidth >= m) {
                    if (sortWhich == 0) {
                        xyIdx = std::move(sortBufA);
                        sortWhich = 1;
                        sortBufA.resize(m);
                        iota(sortBufA.begin(), sortBufA.end(), 0);
                        sortBufB.resize(m);
                        mergeWidth = 1;
                        segStart = 0;
                        if (m <= 1) {
                            yxIdx = std::move(sortBufA);
                            sortWhich = 2;
                            return;
                        }
                    } else {
                        yxIdx = std::move(sortBufA);
                        sortWhich = 2;
                        return;
                    }
                }
                continue;
            }
            segMid = min(m, segStart + mergeWidth);
            segR = min(m, segStart + 2 * mergeWidth);
            mergeI = segStart;
            mergeJ = segMid;
            mergeK = segStart;
            return;
        }
    }
};

DynamicKDTree::NodeDist::NodeDist(KDNode* n, double dSq) : node(n), distSq(dSq) {}

bool DynamicKDTree::NodeDist::operator<(const NodeDist& other) const {
    return distSq < other.distSq;
}

int DynamicKDTree::getHeight(KDNode* node) {
    return node ? node->height : 0;
}

int DynamicKDTree::getSize(KDNode* node) {
    return node ? node->size : 0;
}

int DynamicKDTree::getLiveSize(KDNode* node) {
    return node ? node->liveSize : 0;
}

int DynamicKDTree::bitWidth(int n) {
    int bits = 0;
    while (n > 0) {
        n >>= 1;
        bits++;
    }
    return bits;
}

void DynamicKDTree::updateNodeStats(KDNode* node) {
    if (!node) return;
    node->size = 1 + getSize(node->left) + getSize(node->right);
    node->liveSize = (node->deleted ? 0 : 1) + getLiveSize(node->left) + getLiveSize(node->right);
    node->height = 1 + max(getHeight(node->left), getHeight(node->right));
}

bool DynamicKDTree::needsRebuild(KDNode* node) {
    if (!node) return false;
    if (static_cast<double>(node->liveSize) < TOMBSTONE_BETA * static_cast<double>(node->size)) {
        return true;
    }
    if (node->size >= 4) {
        int maxChild = max(getSize(node->left), getSize(node->right));
        if (static_cast<double>(maxChild) > WEIGHT_ALPHA * static_cast<double>(node->size)) {
            return true;
        }
    }
    return false;
}

bool DynamicKDTree::sameExactPoint(const point& a, const point& b) {
    return a.x == b.x && a.y == b.y && a.id == b.id;
}

bool DynamicKDTree::compareXY(const point& a, const point& b) {
    if (a.x != b.x) return a.x < b.x;
    if (a.y != b.y) return a.y < b.y;
    return a.id < b.id;
}

bool DynamicKDTree::compareYX(const point& a, const point& b) {
    if (a.y != b.y) return a.y < b.y;
    if (a.x != b.x) return a.x < b.x;
    return a.id < b.id;
}

bool DynamicKDTree::compare(const point& a, const point& b, int depth) {
    return (depth % 2 == 0) ? compareXY(a, b) : compareYX(a, b);
}

bool DynamicKDTree::comp_xy_points(int a, int b, const vector<point>& data) {
    return compareXY(data[a], data[b]);
}

bool DynamicKDTree::comp_yx_points(int a, int b, const vector<point>& data) {
    return compareYX(data[a], data[b]);
}

KDNode* DynamicKDTree::searchByCoords(KDNode* node, const point& p, int depth) const {
    KDNode* curr = node;
    while (curr) {
        if (sameExactPoint(curr->p, p)) return curr;
        curr = compare(p, curr->p, depth) ? curr->left : curr->right;
        depth++;
    }
    return nullptr;
}

KDNode* DynamicKDTree::findExactNode(const point& p, int& depthOut) const {
    if (p.id != -1) {
        auto it = nodeById.find(p.id);
        if (it == nodeById.end()) return nullptr;
        KDNode* target = it->second;
        int depth = 0;
        for (KDNode* cur = target->parent; cur; cur = cur->parent) depth++;
        depthOut = depth;
        return target;
    }

    KDNode* curr = root;
    int depth = 0;
    while (curr) {
        if (sameExactPoint(curr->p, p)) {
            depthOut = depth;
            return curr;
        }
        curr = compare(p, curr->p, depth) ? curr->left : curr->right;
        depth++;
    }
    return nullptr;
}

void DynamicKDTree::collectLivePoints(KDNode* node, vector<point>& points) {
    if (!node) return;
    vector<KDNode*> stack;
    stack.push_back(node);
    while (!stack.empty()) {
        KDNode* cur = stack.back();
        stack.pop_back();
        if (!cur) continue;
        if (cur->liveSize == 0) continue;
        if (!cur->deleted) points.push_back(cur->p);
        if (cur->right) stack.push_back(cur->right);
        if (cur->left) stack.push_back(cur->left);
    }
}

KDNode* DynamicKDTree::buildSubtreeNth(vector<point>& points, int depth, int start, int end,
                                       KDNode* parent, unordered_map<long long, KDNode*>* idMap) {
    if (start > end) return nullptr;

    int mid = start + (end - start) / 2;
    nth_element(points.begin() + start, points.begin() + mid, points.begin() + end + 1,
                [depth](const point& a, const point& b) {
                    return compare(a, b, depth);
                });

    KDNode* node = new KDNode(points[mid], nextNodeSeq);
    node->parent = parent;
    if (idMap && node->p.id != -1) {
        (*idMap)[node->p.id] = node;
    }

    node->left = buildSubtreeNth(points, depth + 1, start, mid - 1, node, idMap);
    node->right = buildSubtreeNth(points, depth + 1, mid + 1, end, node, idMap);

    updateNodeStats(node);
    return node;
}

KDNode* DynamicKDTree::rebuildSubtree(KDNode* node, int depth, KDNode* parent) {
    if (!node) return nullptr;
    vector<point> points;
    points.reserve(node->liveSize);
    collectLivePoints(node, points);
    deleteTree(node);
    if (points.empty()) return nullptr;
    return buildSubtreeNth(points, depth, 0, static_cast<int>(points.size()) - 1, parent, &nodeById);
}

void DynamicKDTree::rebuildSubtreeImmediate(KDNode* scapegoat, int depth) {
    if (!scapegoat) return;
    KDNode* parent = scapegoat->parent;
    bool isLeft = (parent && parent->left == scapegoat);
    int oldTotal = scapegoat->size;

    KDNode* rebuilt = rebuildSubtree(scapegoat, depth, parent);
    int newTotal = getSize(rebuilt);

    if (!parent) {
        root = rebuilt;
    } else if (isLeft) {
        parent->left = rebuilt;
    } else {
        parent->right = rebuilt;
    }

    totalCount += (newTotal - oldTotal);
    for (KDNode* cur = parent; cur; cur = cur->parent) {
        updateNodeStats(cur);
    }
}

KDNode* DynamicKDTree::buildKDTreeFromVector(vector<int>& xy_superKey_temp, vector<int>& yx_superKey_temp,
                                             bool div_x, const vector<point>& data,
                                             KDNode* parent, unordered_map<long long, KDNode*>* idMap) {
    int len = static_cast<int>(xy_superKey_temp.size());
    if (len == 0) return nullptr;

    int mid = len / 2;
    int idx;
    KDNode* node;

    if (div_x) {
        idx = xy_superKey_temp[mid];
        node = new KDNode(data[idx], nextNodeSeq);
        node->parent = parent;
        if (idMap && node->p.id != -1) {
            (*idMap)[node->p.id] = node;
        }

        vector<int> left_xy(xy_superKey_temp.begin(), xy_superKey_temp.begin() + mid);
        vector<int> left_yx;
        left_yx.reserve(mid);
        for (int i = 0; i < len; i++) {
            if (yx_superKey_temp[i] != idx && comp_xy_points(yx_superKey_temp[i], idx, data)) {
                left_yx.push_back(yx_superKey_temp[i]);
            }
        }
        node->left = buildKDTreeFromVector(left_xy, left_yx, !div_x, data, node, idMap);

        vector<int> right_xy(xy_superKey_temp.begin() + mid + 1, xy_superKey_temp.end());
        vector<int> right_yx;
        right_yx.reserve(len - mid);
        for (int i = 0; i < len; i++) {
            if (yx_superKey_temp[i] != idx && !comp_xy_points(yx_superKey_temp[i], idx, data)) {
                right_yx.push_back(yx_superKey_temp[i]);
            }
        }
        node->right = buildKDTreeFromVector(right_xy, right_yx, !div_x, data, node, idMap);
    } else {
        idx = yx_superKey_temp[mid];
        node = new KDNode(data[idx], nextNodeSeq);
        node->parent = parent;
        if (idMap && node->p.id != -1) {
            (*idMap)[node->p.id] = node;
        }

        vector<int> left_yx(yx_superKey_temp.begin(), yx_superKey_temp.begin() + mid);
        vector<int> left_xy;
        left_xy.reserve(mid);
        for (int i = 0; i < len; i++) {
            if (xy_superKey_temp[i] != idx && comp_yx_points(xy_superKey_temp[i], idx, data)) {
                left_xy.push_back(xy_superKey_temp[i]);
            }
        }
        node->left = buildKDTreeFromVector(left_xy, left_yx, !div_x, data, node, idMap);

        vector<int> right_yx(yx_superKey_temp.begin() + mid + 1, yx_superKey_temp.end());
        vector<int> right_xy;
        right_xy.reserve(len - mid);
        for (int i = 0; i < len; i++) {
            if (xy_superKey_temp[i] != idx && !comp_yx_points(xy_superKey_temp[i], idx, data)) {
                right_xy.push_back(xy_superKey_temp[i]);
            }
        }
        node->right = buildKDTreeFromVector(right_xy, right_yx, !div_x, data, node, idMap);
    }

    updateNodeStats(node);
    return node;
}

bool DynamicKDTree::insertDirect(KDNode*& targetRoot, unordered_map<long long, KDNode*>& idMap,
                                 int& targetTotal, int& targetLive, const point& p,
                                 uint64_t seq, bool trackScapegoat, bool allowImmediateRebuild) {
    if (p.id != -1) {
        auto it = idMap.find(p.id);
        if (it != idMap.end() && !it->second->deleted) {
            return false;
        }
    }

    vector<KDNode*> path;
    KDNode* curr = targetRoot;
    KDNode* parent = nullptr;
    bool goLeft = false;
    int depth = 0;

    while (curr) {
        path.push_back(curr);
        if (sameExactPoint(curr->p, p)) {
            if (!curr->deleted) {
                return false;
            }
            curr->deleted = false;
            curr->nodeSeq = seq;
            targetLive++;
            if (p.id != -1) idMap[p.id] = curr;
            for (int i = static_cast<int>(path.size()) - 1; i >= 0; i--) {
                updateNodeStats(path[i]);
            }
            return true;
        }
        parent = curr;
        goLeft = compare(p, curr->p, depth);
        curr = goLeft ? curr->left : curr->right;
        depth++;
    }

    KDNode* leaf = new KDNode(p, seq);
    leaf->parent = parent;
    if (!parent) {
        targetRoot = leaf;
    } else if (goLeft) {
        parent->left = leaf;
    } else {
        parent->right = leaf;
    }

    targetTotal++;
    targetLive++;
    if (p.id != -1) idMap[p.id] = leaf;

    KDNode* scapegoat = nullptr;
    int scapegoatDepth = 0;
    for (int i = static_cast<int>(path.size()) - 1; i >= 0; i--) {
        updateNodeStats(path[i]);
        if (trackScapegoat && needsRebuild(path[i])) {
            scapegoat = path[i];
            scapegoatDepth = i;
        }
    }

    if (trackScapegoat && scapegoat) {
        if (scapegoat->liveSize <= SHADOW_REBUILD_THRESHOLD &&
            scapegoat->size <= SHADOW_REBUILD_THRESHOLD * 2) {
            if (allowImmediateRebuild) {
                rebuildSubtreeImmediate(scapegoat, scapegoatDepth);
            }
        } else if (!shadowJob) {
            startShadowRebuild();
        }
    }

    return true;
}

bool DynamicKDTree::deleteDirect(KDNode*& targetRoot, unordered_map<long long, KDNode*>& idMap,
                                 int& targetTotal, int& targetLive, const point& p,
                                 bool trackScapegoat, bool allowImmediateRebuild) {
    KDNode* target = nullptr;
    if (p.id != -1) {
        auto it = idMap.find(p.id);
        if (it == idMap.end() || it->second->deleted) return false;
        target = it->second;
    } else {
        target = searchByCoords(targetRoot, p, 0);
        if (!target || target->deleted) return false;
    }

    target->deleted = true;
    if (target->p.id != -1) idMap.erase(target->p.id);
    targetLive--;

    vector<KDNode*> chain;
    for (KDNode* cur = target; cur; cur = cur->parent) {
        chain.push_back(cur);
    }

    KDNode* scapegoat = nullptr;
    int scapegoatDepth = 0;
    int totalChain = static_cast<int>(chain.size());
    for (int i = 0; i < totalChain; i++) {
        updateNodeStats(chain[i]);
        if (trackScapegoat && needsRebuild(chain[i])) {
            scapegoat = chain[i];
            scapegoatDepth = totalChain - 1 - i;
        }
    }

    if (targetLive == 0 && allowImmediateRebuild) {
        if (shadowJob) cancelShadowRebuild();
        if (targetRoot) garbageRoots.push_back(targetRoot);
        targetRoot = nullptr;
        targetTotal = 0;
        idMap.clear();
        return true;
    }

    if (trackScapegoat && scapegoat) {
        if (scapegoat->liveSize <= SHADOW_REBUILD_THRESHOLD &&
            scapegoat->size <= SHADOW_REBUILD_THRESHOLD * 2) {
            if (allowImmediateRebuild) {
                rebuildSubtreeImmediate(scapegoat, scapegoatDepth);
            }
        } else if (!shadowJob) {
            startShadowRebuild();
        }
    }

    return true;
}

int DynamicKDTree::stepBudget() const {
    return max(128, 32 * bitWidth(max(1, totalCount)));
}

void DynamicKDTree::startShadowRebuild() {
    if (shadowJob || !root) return;
    auto job = make_unique<ShadowRebuildJob>();
    job->phase = RebuildPhase::COLLECTING;
    job->cutoffSeq = nextNodeSeq;
    job->snapshotPoints.reserve(liveCount);
    job->collectStack.push_back(root);
    shadowJob = std::move(job);
}

void DynamicKDTree::cancelShadowRebuild() {
    if (!shadowJob) return;
    if (shadowJob->newRoot) {
        garbageRoots.push_back(shadowJob->newRoot);
        shadowJob->newRoot = nullptr;
    }
    shadowJob.reset();
}

void DynamicKDTree::stepShadowRebuild(int budget) {
    if (!shadowJob) return;
    ShadowRebuildJob& job = *shadowJob;

    while (budget > 0 && shadowJob) {
        if (job.phase == RebuildPhase::COLLECTING) {
            while (budget > 0 && !job.collectStack.empty()) {
                KDNode* cur = job.collectStack.back();
                job.collectStack.pop_back();
                budget--;
                if (!cur) continue;
                if (cur->liveSize == 0) continue;
                if (!cur->deleted && cur->nodeSeq <= job.cutoffSeq) {
                    job.snapshotPoints.push_back(cur->p);
                }
                if (cur->right) job.collectStack.push_back(cur->right);
                if (cur->left) job.collectStack.push_back(cur->left);
            }
            if (job.collectStack.empty()) {
                int m = static_cast<int>(job.snapshotPoints.size());
                if (m == 0) {
                    job.newRoot = nullptr;
                    job.newTotalCount = 0;
                    job.newLiveCount = 0;
                    job.phase = RebuildPhase::CATCHING_UP;
                } else if (m == 1) {
                    job.xyIdx = {0};
                    job.yxIdx = {0};
                    BuildFrame rootFrame;
                    rootFrame.xy = std::move(job.xyIdx);
                    rootFrame.yx = std::move(job.yxIdx);
                    rootFrame.depth = 0;
                    job.buildStack.push_back(std::move(rootFrame));
                    job.phase = RebuildPhase::BUILDING;
                } else {
                    job.sortBufA.resize(m);
                    iota(job.sortBufA.begin(), job.sortBufA.end(), 0);
                    job.sortBufB.resize(m);
                    job.sortWhich = 0;
                    job.mergeWidth = 1;
                    job.segStart = 0;
                    job.setupSegment();
                    job.phase = RebuildPhase::SORTING;
                }
            }
            continue;
        }

        if (job.phase == RebuildPhase::SORTING) {
            while (budget > 0 && job.sortWhich < 2) {
                if (job.mergeI < job.segMid && job.mergeJ < job.segR) {
                    int ia = job.sortBufA[job.mergeI];
                    int ib = job.sortBufA[job.mergeJ];
                    bool takeLeft = (job.sortWhich == 0)
                        ? comp_xy_points(ia, ib, job.snapshotPoints)
                        : comp_yx_points(ia, ib, job.snapshotPoints);
                    job.sortBufB[job.mergeK++] = takeLeft
                        ? job.sortBufA[job.mergeI++]
                        : job.sortBufA[job.mergeJ++];
                    budget--;
                } else if (job.mergeI < job.segMid) {
                    job.sortBufB[job.mergeK++] = job.sortBufA[job.mergeI++];
                    budget--;
                } else if (job.mergeJ < job.segR) {
                    job.sortBufB[job.mergeK++] = job.sortBufA[job.mergeJ++];
                    budget--;
                }

                if (job.mergeK == job.segR) {
                    job.segStart = job.segR;
                    job.setupSegment();
                }
            }
            if (job.sortWhich >= 2) {
                BuildFrame rootFrame;
                rootFrame.xy = std::move(job.xyIdx);
                rootFrame.yx = std::move(job.yxIdx);
                rootFrame.depth = 0;
                job.buildStack.push_back(std::move(rootFrame));
                job.phase = RebuildPhase::BUILDING;
            }
            continue;
        }

        if (job.phase == RebuildPhase::BUILDING) {
            while (budget > 0 && !job.buildStack.empty()) {
                BuildFrame& f = job.buildStack.back();
                int len = static_cast<int>(f.xy.size());
                if (len == 0) {
                    job.buildStack.pop_back();
                    continue;
                }

                bool divX = (f.depth % 2 == 0);
                if (!f.nodeAllocated) {
                    f.mid = len / 2;
                    f.pivotIdx = divX ? f.xy[f.mid] : f.yx[f.mid];
                    KDNode* node = new KDNode(job.snapshotPoints[f.pivotIdx], job.cutoffSeq);
                    node->parent = f.parent;
                    node->size = len;
                    node->liveSize = len;
                    node->height = bitWidth(len);

                    if (!f.parent) {
                        job.newRoot = node;
                    } else if (f.isLeft) {
                        f.parent->left = node;
                    } else {
                        f.parent->right = node;
                    }
                    if (node->p.id != -1) {
                        job.newNodeById[node->p.id] = node;
                    }

                    f.createdNode = node;
                    f.nodeAllocated = true;
                    f.scanCursor = 0;
                    budget--;

                    if (len == 1) {
                        job.buildStack.pop_back();
                        continue;
                    }
                    f.leftXy.reserve(f.mid);
                    f.leftYx.reserve(f.mid);
                    f.rightXy.reserve(len - f.mid);
                    f.rightYx.reserve(len - f.mid);
                }

                while (budget > 0 && f.scanCursor < len) {
                    int i = f.scanCursor++;
                    budget--;
                    if (divX) {
                        if (i < f.mid) f.leftXy.push_back(f.xy[i]);
                        else if (i > f.mid) f.rightXy.push_back(f.xy[i]);
                        int cand = f.yx[i];
                        if (cand != f.pivotIdx) {
                            if (comp_xy_points(cand, f.pivotIdx, job.snapshotPoints)) {
                                f.leftYx.push_back(cand);
                            } else {
                                f.rightYx.push_back(cand);
                            }
                        }
                    } else {
                        if (i < f.mid) f.leftYx.push_back(f.yx[i]);
                        else if (i > f.mid) f.rightYx.push_back(f.yx[i]);
                        int cand = f.xy[i];
                        if (cand != f.pivotIdx) {
                            if (comp_yx_points(cand, f.pivotIdx, job.snapshotPoints)) {
                                f.leftXy.push_back(cand);
                            } else {
                                f.rightXy.push_back(cand);
                            }
                        }
                    }
                }

                if (f.scanCursor == len) {
                    KDNode* parentNode = f.createdNode;
                    int nextDepth = f.depth + 1;
                    BuildFrame leftFrame;
                    leftFrame.xy = std::move(f.leftXy);
                    leftFrame.yx = std::move(f.leftYx);
                    leftFrame.depth = nextDepth;
                    leftFrame.parent = parentNode;
                    leftFrame.isLeft = true;

                    BuildFrame rightFrame;
                    rightFrame.xy = std::move(f.rightXy);
                    rightFrame.yx = std::move(f.rightYx);
                    rightFrame.depth = nextDepth;
                    rightFrame.parent = parentNode;
                    rightFrame.isLeft = false;

                    job.buildStack.pop_back();
                    if (!rightFrame.xy.empty()) job.buildStack.push_back(std::move(rightFrame));
                    if (!leftFrame.xy.empty()) job.buildStack.push_back(std::move(leftFrame));
                }
            }

            if (job.buildStack.empty()) {
                int m = static_cast<int>(job.snapshotPoints.size());
                job.newTotalCount = m;
                job.newLiveCount = m;
                job.snapshotPoints.clear();
                job.snapshotPoints.shrink_to_fit();
                job.phase = RebuildPhase::CATCHING_UP;
            }
            continue;
        }

        if (job.phase == RebuildPhase::CATCHING_UP) {
            while (budget > 0 && job.deltaCursor < job.pendingOps.size()) {
                const DeltaOp& op = job.pendingOps[job.deltaCursor++];
                if (op.isInsert) {
                    insertDirect(job.newRoot, job.newNodeById,
                                 job.newTotalCount, job.newLiveCount,
                                 op.p, op.seq, false, false);
                } else {
                    deleteDirect(job.newRoot, job.newNodeById,
                                 job.newTotalCount, job.newLiveCount,
                                 op.p, false, false);
                }
                budget -= max(1, getHeight(job.newRoot));
            }

            if (job.deltaCursor >= job.pendingOps.size()) {
                if (root) garbageRoots.push_back(root);
                root = job.newRoot;
                job.newRoot = nullptr;
                nodeById.swap(job.newNodeById);
                totalCount = job.newTotalCount;
                liveCount = job.newLiveCount;
                shadowJob.reset();

                if (liveCount == 0 && root) {
                    garbageRoots.push_back(root);
                    root = nullptr;
                    totalCount = 0;
                    nodeById.clear();
                }
                break;
            }
        }
    }
}

void DynamicKDTree::stepGarbageCleanup(int budget) {
    while (budget > 0 && !garbageRoots.empty()) {
        KDNode* cur = garbageRoots.back();
        garbageRoots.pop_back();
        if (!cur) continue;
        if (cur->right) garbageRoots.push_back(cur->right);
        if (cur->left) garbageRoots.push_back(cur->left);
        delete cur;
        budget--;
    }
}

void DynamicKDTree::deleteTree(KDNode* node) {
    if (!node) return;
    vector<KDNode*> stack;
    stack.push_back(node);
    while (!stack.empty()) {
        KDNode* cur = stack.back();
        stack.pop_back();
        if (!cur) continue;
        if (cur->left) stack.push_back(cur->left);
        if (cur->right) stack.push_back(cur->right);
        delete cur;
    }
}

void DynamicKDTree::knnHelper(KDNode* node, const point& query, int depth,
                              priority_queue<NodeDist>& pq, int k) const {
    if (!node || node->liveSize == 0) return;

    if (!node->deleted) {
        double distSq = node->p.distanceSquared(query);
        if (static_cast<int>(pq.size()) < k) {
            pq.push(NodeDist(node, distSq));
        } else if (distSq < pq.top().distSq) {
            pq.pop();
            pq.push(NodeDist(node, distSq));
        }
    }

    double diff = (depth % 2 == 0) ? (query.x - node->p.x) : (query.y - node->p.y);
    KDNode* nearChild = (diff < 0) ? node->left : node->right;
    KDNode* farChild = (diff < 0) ? node->right : node->left;

    knnHelper(nearChild, query, depth + 1, pq, k);

    if (static_cast<int>(pq.size()) < k || (diff * diff) < pq.top().distSq) {
        knnHelper(farChild, query, depth + 1, pq, k);
    }
}

DynamicKDTree::DynamicKDTree()
    : root(nullptr), totalCount(0), liveCount(0), nextNodeSeq(1) {}

DynamicKDTree::DynamicKDTree(const vector<point>& initialPoints)
    : root(nullptr), totalCount(0), liveCount(0), nextNodeSeq(1) {
    buildFromVector(initialPoints);
}

DynamicKDTree::~DynamicKDTree() {
    cancelShadowRebuild();
    deleteTree(root);
    root = nullptr;
    stepGarbageCleanup(INT_MAX);
}

DynamicKDTree::DynamicKDTree(DynamicKDTree&& other) noexcept
    : root(other.root),
      totalCount(other.totalCount),
      liveCount(other.liveCount),
      nextNodeSeq(other.nextNodeSeq),
      nodeById(std::move(other.nodeById)),
      shadowJob(std::move(other.shadowJob)),
      garbageRoots(std::move(other.garbageRoots)) {
    other.root = nullptr;
    other.totalCount = 0;
    other.liveCount = 0;
    other.nextNodeSeq = 1;
}

DynamicKDTree& DynamicKDTree::operator=(DynamicKDTree&& other) noexcept {
    if (this != &other) {
        cancelShadowRebuild();
        deleteTree(root);
        stepGarbageCleanup(INT_MAX);

        root = other.root;
        totalCount = other.totalCount;
        liveCount = other.liveCount;
        nextNodeSeq = other.nextNodeSeq;
        nodeById = std::move(other.nodeById);
        shadowJob = std::move(other.shadowJob);
        garbageRoots = std::move(other.garbageRoots);

        other.root = nullptr;
        other.totalCount = 0;
        other.liveCount = 0;
        other.nextNodeSeq = 1;
    }
    return *this;
}

void DynamicKDTree::buildFromVector(const vector<point>& points) {
    cancelShadowRebuild();
    deleteTree(root);
    root = nullptr;
    nodeById.clear();
    stepGarbageCleanup(INT_MAX);
    totalCount = 0;
    liveCount = 0;

    if (points.empty()) return;

    vector<point> uniquePoints;
    uniquePoints.reserve(points.size());
    unordered_map<long long, size_t> seenIds;
    seenIds.reserve(points.size());

    for (const auto& pt : points) {
        if (pt.id != -1) {
            if (seenIds.count(pt.id)) continue;
            seenIds[pt.id] = uniquePoints.size();
        }
        uniquePoints.push_back(pt);
    }

    int n = static_cast<int>(uniquePoints.size());
    vector<int> xy_superKey(n);
    vector<int> yx_superKey(n);
    iota(xy_superKey.begin(), xy_superKey.end(), 0);
    iota(yx_superKey.begin(), yx_superKey.end(), 0);

    sort(xy_superKey.begin(), xy_superKey.end(),
         [&uniquePoints](int a, int b) { return comp_xy_points(a, b, uniquePoints); });
    sort(yx_superKey.begin(), yx_superKey.end(),
         [&uniquePoints](int a, int b) { return comp_yx_points(a, b, uniquePoints); });

    nextNodeSeq++;
    nodeById.reserve(static_cast<size_t>(n));
    root = buildKDTreeFromVector(xy_superKey, yx_superKey, true, uniquePoints, nullptr, &nodeById);
    totalCount = n;
    liveCount = n;
}

void DynamicKDTree::insert(const point& p) {
    uint64_t seq = ++nextNodeSeq;
    bool hadShadow = (shadowJob != nullptr);
    bool added = insertDirect(root, nodeById, totalCount, liveCount, p, seq, true, !hadShadow);
    if (added && hadShadow && shadowJob) {
        shadowJob->pendingOps.push_back({true, p, seq});
    }
    if (shadowJob) stepShadowRebuild(stepBudget());
    stepGarbageCleanup(stepBudget());
}

bool DynamicKDTree::deletePoint(const point& p) {
    bool hadShadow = (shadowJob != nullptr);
    point deletedExact = p;
    if (p.id != -1) {
        auto it = nodeById.find(p.id);
        if (it != nodeById.end()) deletedExact = it->second->p;
    }

    bool removed = deleteDirect(root, nodeById, totalCount, liveCount, p, true, !hadShadow);
    if (removed && hadShadow && shadowJob) {
        uint64_t seq = ++nextNodeSeq;
        if (liveCount == 0) {
            cancelShadowRebuild();
            if (root) garbageRoots.push_back(root);
            root = nullptr;
            totalCount = 0;
            nodeById.clear();
        } else {
            shadowJob->pendingOps.push_back({false, deletedExact, seq});
        }
    }

    if (shadowJob) stepShadowRebuild(stepBudget());
    stepGarbageCleanup(stepBudget());
    return removed;
}

bool DynamicKDTree::search(const point& p) {
    if (liveCount == 0) return false;
    int depthOut = 0;
    KDNode* found = findExactNode(p, depthOut);
    return found && !found->deleted && found->p == p;
}

vector<point> DynamicKDTree::kNearestNeighbors(const point& query, int k) {
    vector<point> result;
    if (!root || liveCount == 0 || k <= 0) return result;

    priority_queue<NodeDist> pq;
    knnHelper(root, query, 0, pq, k);

    while (!pq.empty()) {
        result.push_back(pq.top().node->p);
        pq.pop();
    }

    reverse(result.begin(), result.end());
    return result;
}

int DynamicKDTree::getHeight() {
    return getHeight(root);
}

int DynamicKDTree::size() {
    return liveCount;
}

void DynamicKDTree::countNodes(KDNode* node, int& count) {
    if (!node || node->liveSize == 0) return;
    if (!node->deleted) count++;
    countNodes(node->left, count);
    countNodes(node->right, count);
}

void DynamicKDTree::inorder() {
    inorderHelper(root);
    cout << endl;
}

void DynamicKDTree::inorderHelper(KDNode* node) {
    if (!node || node->liveSize == 0) return;
    inorderHelper(node->left);
    if (!node->deleted) {
        cout << "(" << node->p.x << "," << node->p.y << ") ";
    }
    inorderHelper(node->right);
}

void DynamicKDTree::getAllPoints(vector<point>& points) {
    getAllPointsHelper(root, points);
}

void DynamicKDTree::getAllPointsHelper(KDNode* node, vector<point>& points) {
    if (!node || node->liveSize == 0) return;
    if (!node->deleted) points.push_back(node->p);
    getAllPointsHelper(node->left, points);
    getAllPointsHelper(node->right, points);
}

void DynamicKDTree::nearestNeighbor(KDNode* node,
                                    const point& query,
                                    int depth,
                                    KDNode*& best,
                                    double& bestDistSq) const {
    if (!node || node->liveSize == 0) return;

    if (!node->deleted) {
        double distSq = node->p.distanceSquared(query);
        if (!best || distSq < bestDistSq) {
            best = node;
            bestDistSq = distSq;
        }
    }

    double diff = (depth % 2 == 0) ? (query.x - node->p.x) : (query.y - node->p.y);
    KDNode* nearChild = (diff < 0) ? node->left : node->right;
    KDNode* farChild = (diff < 0) ? node->right : node->left;

    nearestNeighbor(nearChild, query, depth + 1, best, bestDistSq);

    if ((diff * diff) < bestDistSq) {
        nearestNeighbor(farChild, query, depth + 1, best, bestDistSq);
    }
}
