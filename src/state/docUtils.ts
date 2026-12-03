/**
 * 工程文档工具：几何指纹（求解输入版本）、稳定编号生成、示例工程、载入校验、端口落点。
 */
import { BoundaryGate, Dir, FlowGroup, FlowNode, FlowPort, ProjectDoc } from '../types';
import { SCENARIO } from '../geometry/benchmark';
import { validateGroupDoc } from '../geometry/groups';

/**
 * 求解输入版本指纹：只要影响几何/代价的内容变化（画布、罚值、节点/组树矩形、
 * 端口、关系端点、门资格、折叠集合），指纹就变化。路径结果绑定该指纹，
 * 旧版本结果不得回填到新版本。
 */
export function docGeometryKey(
  doc: Pick<
    ProjectDoc,
    'width' | 'height' | 'turnPenalty' | 'nodes' | 'ports' | 'relations' | 'groups' | 'gates' | 'foldedGroups'
  >,
): string {
  const snap = {
    W: doc.width,
    H: doc.height,
    P: doc.turnPenalty,
    n: doc.nodes.map((n) => [n.id, n.parentId, n.x, n.y, n.w, n.h]),
    g: doc.groups.map((g) => [g.id, g.parentId, g.x, g.y, g.w, g.h]),
    t: doc.gates.map((t) => [t.id, t.groupId, t.edge, t.along]),
    f: [...doc.foldedGroups].sort(),
    p: doc.ports.map((p) => [p.id, p.nodeId, p.x, p.y, p.dir]),
    r: doc.relations.map((r) => [r.id, r.sourcePortId, r.targetPortId]),
  };
  return JSON.stringify(snap);
}

/** 稳定编号生成器：编号在工程内单调递增；从已载入文档恢复序号，避免与既有 id 冲突 */
export class IdGen {
  nodeSeq = 0;
  portSeq = 0;
  relationSeq = 0;
  groupSeq = 0;
  gateSeq = 0;

  constructor(doc?: ProjectDoc | null) {
    if (doc) this.sync(doc);
  }

  sync(doc: ProjectDoc): void {
    for (const n of doc.nodes) this.nodeSeq = Math.max(this.nodeSeq, suffixNum(n.id, 'n'));
    for (const p of doc.ports) this.portSeq = Math.max(this.portSeq, suffixNum(p.id, 'p'));
    for (const r of doc.relations) this.relationSeq = Math.max(this.relationSeq, suffixNum(r.id, 'r'));
    for (const g of doc.groups) this.groupSeq = Math.max(this.groupSeq, suffixNum(g.id, 'g'));
    for (const t of doc.gates) this.gateSeq = Math.max(this.gateSeq, suffixNum(t.id, 'gate'));
  }

  nextNodeId(): string {
    return `n${++this.nodeSeq}`;
  }
  nextPortId(): string {
    return `p${++this.portSeq}`;
  }
  nextRelationId(): string {
    return `r${++this.relationSeq}`;
  }
  nextGroupId(): string {
    return `g${++this.groupSeq}`;
  }
  nextGateId(): string {
    return `gate${++this.gateSeq}`;
  }

  get nodeNumber(): number {
    return this.nodeSeq;
  }
}

function suffixNum(id: string, prefix: string): number {
  if (!id.startsWith(prefix)) return 0;
  const rest = id.slice(prefix.length);
  return /^\d+$/.test(rest) ? Number(rest) : 0;
}

