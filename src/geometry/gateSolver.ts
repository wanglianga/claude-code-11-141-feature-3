/**
 * 门控跨组路由。
 *
 * 组边界是“环墙”：只有四条边界边本身不可穿越，组内部空间仍可走线（否则组内节点
 * 永远不可达）。穿越一层环墙的唯一合法方式是经过作者声明的边界门 g，并沿门的法向
 * 走固定短段：内侧点 i → 门点 g → 外侧点 o（反向同理），门点处不得转向、不得贴墙横走。
 *
 * 本文件提供：
 *  - 环墙碰撞/格点占用基础；
 *  - solveGatedGridReference：门控整格参考（小图基准，状态逐格展开）；
 *  - buildGatedCompressedGraph / solveGatedOnGraph：门控压缩直角可见图（主算法）；
 *  - verifyGatedRouteLegality：不信任求解器自述的独立复核（节点闭矩形 + 组环墙 + 门资格）。
 *
 * 门选择是 Dijkstra 在全部候选门上的全局最优结果，绝不按“离端点最近”预先固定。
 */
import { Dir, DIRS, FlowPort, Pt } from '../types';
import {
  pointInAnyRect,
  ptKey,
  segmentHitsAnyRect,
  segmentHitsRect,
  stubOuterPoint,
  validatePort,
} from './grid';
import { GateGeo, WorldGroup, WorldNode, WorldPort, WorldView } from './groups';
import { GraphMove, nowMs, runStateDijkstra } from './solver';
import { RouteResult, RouteSolution, SolveWorkMetrics } from './solver-types';

export interface GatedSolveInput {
  W: number;
  H: number;
  penalty: number;
  nodes: readonly WorldNode[];
  groups: readonly WorldGroup[];
  gateGeos: readonly GateGeo[];
  source: WorldPort;
  target: WorldPort;
  /** 全部世界端口（压缩图候选线用） */
  ports: readonly WorldPort[];
}

// ---------------- 环墙几何 ----------------

function ringRight(g: WorldGroup): number {
  return g.x + g.w;
}
function ringBottom(g: WorldGroup): number {
  return g.y + g.h;
}

/** 整数格点是否落在某组环墙上（边界边格点；不含组内部） */
export function cellOnGroupRing(x: number, y: number, g: WorldGroup): boolean {
  const onVertical = (x === g.x || x === ringRight(g)) && y >= g.y && y <= ringBottom(g);
  const onHorizontal = (y === g.y || y === ringBottom(g)) && x >= g.x && x <= ringRight(g);
  return onVertical || onHorizontal;
}

export function cellOnAnyGroupRing(x: number, y: number, groups: readonly WorldGroup[]): WorldGroup | null {
  for (const g of groups) if (cellOnGroupRing(x, y, g)) return g;
  return null;
}

/** 轴对齐线段是否触碰组环墙（含边界格点；组内部线段不算） */
export function segmentHitsGroupRing(a: Pt, b: Pt, g: WorldGroup): boolean {
  const right = ringRight(g);
  const bottom = ringBottom(g);
  if (a.x === b.x) {
    const x = a.x;
    const yLo = Math.min(a.y, b.y);
    const yHi = Math.max(a.y, b.y);
    // 与左/右竖边相交
    const hitsVerticalEdge = (x === g.x || x === right) && yHi >= g.y && yLo <= bottom;
    // 与上/下横边相交：x 在组宽范围内且 y 区间包含该横边
    const hitsHorizontalEdge =
      x >= g.x &&
      x <= right &&
      ((yLo <= g.y && yHi >= g.y) || (yLo <= bottom && yHi >= bottom));
    return hitsVerticalEdge || hitsHorizontalEdge;
  }
  if (a.y === b.y) {
    const y = a.y;
    const xLo = Math.min(a.x, b.x);
    const xHi = Math.max(a.x, b.x);
    const hitsHorizontalEdge = (y === g.y || y === bottom) && xHi >= g.x && xLo <= right;
    const hitsVerticalEdge =
      y >= g.y &&
      y <= bottom &&
      ((xLo <= g.x && xHi >= g.x) || (xLo <= right && xHi >= right));
    return hitsHorizontalEdge || hitsVerticalEdge;
  }
  throw new Error('segmentHitsGroupRing 仅支持轴对齐线段');
}

