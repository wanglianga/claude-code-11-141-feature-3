/**
 * 区域门距离表（分块路由）与整体门控求解的对照实现。
 *
 * 区域划分（组环墙把自由空间切成互不连通的区域）：
 *  - ROOT 区域：所有根级组环墙之外的画布自由空间；
 *  - 对每个组 X，INSIDE(X) 区域：X 内部、减去其直接子组环墙/内部后的自由空间。
 *
 * 终端（terminal）：
 *  - 真实端口短段外端 Q，固定进入方向 = 端口声明方向；
 *  - 门的区域侧邻格：门有内侧终端 gin（属 INSIDE 组，进入方向 = 门法向反向）
 *    与外侧终端 gout（属父区域，进入方向 = 门法向）。
 *
 * 距离表是“带入出方向”的状态表：每个表项同时保存 length、turns、cost 与单元链。
 * 只存长度会漏掉跨区弯折的转向状态，组合时必然错算 —— 因此表项显式带到达方向，
 * 门穿越边只在“到达方向与门法向共线”时放行，杜绝门点转向。
 *
 * 缓存与失效传播：每个区域的表按该区域几何 key 独立缓存；局部子组改动只会让相关
 * 区域 key 变化，其余区域表原样复用，报告如实记录每区域“重建/复用”与表大小。
 */
import { Dir, DIRS, FlowPort, Pt } from '../types';
import { pointInAnyRect, ptKey, stubOuterPoint, validatePort } from './grid';
import { WorldGroup, WorldPort, WorldView } from './groups';
import { cellOnAnyGroupRing } from './gateSolver';

export const ROOT_REGION = '__root__';

export interface RegionTerminal {
  id: string;
  kind: 'port' | 'gate-in' | 'gate-out';
  region: string;
  cell: Pt;
  /** 进入本区域开始一段区域内路径时的固定行进方向 */
  entryDir: Dir;
  /** port id 或 gate id */
  refId: string;
}

export interface TableEntry {
  length: number;
  turns: number;
  cost: number;
  /** 到达目标终端时的行进方向（与 key 中的 dir 一致，冗余便于断言） */
  arrivalDir: Dir;
  /** 区域内单元链（含源终端与目标终端单元） */
  cells: Pt[];
}

export interface RegionTable {
  region: string;
  key: string;
  terminals: string[];
  /** sourceTerminalId → targetTerminalId → 到达方向 → 表项 */
  entries: Map<string, Map<string, Map<Dir, TableEntry>>>;
  /** 方向化表项总数（接口表大小） */
  entryCount: number;
  rebuilt: boolean;
  buildMs: number;
  freeCells: number;
  statesExpanded: number;
}

export interface RegionSolveReport {
  ok: boolean;
  cost?: number;
  length?: number;
  turns?: number;
  reason?: string;
  points?: Pt[];
  gatesUsed: string[];
  regionTables: Array<{ region: string; rebuilt: boolean; terminals: number; entryCount: number; freeCells: number; statesExpanded: number }>;
  statesExpanded: number;
}

interface RegionData {
  bbox: { x0: number; y0: number; x1: number; y1: number };
  free: Set<string>;
  terminals: RegionTerminal[];
}

export interface RegionStructure {
  regions: Map<string, RegionData>;
  terminals: Map<string, RegionTerminal>;
}

function gRight(g: WorldGroup): number {
  return g.x + g.w;
}
function gBottom(g: WorldGroup): number {
  return g.y + g.h;
}

/** 单元所属区域：包含它的最内层组（严格在环墙内部），无则 ROOT */
export function regionOfCell(x: number, y: number, groups: readonly WorldGroup[]): string {
  let owner = ROOT_REGION;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const g of groups) {
    if (x > g.x && x < gRight(g) && y > g.y && y < gBottom(g)) {
      const area = g.w * g.h;
      if (area < bestArea) {
        bestArea = area;
        owner = g.id;
      }
    }
  }
  return owner;
}

