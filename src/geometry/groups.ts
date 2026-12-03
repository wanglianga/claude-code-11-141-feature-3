/**
 * 组树几何与不变量。
 *
 * 存储约定：节点与组的矩形坐标都是“直接父组局部整数坐标”；根级对象的局部坐标即
 * 世界坐标。世界矩形自根向下逐级累加父组原点得到，本模块是局部↔世界换算的唯一出处。
 *
 * 不变量（validateGroupDoc 全部通过才算合法文档，任何写操作在提交前都必须过闸）：
 *  1. parentId 要么为 null（根级），要么指向一个真实存在的组；父链无环；
 *  2. 节点/组坐标尺寸均为正整数，世界矩形位于画布 [0,W]×[0,H] 内；
 *  3. 每个孩子的世界闭矩形严格位于父组世界矩形内部，四边各至少留 1 格边界通道
 *     （child.right <= parent.right-1 等；边界格本身是路由墙，通道格供贴墙走线）；
 *  4. 同一直接父组下的兄弟矩形（节点与子组统一视作矩形）闭矩形互不相交；
 *     结合严格包含可推出任意两个叶节点矩形全局不相交；
 *  5. 门必须挂在真实组上，along 为该边内部整数点（E/W 边 1..h-1，N/S 边 1..w-1）；
 *  6. foldedGroups 中的 id 都真实存在。
 */
import {
  BoundaryGate,
  Dir,
  DIRS,
  FlowGroup,
  FlowNode,
  FlowPort,
  ProjectDoc,
  Pt,
} from '../types';

export interface WorldRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WorldNode extends WorldRect {
  id: string;
  title: string;
  parentId: string | null;
}

export interface WorldGroup extends WorldRect {
  id: string;
  title: string;
  parentId: string | null;
}

export interface WorldPort {
  id: string;
  nodeId: string;
  x: number;
  y: number;
  dir: Dir;
}

/** 门的世界几何：门点 g（在组边界上）+ 法向内/外相邻点 */
export interface GateGeo {
  gate: BoundaryGate;
  /** 边界上的门点 */
  point: Pt;
  /** 组内一侧相邻点 g - dir */
  inward: Pt;
  /** 组外一侧相邻点 g + dir */
  outward: Pt;
}

/** 完整世界视图：求解器/渲染/导出统一消费它，文档本身仍只存局部坐标 */
export interface WorldView {
  width: number;
  height: number;
  turnPenalty: number;
  nodes: WorldNode[];
  ports: WorldPort[];
  groups: WorldGroup[];
  gates: BoundaryGate[];
  gateGeos: Map<string, GateGeo>;
  relations: ProjectDoc['relations'];
  foldedGroups: string[];
}

function rectRight(r: WorldRect): number {
  return r.x + r.w;
}
function rectBottom(r: WorldRect): number {
  return r.y + r.h;
}

/** 计算每个组的世界原点（根级组原点即其局部坐标）。父链非法时抛错，调用方应先校验。 */
export function groupWorldRects(groups: readonly FlowGroup[]): Map<string, WorldGroup> {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const result = new Map<string, WorldGroup>();
  const resolve = (g: FlowGroup, stack: Set<string>): WorldGroup => {
    const hit = result.get(g.id);
    if (hit) return hit;
    if (stack.has(g.id)) {
      throw new Error(`组父链存在循环：${[...stack, g.id].join(' → ')}`);
    }
    stack.add(g.id);
    let ox = 0;
    let oy = 0;
    if (g.parentId !== null) {
      const parent = byId.get(g.parentId);
      if (!parent) throw new Error(`组 ${g.id} 的父组 ${g.parentId} 不存在`);
      const pw = resolve(parent, stack);
      ox = pw.x;
      oy = pw.y;
    }
    const wg: WorldGroup = {
      id: g.id,
      title: g.title,
      parentId: g.parentId,
      x: g.x + ox,
      y: g.y + oy,
      w: g.w,
      h: g.h,
    };
    stack.delete(g.id);
    result.set(g.id, wg);
    return wg;
  };
  for (const g of groups) resolve(g, new Set());
  return result;
}