export function segmentHitsAnyGroupRing(a: Pt, b: Pt, groups: readonly WorldGroup[]): WorldGroup | null {
  for (const g of groups) if (segmentHitsGroupRing(a, b, g)) return g;
  return null;
}

/** 门点集合（世界坐标 key → 门几何），环墙格点占用判定时对门点放行 */
function gatePointMap(gateGeos: readonly GateGeo[]): Map<string, GateGeo> {
  const m = new Map<string, GateGeo>();
  for (const geo of gateGeos) m.set(ptKey(geo.point), geo);
  return m;
}

/**
 * 关系两端所在父链要求穿越的组集合：源祖先链与目标祖先链的对称差。
 * 其中任何组没有声明门 => 必然无解，给出可定位的阻断原因。
 */
export function requiredCrossingGroups(
  source: WorldPort,
  target: WorldPort,
  view: { nodes: readonly WorldNode[]; groups: readonly WorldGroup[] },
): WorldGroup[] {
  const byNode = new Map(view.nodes.map((n) => [n.id, n]));
  const byGroup = new Map(view.groups.map((g) => [g.id, g]));
  const chainOf = (nodeId: string): Set<string> => {
    const set = new Set<string>();
    const n = byNode.get(nodeId);
    let cur = n?.parentId ?? null;
    while (cur !== null) {
      set.add(cur);
      cur = byGroup.get(cur)?.parentId ?? null;
    }
    return set;
  };
  const cs = chainOf(source.nodeId);
  const ct = chainOf(target.nodeId);
  const diff: WorldGroup[] = [];
  for (const id of cs) if (!ct.has(id)) diff.push(byGroup.get(id)!);
  for (const id of ct) if (!cs.has(id)) diff.push(byGroup.get(id)!);
  return diff;
}

function precheckGated(input: GatedSolveInput): { ok: true; qs: Pt; qt: Pt } | { ok: false; result: RouteResult } {
  const sourceNode = input.nodes.find((n) => n.id === input.source.nodeId);
  const targetNode = input.nodes.find((n) => n.id === input.target.nodeId);
  const sv = validatePort(input.source as FlowPort, sourceNode, input.nodes, input.W, input.H);
  if (!sv.valid) return { ok: false, result: { ok: false, reason: sv.reason, metrics: emptyGatedMetrics() } };
  const tv = validatePort(input.target as FlowPort, targetNode, input.nodes, input.W, input.H);
  if (!tv.valid) return { ok: false, result: { ok: false, reason: tv.reason, metrics: emptyGatedMetrics() } };
  // 必经环墙却无门：提前给出可定位原因，而不是返回泛化无解
  const noGateGroups = requiredCrossingGroups(input.source, input.target, input).filter(
    (g) => !input.gateGeos.some((geo) => geo.gate.groupId === g.id),
  );
  if (noGateGroups.length > 0) {
    return {
      ok: false,
      result: {
        ok: false,
        reason: `组 ${noGateGroups.map((g) => `${g.id}「${g.title}」`).join('、')} 的边界没有任何声明门，关系无法穿越其环墙`,
        metrics: emptyGatedMetrics(),
      },
    };
  }
  return { ok: true, qs: sv.q, qt: tv.q };
}

function emptyGatedMetrics(): SolveWorkMetrics {
  return { algorithm: 'visibility', buildMs: 0, searchMs: 0, statesExpanded: 0, relaxations: 0, pushes: 0 };
}

// ---------------- 门控整格参考 ----------------