export function buildRegionStructure(view: WorldView): RegionStructure {
  const { width: W, height: H, nodes, groups, gateGeos, ports } = view;
  const regions = new Map<string, RegionData>();
  const ensure = (region: string, bbox: RegionData['bbox']): RegionData => {
    let r = regions.get(region);
    if (!r) {
      r = { bbox, free: new Set(), terminals: [] };
      regions.set(region, r);
    }
    return r;
  };
  ensure(ROOT_REGION, { x0: 0, y0: 0, x1: W, y1: H });
  for (const g of groups) {
    ensure(g.id, { x0: g.x + 1, y0: g.y + 1, x1: gRight(g) - 1, y1: gBottom(g) - 1 });
  }

  for (const [id, r] of regions) {
    for (let y = r.bbox.y0; y <= r.bbox.y1; y++) {
      for (let x = r.bbox.x0; x <= r.bbox.x1; x++) {
        if (pointInAnyRect({ x, y }, nodes)) continue;
        if (cellOnAnyGroupRing(x, y, groups)) continue;
        if (regionOfCell(x, y, groups) !== id) continue;
        r.free.add(ptKey({ x, y }));
      }
    }
  }

  const terminals = new Map<string, RegionTerminal>();
  const addTerminal = (t: RegionTerminal): void => {
    regions.get(t.region)?.terminals.push(t);
    terminals.set(t.id, t);
  };

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const p of ports) {
    const owner = nodeById.get(p.nodeId);
    const v = validatePort(p as FlowPort, owner, nodes, W, H);
    if (!v.valid) continue;
    addTerminal({
      id: `port:${p.id}`,
      kind: 'port',
      region: owner?.parentId ?? ROOT_REGION,
      cell: v.q,
      entryDir: p.dir,
      refId: p.id,
    });
  }

  const groupById = new Map(groups.map((g) => [g.id, g]));
  for (const geo of [...gateGeos.values()]) {
    const g = groupById.get(geo.gate.groupId);
    if (!g) continue;
    addTerminal({
      id: `gin:${geo.gate.id}`,
      kind: 'gate-in',
      region: g.id,
      cell: geo.inward,
      entryDir: ((geo.gate.edge + 2) % 4) as Dir,
      refId: geo.gate.id,
    });
    addTerminal({
      id: `gout:${geo.gate.id}`,
      kind: 'gate-out',
      region: g.parentId ?? ROOT_REGION,
      cell: geo.outward,
      entryDir: geo.gate.edge,
      refId: geo.gate.id,
    });
  }

  return { regions, terminals };
}

/** 区域几何 key：边界框 + 自由单元全集 + 终端位置/方向。障碍移动会改变本区域 key */
function regionKey(region: string, r: RegionData, penalty: number): string {
  const free = [...r.free].sort().join(',');
  const terms = [...r.terminals]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((t) => `${t.id}@${t.cell.x},${t.cell.y}/d${t.entryDir}`)
    .join(';');
  return `${region}|P${penalty}|bbox${r.bbox.x0},${r.bbox.y0},${r.bbox.x1},${r.bbox.y1}|free{${free}}|terms{${terms}}`;
}

// ---------------- 区域内方向化 Dijkstra（单源，全方向目标） ----------------

interface StateRec {
  x: number;
  y: number;
  dir: Dir;
}
interface StateDist {
  cost: number;
  length: number;
  turns: number;
  prev: number;
}

interface RegionDijkstra {
  states: StateRec[];
  stateId: Map<string, number>;
  dist: Map<number, StateDist>;
  statesExpanded: number;
}

function dijkstraInRegion(free: Set<string>, start: Pt, startDir: Dir, penalty: number): RegionDijkstra {
  const states: StateRec[] = [];
  const stateId = new Map<string, number>();
  const idOf = (x: number, y: number, dir: Dir): number => {
    const k = `${x},${y},${dir}`;
    let id = stateId.get(k);
    if (id === undefined) {
      id = states.length;
      stateId.set(k, id);
      states.push({ x, y, dir });
    }
    return id;
  };
  const dist = new Map<number, StateDist>();
  const startId = idOf(start.x, start.y, startDir);
  dist.set(startId, { cost: 0, length: 0, turns: 0, prev: -1 });
  const heap: Array<{ id: number; d: number }> = [];
  const push = (id: number, d: number): void => {
    heap.push({ id, d });
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].d <= heap[i].d) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): { id: number; d: number } | null => {
    if (heap.length === 0) return null;
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].d < heap[m].d) m = l;
        if (r < heap.length && heap[r].d < heap[m].d) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  push(startId, 0);
  let statesExpanded = 0;
  while (heap.length > 0) {
    const cur = pop()!;
    const got = dist.get(cur.id)!;
    if (cur.d > got.cost) continue;
    statesExpanded += 1;
    const s = states[cur.id];
    for (const d of [0, 1, 2, 3] as Dir[]) {
      const v = DIRS[d];
      const nx = s.x + v.dx;
      const ny = s.y + v.dy;
      if (!free.has(ptKey({ x: nx, y: ny }))) continue;
      const nid = idOf(nx, ny, d);
      const turn = d === s.dir ? 0 : 1;
      const nd = got.cost + 1 + turn * penalty;
      const ex = dist.get(nid);
      if (ex !== undefined && ex.cost <= nd) continue;
      dist.set(nid, { cost: nd, length: got.length + 1, turns: got.turns + turn, prev: cur.id });
      push(nid, nd);
    }
  }
  return { states, stateId, dist, statesExpanded };
}