/** 节点世界矩形 = 各级父组原点累加 + 节点局部矩形 */
export function nodeWorldRects(
  nodes: readonly FlowNode[],
  groupRects: Map<string, WorldGroup>,
): Map<string, WorldNode> {
  const result = new Map<string, WorldNode>();
  for (const n of nodes) {
    let ox = 0;
    let oy = 0;
    if (n.parentId !== null) {
      const pg = groupRects.get(n.parentId);
      if (!pg) throw new Error(`节点 ${n.id} 的父组 ${n.parentId} 不存在`);
      ox = pg.x;
      oy = pg.y;
    }
    result.set(n.id, {
      id: n.id,
      title: n.title,
      parentId: n.parentId,
      x: n.x + ox,
      y: n.y + oy,
      w: n.w,
      h: n.h,
    });
  }
  return result;
}

/** 端口世界坐标 = 节点世界原点 + 端口局部坐标 */
export function worldPorts(
  ports: readonly FlowPort[],
  nodes: readonly FlowNode[],
  nodeRects: Map<string, WorldNode>,
): WorldPort[] {
  const localNode = new Map(nodes.map((n) => [n.id, n]));
  const out: WorldPort[] = [];
  for (const p of ports) {
    const ln = localNode.get(p.nodeId);
    const wn = nodeRects.get(p.nodeId);
    if (!ln || !wn) {
      out.push({ ...p });
      continue;
    }
    out.push({ id: p.id, nodeId: p.nodeId, dir: p.dir, x: wn.x + (p.x - ln.x), y: wn.y + (p.y - ln.y) });
  }
  return out;
}

/** 计算门的世界几何 */
export function gateWorldGeos(gates: readonly BoundaryGate[], groupRects: Map<string, WorldGroup>): Map<string, GateGeo> {
  const out = new Map<string, GateGeo>();
  for (const gate of gates) {
    const g = groupRects.get(gate.groupId);
    if (!g) continue;
    const v = DIRS[gate.edge];
    let point: Pt;
    switch (gate.edge) {
      case 0: // E：右边
        point = { x: rectRight(g), y: g.y + gate.along };
        break;
      case 1: // S：下边
        point = { x: g.x + gate.along, y: rectBottom(g) };
        break;
      case 2: // W：左边
        point = { x: g.x, y: g.y + gate.along };
        break;
      default: // N：上边
        point = { x: g.x + gate.along, y: g.y };
        break;
    }
    out.set(gate.id, {
      gate,
      point,
      inward: { x: point.x - v.dx, y: point.y - v.dy },
      outward: { x: point.x + v.dx, y: point.y + v.dy },
    });
  }
  return out;
}

/** 文档 → 世界视图（任何几何计算的统一入口） */
export function worldView(doc: ProjectDoc): WorldView {
  const groups = groupWorldRects(doc.groups);
  const nodes = nodeWorldRects(doc.nodes, groups);
  const ports = worldPorts(doc.ports, doc.nodes, nodes);
  const gateGeos = gateWorldGeos(doc.gates, groups);
  return {
    width: doc.width,
    height: doc.height,
    turnPenalty: doc.turnPenalty,
    nodes: [...nodes.values()],
    ports,
    groups: [...groups.values()],
    gates: doc.gates,
    gateGeos,
    relations: doc.relations,
    foldedGroups: doc.foldedGroups,
  };
}

// ---------------- 树结构工具 ----------------

export function parentChain(groupId: string | null, byId: Map<string, FlowGroup>): FlowGroup[] {
  const chain: FlowGroup[] = [];
  let cur = groupId;
  const seen = new Set<string>();
  while (cur !== null) {
    if (seen.has(cur)) throw new Error(`组父链循环：${cur}`);
    seen.add(cur);
    const g = byId.get(cur);
    if (!g) throw new Error(`父组 ${cur} 不存在`);
    chain.push(g);
    cur = g.parentId;
  }
  return chain;
}

/** maybeAncestor 是否为 descendant 的祖先（含自身判定） */
export function isAncestorGroup(
  maybeAncestorId: string,
  descendantParentId: string | null,
  byId: Map<string, FlowGroup>,
): boolean {
  let cur = descendantParentId;
  while (cur !== null) {
    if (cur === maybeAncestorId) return true;
    const g = byId.get(cur);
    if (!g) return false;
    cur = g.parentId;
  }
  return false;
}