export function solveGatedGridReference(input: GatedSolveInput): RouteResult {
  const pre = precheckGated(input);
  if (!pre.ok) return { ...pre.result, metrics: { ...pre.result.metrics, algorithm: 'grid-reference' } };
  const { qs, qt } = pre;
  const { W, H, nodes, groups, gateGeos, penalty } = input;

  const buildStart = nowMs();
  const stride = W + 1;
  const cellCount = stride * (H + 1);
  const free = new Uint8Array(cellCount);
  const gates = gatePointMap(gateGeos);
  for (let y = 0; y <= H; y++) {
    for (let x = 0; x <= W; x++) {
      if (pointInAnyRect({ x, y }, nodes)) continue; // 节点闭矩形占用
      const ring = cellOnAnyGroupRing(x, y, groups);
      if (ring && !gates.has(`${x},${y}`)) continue; // 环墙格占用，门点放行
      free[y * stride + x] = 1;
    }
  }
  const buildMs = nowMs() - buildStart;

  const startV = qs.y * stride + qs.x;
  const goalV = qt.y * stride + qt.x;
  if (!free[startV] || !free[goalV]) {
    return {
      ok: false,
      reason: '端口固定短段外端被节点或组环墙占用（端口无效）',
      metrics: { algorithm: 'grid-reference', gridCells: cellCount, buildMs, searchMs: 0, statesExpanded: 0, relaxations: 0, pushes: 0 },
    };
  }

  const neighbors = (v: number): readonly GraphMove[] => {
    const x = v % stride;
    const y = Math.floor(v / stride);
    // 门点只允许法向进出（i ↔ g ↔ o），杜绝贴墙横走与门内转向
    const gate = gates.get(`${x},${y}`);
    if (gate) {
      const out: GraphMove[] = [];
      const pushIfFree = (p: Pt, dir: Dir) => {
        if (p.x < 0 || p.x > W || p.y < 0 || p.y > H) return;
        const nv = p.y * stride + p.x;
        if (free[nv]) out.push({ u: nv, len: 1, dir });
      };
      pushIfFree(gate.inward, oppositeOf(gate.gate.edge));
      pushIfFree(gate.outward, gate.gate.edge);
      return out;
    }
    const out: GraphMove[] = [];
    const deltas: ReadonlyArray<{ dx: number; dy: number; dir: Dir }> = [
      { dx: 1, dy: 0, dir: 0 },
      { dx: 0, dy: 1, dir: 1 },
      { dx: -1, dy: 0, dir: 2 },
      { dx: 0, dy: -1, dir: 3 },
    ];
    for (const d of deltas) {
      const nx = x + d.dx;
      const ny = y + d.dy;
      if (nx < 0 || nx > W || ny < 0 || ny > H) continue;
      const nv = ny * stride + nx;
      if (!free[nv]) continue;
      // 普通格 → 门点的边同样只能沿门法向
      const ng = gates.get(`${nx},${ny}`);
      if (ng && !(nx === x + DIRS[ng.gate.edge].dx && ny === y + DIRS[ng.gate.edge].dy) &&
          !(nx === x - DIRS[ng.gate.edge].dx && ny === y - DIRS[ng.gate.edge].dy)) {
        continue;
      }
      out.push({ u: nv, len: 1, dir: d.dir });
    }
    return out;
  };

  return runStateDijkstra({
    algorithm: 'grid-reference',
    vertexCount: cellCount,
    vertexAt: (v) => ({ x: v % stride, y: Math.floor(v / stride) }),
    startV,
    startDir: input.source.dir,
    goalV,
    targetOutwardDir: input.target.dir,
    penalty,
    source: input.source as FlowPort,
    target: input.target as FlowPort,
    neighbors,
    graphInfo: { gridCells: cellCount, buildMs },
  });
}

function oppositeOf(d: Dir): Dir {
  return ((d + 2) % 4) as Dir;
}

// ---------------- 门控压缩直角可见图 ----------------

export interface GatedCompressedGraph {
  vertices: Pt[];
  index: Map<string, number>;
  adj: GraphMove[][];
  edgeCount: number;
  buildMs: number;
  key: string;
  gateVertexIds: Map<string, number>; // gateId → 门点顶点
}