function traceCells(d: RegionDijkstra, goalId: number, start: Pt): Pt[] {
  const chain: number[] = [];
  let cur = goalId;
  let guard = 0;
  while (cur !== -1 && guard++ < 1_000_000) {
    chain.push(cur);
    const sd = d.dist.get(cur)!;
    if (sd.prev === -1) break;
    cur = sd.prev;
  }
  chain.reverse();
  const cells = chain.map((sid) => ({ x: d.states[sid].x, y: d.states[sid].y }));
  // 起点单元以源终端坐标为准（状态首项与之相同）
  if (cells.length > 0) cells[0] = { ...start };
  return cells;
}

/** 计算单个区域的完整方向化距离表（不走缓存） */
export function computeRegionTable(structure: RegionStructure, region: string, penalty: number): RegionTable {
  const r = structure.regions.get(region);
  if (!r) throw new Error(`区域 ${region} 不存在`);
  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const termSorted = [...r.terminals].sort((a, b) => a.id.localeCompare(b.id));
  const entries = new Map<string, Map<string, Map<Dir, TableEntry>>>();
  let entryCount = 0;
  let statesExpanded = 0;
  for (const src of termSorted) {
    const d = dijkstraInRegion(r.free, src.cell, src.entryDir, penalty);
    statesExpanded += d.statesExpanded;
    const row = new Map<string, Map<Dir, TableEntry>>();
    for (const dst of termSorted) {
      const perDir = new Map<Dir, TableEntry>();
      for (const dir of [0, 1, 2, 3] as Dir[]) {
        const gid = d.stateId.get(ptKey({ x: dst.cell.x, y: dst.cell.y }) + `,${dir}`);
        if (gid === undefined) continue;
        const sd = d.dist.get(gid);
        if (!sd) continue;
        perDir.set(dir, {
          length: sd.length,
          turns: sd.turns,
          cost: sd.cost,
          arrivalDir: dir,
          cells: traceCells(d, gid, src.cell),
        });
        entryCount += 1;
      }
      if (perDir.size > 0) row.set(dst.id, perDir);
    }
    entries.set(src.id, row);
  }
  return {
    region,
    key: regionKey(region, r, penalty),
    terminals: termSorted.map((t) => t.id),
    entries,
    entryCount,
    rebuilt: true,
    buildMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs,
    freeCells: r.free.size,
    statesExpanded,
  };
}

/** 按区域几何 key 缓存表；命中即复用，未命中只重建失效区域，其余不重算 */
export class RegionTableCache {
  private tables = new Map<string, RegionTable>();

  get(structure: RegionStructure, region: string, penalty: number): RegionTable {
    const r = structure.regions.get(region)!;
    const key = regionKey(region, r, penalty);
    const hit = this.tables.get(region);
    if (hit && hit.key === key) return { ...hit, rebuilt: false };
    const table = computeRegionTable(structure, region, penalty);
    this.tables.set(region, table);
    return table;
  }

  get cachedRegions(): string[] {
    return [...this.tables.keys()];
  }
}

// ---------------- 跨区组合求解 ----------------

interface AbstractState {
  terminal: string;
  arrival: Dir;
}

interface AbstractEdge {
  to: AbstractState;
  weight: number;
  length: number;
  cells: Pt[];
  gateRef?: string;
}

/**
 * 用区域门距离表组合出端到端最优路径。
 * 抽象图节点 = (终端, 到达方向)；边 = 区域内表项 + 门法向穿越（长度 2、零转向）。
 * 目标函数与整体门控 Dijkstra 完全一致：length + P × turns，另加两端固定短段长度 2。
 */