/** 节点/组从根到它的父组 id 链（近→远）；非法父链抛错 */
export function ancestorGroupIds(parentId: string | null, byId: Map<string, FlowGroup>): string[] {
  return parentChain(parentId, byId).map((g) => g.id);
}

/** 返回包含某节点的最近折叠组 id（无则 null） */
export function nearestFoldedAncestor(
  parentId: string | null,
  folded: Set<string>,
  byId: Map<string, FlowGroup>,
): string | null {
  let cur = parentId;
  while (cur !== null) {
    if (folded.has(cur)) return cur;
    const g = byId.get(cur);
    if (!g) return null;
    cur = g.parentId;
  }
  return null;
}

// ---------------- 不变量校验 ----------------

export interface DocValidationError {
  code:
    | 'cycle'
    | 'dangling-parent'
    | 'dangling-gate'
    | 'dangling-folded'
    | 'non-integer'
    | 'bad-size'
    | 'out-of-canvas'
    | 'containment'
    | 'sibling-overlap'
    | 'bad-gate-along'
    | 'dangling-port-node'
    | 'dangling-relation-port';
  message: string;
}

/**
 * 完整文档校验。返回错误列表（空数组 = 合法）。
 * 先核树/坐标/门，再核关系端口；调用方据此“定位拒绝”，不扁平化掩盖损坏。
 */