export function gatedGeometryKey(view: WorldView, portOuterPoints: readonly Pt[]): string {
  const parts: string[] = [`W${view.width}`, `H${view.height}`];
  for (const n of [...view.nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    parts.push(`N${n.id}:${n.x},${n.y},${n.w},${n.h}`);
  }
  for (const g of [...view.groups].sort((a, b) => a.id.localeCompare(b.id))) {
    parts.push(`G${g.id}:${g.x},${g.y},${g.w},${g.h}`);
  }
  for (const gate of [...view.gates].sort((a, b) => a.id.localeCompare(b.id))) {
    parts.push(`T${gate.id}:${gate.groupId},${gate.edge},${gate.along}`);
  }
  for (const q of [...portOuterPoints].sort((a, b) => a.x - b.x || a.y - b.y)) {
    parts.push(`Q${q.x},${q.y}`);
  }
  return parts.join('|');
}

export function buildGatedCompressedGraph(view: WorldView, extraAnchors: readonly Pt[] = []): GatedCompressedGraph {
  const start = nowMs();
  const { width: W, height: H, nodes, groups } = view;
  const gateGeoList = [...view.gateGeos.values()];

  // 有效端口短段外端
  const portOuterPoints: Pt[] = [];
  for (const p of view.ports) {
    const owner = nodes.find((n) => n.id === p.nodeId);
    const v = validatePort(p as FlowPort, owner, nodes, W, H);
    if (v.valid) portOuterPoints.push(v.q);
  }
  const key = gatedGeometryKey(view, portOuterPoints);
  const gatePoints = gatePointMap(gateGeoList);

  const xs = new Set<number>([0, W]);
  const ys = new Set<number>([0, H]);
  for (const r of nodes) {
    xs.add(r.x); xs.add(r.x + r.w); xs.add(r.x - 1); xs.add(r.x + r.w + 1);
    ys.add(r.y); ys.add(r.y + r.h); ys.add(r.y - 1); ys.add(r.y + r.h + 1);
  }
  for (const g of groups) {
    // 环墙坐标 + 内外两侧邻线（贴墙通道格）
    xs.add(g.x); xs.add(ringRight(g)); xs.add(g.x - 1); xs.add(ringRight(g) + 1);
    ys.add(g.y); ys.add(ringBottom(g)); ys.add(g.y - 1); ys.add(ringBottom(g) + 1);
  }
  for (const geo of gateGeoList) {
    xs.add(geo.point.x); ys.add(geo.point.y);
    xs.add(geo.inward.x); ys.add(geo.inward.y);
    xs.add(geo.outward.x); ys.add(geo.outward.y);
  }
  for (const q of portOuterPoints) {
    xs.add(q.x);
    ys.add(q.y);
  }
  // 额外锚点（如折叠视图代理端点的门外侧点），保证其成为图顶点
  for (const a of extraAnchors) {
    xs.add(a.x);
    ys.add(a.y);
  }
  const xLines = [...xs].filter((x) => Number.isInteger(x) && x >= 0 && x <= W).sort((a, b) => a - b);
  const yLines = [...ys].filter((y) => Number.isInteger(y) && y >= 0 && y <= H).sort((a, b) => a - b);

  const vertices: Pt[] = [];
  const index = new Map<string, number>();
  for (const y of yLines) {
    for (const x of xLines) {
      const k = `${x},${y}`;
      if (pointInAnyRect({ x, y }, nodes)) continue;
      const ring = cellOnAnyGroupRing(x, y, groups);
      if (ring && !gatePoints.has(k)) continue; // 环墙交点剔除，门点保留为特殊顶点
      vertices.push({ x, y });
      index.set(k, vertices.length - 1);
    }
  }

  const adj: GraphMove[][] = vertices.map(() => []);
  let edgeCount = 0;
  const rows = new Map<number, number[]>();
  const cols = new Map<number, number[]>();
  vertices.forEach((p, id) => {
    const row = rows.get(p.y) ?? [];
    row.push(id);
    rows.set(p.y, row);
    const col = cols.get(p.x) ?? [];
    col.push(id);
    cols.set(p.x, col);
  });

  const blocked = (a: Pt, b: Pt): boolean =>
    !!segmentHitsAnyRect(a, b, nodes) || !!segmentHitsAnyGroupRing(a, b, groups);

  const addDirected = (a: number, b: number, dir: Dir, len: number) => {
    adj[a].push({ u: b, len, dir });
  };

  // 通用相邻顶点边：被节点闭矩形或组环墙挡住则不建（门桥接稍后单独补）
  for (const ids of rows.values()) {
    ids.sort((i, j) => vertices[i].x - vertices[j].x);
    for (let i = 0; i + 1 < ids.length; i++) {
      const a = ids[i];
      const b = ids[i + 1];
      const pa = vertices[a];
      const pb = vertices[b];
      const len = Math.abs(pb.x - pa.x);
      if (len === 0 || blocked(pa, pb)) continue;
      if (pb.x > pa.x) {
        addDirected(a, b, 0, len);
        addDirected(b, a, 2, len);
      } else {
        addDirected(a, b, 2, len);
        addDirected(b, a, 0, len);
      }
      edgeCount += 1;
    }
  }
  for (const ids of cols.values()) {
    ids.sort((i, j) => vertices[i].y - vertices[j].y);
    for (let i = 0; i + 1 < ids.length; i++) {
      const a = ids[i];
      const b = ids[i + 1];
      const pa = vertices[a];
      const pb = vertices[b];
      const len = Math.abs(pb.y - pa.y);
      if (len === 0 || blocked(pa, pb)) continue;
      if (pb.y > pa.y) {
        addDirected(a, b, 1, len);
        addDirected(b, a, 3, len);
      } else {
        addDirected(a, b, 3, len);
        addDirected(b, a, 1, len);
      }
      edgeCount += 1;
    }
  }

  // 门桥接：i ↔ g ↔ o，各自长度 1、方向为门法向；门点不产生任何其他邻接
  const gateVertexIds = new Map<string, number>();
  for (const geo of gateGeoList) {
    const gv = index.get(ptKey(geo.point));
    const iv = index.get(ptKey(geo.inward));
    const ov = index.get(ptKey(geo.outward));
    if (gv === undefined || iv === undefined || ov === undefined) continue;
    gateVertexIds.set(geo.gate.id, gv);
    adj[gv] = []; // 门点只保留桥接邻接
    const outDir = geo.gate.edge;
    const inDir = oppositeOf(outDir);
    // 内侧 → 门 → 外侧
    addDirected(iv, gv, outDir, 1);
    addDirected(gv, ov, outDir, 1);
    // 外侧 → 门 → 内侧
    addDirected(ov, gv, inDir, 1);
    addDirected(gv, iv, inDir, 1);
    edgeCount += 2;
  }

  return { vertices, index, adj, edgeCount, buildMs: nowMs() - start, key, gateVertexIds };
}

export function solveGatedOnGraph(graph: GatedCompressedGraph, input: GatedSolveInput): RouteResult {
  const pre = precheckGated(input);
  if (!pre.ok) return pre.result;
  const { qs, qt } = pre;
  const startV = graph.index.get(ptKey(qs));
  const goalV = graph.index.get(ptKey(qt));
  if (startV === undefined || goalV === undefined) {
    return {
      ok: false,
      reason: `门控压缩图缺少端口短段外端顶点 ${ptKey(qs)} / ${ptKey(qt)}`,
      metrics: {
        algorithm: 'visibility',
        graphVertices: graph.vertices.length,
        graphEdges: graph.edgeCount,
        buildMs: graph.buildMs,
        searchMs: 0,
        statesExpanded: 0,
        relaxations: 0,
        pushes: 0,
      },
    };
  }
  return runStateDijkstra({
    algorithm: 'visibility',
    vertexCount: graph.vertices.length,
    vertexAt: (v) => graph.vertices[v],
    startV,
    startDir: input.source.dir,
    goalV,
    targetOutwardDir: input.target.dir,
    penalty: input.penalty,
    source: input.source as FlowPort,
    target: input.target as FlowPort,
    neighbors: (v) => graph.adj[v],
    graphInfo: {
      graphVertices: graph.vertices.length,
      graphEdges: graph.edgeCount,
      buildMs: graph.buildMs,
    },
  });
}

/** 从求解路径中提取实际穿越的门 id 序列（门选择是路由结果，供测试/面板核对） */
export function gatesUsedByRoute(solution: RouteSolution, view: WorldView): string[] {
  const used: string[] = [];
  const byPoint = new Map<string, GateGeo>();
  for (const geo of view.gateGeos.values()) byPoint.set(ptKey(geo.point), geo);
  for (const p of solution.points) {
    const geo = byPoint.get(ptKey(p));
    if (geo) used.push(geo.gate.id);
  }
  return used;
}

// ---------------- 独立合法性复核 ----------------

export function verifyGatedRouteLegality(
  points: readonly Pt[],
  input: GatedSolveInput,
): { ok: true } | { ok: false; reason: string } {
  const { source, target, nodes, groups, gateGeos, W, H } = input;
  if (points.length < 4) return { ok: false, reason: '路径点数量不足' };
  const ps = { x: source.x, y: source.y };
  const pt = { x: target.x, y: target.y };
  const qs = stubOuterPoint(source);
  const qt = stubOuterPoint(target);
  const p0 = points[0];
  const plast = points[points.length - 1];
  if (p0.x !== ps.x || p0.y !== ps.y) return { ok: false, reason: '路径起点不是源端口' };
  if (plast.x !== pt.x || plast.y !== pt.y) return { ok: false, reason: '路径终点不是目标端口' };
  if (points[1].x !== qs.x || points[1].y !== qs.y) return { ok: false, reason: '路径第二段不是源固定短段外端' };
  if (points[points.length - 2].x !== qt.x || points[points.length - 2].y !== qt.y) {
    return { ok: false, reason: '路径倒数第二段不是目标固定短段外端' };
  }

  const gateByPoint = new Map<string, GateGeo>();
  for (const geo of gateGeos) gateByPoint.set(ptKey(geo.point), geo);
  const sourceNode = nodes.find((n) => n.id === source.nodeId);
  const targetNode = nodes.find((n) => n.id === target.nodeId);

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a.x < 0 || a.x > W || a.y < 0 || a.y > H || b.x < 0 || b.x > W || b.y < 0 || b.y > H) {
      return { ok: false, reason: `线段 ${ptKey(a)}→${ptKey(b)} 越出画布` };
    }
    if (a.x !== b.x && a.y !== b.y) return { ok: false, reason: `线段 ${ptKey(a)}→${ptKey(b)} 非轴对齐` };

    // 节点闭矩形：仅两端口短段可在各自端口点接触所属节点
    for (const r of nodes) {
      if (!segmentHitsRect(a, b, r)) continue;
      const isSourceStub = i === 0 && sourceNode && r.id === sourceNode.id;
      const isTargetStub = i === points.length - 2 && targetNode && r.id === targetNode.id;
      if (isSourceStub && a.x === ps.x && a.y === ps.y) continue;
      if (isTargetStub && b.x === pt.x && b.y === pt.y) continue;
      return { ok: false, reason: `线段 ${ptKey(a)}→${ptKey(b)} 触碰节点「${r.title || r.id}」闭矩形` };
    }

    // 组环墙：只允许在声明门点处、沿门法向直线穿过
    for (const g of groups) {
      if (!segmentHitsGroupRing(a, b, g)) continue;
      const groupGates = gateGeos.filter((geo) => geo.gate.groupId === g.id);
      const ok = groupGates.some((geo) => {
        // 线段必须经过门点，且行进方向与门法向平行
        const onLine =
          (a.x === b.x && geo.point.x === a.x && geo.point.y >= Math.min(a.y, b.y) && geo.point.y <= Math.max(a.y, b.y)) ||
          (a.y === b.y && geo.point.y === a.y && geo.point.x >= Math.min(a.x, b.x) && geo.point.x <= Math.max(a.x, b.x));
        if (!onLine) return false;
        const dir = a.x === b.x ? (b.y > a.y ? 1 : 3) : b.x > a.x ? 0 : 2;
        return dir === geo.gate.edge || dir === oppositeOf(geo.gate.edge);
      });
      if (!ok) {
        return {
          ok: false,
          reason: `线段 ${ptKey(a)}→${ptKey(b)} 在非声明门位置穿越/触碰组 ${g.id}「${g.title}」环墙`,
        };
      }
    }
  }

  // 门点处不得转向：路径中每个门点的前后段方向必须一致
  for (let i = 1; i < points.length - 1; i++) {
    const geo = gateByPoint.get(ptKey(points[i]));
    if (!geo) continue;
    const d1 = dirOf(points[i - 1], points[i]);
    const d2 = dirOf(points[i], points[i + 1]);
    if (d1 !== d2) return { ok: false, reason: `路径在门 ${geo.gate.id} 处转向（门只允许法向直穿）` };
  }  return { ok: true };
}

function dirOf(a: Pt, b: Pt): Dir {
  if (a.x === b.x) return b.y > a.y ? 1 : 3;
  return b.x > a.x ? 0 : 2;
}
