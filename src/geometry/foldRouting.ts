/**
 * 折叠视图重布线。
 *
 * 折叠只改变视图：隐藏组内节点与内部关系，折叠组在可见图中实体化为闭矩形障碍，
 * 跨边界关系的被藏端点映射为容器边界上的代理端点。代理端点不预先固定门 ——
 * 折叠组声明的每一个门都是候选起点/终点，由多源状态 Dijkstra 在可见图上全局求最优，
 * 门选择因此是路由结果；同一边界多个门都会参与比较。
 *
 * 关系身份始终保留：每条可见关系独立布线、独立记录所选门与真实端点，绝不把多条
 * 关系合并成一条；展开后恢复原始端口身份与完整门控路由。
 */
import { Dir, FlowPort, Pt } from '../types';
import { measureRoute, ptKey } from './grid';
import {
  FoldedRelationPlan,
  FoldedView,
  ProxyEndpoint,
  WorldNode,
  WorldPort,
  WorldView,
  buildFoldedRelationPlans,
  deriveFoldedView,
  worldView,
} from './groups';
import {
  GatedCompressedGraph,
  buildGatedCompressedGraph,
  verifyGatedRouteLegality,
} from './gateSolver';
import { ProjectDoc } from '../types';
import { GraphMove } from './solver';

export interface FoldedRoute {
  plan: FoldedRelationPlan;
  ok: boolean;
  reason?: string;
  points: Pt[];
  length: number;
  turns: number;
  cost: number;
  /** 实际选用的门（代理端各一个，可见端为 null） */
  sourceGateId: string | null;
  targetGateId: string | null;
  /** 代理端点最终落点（路由确认后的世界点） */
  sourceProxy: ProxyEndpoint | null;
  targetProxy: ProxyEndpoint | null;
}

/** 构造折叠后的路由世界：折叠组实体化为节点级闭矩形，隐藏组/节点全部移除 */
function makeFoldedRoutingView(view: WorldView, folded: FoldedView): WorldView {
  const foldedRects: WorldNode[] = folded.foldedRootIds.map((gid) => {
    const g = view.groups.find((q) => q.id === gid)!;
    return { id: `__fold__${gid}`, title: g.title, parentId: g.parentId, x: g.x, y: g.y, w: g.w, h: g.h };
  });
  const hiddenGroupIds = new Set(folded.groupFoldedBy.keys());
  const visibleGroups = view.groups.filter((g) => !hiddenGroupIds.has(g.id) && !folded.foldedSet.has(g.id));
  const visibleGroupIds = new Set(visibleGroups.map((g) => g.id));
  const gateGeos = new Map(
    [...view.gateGeos.values()].filter((geo) => visibleGroupIds.has(geo.gate.groupId)).map((geo) => [geo.gate.id, geo]),
  );
  const visibleNodeIds = new Set(folded.visibleNodes.map((n) => n.id));
  return {
    width: view.width,
    height: view.height,
    turnPenalty: view.turnPenalty,
    nodes: [...folded.visibleNodes, ...foldedRects],
    ports: view.ports.filter((p) => visibleNodeIds.has(p.nodeId)),
    groups: visibleGroups,
    gates: view.gates.filter((q) => visibleGroupIds.has(q.groupId)),
    gateGeos,
    relations: view.relations,
    foldedGroups: [],
  };
}

class Heap {
  private ids: number[] = [];
  private ds: number[] = [];
  push(id: number, d: number): void {
    this.ids.push(id);
    this.ds.push(d);
    let i = this.ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.ds[p] <= this.ds[i]) break;
      [this.ids[p], this.ids[i]] = [this.ids[i], this.ids[p]];
      [this.ds[p], this.ds[i]] = [this.ds[i], this.ds[p]];
      i = p;
    }
  }
  pop(): { id: number; d: number } | null {
    if (this.ids.length === 0) return null;
    const top = { id: this.ids[0], d: this.ds[0] };
    const lastId = this.ids.pop()!;
    const lastD = this.ds.pop()!;
    if (this.ids.length > 0) {
      this.ids[0] = lastId;
      this.ds[0] = lastD;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < this.ids.length && this.ds[l] < this.ds[m]) m = l;
        if (r < this.ids.length && this.ds[r] < this.ds[m]) m = r;
        if (m === i) break;
        [this.ids[m], this.ids[i]] = [this.ids[i], this.ids[m]];
        [this.ds[m], this.ds[i]] = [this.ds[i], this.ds[m]];
        i = m;
      }
    }
    return top;
  }
  get size(): number {
    return this.ids.length;
  }
}