export function validateGroupDoc(doc: ProjectDoc): DocValidationError[] {
  const errors: DocValidationError[] = [];
  const groupById = new Map(doc.groups.map((g) => [g.id, g]));
  if (doc.groups.some((g, i) => doc.groups.findIndex((q) => q.id === g.id) !== i)) {
    errors.push({ code: 'dangling-parent', message: '存在重复 id 的组' });
  }

  // 1. 父链：悬空父 + 循环
  for (const g of doc.groups) {
    if (g.parentId !== null && !groupById.has(g.parentId)) {
      errors.push({ code: 'dangling-parent', message: `组 ${g.id} 的父组 ${g.parentId} 不存在（悬空父链）` });
    }
  }
  for (const g of doc.groups) {
    let cur: string | null = g.id;
    const seen = new Set<string>();
    while (cur !== null) {
      if (seen.has(cur)) {
        errors.push({ code: 'cycle', message: `检测到循环父链，环上组 id：${[...seen, cur].join(' → ')}` });
        break;
      }
      seen.add(cur);
      const node = groupById.get(cur);
      if (!node) break; // 悬空父已在上面记录
      cur = node.parentId;
    }
  }

  // 2. 整数/正尺寸/画布（先在无环前提下算世界矩形）
  let groupRects = new Map<string, WorldGroup>();
  if (!errors.some((e) => e.code === 'cycle' || e.code === 'dangling-parent')) {
    try {
      groupRects = groupWorldRects(doc.groups);
    } catch (err) {
      errors.push({ code: 'cycle', message: err instanceof Error ? err.message : String(err) });
    }
  }

  for (const g of doc.groups) {
    if (![g.x, g.y, g.w, g.h].every(Number.isInteger)) {
      errors.push({ code: 'non-integer', message: `组 ${g.id} 坐标/尺寸非整数` });
    }
    if (g.w < 4 || g.h < 4) {
      // 组至少要能容纳“1 格通道 + 最小孩子（2×2）+ 1 格通道”
      errors.push({ code: 'bad-size', message: `组 ${g.id} 尺寸过小（宽高至少 4，以容纳边界通道与孩子）` });
    }
  }
  for (const n of doc.nodes) {
    if (![n.x, n.y, n.w, n.h].every(Number.isInteger)) {
      errors.push({ code: 'non-integer', message: `节点 ${n.id} 坐标/尺寸非整数` });
    }
    if (n.w < 2 || n.h < 2) errors.push({ code: 'bad-size', message: `节点 ${n.id} 尺寸必须为不小于 2 的正整数` });
    if (n.parentId !== null && !groupById.has(n.parentId)) {
      errors.push({ code: 'dangling-parent', message: `节点 ${n.id} 的父组 ${n.parentId} 不存在（悬空父链）` });
    }
  }

  let nodeRects = new Map<string, WorldNode>();
  if (groupRects.size === doc.groups.length && !errors.some((e) => e.code === 'non-integer')) {
    try {
      nodeRects = nodeWorldRects(doc.nodes, groupRects);
    } catch (err) {
      errors.push({ code: 'dangling-parent', message: err instanceof Error ? err.message : String(err) });
    }
  }

  // 世界矩形越界
  for (const wg of groupRects.values()) {
    if (wg.x < 0 || wg.y < 0 || rectRight(wg) > doc.width || rectBottom(wg) > doc.height) {
      errors.push({
        code: 'out-of-canvas',
        message: `组 ${wg.id} 世界矩形 (${wg.x},${wg.y},${wg.w}×${wg.h}) 超出画布 ${doc.width}×${doc.height}`,
      });
    }
  }
  for (const wn of nodeRects.values()) {
    if (wn.x < 0 || wn.y < 0 || rectRight(wn) > doc.width || rectBottom(wn) > doc.height) {
      errors.push({
        code: 'out-of-canvas',
        message: `节点 ${wn.id} 世界矩形 (${wn.x},${wn.y},${wn.w}×${wn.h}) 超出画布 ${doc.width}×${doc.height}`,
      });
    }
  }

  // 3. 严格包含 + 1 格边界通道
  const strictInsideWithChannel = (child: WorldRect, parent: WorldRect): boolean =>
    child.x >= parent.x + 1 &&
    child.y >= parent.y + 1 &&
    rectRight(child) <= rectRight(parent) - 1 &&
    rectBottom(child) <= rectBottom(parent) - 1;

  for (const wg of groupRects.values()) {
    if (wg.parentId === null) continue;
    const parent = groupRects.get(wg.parentId);
    if (parent && !strictInsideWithChannel(wg, parent)) {
      errors.push({
        code: 'containment',
        message: `子组 ${wg.id} 未严格位于父组 ${wg.parentId} 内或未留 1 格边界通道（整次操作必须拒绝，不能裁掉孩子）`,
      });
    }
  }
  for (const wn of nodeRects.values()) {
    if (wn.parentId === null) continue;
    const parent = groupRects.get(wn.parentId);
    if (parent && !strictInsideWithChannel(wn, parent)) {
      errors.push({
        code: 'containment',
        message: `节点 ${wn.id} 未严格位于父组 ${wn.parentId} 内或未留 1 格边界通道`,
      });
    }
  }

  // 4. 兄弟矩形（节点 + 子组）两两不相交
  const worldRectsIntersect = (a: WorldRect, b: WorldRect): boolean =>
    a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
  const siblings = new Map<string, Array<{ id: string; rect: WorldRect; kind: 'node' | 'group' }>>();
  for (const wn of nodeRects.values()) {
    const key = wn.parentId ?? '__root__';
    const arr = siblings.get(key) ?? [];
    arr.push({ id: wn.id, rect: wn, kind: 'node' });
    siblings.set(key, arr);
  }
  for (const wg of groupRects.values()) {
    const key = wg.parentId ?? '__root__';
    const arr = siblings.get(key) ?? [];
    arr.push({ id: wg.id, rect: wg, kind: 'group' });
    siblings.set(key, arr);
  }
  for (const arr of siblings.values()) {
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        if (worldRectsIntersect(arr[i].rect, arr[j].rect)) {
          errors.push({
            code: 'sibling-overlap',
            message: `同父兄弟矩形相交：${arr[i].kind} ${arr[i].id} 与 ${arr[j].kind} ${arr[j].id}（闭矩形相触也不允许）`,
          });
        }
      }
    }
  }

  // 5. 门资格
  for (const gate of doc.gates) {
    const g = groupById.get(gate.groupId);
    if (!g) {
      errors.push({ code: 'dangling-gate', message: `门 ${gate.id} 引用的组 ${gate.groupId} 不存在（悬空门）` });
      continue;
    }
    if (!Number.isInteger(gate.along) || gate.edge < 0 || gate.edge > 3) {
      errors.push({ code: 'bad-gate-along', message: `门 ${gate.id} 的边/沿边坐标非法` });
      continue;
    }
    const maxAlong = (gate.edge === 0 || gate.edge === 2 ? g.h : g.w) - 1;
    if (gate.along < 1 || gate.along > maxAlong) {
      errors.push({
        code: 'bad-gate-along',
        message: `门 ${gate.id} 不在组 ${g.id} 该边的内部整数点上（along 须在 1..${maxAlong}）`,
      });
    }
  }
  const gateIds = new Set<string>();
  for (const gate of doc.gates) {
    if (gateIds.has(gate.id)) errors.push({ code: 'dangling-gate', message: `门 id 重复：${gate.id}` });
    gateIds.add(gate.id);
  }

  // 6. 折叠集合
  for (const fid of doc.foldedGroups) {
    if (!groupById.has(fid)) {
      errors.push({ code: 'dangling-folded', message: `折叠集合引用了不存在的组 ${fid}` });
    }
  }

  // 7. 端口/关系引用完整性（树、坐标、门之后再核）
  const nodeIds = new Set(doc.nodes.map((n) => n.id));
  const portIds = new Set<string>();
  for (const p of doc.ports) {
    if (!nodeIds.has(p.nodeId)) {
      errors.push({ code: 'dangling-port-node', message: `端口 ${p.id} 所属节点 ${p.nodeId} 不存在` });
    }
    if (portIds.has(p.id)) errors.push({ code: 'dangling-port-node', message: `端口 id 重复：${p.id}` });
    portIds.add(p.id);
  }
  for (const r of doc.relations) {
    if (!portIds.has(r.sourcePortId)) {
      errors.push({ code: 'dangling-relation-port', message: `关系 ${r.id} 的源端口 ${r.sourcePortId} 丢失` });
    }
    if (!portIds.has(r.targetPortId)) {
      errors.push({ code: 'dangling-relation-port', message: `关系 ${r.id} 的目标端口 ${r.targetPortId} 丢失` });
    }
  }

  return errors;
}