/** 首次打开的示例工程：题目基准的“双框三挡板”同图（紧凑画布 + 一条有向关系） */
export function createSeedDoc(): ProjectDoc {
  const b2 = { ...SCENARIO.baffle2 };
  return {
    name: '双框三挡板示例',
    width: 88,
    height: 60,
    turnPenalty: 3,
    nodes: [
      { id: 'n1', title: '起始框 A', parentId: null, ...stripScenario(SCENARIO.boxA) },
      { id: 'n2', title: '目标框 B', parentId: null, ...stripScenario(SCENARIO.boxB) },
      { id: 'n3', title: '挡板一', parentId: null, ...stripScenario(SCENARIO.baffle1) },
      { id: 'n4', title: '挡板二（可拖）', parentId: null, ...stripScenario(b2) },
      { id: 'n5', title: '挡板三', parentId: null, ...stripScenario(SCENARIO.baffle3) },
    ],
    ports: [
      { id: 'p1', nodeId: 'n1', x: SCENARIO.portA.x, y: SCENARIO.portA.y, dir: SCENARIO.portA.dir as Dir },
      { id: 'p2', nodeId: 'n2', x: SCENARIO.portB.x, y: SCENARIO.portB.y, dir: SCENARIO.portB.dir as Dir },
    ],
    relations: [{ id: 'r1', sourcePortId: 'p1', targetPortId: 'p2' }],
    groups: [],
    gates: [],
    foldedGroups: [],
  };
}

function stripScenario(n: FlowNode): Pick<FlowNode, 'x' | 'y' | 'w' | 'h'> {
  return { x: n.x, y: n.y, w: n.w, h: n.h };
}

export type EdgeKind = 'E' | 'S' | 'W' | 'N';

export const EDGE_DIR: Record<EdgeKind, Dir> = { E: 0, S: 1, W: 2, N: 3 };

/**
 * 在节点指定边上找一个空闲的内部整数点放端口：优先中点，向两侧扩散。
 * 同一边同一位置不重复放置；边内整数点用尽则返回 null。
 */
export function findPortPosition(
  node: FlowNode,
  edge: EdgeKind,
  existing: readonly FlowPort[],
): { x: number; y: number; dir: Dir } | null {
  const occupied = new Set(
    existing.filter((p) => p.nodeId === node.id).map((p) => `${p.x},${p.y}`),
  );
  let candidates: Pt2[] = [];
  if (edge === 'E' || edge === 'W') {
    const x = edge === 'E' ? node.x + node.w : node.x;
    const lo = node.y + 1;
    const hi = node.y + node.h - 1;
    if (lo > hi) return null;
    const mid = Math.round((lo + hi) / 2);
    for (let y = mid; y >= lo; y--) candidates.push({ x, y });
    for (let y = mid + 1; y <= hi; y++) candidates.push({ x, y });
  } else {
    const y = edge === 'S' ? node.y + node.h : node.y;
    const lo = node.x + 1;
    const hi = node.x + node.w - 1;
    if (lo > hi) return null;
    const mid = Math.round((lo + hi) / 2);
    for (let x = mid; x >= lo; x--) candidates.push({ x, y });
    for (let x = mid + 1; x <= hi; x++) candidates.push({ x, y });
  }
  for (const c of candidates) {
    if (!occupied.has(`${c.x},${c.y}`)) return { x: c.x, y: c.y, dir: EDGE_DIR[edge] };
  }
  return null;
}

interface Pt2 {
  x: number;
  y: number;
}

/** 为新节点寻找一个满足画布边界与互不相交不变量的默认位置 */
export function findFreeNodeRect(
  nodes: readonly FlowNode[],
  W: number,
  H: number,
  w: number,
  h: number,
): { x: number; y: number } | null {
  const fits = (x: number, y: number) => {
    const candidate: FlowNode = { id: '__candidate__', title: '', parentId: null, x, y, w, h };
    if (x < 0 || y < 0 || x + w > W || y + h > H) return false;
    return nodes.every((n) => {
      // 闭矩形互不相交（边界相触也不允许）
      return (
        candidate.x + candidate.w < n.x ||
        n.x + n.w < candidate.x ||
        candidate.y + candidate.h < n.y ||
        n.y + n.h < candidate.y
      );
    });
  };
  // 级联优先位置
  for (let k = 0; k < 12; k++) {
    const x = 6 + k * 4;
    const y = 6 + k * 3;
    if (fits(x, y)) return { x, y };
  }
  for (let y = 0; y + h <= H; y++) {
    for (let x = 0; x + w <= W; x++) {
      if (fits(x, y)) return { x, y };
    }
  }
  return null;
}

export interface ParseOutcome {
  ok: boolean;
  doc?: ProjectDoc;
  errors: string[];
}