interface ProxyCandidate {
  gateId: string;
  point: Pt;
  outward: Pt;
  edge: Dir;
}

function folderGateCandidates(view: WorldView, groupId: string): ProxyCandidate[] {
  return [...view.gateGeos.values()]
    .filter((geo) => geo.gate.groupId === groupId)
    .sort((a, b) => a.gate.edge - b.gate.edge || a.gate.along - b.gate.along || a.gate.id.localeCompare(b.gate.id))
    .map((geo) => ({ gateId: geo.gate.id, point: geo.point, outward: geo.outward, edge: geo.gate.edge }));
}

/**
 * 多源/多目标状态 Dijkstra：
 * - 源可见：单源 (Q_s, source.dir)；源被藏：以折叠组全部门的 (outward, edge) 状态为零代价多源；
 * - 目标可见：在 Q_t 四方向中取最优并计末端短段转向；
 *   目标被藏：在折叠组全部门的 (outward, opposite(edge)) 状态中取最优，加 o→g 一段与转向。
 * 门集合整体参与最优比较，不存在“先按最近固定门”的短路。
 */
function multiSourceSolve(args: {
  graph: GatedCompressedGraph;
  routingView: WorldView;
  plan: FoldedRelationPlan;
  sourcePort: WorldPort | null;
  targetPort: WorldPort | null;
  sourceCandidates: ProxyCandidate[];
  targetCandidates: ProxyCandidate[];
  penalty: number;
}): { ok: true; points: Pt[]; length: number; turns: number; cost: number; sourceGate: ProxyCandidate | null; targetGate: ProxyCandidate | null } | { ok: false; reason: string } {
  const { graph, plan, sourcePort, targetPort, sourceCandidates, targetCandidates, penalty, routingView } = args;
  const n = graph.vertices.length;
  const stateCount = n * 4;
  const dist = new Float64Array(stateCount).fill(Number.POSITIVE_INFINITY);
  const prev = new Int32Array(stateCount).fill(-1);
  const heap = new Heap();

  const sourceStarts: Array<{ v: number; dir: Dir; gate: ProxyCandidate | null }> = [];
  if (!plan.sourceHidden && sourcePort) {
    const qs = { x: sourcePort.x + dirDx(sourcePort.dir), y: sourcePort.y + dirDy(sourcePort.dir) };
    const v = graph.index.get(ptKey(qs));
    if (v === undefined) return { ok: false, reason: '折叠视图缺少源端口短段外端顶点' };
    sourceStarts.push({ v, dir: sourcePort.dir, gate: null });
  } else {
    for (const c of sourceCandidates) {
      const v = graph.index.get(ptKey(c.outward));
      if (v === undefined) continue;
      sourceStarts.push({ v, dir: c.edge, gate: c });
    }
    if (sourceStarts.length === 0) return { ok: false, reason: `折叠组 ${plan.sourceProxy?.groupId} 没有可用边界门作为代理端点` };
  }
  for (const s of sourceStarts) {
    const sid = s.v * 4 + s.dir;
    if (dist[sid] === 0) continue;
    dist[sid] = 0;
    heap.push(sid, 0);
  }

  while (heap.size > 0) {
    const entry = heap.pop()!;
    if (entry.d > dist[entry.id]) continue;
    const v = entry.id >> 2;
    const inDir = (entry.id & 3) as Dir;
    for (const mv of graph.adj[v] as GraphMove[]) {
      const w = mv.len + (mv.dir === inDir ? 0 : penalty);
      const nid = mv.u * 4 + mv.dir;
      const nd = entry.d + w;
      if (nd < dist[nid]) {
        dist[nid] = nd;
        prev[nid] = entry.id;
        heap.push(nid, nd);
      }
    }
  }

  interface Goal {
    stateId: number;
    extra: number; // 末端附加代价（短段/代理穿门 + 转向）
    gate: ProxyCandidate | null;
  }
  const goals: Goal[] = [];
  if (!plan.targetHidden && targetPort) {
    const qt = { x: targetPort.x + dirDx(targetPort.dir), y: targetPort.y + dirDy(targetPort.dir) };
    const gv = graph.index.get(ptKey(qt));
    if (gv === undefined) return { ok: false, reason: '折叠视图缺少目标端口短段外端顶点' };
    const finalStubDir = ((targetPort.dir + 2) % 4) as Dir;
    for (const d of [0, 1, 2, 3] as Dir[]) {
      goals.push({ stateId: gv * 4 + d, extra: 1 + (d === finalStubDir ? 0 : penalty), gate: null });
    }
  } else {
    for (const c of targetCandidates) {
      const ov = graph.index.get(ptKey(c.outward));
      if (ov === undefined) continue;
      const approach = ((c.edge + 2) % 4) as Dir; // outward → gate 的行进方向
      for (const d of [0, 1, 2, 3] as Dir[]) {
        goals.push({ stateId: ov * 4 + d, extra: 1 + (d === approach ? 0 : penalty), gate: c });
      }
    }
    if (goals.length === 0) return { ok: false, reason: `折叠组 ${plan.targetProxy?.groupId} 没有可用边界门作为代理端点` };
  }

  let best: Goal | null = null;
  let bestTotal = Number.POSITIVE_INFINITY;
  // 源端固定一段长度 1：可见端是 Ps→Qs，代理端是门点→外侧点；源端方向即起始状态方向，无转向
  const sourceStubLen = 1;
  for (const g of goals) {
    if (!Number.isFinite(dist[g.stateId])) continue;
    const total = dist[g.stateId] + sourceStubLen + g.extra;
    if (total < bestTotal) {
      bestTotal = total;
      best = g;
    }
  }
  if (!best) return { ok: false, reason: '折叠可见图中代理端点之间不存在合法门控路径' };

  // 回溯连接器顶点
  const chainV: number[] = [];
  let cur = best.stateId;
  let guard = 0;
  while (cur !== -1 && guard++ < stateCount + 1) {
    chainV.push(cur >> 2);
    if (prev[cur] === -1) break;
    cur = prev[cur];
  }
  chainV.reverse();
  // 找到实际命中的源门（回溯起点对应的多源项）
  const startV = chainV[0];
  const sourceGate = sourceStarts.find((s) => s.v === startV)?.gate ?? null;
  const connector = chainV.map((vid) => graph.vertices[vid]);

  // 组装可见折线
  const points: Pt[] = [];
  if (plan.sourceHidden) {
    const c = sourceGate!;
    points.push({ ...c.point }, { ...c.outward });
  } else if (sourcePort) {
    points.push({ x: sourcePort.x, y: sourcePort.y });
    points.push({ x: sourcePort.x + dirDx(sourcePort.dir), y: sourcePort.y + dirDy(sourcePort.dir) });
  }
  for (const p of connector) {
    const last = points[points.length - 1];
    if (last && last.x === p.x && last.y === p.y) continue;
    points.push({ ...p });
  }
  if (plan.targetHidden) {
    const c = best.gate!;
    const last = points[points.length - 1];
    if (!last || last.x !== c.outward.x || last.y !== c.outward.y) points.push({ ...c.outward });
    points.push({ ...c.point });
  } else if (targetPort) {
    const qt = { x: targetPort.x + dirDx(targetPort.dir), y: targetPort.y + dirDy(targetPort.dir) };
    const last = points[points.length - 1];
    if (!last || last.x !== qt.x || last.y !== qt.y) points.push({ ...qt });
    points.push({ x: targetPort.x, y: targetPort.y });
  }

  const m = measureRoute(points, penalty);
  if (m.cost !== bestTotal) {
    return { ok: false, reason: `折叠重布线内部代价不一致：搜索=${bestTotal} 度量=${m.cost}` };
  }

  // 独立复核（折叠组作为实体障碍、可见组环墙仍生效）
  const synthSource: WorldPort = plan.sourceHidden
    ? { id: `__proxy_src_${plan.relationId}`, nodeId: `__fold__${plan.sourceProxy!.groupId}`, x: sourceGate!.point.x, y: sourceGate!.point.y, dir: sourceGate!.edge }
    : sourcePort!;
  const synthTarget: WorldPort = plan.targetHidden
    ? { id: `__proxy_tgt_${plan.relationId}`, nodeId: `__fold__${plan.targetProxy!.groupId}`, x: best.gate!.point.x, y: best.gate!.point.y, dir: best.gate!.edge }
    : targetPort!;
  const check = verifyGatedRouteLegality(points, {
    W: routingView.width,
    H: routingView.height,
    penalty,
    nodes: routingView.nodes,
    groups: routingView.groups,
    gateGeos: [...routingView.gateGeos.values()],
    source: synthSource,
    target: synthTarget,
    ports: routingView.ports,
  });
  if (!check.ok) return { ok: false, reason: `折叠重布线合法性复核失败：${check.reason}` };

  return {
    ok: true,
    points,
    length: m.length,
    turns: m.turns,
    cost: m.cost,
    sourceGate,
    targetGate: best.gate,
  };
}