export function docIsValid(doc: ProjectDoc): boolean {
  return validateGroupDoc(doc).length === 0;
}

// ---------------- 折叠视图 ----------------

export interface FoldedView {
  /** 未被任何折叠组隐藏的节点（世界矩形） */
  visibleNodes: WorldNode[];
  hiddenNodeIds: Set<string>;
  /** 未被隐藏的组（折叠组本身仍可见，呈现为封闭容器） */
  visibleGroups: WorldGroup[];
  /** 折叠根：自身折叠且没有折叠中的祖先（其余折叠标记是冗余的） */
  foldedRootIds: string[];
  foldedSet: Set<string>;
  /** 节点 id → 隐藏它的最近折叠组 */
  nodeFoldedBy: Map<string, string>;
  /** 组 id → 隐藏它的最近折叠组（折叠组自身不在内） */
  groupFoldedBy: Map<string, string>;
}

/** 由世界视图派生折叠视图；折叠只改变可见性，不改写任何模型数据 */
export function deriveFoldedView(view: WorldView): FoldedView {
  const foldedSet = new Set(view.foldedGroups);
  const groupById = new Map(view.groups.map((g) => [g.id, g]));
  // nearestFoldedAncestor 需要局部 FlowGroup；用世界组构造等价 parent 链
  const pseudoGroups = new Map<string, FlowGroup>();
  for (const g of view.groups) {
    pseudoGroups.set(g.id, { id: g.id, title: g.title, parentId: g.parentId, x: 0, y: 0, w: g.w, h: g.h });
  }

  const foldedRootIds: string[] = [];
  for (const fid of foldedSet) {
    const g = groupById.get(fid);
    if (!g) continue;
    let ancestorFolded = false;
    let cur = g.parentId;
    while (cur !== null) {
      if (foldedSet.has(cur)) {
        ancestorFolded = true;
        break;
      }
      cur = groupById.get(cur)?.parentId ?? null;
    }
    if (!ancestorFolded) foldedRootIds.push(fid);
  }
  const nodeFoldedBy = new Map<string, string>();
  const hiddenNodeIds = new Set<string>();
  const visibleNodes: WorldNode[] = [];
  for (const n of view.nodes) {
    const folder = nearestFoldedAncestor(n.parentId, foldedSet, pseudoGroups);
    if (folder) {
      hiddenNodeIds.add(n.id);
      nodeFoldedBy.set(n.id, folder);
    } else {
      visibleNodes.push(n);
    }
  }

  const groupFoldedBy = new Map<string, string>();
  const visibleGroups: WorldGroup[] = [];
  for (const g of view.groups) {
    const folder = nearestFoldedAncestor(g.parentId, foldedSet, pseudoGroups);
    if (folder) groupFoldedBy.set(g.id, folder);
    else visibleGroups.push(g);
  }

  return { visibleNodes, hiddenNodeIds, visibleGroups, foldedRootIds, foldedSet, nodeFoldedBy, groupFoldedBy };
}