export function solveWithRegionTables(
  view: WorldView,
  sourcePort: WorldPort,
  targetPort: WorldPort,
  penalty: number,
  cache: RegionTableCache,
): RegionSolveReport {
  const structure = buildRegionStructure(view);
  const sourceTid = `port:${sourcePort.id}`;
  const targetTid = `port:${targetPort.id}`;
  const sourceTerm = structure.terminals.get(sourceTid);
  const targetTerm = structure.terminals.get(targetTid);
  if (!sourceTerm || !targetTerm) {
    return { ok: false, reason: '端口终端缺失（端口可能无效）', gatesUsed: [], regionTables: [], statesExpanded: 0 };
  }

  // 逐区域取表（命中缓存的区域不重算）
  const tables = new Map<string, RegionTable>();
  for (const region of structure.regions.keys()) {
    tables.set(region, cache.get(structure, region, penalty));
  }

  const stateKey = (t: AbstractState): string => `${t.terminal}#${t.arrival}`;
  const adj = new Map<string, AbstractEdge[]>();
  const ensureAdj = (k: string): AbstractEdge[] => {
    let arr = adj.get(k);
    if (!arr) {
      arr = [];
      adj.set(k, arr);
    }
    return arr;
  };

  // 终端转向衔接边：到达终端后若要沿该终端的固定 entryDir 开始下一段区域内路径，
  // 方向不同则计一次转向 P。该边保证跨区弯折的转向代价不被漏掉。
  for (const term of structure.terminals.values()) {
    for (const d of [0, 1, 2, 3] as Dir[]) {
      ensureAdj(stateKey({ terminal: term.id, arrival: d })).push({
        to: { terminal: term.id, arrival: term.entryDir },
        weight: d === term.entryDir ? 0 : penalty,
        length: 0,
        cells: [{ ...term.cell }],
      });
    }
  }

  // 区域内边：仅从终端的固定 entryDir 状态出发，到达各目标终端的各到达方向，
  // 权值 = 表项 cost（length + P×内部转向），表项同时携带长度与转向，非单存长度。
  for (const table of tables.values()) {
    for (const [srcId, row] of table.entries) {
      const srcTerm = structure.terminals.get(srcId)!;
      for (const [dstId, perDir] of row) {
        for (const entry of perDir.values()) {
          ensureAdj(stateKey({ terminal: srcId, arrival: srcTerm.entryDir })).push({
            to: { terminal: dstId, arrival: entry.arrivalDir },
            weight: entry.cost,
            length: entry.length,
            cells: entry.cells,
          });
        }
      }
    }
  }

  // 门穿越边：门点处不转向，但允许在门的区域侧邻格先转向再法向直穿
  // （转向在邻格发生，计入 P；穿越本身长度 2：门点 + 对侧邻格）。
  for (const geo of view.gateGeos.values()) {
    const e = geo.gate.edge;
    const opp = ((e + 2) % 4) as Dir;
    const gin = `gin:${geo.gate.id}`;
    const gout = `gout:${geo.gate.id}`;
    for (const d of [0, 1, 2, 3] as Dir[]) {
      // 内 → 外：到达内侧邻格方向 d，转向到门法向 e（若需）后直穿
      ensureAdj(stateKey({ terminal: gin, arrival: d })).push({
        to: { terminal: gout, arrival: e },
        weight: (d === e ? 0 : penalty) + 2,
        length: 2,
        cells: [geo.inward, geo.point, geo.outward],
        gateRef: geo.gate.id,
      });
      // 外 → 内
      ensureAdj(stateKey({ terminal: gout, arrival: d })).push({
        to: { terminal: gin, arrival: opp },
        weight: (d === opp ? 0 : penalty) + 2,
        length: 2,
        cells: [geo.outward, geo.point, geo.inward],
        gateRef: geo.gate.id,
      });
    }
  }

  // 抽象图 Dijkstra
  const start: AbstractState = { terminal: sourceTid, arrival: sourceTerm.entryDir };
  const dist = new Map<string, number>();
  const prev = new Map<string, { from: string; edge: AbstractEdge }>();
  const heap: Array<{ k: string; d: number }> = [];
  const pushHeap = (k: string, d: number): void => {
    heap.push({ k, d });
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].d <= heap[i].d) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const startK = stateKey(start);
  dist.set(startK, 0);
  pushHeap(startK, 0);
  while (heap.length > 0) {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].d < heap[m].d) m = l;
        if (r < heap.length && heap[r].d < heap[m].d) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    const got = dist.get(top.k);
    if (got === undefined || top.d > got) continue;
    for (const edge of adj.get(top.k) ?? []) {
      const nk = stateKey(edge.to);
      const nd = top.d + edge.weight;
      const ex = dist.get(nk);
      if (ex !== undefined && ex <= nd) continue;
      dist.set(nk, nd);
      prev.set(nk, { from: top.k, edge });
      pushHeap(nk, nd);
    }
  }

  // 目标：目标端口终端的任意到达方向，加末端短段长度 1 与末端转向罚
  const finalStubDir = ((targetPort.dir + 2) % 4) as Dir;
  let bestK: string | null = null;
  let bestTotal = Number.POSITIVE_INFINITY;
  for (const d of [0, 1, 2, 3] as Dir[]) {
    const k = stateKey({ terminal: targetTid, arrival: d });
    const v = dist.get(k);
    if (v === undefined) continue;
    const total = v + 2 + (d === finalStubDir ? 0 : penalty);
    if (total < bestTotal) {
      bestTotal = total;
      bestK = k;
    }
  }
  if (bestK === null) {
    return {
      ok: false,
      reason: '区域表组合无解：门集合不足以连通两端所在区域',
      gatesUsed: [],
      regionTables: [...tables.values()].map((t) => ({
        region: t.region,
        rebuilt: t.rebuilt,
        terminals: t.terminals.length,
        entryCount: t.entryCount,
        freeCells: t.freeCells,
        statesExpanded: t.statesExpanded,
      })),
      statesExpanded: [...tables.values()].reduce((s, t) => s + (t.rebuilt ? t.statesExpanded : 0), 0),
    };
  }

  // 回溯抽象边并拼接单元链
  const edgeChain: AbstractEdge[] = [];
  let curK: string | null = bestK;
  let guard = 0;
  while (curK && curK !== startK && guard++ < 100000) {
    const link = prev.get(curK);
    if (!link) break;
    edgeChain.push(link.edge);
    curK = link.from;
  }
  edgeChain.reverse();

  const gatesUsed: string[] = [];
  const points: Pt[] = [{ x: sourcePort.x, y: sourcePort.y }, { ...sourceTerm.cell }];
  for (const edge of edgeChain) {
    const chain = edge.cells;
    for (let i = 0; i < chain.length; i++) {
      // 邻接边共享终端单元，跳过与当前末点重复的点
      if (points.length > 0 && chain[i].x === points[points.length - 1].x && chain[i].y === points[points.length - 1].y) continue;
      points.push({ ...chain[i] });
    }
    if (edge.gateRef) gatesUsed.push(edge.gateRef);
  }
  points.push({ x: targetPort.x, y: targetPort.y });

  // 度量复核（与整体求解器同一度量函数）
  let length = 0;
  let turns = 0;
  let prevDir: Dir | null = null;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a.x === b.x && a.y === b.y) continue;
    const d: Dir = a.x === b.x ? (b.y > a.y ? 1 : 3) : b.x > a.x ? 0 : 2;
    length += Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    if (prevDir !== null && d !== prevDir) turns += 1;
    prevDir = d;
  }
  const cost = length + penalty * turns;
  if (cost !== bestTotal) {
    return { ok: false, reason: `区域表组合内部代价不一致：抽象图=${bestTotal} 度量=${cost}`, gatesUsed, regionTables: [], statesExpanded: 0 };
  }

  return {
    ok: true,
    cost,
    length,
    turns,
    points,
    gatesUsed,
    regionTables: [...tables.values()].map((t) => ({
      region: t.region,
      rebuilt: t.rebuilt,
      terminals: t.terminals.length,
      entryCount: t.entryCount,
      freeCells: t.freeCells,
      statesExpanded: t.statesExpanded,
    })),
    statesExpanded: [...tables.values()].reduce((s, t) => s + (t.rebuilt ? t.statesExpanded : 0), 0),
  };
}

/** 端口短段外端（供折叠视图等复用） */
export function outerPointOf(p: WorldPort): Pt {
  return stubOuterPoint(p);
}