function dirDx(d: Dir): number {
  return [1, 0, -1, 0][d];
}
function dirDy(d: Dir): number {
  return [0, 1, 0, -1][d];
}

/** 对当前文档计算全部折叠可见关系的代理路由 */
export function planFoldedRoutes(doc: ProjectDoc): {
  view: WorldView;
  folded: FoldedView;
  routingView: WorldView;
  graph: GatedCompressedGraph;
  routes: FoldedRoute[];
} {
  const view = worldView(doc);
  const folded = deriveFoldedView(view);
  const routingView = makeFoldedRoutingView(view, folded);
  const plans = buildFoldedRelationPlans(doc, view, folded);
  // 折叠组门的外侧点是代理端点的实际接线点：必须作为锚点进入压缩图顶点集
  const foldedGroupIds = new Set(folded.foldedRootIds);
  const proxyAnchors: Pt[] = [];
  for (const geo of view.gateGeos.values()) {
    if (foldedGroupIds.has(geo.gate.groupId)) proxyAnchors.push(geo.outward);
  }
  const graph = buildGatedCompressedGraph(routingView, proxyAnchors);
  const worldPortById = new Map(view.ports.map((p) => [p.id, p]));

  const routes: FoldedRoute[] = plans.map((plan) => {
    const sourcePort = plan.sourceHidden ? null : worldPortById.get(plan.sourcePortId) ?? null;
    const targetPort = plan.targetHidden ? null : worldPortById.get(plan.targetPortId) ?? null;
    const sourceCandidates = plan.sourceProxy ? folderGateCandidates(view, plan.sourceProxy.groupId) : [];
    const targetCandidates = plan.targetProxy ? folderGateCandidates(view, plan.targetProxy.groupId) : [];
    const result = multiSourceSolve({
      graph,
      routingView,
      plan,
      sourcePort,
      targetPort,
      sourceCandidates,
      targetCandidates,
      penalty: doc.turnPenalty,
    });
    if (!result.ok) {
      return {
        plan,
        ok: false,
        reason: result.reason,
        points: [],
        length: 0,
        turns: 0,
        cost: 0,
        sourceGateId: null,
        targetGateId: null,
        sourceProxy: plan.sourceProxy,
        targetProxy: plan.targetProxy,
      };
    }
    const sourceProxy: ProxyEndpoint | null =
      plan.sourceProxy && result.sourceGate
        ? { ...plan.sourceProxy, gateId: result.sourceGate.gateId, point: { ...result.sourceGate.point } }
        : plan.sourceProxy;
    const targetProxy: ProxyEndpoint | null =
      plan.targetProxy && result.targetGate
        ? { ...plan.targetProxy, gateId: result.targetGate.gateId, point: { ...result.targetGate.point } }
        : plan.targetProxy;
    return {
      plan,
      ok: true,
      points: result.points,
      length: result.length,
      turns: result.turns,
      cost: result.cost,
      sourceGateId: result.sourceGate?.gateId ?? null,
      targetGateId: result.targetGate?.gateId ?? null,
      sourceProxy,
      targetProxy,
    };
  });
  return { view, folded, routingView, graph, routes };
}

/** 代理端点对应的稳定真实端点清单（供 UI 点选列出，不随折叠变化） */
export function proxyRealEndpoints(doc: ProjectDoc): Array<{ proxyKey: string; relationId: string; side: 'source' | 'target'; port: FlowPort; nodeTitle: string }> {
  const view = worldView(doc);
  const folded = deriveFoldedView(view);
  const plans = buildFoldedRelationPlans(doc, view, folded);
  const out: ReturnType<typeof proxyRealEndpoints> = [];
  const localPort = new Map(doc.ports.map((p) => [p.id, p]));
  const nodeTitle = new Map(doc.nodes.map((n) => [n.id, n.title]));
  for (const plan of plans) {
    for (const proxy of [plan.sourceProxy, plan.targetProxy]) {
      if (!proxy) continue;
      const port = localPort.get(proxy.originalPortId);
      if (!port) continue;
      out.push({
        proxyKey: `${plan.relationId}:${proxy.side}`,
        relationId: plan.relationId,
        side: proxy.side,
        port,
        nodeTitle: nodeTitle.get(proxy.originalNodeId) ?? proxy.originalNodeId,
      });
    }
  }
  return out;
}