/**
 * 代理端点：折叠组边界上代表“藏在内部的真实端口”的可见接点。
 * 一条关系的每个被藏端点各产生一个代理；多条关系各自保留代理，绝不合并。
 * 门点选择在折叠视图重布线后由路由结果回填（gateId/point），
 * 路由完成前给出门列表中的稳定首位作为展示占位。
 */
export interface ProxyEndpoint {
  relationId: string;
  side: 'source' | 'target';
  /** 被代理的原始端口/节点身份（展开后原样恢复） */
  originalPortId: string;
  originalNodeId: string;
  /** 代理所在的折叠组（隐藏该端点的最近折叠组） */
  groupId: string;
  /** 展示用边界点（世界坐标）；路由确认后等于所选门点 */
  point: Pt;
  /** 路由确认后实际选用的门；未确认时为 null */
  gateId: string | null;
}

export interface FoldedRelationPlan {
  relationId: string;
  sourcePortId: string;
  targetPortId: string;
  /** 源端是否被折叠（true 时起点是代理而非真实端口） */
  sourceHidden: boolean;
  targetHidden: boolean;
  sourceProxy: ProxyEndpoint | null;
  targetProxy: ProxyEndpoint | null;
}

/** 列出折叠视图下每条“仍可见”关系的代理计划；两端都被藏（内部关系）则不返回 */
export function buildFoldedRelationPlans(
  doc: ProjectDoc,
  view: WorldView,
  folded: FoldedView,
): FoldedRelationPlan[] {
  const plans: FoldedRelationPlan[] = [];
  const portById = new Map(view.ports.map((p) => [p.id, p]));
  const localPortById = new Map(doc.ports.map((p) => [p.id, p]));
  const groupById = new Map(view.groups.map((g) => [g.id, g]));

  const proxyFor = (relationId: string, side: 'source' | 'target', portId: string): ProxyEndpoint | null => {
    const wp = portById.get(portId);
    const lp = localPortById.get(portId);
    if (!wp || !lp) return null;
    const folder = folded.nodeFoldedBy.get(wp.nodeId);
    if (!folder) return null;
    const group = groupById.get(folder);
    if (!group) return null;
    // 稳定占位：该组声明门按 (edge, along, id) 排序后的第一个；无门时退到上边中点
    const gates = view.gates
      .filter((q) => q.groupId === folder)
      .sort((a, b) => a.edge - b.edge || a.along - b.along || a.id.localeCompare(b.id));
    let point: Pt;
    let gateId: string | null = null;
    const geo0 = gates[0] ? view.gateGeos.get(gates[0].id) : undefined;
    if (geo0) {
      point = geo0.point;
      gateId = geo0.gate.id;
    } else {
      point = { x: Math.round(group.x + group.w / 2), y: group.y };
    }
    return {
      relationId,
      side,
      originalPortId: portId,
      originalNodeId: wp.nodeId,
      groupId: folder,
      point,
      gateId,
    };
  };

  for (const rel of doc.relations) {
    const sp = portById.get(rel.sourcePortId);
    const tp = portById.get(rel.targetPortId);
    if (!sp || !tp) continue;
    const sourceHidden = folded.hiddenNodeIds.has(sp.nodeId);
    const targetHidden = folded.hiddenNodeIds.has(tp.nodeId);
    if (sourceHidden && targetHidden) continue; // 纯内部关系：折叠时隐藏
    plans.push({
      relationId: rel.id,
      sourcePortId: rel.sourcePortId,
      targetPortId: rel.targetPortId,
      sourceHidden,
      targetHidden,
      sourceProxy: sourceHidden ? proxyFor(rel.id, 'source', rel.sourcePortId) : null,
      targetProxy: targetHidden ? proxyFor(rel.id, 'target', rel.targetPortId) : null,
    });
  }
  return plans;
}