/**
 * 载入数据的结构校验与规整；不可信数据绝不直接进入模型。
 * 先核树、坐标与门，再核关系端口；任何失败都“定位拒绝”并返回错误清单，
 * 不通过扁平化/自动修复掩盖损坏数据。
 */
export function parseDocDetailed(raw: unknown): ParseOutcome {
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['根节点不是对象'] };
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.nodes) || !Array.isArray(r.ports) || !Array.isArray(r.relations)) {
    return { ok: false, errors: ['nodes/ports/relations 必须是数组'] };
  }
  const W = numOr(r.width, 96);
  const H = numOr(r.height, 60);
  const penalty = numOr(r.turnPenalty, 3);
  if (!Number.isInteger(W) || W < 20 || W > 4000) return { ok: false, errors: ['画布宽度非法'] };
  if (!Number.isInteger(H) || H < 20 || H > 4000) return { ok: false, errors: ['画布高度非法'] };
  if (!Number.isInteger(penalty) || penalty < 0 || penalty > 100000) return { ok: false, errors: ['转向罚值非法'] };

  const errors: string[] = [];

  const groups: FlowGroup[] = [];
  const groupIds = new Set<string>();
  for (const item of asArray(r.groups)) {
    const g = item as Record<string, unknown>;
    const x = numOr(g.x, NaN);
    const y = numOr(g.y, NaN);
    const w = numOr(g.w, NaN);
    const h = numOr(g.h, NaN);
    if (typeof g.id !== 'string' || typeof g.title !== 'string') {
      errors.push(`组 id/title 非法（${String(g.id)}）`);
      continue;
    }
    if (groupIds.has(g.id)) {
      errors.push(`组 id 重复：${g.id}`);
      continue;
    }
    if (g.parentId !== null && typeof g.parentId !== 'string') {
      errors.push(`组 ${g.id} 的 parentId 非法`);
      continue;
    }
    if (![x, y, w, h].every(Number.isInteger) || w < 4 || h < 4) {
      errors.push(`组 ${g.id} 坐标/尺寸非法（宽高至少 4）`);
      continue;
    }
    groups.push({ id: g.id, title: g.title, parentId: (g.parentId as string | null) ?? null, x, y, w, h });
    groupIds.add(g.id);
  }

  const nodes: FlowNode[] = [];
  const nodeIds = new Set<string>();
  for (const item of r.nodes as unknown[]) {
    const n = item as Record<string, unknown>;
    const x = numOr(n.x, NaN);
    const y = numOr(n.y, NaN);
    const w = numOr(n.w, NaN);
    const h = numOr(n.h, NaN);
    if (typeof n.id !== 'string' || typeof n.title !== 'string') {
      errors.push('存在 id/title 非法的节点');
      continue;
    }
    if (nodeIds.has(n.id)) {
      errors.push(`节点 id 重复：${n.id}`);
      continue;
    }
    if (n.parentId !== null && n.parentId !== undefined && typeof n.parentId !== 'string') {
      errors.push(`节点 ${n.id} 的 parentId 非法`);
      continue;
    }
    const parentId = (n.parentId as string | null | undefined) ?? null;
    if (parentId !== null && !groupIds.has(parentId)) {
      errors.push(`节点 ${n.id} 的父组 ${parentId} 不存在（悬空父链）`);
      continue;
    }
    if (![x, y, w, h].every(Number.isInteger) || w < 2 || h < 2) {
      errors.push(`节点 ${n.id} 坐标/尺寸非法`);
      continue;
    }
    if (x < 0 || y < 0 || x + w > W || y + h > H) {
      errors.push(`节点 ${n.id} 超出画布`);
      continue;
    }
    nodes.push({ id: n.id, title: n.title, parentId, x, y, w, h });
    nodeIds.add(n.id);
  }

  const ports: FlowPort[] = [];
  const portIds = new Set<string>();
  for (const item of r.ports as unknown[]) {
    const p = item as Record<string, unknown>;
    const x = numOr(p.x, NaN);
    const y = numOr(p.y, NaN);
    const dir = numOr(p.dir, NaN);
    if (typeof p.id !== 'string' || typeof p.nodeId !== 'string') {
      errors.push('存在 id/nodeId 非法的端口');
      continue;
    }
    if (portIds.has(p.id)) {
      errors.push(`端口 id 重复：${p.id}`);
      continue;
    }
    if (!nodeIds.has(p.nodeId)) {
      errors.push(`端口 ${p.id} 所属节点 ${p.nodeId} 不存在`);
      continue;
    }
    if (![x, y, dir].every(Number.isInteger) || dir < 0 || dir > 3) {
      errors.push(`端口 ${p.id} 坐标/方向非法`);
      continue;
    }
    ports.push({ id: p.id, nodeId: p.nodeId, x, y, dir: dir as Dir });
    portIds.add(p.id);
  }

  const gates: BoundaryGate[] = [];
  const gateIds = new Set<string>();
  for (const item of asArray(r.gates)) {
    const t = item as Record<string, unknown>;
    const edge = numOr(t.edge, NaN);
    const along = numOr(t.along, NaN);
    if (typeof t.id !== 'string' || typeof t.groupId !== 'string') {
      errors.push(`门 id/groupId 非法（${String(t.id)}）`);
      continue;
    }
    if (gateIds.has(t.id)) {
      errors.push(`门 id 重复：${t.id}`);
      continue;
    }
    if (!groupIds.has(t.groupId)) {
      errors.push(`门 ${t.id} 引用的组 ${t.groupId} 不存在（悬空门）`);
      continue;
    }
    if (!Number.isInteger(edge) || edge < 0 || edge > 3 || !Number.isInteger(along)) {
      errors.push(`门 ${t.id} 的 edge/along 非法`);
      continue;
    }
    gates.push({ id: t.id, groupId: t.groupId, edge: edge as Dir, along });
    gateIds.add(t.id);
  }

  const relations: ProjectDoc['relations'] = [];
  const relIds = new Set<string>();
  for (const item of r.relations as unknown[]) {
    const rel = item as Record<string, unknown>;
    if (typeof rel.id !== 'string') {
      errors.push('存在 id 非法的关系');
      continue;
    }
    if (relIds.has(rel.id)) {
      errors.push(`关系 id 重复：${rel.id}`);
      continue;
    }
    if (typeof rel.sourcePortId !== 'string' || typeof rel.targetPortId !== 'string') {
      errors.push(`关系 ${rel.id} 端点字段非法`);
      continue;
    }
    if (!portIds.has(rel.sourcePortId)) {
      errors.push(`关系 ${rel.id} 的源端口 ${rel.sourcePortId} 丢失`);
      continue;
    }
    if (!portIds.has(rel.targetPortId)) {
      errors.push(`关系 ${rel.id} 的目标端口 ${rel.targetPortId} 丢失`);
      continue;
    }
    if (rel.sourcePortId === rel.targetPortId) {
      errors.push(`关系 ${rel.id} 不能连接端口自身`);
      continue;
    }
    relations.push({ id: rel.id, sourcePortId: rel.sourcePortId, targetPortId: rel.targetPortId });
    relIds.add(rel.id);
  }

  const foldedGroups = asArray(r.foldedGroups)
    .map((v) => v)
    .filter((v): v is string => typeof v === 'string');

  const doc: ProjectDoc = {
    name: typeof r.name === 'string' && r.name.trim() ? r.name : '未命名工程',
    width: W,
    height: H,
    turnPenalty: penalty,
    nodes,
    ports,
    relations,
    groups,
    gates,
    foldedGroups,
  };

  // 结构性校验：循环父链、包含/通道、兄弟相交、门 along、折叠集合等
  const structural = validateGroupDoc(doc);
  for (const e of structural) errors.push(e.message);

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, doc, errors: [] };
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** 兼容旧调用：成功返回文档，任何损坏返回 null（错误详情用 parseDocDetailed） */
export function parseDoc(raw: unknown): ProjectDoc | null {
  const outcome = parseDocDetailed(raw);
  return outcome.ok && outcome.doc ? outcome.doc : null;
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** 深拷贝文档（历史快照使用） */
export function cloneDoc(doc: ProjectDoc): ProjectDoc {
  return structuredClone(doc);
}
