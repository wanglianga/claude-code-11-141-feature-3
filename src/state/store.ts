/**
 * 应用状态中心：工程文档、撤销/重做栈、选择、视图、路径运行时、保存状态、通知、基准结果。
 * 框架无关的纯 TS 类；React 通过 useSyncExternalStore 订阅 tick。
 *
 * 组特性的事务纪律（强制）：
 * - 任何写操作都先在深拷贝候选文档上改动，再跑 validateGroupDoc 全量不变量校验
 *   （树无环、严格包含 + 1 格通道、兄弟不相交、门资格、引用完整性）；
 * - 校验不过 => 整次拒绝，现网文档一个字段都不改，绝不把孩子裁掉或留下半旧半新状态；
 * - 校验通过 => 候选文档整体替换现网文档，压入一个撤销步。
 *
 * 历史粒度：
 * - 离散提交（增删、属性、改父、组/门/折叠操作）一次 commit = 一个撤销步；
 * - 拖动过程只做 live 候选替换（不刷历史），pointerup 时把拖动前快照压入 past；
 * - 删除节点把端口与引用关系、解散组把门与折叠标记在同一笔提交中处理，单次撤销整体恢复。
 */
import {
  BoundaryGate,
  Dir,
  FlowGroup,
  FlowNode,
  FlowPort,
  ProjectDoc,
  Selection,
  ViewState,
} from '../types';
import {
  cloneDoc,
  createSeedDoc,
  docGeometryKey,
  findFreeNodeRect,
  findPortPosition,
  IdGen,
  parseDocDetailed,
} from './docUtils';
import { RouteSolution, SolveWorkMetrics } from '../geometry/solver-types';
import { BenchmarkReport, runBenchmark } from '../geometry/benchmark';
import { idbSaveDoc, idbLoadDoc } from './persistence';
import {
  buildSvgDocument,
  downloadSvg,
  ExportBlockedError,
  safeFileName,
} from './svgExport';
import {
  DocValidationError,
  WorldView,
  worldView,
} from '../geometry/groups';
import { validateGroupDoc } from '../geometry/groups';
import { FoldedRoute } from '../geometry/foldRouting';

export interface PathRuntime {
  /** solving = 正在求解当前版本；confirmed = 有合法确认路径；blocked = 本版本无解/非法 */
  phase: 'solving' | 'confirmed' | 'blocked';
  /** 最近一次终态结果绑定的输入版本指纹 */
  settledKey: string | null;
  /** 最近请求的版本指纹 */
  currentKey: string;
  /** 已确认路径是否已落后于当前文档版本（拖动中显示旧线 + 待重算） */
  stale: boolean;
  path?: RouteSolution;
  reason?: string;
  metrics?: SolveWorkMetrics;
  /** 门控路由实际穿越的门 id 序列 */
  gatesUsed?: string[];
}

export interface FoldedRuntime {
  phase: 'solving' | 'confirmed' | 'blocked';
  settledKey: string | null;
  stale: boolean;
  route?: FoldedRoute;
  reason?: string;
}

export interface Notice {
  id: number;
  text: string;
  tone: 'info' | 'error' | 'success';
}

interface DragSession {
  kind: 'node' | 'port' | 'group';
  id: string;
  before: ProjectDoc;
  moved: boolean;
}

const HISTORY_LIMIT = 80;

export class ProjectStore {
  doc: ProjectDoc = createSeedDoc();
  revision = 0;
  /** 订阅版本号：任何状态变化 +1，React 据此重渲染 */
  tick = 0;
  selection: Selection | null = null;
  view: ViewState = { zoom: 1, tx: 24, ty: 16 };
  runtimes: Record<string, PathRuntime> = {};
  /** 折叠视图路由运行时（与全展开路由分别保存、分别绑定版本） */
  foldedRuntimes: Record<string, FoldedRuntime> = {};

  past: ProjectDoc[] = [];
  future: ProjectDoc[] = [];

  saveStatus: 'idle' | 'saving' | 'saved' | 'error' = 'idle';
  lastSavedAt: number | null = null;

  notice: Notice | null = null;
  benchmark: BenchmarkReport | null = null;
  benchRunning = false;
  loaded = false;

  dragSession: DragSession | null = null;
  cursorModel: { x: number; y: number } | null = null;
  /** 最近一次载入校验失败的定位信息 */
  loadErrors: string[] = [];

  private idGen = new IdGen(this.doc);
  private listeners = new Set<() => void>();
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeSeq = 0;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  emit(): void {
    this.tick += 1;
    for (const fn of this.listeners) fn();
  }

  /** 当前文档的世界视图（局部坐标 → 世界坐标的唯一换算入口） */
  world(): WorldView {
    return worldView(this.doc);
  }

  // ---------- 初始化 / 持久化 ----------

  async init(loadFromIDB: () => Promise<ProjectDoc | null> = idbLoadDoc): Promise<void> {
    let doc: ProjectDoc | null = null;
    try {
      const raw = await loadFromIDB();
      if (raw) {
        const outcome = parseDocDetailed(raw);
        if (outcome.ok && outcome.doc) doc = outcome.doc;
        else this.loadErrors = outcome.errors;
      }
    } catch {
      doc = null;
    }
    if (doc) {
      this.replaceDoc(doc);
    } else {
      this.replaceDoc(createSeedDoc());
      try {
        await idbSaveDoc(this.doc);
      } catch {
        this.setNotice('IndexedDB 不可用，工程仅保留在当前页面内存中', 'error');
      }
    }
    this.loaded = true;
    this.emit();
  }

  private replaceDoc(doc: ProjectDoc): void {
    this.doc = doc;
    this.idGen = new IdGen(doc);
    this.past = [];
    this.future = [];
    this.selection = null;
    this.runtimes = {};
    this.foldedRuntimes = {};
    this.dragSession = null;
    this.revision += 1;
  }

  async saveNow(): Promise<boolean> {
    this.saveStatus = 'saving';
    this.emit();
    try {
      const at = await idbSaveDoc(this.doc);
      this.lastSavedAt = at;
      this.saveStatus = 'saved';
      this.emit();
      return true;
    } catch (err) {
      this.saveStatus = 'error';
      this.setNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      return false;
    }
  }

  newDocument(): void {
    const doc: ProjectDoc = {
      name: '未命名工程',
      width: 96,
      height: 60,
      turnPenalty: 3,
      nodes: [],
      ports: [],
      relations: [],
      groups: [],
      gates: [],
      foldedGroups: [],
    };
    this.replaceDoc(doc);
    this.setNotice('已新建空白工程', 'info');
  }

  loadSeed(): void {
    this.replaceDoc(createSeedDoc());
    this.setNotice('已载入“双框三挡板”示例工程', 'success');
  }

  // ---------- 通知 ----------

  setNotice(text: string, tone: Notice['tone'] = 'info'): void {
    const id = ++this.noticeSeq;
    this.notice = { id, text, tone };
    this.emit();
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      if (this.notice?.id === id) {
        this.notice = null;
        this.emit();
      }
    }, 4200);
  }

  dismissNotice(): void {
    this.notice = null;
    this.emit();
  }

  // ---------- 历史与原子提交 ----------

  /**
   * 原子提交：在候选深拷贝上执行 mutator，全量校验通过才整体替换现网文档。
   * 返回 false 表示整次拒绝（现网文档不变）。
   */
  private tryCommit(mutator: (draft: ProjectDoc) => void, rejectPrefix: string): boolean {
    const draft = cloneDoc(this.doc);
    mutator(draft);
    const errors = validateGroupDoc(draft);
    if (errors.length > 0) {
      this.setNotice(`${rejectPrefix}，整次操作已拒绝：${errors[0].message}`, 'error');
      return false;
    }
    this.past.push(cloneDoc(this.doc));
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
    this.doc = draft;
    this.afterDocMutation();
    return true;
  }

  /** 拖动中的实时候选替换：同样先校验，非法位置直接拒绝，不写历史 */
  private tryLive(mutator: (draft: ProjectDoc) => void): boolean {
    const draft = cloneDoc(this.doc);
    mutator(draft);
    const errors = validateGroupDoc(draft);
    if (errors.length > 0) return false;
    this.doc = draft;
    this.afterDocMutation();
    return true;
  }

  private afterDocMutation(): void {
    this.revision += 1;
    this.markRuntimesOutOfDate();
    this.emit();
  }

  /** 文档版本变化后，把已有路径运行时标记为待重算并清理已删除关系的运行时 */
  private markRuntimesOutOfDate(): void {
    const key = docGeometryKey(this.doc);
    const relIds = new Set(this.doc.relations.map((r) => r.id));
    for (const id of Object.keys(this.runtimes)) {
      if (!relIds.has(id)) {
        delete this.runtimes[id];
        continue;
      }
      const rt = this.runtimes[id];
      rt.currentKey = key;
      rt.stale = rt.settledKey !== key;
    }
    for (const id of Object.keys(this.foldedRuntimes)) {
      if (!relIds.has(id)) {
        delete this.foldedRuntimes[id];
        continue;
      }
      const rt = this.foldedRuntimes[id];
      rt.stale = rt.settledKey !== this.foldKey();
    }
  }

  /** 折叠视图版本指纹 = 几何指纹 + 折叠集合 */
  foldKey(): string {
    return `${docGeometryKey(this.doc)}#fold=${[...this.doc.foldedGroups].sort().join(',')}`;
  }

  undo(): void {
    const before = this.past.pop();
    if (!before) return;
    this.future.push(cloneDoc(this.doc));
    this.doc = before;
    this.pruneSelection();
    this.afterHistoryStep();
    this.setNotice('已撤销', 'info');
  }

  redo(): void {
    const next = this.future.pop();
    if (!next) return;
    this.past.push(cloneDoc(this.doc));
    this.doc = next;
    this.pruneSelection();
    this.afterHistoryStep();
    this.setNotice('已重做', 'info');
  }

  private afterHistoryStep(): void {
    this.revision += 1;
    this.markRuntimesOutOfDate();
    this.emit();
  }

  private pruneSelection(): void {
    const sel = this.selection;
    if (!sel) return;
    const exists =
      sel.kind === 'node'
        ? this.doc.nodes.some((n) => n.id === sel.id)
        : sel.kind === 'port'
          ? this.doc.ports.some((p) => p.id === sel.id)
          : sel.kind === 'group'
            ? this.doc.groups.some((g) => g.id === sel.id)
            : this.doc.relations.some((r) => r.id === sel.id);
    if (!exists) this.selection = null;
  }

  // ---------- 选择 / 视图 ----------

  select(sel: Selection | null): void {
    this.selection = sel;
    this.emit();
  }

  setView(view: ViewState): void {
    this.view = view;
    this.emit();
  }

  setCursorModel(p: { x: number; y: number } | null): void {
    const cur = this.cursorModel;
    if (p && cur && p.x === cur.x && p.y === cur.y) return;
    this.cursorModel = p;
    this.emit();
  }

  // ---------- 节点 ----------

  addNode(): FlowNode | null {
    const w = 14;
    const h = 9;
    const pos = findFreeNodeRect(this.doc.nodes, this.doc.width, this.doc.height, w, h);
    if (!pos) {
      this.setNotice('画布中没有足够空位放置新节点（可先放大画布或移动其他框）', 'error');
      return null;
    }
    const id = this.idGen.nextNodeId();
    const node: FlowNode = {
      id,
      title: `节点 ${this.idGen.nodeNumber}`,
      x: pos.x,
      y: pos.y,
      w,
      h,
      parentId: null,
    };
    this.tryCommit((d) => {
      d.nodes.push(node);
    }, '添加节点被拒绝');
    this.selection = { kind: 'node', id };
    this.emit();
    this.setNotice(`已添加矩形节点 ${id}「${node.title}」，可在右侧改标题/尺寸或归入组`, 'success');
    return node;
  }

  /** 数值面板提交节点属性（标题/局部坐标/尺寸），一次提交一个撤销步 */
  commitNodePatch(id: string, patch: Partial<Pick<FlowNode, 'title' | 'x' | 'y' | 'w' | 'h'>>): boolean {
    const node = this.doc.nodes.find((n) => n.id === id);
    if (!node) return false;
    const next: FlowNode = { ...node, ...patch };
    next.x = Math.round(next.x);
    next.y = Math.round(next.y);
    next.w = Math.max(2, Math.round(next.w));
    next.h = Math.max(2, Math.round(next.h));
    if (typeof next.title !== 'string') next.title = node.title;
    if (!next.title.trim()) next.title = `节点 ${this.idGen.nodeNumber}`;
    const unchanged =
      next.title === node.title &&
      next.x === node.x &&
      next.y === node.y &&
      next.w === node.w &&
      next.h === node.h;
    if (unchanged) return true;

    const ok = this.tryCommit((d) => {
      const n = d.nodes.find((x) => x.id === id)!;
      const oldX = n.x;
      const oldY = n.y;
      Object.assign(n, next);
      const dx = n.x - oldX;
      const dy = n.y - oldY;
      for (const p of d.ports) {
        if (p.nodeId !== id) continue;
        p.x += dx;
        p.y += dy;
        reanchorPort(p, n);
      }
    }, `节点 ${id} 属性修改被拒绝`);
    return ok;
  }

  /** 拖动节点到世界整数坐标（自动换算父组局部坐标）；非法位置保持上一合法位置 */
  dragNodeTo(id: string, worldX: number, worldY: number): boolean {
    const node = this.doc.nodes.find((n) => n.id === id);
    if (!node) return false;
    const origin = this.parentOrigin(node.parentId);
    const lx = Math.round(worldX) - origin.x;
    const ly = Math.round(worldY) - origin.y;
    if (lx === node.x && ly === node.y) return true;
    const ok = this.tryLive((d) => {
      const n = d.nodes.find((q) => q.id === id)!;
      const dx = lx - n.x;
      const dy = ly - n.y;
      n.x = lx;
      n.y = ly;
      for (const p of d.ports) {
        if (p.nodeId === id) {
          p.x += dx;
          p.y += dy;
        }
      }
    });
    if (ok && this.dragSession?.kind === 'node' && this.dragSession.id === id) this.dragSession.moved = true;
    return ok;
  }

  /** 父组世界原点（根级为 0,0） */
  private parentOrigin(parentId: string | null): { x: number; y: number } {
    if (parentId === null) return { x: 0, y: 0 };
    const g = this.world().groups.find((q) => q.id === parentId);
    return g ? { x: g.x, y: g.y } : { x: 0, y: 0 };
  }

  // ---------- 端口 ----------

  addPort(nodeId: string, edge: 'E' | 'S' | 'W' | 'N'): FlowPort | null {
    const node = this.doc.nodes.find((n) => n.id === nodeId);
    if (!node) {
      this.setNotice('请先选中一个节点再放置端口', 'error');
      return null;
    }
    const pos = findPortPosition(node, edge, this.doc.ports);
    if (!pos) {
      this.setNotice(`节点 ${nodeId} 的${edgeName(edge)}边没有可用的内部整数点（节点尺寸过小或端口已满）`, 'error');
      return null;
    }
    const id = this.idGen.nextPortId();
    const port: FlowPort = { id, nodeId, x: pos.x, y: pos.y, dir: pos.dir as Dir };
    this.tryCommit((d) => {
      d.ports.push(port);
    }, '放置端口被拒绝');
    this.selection = { kind: 'port', id };
    this.emit();
    this.setNotice(`已在 ${nodeId} ${edgeName(edge)}边放置端口 ${id}（朝外 ${dirName(port.dir)}）`, 'success');
    return port;
  }

  beginDrag(kind: 'node' | 'port' | 'group', id: string): void {
    this.dragSession = { kind, id, before: cloneDoc(this.doc), moved: false };
  }

  /** 拖动端口：约束在声明边的内部整数点上，方向不变（局部坐标） */
  dragPortTo(id: string, worldX: number, worldY: number): boolean {
    const port = this.doc.ports.find((p) => p.id === id);
    if (!port) return false;
    const node = this.doc.nodes.find((n) => n.id === port.nodeId);
    if (!node) return false;
    const origin = this.parentOrigin(node.parentId);
    const mx = worldX - origin.x;
    const my = worldY - origin.y;
    const { x, y } = clampedPortTarget(port, node, mx, my);
    if (x === port.x && y === port.y) return true;
    if (this.doc.ports.some((q) => q.id !== id && q.x === x && q.y === y)) return false;
    const ok = this.tryLive((d) => {
      const p = d.ports.find((q) => q.id === id)!;
      p.x = x;
      p.y = y;
    });
    if (ok && this.dragSession?.kind === 'port' && this.dragSession.id === id) this.dragSession.moved = true;
    return ok;
  }

  endDrag(): void {
    const s = this.dragSession;
    this.dragSession = null;
    if (s && s.moved) {
      this.past.push(s.before);
      if (this.past.length > HISTORY_LIMIT) this.past.shift();
      this.future = [];
      this.emit();
    }
  }

  /** 面板数值编辑端口沿边位置（一次提交一个撤销步） */
  commitPortPosition(id: string, mx: number, my: number): boolean {
    const port = this.doc.ports.find((p) => p.id === id);
    if (!port) return false;
    const node = this.doc.nodes.find((n) => n.id === port.nodeId);
    if (!node) return false;
    const target = clampedPortTarget(port, node, mx, my);
    if (target.x === port.x && target.y === port.y) return true;
    if (this.doc.ports.some((q) => q.id !== id && q.x === target.x && q.y === target.y)) {
      this.setNotice('该位置已被同边另一个端口占用', 'error');
      return false;
    }
    return this.tryCommit((d) => {
      const p = d.ports.find((q) => q.id === id)!;
      p.x = target.x;
      p.y = target.y;
    }, `端口 ${id} 位置修改被拒绝`);
  }

  /** 重命名工程（失焦/回车提交，一个撤销步） */
  renameProject(name: string): void {
    const trimmed = name.trim();
    if (!trimmed || trimmed === this.doc.name) return;
    this.tryCommit((d) => {
      d.name = trimmed;
    }, '重命名被拒绝');
  }

  // ---------- 关系 ----------

  addRelation(sourcePortId: string, targetPortId: string): ProjectDoc['relations'][number] | null {
    if (sourcePortId === targetPortId) {
      this.setNotice('不能把端口连接到它自己', 'error');
      return null;
    }
    const source = this.doc.ports.find((p) => p.id === sourcePortId);
    const target = this.doc.ports.find((p) => p.id === targetPortId);
    if (!source || !target) {
      this.setNotice('连接失败：端口不存在', 'error');
      return null;
    }
    const dup = this.doc.relations.find(
      (r) => r.sourcePortId === sourcePortId && r.targetPortId === targetPortId,
    );
    if (dup) {
      this.selection = { kind: 'relation', id: dup.id };
      this.emit();
      this.setNotice(`有向关系 ${dup.id} 已存在，已在清单中选中`, 'info');
      return dup;
    }
    const id = this.idGen.nextRelationId();
    const rel = { id, sourcePortId, targetPortId };
    this.tryCommit((d) => {
      d.relations.push(rel);
    }, '建立关系被拒绝');
    this.selection = { kind: 'relation', id };
    this.emit();
    this.setNotice(`已建立有向关系 ${id}，求解器正在计算门控避让路径`, 'success');
    return rel;
  }

  /** 删除当前选择；节点/端口删除时级联清理端口与关系，全部在同一撤销步 */
  deleteSelection(): void {
    const sel = this.selection;
    if (!sel) return;
    if (sel.kind === 'group') {
      this.dissolveGroup(sel.id);
      return;
    }
    this.tryCommit((d) => {
      if (sel.kind === 'relation') {
        d.relations = d.relations.filter((r) => r.id !== sel.id);
        return;
      }
      if (sel.kind === 'port') {
        d.ports = d.ports.filter((p) => p.id !== sel.id);
        d.relations = d.relations.filter(
          (r) => r.sourcePortId !== sel.id && r.targetPortId !== sel.id,
        );
        return;
      }
      // node：删除节点 → 其全部端口 → 引用这些端口的全部关系
      const portIds = new Set(d.ports.filter((p) => p.nodeId === sel.id).map((p) => p.id));
      d.nodes = d.nodes.filter((n) => n.id !== sel.id);
      d.ports = d.ports.filter((p) => p.nodeId !== sel.id);
      d.relations = d.relations.filter(
        (r) => !portIds.has(r.sourcePortId) && !portIds.has(r.targetPortId),
      );
    }, '删除被拒绝');
    this.selection = null;
    this.emit();
    this.setNotice('已删除（关联端口与关系同笔删除，Ctrl+Z 可整体撤销）', 'info');
  }

  // ---------- 组：创建 / 改父 / 移动 / 调边界 / 解散 ----------

  /**
   * 把当前选中节点（或显式给出的节点 id 集合）包进新组：
   * 新组取这些节点世界包围盒外扩 1 格通道，建在它们共同父组下，节点改父但保世界位置。
   */
  createGroupFromSelection(extraNodeIds: string[] = []): FlowGroup | null {
    const ids = new Set(extraNodeIds);
    if (this.selection?.kind === 'node') ids.add(this.selection.id);
    if (ids.size === 0) return this.addEmptyGroup();
    return this.wrapNodesIntoGroup([...ids]);
  }

  /** 显式按 id 集合建组（Canvas 框选/测试使用） */
  wrapNodesIntoGroup(nodeIds: string[]): FlowGroup | null {
    const world = this.world();
    const targets = nodeIds
      .map((id) => world.nodes.find((n) => n.id === id))
      .filter((n): n is NonNullable<typeof n> => !!n);
    if (targets.length === 0) {
      this.setNotice('建组失败：没有选中任何节点', 'error');
      return null;
    }
    const parentIds = new Set(targets.map((n) => n.parentId));
    if (parentIds.size !== 1) {
      this.setNotice('建组失败：所选节点不属于同一个直接父组，不能包进同一个新组', 'error');
      return null;
    }
    const parentId = [...parentIds][0];
    const origin = this.parentOrigin(parentId);
    const minX = Math.min(...targets.map((n) => n.x)) - 1;
    const minY = Math.min(...targets.map((n) => n.y)) - 1;
    const maxX = Math.max(...targets.map((n) => n.x + n.w)) + 1;
    const maxY = Math.max(...targets.map((n) => n.y + n.h)) + 1;
    const gid = this.idGen.nextGroupId();
    const group: FlowGroup = {
      id: gid,
      title: `组 ${this.idGen.groupSeq}`,
      parentId,
      x: minX - origin.x,
      y: minY - origin.y,
      w: maxX - minX,
      h: maxY - minY,
    };
    const ok = this.tryCommit((d) => {
      d.groups.push(group);
      const gw = { x: group.x + origin.x, y: group.y + origin.y };
      for (const nid of nodeIds) {
        const n = d.nodes.find((q) => q.id === nid)!;
        const wn = world.nodes.find((q) => q.id === nid)!;
        // 保世界位置：世界坐标 - 新组世界原点
        n.x = wn.x - gw.x;
        n.y = wn.y - gw.y;
        n.parentId = gid;
        for (const p of d.ports) {
          if (p.nodeId !== nid) continue;
          const wp = world.ports.find((q) => q.id === p.id)!;
          p.x = wp.x - gw.x;
          p.y = wp.y - gw.y;
        }
      }
    }, '创建组被拒绝');
    if (!ok) return null;
    this.selection = { kind: 'group', id: gid };
    this.emit();
    this.setNotice(`已创建组 ${gid}，所选节点已改父到该组（世界位置保持不变）`, 'success');
    return group;
  }

  addEmptyGroup(): FlowGroup | null {
    const w = 20;
    const h = 16;
    const pos = findFreeNodeRect(this.doc.nodes, this.doc.width, this.doc.height, w, h);
    if (!pos) {
      this.setNotice('画布中没有足够空位放置新组', 'error');
      return null;
    }
    const gid = this.idGen.nextGroupId();
    const group: FlowGroup = { id: gid, title: `组 ${this.idGen.groupSeq}`, parentId: null, x: pos.x, y: pos.y, w, h };
    const ok = this.tryCommit((d) => {
      d.groups.push(group);
    }, '创建空组被拒绝');
    if (!ok) return null;
    this.selection = { kind: 'group', id: gid };
    this.emit();
    return group;
  }

  /**
   * 改父（节点或组）到 newParentId（null = 提升到画布根）。
   * 严格保持当时世界位置：换算到新父组局部坐标；不能满足包含关系则整次拒绝。
   */
  reparent(kind: 'node' | 'group', id: string, newParentId: string | null): boolean {
    if (kind === 'group') {
      const g = this.doc.groups.find((q) => q.id === id);
      if (!g) return false;
      if (g.parentId === newParentId) return true;
      if (newParentId !== null && (newParentId === id || this.isDescendantGroup(id, newParentId))) {
        this.setNotice(`改父被拒绝：不能把组 ${id} 放到它自己的后代下面（会形成循环父链）`, 'error');
        return false;
      }
      const world = this.world();
      const wg = world.groups.find((q) => q.id === id)!;
      const newOrigin = this.parentOrigin(newParentId);
      return this.tryCommit((d) => {
        const dg = d.groups.find((q) => q.id === id)!;
        dg.parentId = newParentId;
        dg.x = wg.x - newOrigin.x;
        dg.y = wg.y - newOrigin.y;
      }, `组 ${id} 改父被拒绝`);
    }
    const node = this.doc.nodes.find((n) => n.id === id);
    if (!node) return false;
    if (node.parentId === newParentId) return true;
    const world = this.world();
    const wn = world.nodes.find((q) => q.id === id)!;
    const newOrigin = this.parentOrigin(newParentId);
    const ok = this.tryCommit((d) => {
      const n = d.nodes.find((q) => q.id === id)!;
      n.parentId = newParentId;
      n.x = wn.x - newOrigin.x;
      n.y = wn.y - newOrigin.y;
      for (const p of d.ports) {
        if (p.nodeId !== id) continue;
        const wp = world.ports.find((q) => q.id === p.id)!;
        p.x = wp.x - newOrigin.x;
        p.y = wp.y - newOrigin.y;
      }
    }, `节点 ${id} 改父被拒绝`);
    if (ok) this.setNotice(`节点 ${id} 已改父到 ${newParentId ?? '画布根'}，世界位置保持不变`, 'success');
    return ok;
  }

  private isDescendantGroup(ancestorId: string, maybeDescendantId: string): boolean {
    let cur: string | null = maybeDescendantId;
    const byId = new Map(this.doc.groups.map((g) => [g.id, g]));
    while (cur !== null) {
      if (cur === ancestorId) return true;
      cur = byId.get(cur)?.parentId ?? null;
    }
    return false;
  }

  /** 整体移动组到新世界原点（子孙局部坐标不变，世界位置随组平移） */
  dragGroupTo(id: string, worldX: number, worldY: number): boolean {
    const g = this.doc.groups.find((q) => q.id === id);
    if (!g) return false;
    const origin = this.parentOrigin(g.parentId);
    const lx = Math.round(worldX) - origin.x;
    const ly = Math.round(worldY) - origin.y;
    if (lx === g.x && ly === g.y) return true;
    const ok = this.tryLive((d) => {
      const dg = d.groups.find((q) => q.id === id)!;
      dg.x = lx;
      dg.y = ly;
    });
    if (ok && this.dragSession?.kind === 'group' && this.dragSession.id === id) this.dragSession.moved = true;
    return ok;
  }

  /** 调整组边界（局部 x/y/w/h）；容不下孩子或不满足通道时整次拒绝 */
  commitGroupPatch(id: string, patch: Partial<Pick<FlowGroup, 'title' | 'x' | 'y' | 'w' | 'h'>>): boolean {
    const g = this.doc.groups.find((q) => q.id === id);
    if (!g) return false;
    const next: FlowGroup = { ...g, ...patch };
    next.x = Math.round(next.x);
    next.y = Math.round(next.y);
    next.w = Math.max(4, Math.round(next.w));
    next.h = Math.max(4, Math.round(next.h));
    if (typeof next.title !== 'string' || !next.title.trim()) next.title = g.title;
    const unchanged = ['title', 'x', 'y', 'w', 'h'].every((k) => next[k as keyof FlowGroup] === g[k as keyof FlowGroup]);
    if (unchanged) return true;
    return this.tryCommit((d) => {
      Object.assign(d.groups.find((q) => q.id === id)!, next);
    }, `组 ${id} 边界调整被拒绝（不能裁掉孩子）`);
  }

  /**
   * 解散组：直接孩子改父到本组父级（保世界位置），删除本组门与折叠标记，组本身删除。
   * 一个撤销步整体完成。
   */
  dissolveGroup(id: string): boolean {
    const g = this.doc.groups.find((q) => q.id === id);
    if (!g) return false;
    const world = this.world();
    const targetParent = g.parentId;
    const newOrigin = this.parentOrigin(targetParent);
    const ok = this.tryCommit((d) => {
      for (const n of d.nodes) {
        if (n.parentId !== id) continue;
        const wn = world.nodes.find((q) => q.id === n.id)!;
        n.parentId = targetParent;
        n.x = wn.x - newOrigin.x;
        n.y = wn.y - newOrigin.y;
        for (const p of d.ports) {
          if (p.nodeId !== n.id) continue;
          const wp = world.ports.find((q) => q.id === p.id)!;
          p.x = wp.x - newOrigin.x;
          p.y = wp.y - newOrigin.y;
        }
      }
      for (const child of d.groups) {
        if (child.parentId !== id) continue;
        const wg = world.groups.find((q) => q.id === child.id)!;
        child.parentId = targetParent;
        child.x = wg.x - newOrigin.x;
        child.y = wg.y - newOrigin.y;
      }
      d.gates = d.gates.filter((t) => t.groupId !== id);
      d.foldedGroups = d.foldedGroups.filter((f) => f !== id);
      d.groups = d.groups.filter((q) => q.id !== id);
    }, `解散组 ${id} 被拒绝`);
    if (ok) {
      this.selection = null;
      this.emit();
      this.setNotice(`组 ${id} 已解散，孩子保留并改父到 ${targetParent ?? '画布根'}（同笔可撤销）`, 'info');
    }
    return ok;
  }

  // ---------- 边界门 ----------

  /** 在组指定边中点附近找一个未占用的内部整数点加门 */
  addGate(groupId: string, edge: Dir): BoundaryGate | null {
    const g = this.doc.groups.find((q) => q.id === groupId);
    if (!g) {
      this.setNotice('请先选中一个组再添加边界门', 'error');
      return null;
    }
    const maxAlong = (edge === 0 || edge === 2 ? g.h : g.w) - 1;
    const occupied = new Set(
      this.doc.gates.filter((t) => t.groupId === groupId && t.edge === edge).map((t) => t.along),
    );
    const mid = Math.round((1 + maxAlong) / 2);
    let along = -1;
    for (let delta = 0; delta <= maxAlong; delta++) {
      const c1 = mid + delta;
      const c2 = mid - delta;
      if (c1 <= maxAlong && c1 >= 1 && !occupied.has(c1)) {
        along = c1;
        break;
      }
      if (c2 <= maxAlong && c2 >= 1 && !occupied.has(c2)) {
        along = c2;
        break;
      }
    }
    if (along < 0) {
      this.setNotice(`组 ${groupId} 该边的内部整数点已全部被门占满`, 'error');
      return null;
    }
    const id = this.idGen.nextGateId();
    const gate: BoundaryGate = { id, groupId, edge, along };
    const ok = this.tryCommit((d) => {
      d.gates.push(gate);
    }, '添加边界门被拒绝');
    if (!ok) return null;
    this.setNotice(`已在组 ${groupId} 添加边界门 ${id}（边 ${dirName(edge)}，along=${along}）`, 'success');
    return gate;
  }

  /** 删门：引用该门的跨组关系随后会被求解器判定阻断（不产生穿墙路径），版本守卫保证整体切换 */
  deleteGate(gateId: string): boolean {
    const gate = this.doc.gates.find((t) => t.id === gateId);
    if (!gate) return false;
    const ok = this.tryCommit((d) => {
      d.gates = d.gates.filter((t) => t.id !== gateId);
    }, `删除门 ${gateId} 被拒绝`);
    if (ok) this.setNotice(`门 ${gateId} 已删除；穿越组 ${gate.groupId} 的关系将重新求解，无备用门时阻断`, 'info');
    return ok;
  }

  /** 门沿边位置编辑 */
  commitGateAlong(gateId: string, along: number): boolean {
    const gate = this.doc.gates.find((t) => t.id === gateId);
    if (!gate) return false;
    const g = this.doc.groups.find((q) => q.id === gate.groupId)!;
    const maxAlong = (gate.edge === 0 || gate.edge === 2 ? g.h : g.w) - 1;
    const v = Math.round(along);
    if (v < 1 || v > maxAlong) {
      this.setNotice(`门沿边坐标须在 1..${maxAlong} 之间`, 'error');
      return false;
    }
    if (v === gate.along) return true;
    return this.tryCommit((d) => {
      d.gates.find((t) => t.id === gateId)!.along = v;
    }, `门 ${gateId} 位置修改被拒绝`);
  }

  // ---------- 折叠 / 展开 ----------

  toggleFold(groupId: string): boolean {
    const g = this.doc.groups.find((q) => q.id === groupId);
    if (!g) return false;
    const willFold = !this.doc.foldedGroups.includes(groupId);
    const ok = this.tryCommit((d) => {
      d.foldedGroups = d.foldedGroups.filter((f) => f !== groupId);
      if (willFold) d.foldedGroups.push(groupId);
    }, '折叠/展开被拒绝');
    if (ok) this.setNotice(willFold ? `组 ${groupId} 已折叠：隐藏内部节点，边界展示代理端点` : `组 ${groupId} 已展开：恢复原始端口身份与完整路由`, 'info');
    return ok;
  }

  // ---------- 工程参数 ----------

  setPenalty(value: number): void {
    const p = Math.max(0, Math.min(100000, Math.round(value)));
    if (p === this.doc.turnPenalty) return;
    this.tryCommit((d) => {
      d.turnPenalty = p;
    }, '罚值修改被拒绝');
  }

  setCanvasSize(W: number, H: number): boolean {
    const w = Math.round(W);
    const h = Math.round(H);
    if (w < 20 || w > 4000 || h < 20 || h > 4000) {
      this.setNotice('画布尺寸需在 20–4000 的整数范围内', 'error');
      return false;
    }
    if (w === this.doc.width && h === this.doc.height) return true;
    return this.tryCommit((d) => {
      d.width = w;
      d.height = h;
    }, '画布尺寸调整被拒绝（现有节点或组超出新边界）');
  }

  // ---------- 基准 / 导出 ----------

  async runBenchmarkAction(): Promise<void> {
    if (this.benchRunning) return;
    this.benchRunning = true;
    this.emit();
    await new Promise((r) => setTimeout(r, 30));
    try {
      this.benchmark = runBenchmark(this.doc.turnPenalty, true);
      this.setNotice('基准对照完成：两算法各阶段最优代价一致，详见“算法基准”面板', 'success');
    } catch (err) {
      this.setNotice(`基准运行失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      this.benchRunning = false;
      this.emit();
    }
  }

  /** 导出全展开稿：当前版本全部已确认门控路径的 SVG */
  exportSvg(): boolean {
    return this.exportSvgInternal('expanded');
  }

  /** 导出当前折叠视图稿：代理端点 + 折叠可见图重布线，仍含每条源关系身份 */
  exportSvgFolded(): boolean {
    return this.exportSvgInternal('folded');
  }

  private exportSvgInternal(mode: 'expanded' | 'folded'): boolean {
    if (mode === 'folded' && this.doc.foldedGroups.length === 0) {
      this.setNotice('当前没有折叠中的组，折叠视图稿与全展开稿相同', 'info');
    }
    const key = docGeometryKey(this.doc);
    const notReady: string[] = [];
    if (mode === 'expanded') {
      for (const rel of this.doc.relations) {
        const rt = this.runtimes[rel.id];
        if (!(rt && rt.phase === 'confirmed' && rt.path && rt.settledKey === key && !rt.stale)) notReady.push(rel.id);
      }
      if (notReady.length > 0) {
        this.setNotice(`关系 ${notReady.join('、')} 尚未取得当前版本的合法确认路径，未证实合法前不能导出 SVG`, 'error');
        return false;
      }
      try {
        const entries = this.doc.relations.map((rel) => ({ relationId: rel.id, path: this.runtimes[rel.id].path! }));
        const svg = buildSvgDocument(this.doc, entries, 'expanded');
        downloadSvg(`${safeFileName(this.doc.name)}-full.svg`, svg);
        this.setNotice(`已导出全展开 SVG（${entries.length} 条含源关系身份的门控确认路径）`, 'success');
        return true;
      } catch (err) {
        const msg = err instanceof ExportBlockedError ? err.message : err instanceof Error ? err.message : String(err);
        this.setNotice(`SVG 导出被拦截：${msg}`, 'error');
        return false;
      }
    }
    // folded
    const foldKey = this.foldKey();
    for (const rel of this.doc.relations) {
      const rt = this.foldedRuntimes[rel.id];
      if (rt && rt.phase === 'confirmed' && rt.settledKey === foldKey && !rt.stale) continue;
      notReady.push(rel.id);
    }
    if (notReady.length > 0) {
      this.setNotice(`折叠视图关系 ${notReady.join('、')} 尚未完成当前版本重布线，不能导出折叠稿`, 'error');
      return false;
    }
    try {
      const svg = buildSvgDocument(this.doc, [], 'folded', this.foldedRuntimes);
      downloadSvg(`${safeFileName(this.doc.name)}-folded.svg`, svg);
      this.setNotice('已导出折叠视图 SVG（代理端点 + 源关系身份，内部关系已隐藏）', 'success');
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setNotice(`折叠 SVG 导出被拦截：${msg}`, 'error');
      return false;
    }
  }

  /** 供 UI 查询的全展开路径状态汇总 */
  pathSummary(): { total: number; confirmed: number; stale: number; solving: number; blocked: number } {
    const s = { total: this.doc.relations.length, confirmed: 0, stale: 0, solving: 0, blocked: 0 };
    const key = docGeometryKey(this.doc);
    for (const rel of this.doc.relations) {
      const rt = this.runtimes[rel.id];
      if (!rt || rt.phase === 'solving' || rt.settledKey !== key) s.solving += 1;
      else if (rt.phase === 'blocked') s.blocked += 1;
      else if (rt.stale || rt.settledKey !== key) s.stale += 1;
      else s.confirmed += 1;
    }
    return s;
  }

  /** 折叠视图路由状态汇总（只统计折叠后仍可见的关系） */
  foldedSummary(): { total: number; confirmed: number; stale: number; solving: number; blocked: number } {
    const s = { total: 0, confirmed: 0, stale: 0, solving: 0, blocked: 0 };
    const key = this.foldKey();
    for (const rel of this.doc.relations) {
      const rt = this.foldedRuntimes[rel.id];
      if (!rt) continue; // 纯内部关系折叠后不可见，不计入
      s.total += 1;
      if (rt.phase === 'blocked') s.blocked += 1;
      else if (rt.stale || rt.settledKey !== key) s.stale += 1;
      else if (rt.phase === 'confirmed') s.confirmed += 1;
      else s.solving += 1;
    }
    return s;
  }

  /** 最近一次校验错误（UI 展示载入拒绝原因） */
  validationErrors(): DocValidationError[] {
    return validateGroupDoc(this.doc);
  }
}

function clamp(v: number, lo: number, hi: number): number {
  if (lo > hi) return lo;
  return Math.max(lo, Math.min(hi, v));
}

/** 把任意指针坐标吸附到端口声明边的内部整数点（父组局部坐标） */
function clampedPortTarget(port: FlowPort, node: FlowNode, mx: number, my: number): { x: number; y: number } {
  const rx = Math.round(mx);
  const ry = Math.round(my);
  switch (port.dir) {
    case 0: // E（右边，沿 y）
      return { x: node.x + node.w, y: clamp(ry, node.y + 1, node.y + node.h - 1) };
    case 2: // W（左边，沿 y）
      return { x: node.x, y: clamp(ry, node.y + 1, node.y + node.h - 1) };
    case 1: // S（下边，沿 x）
      return { y: node.y + node.h, x: clamp(rx, node.x + 1, node.x + node.w - 1) } as { x: number; y: number };
    case 3: // N（上边，沿 x）
      return { y: node.y, x: clamp(rx, node.x + 1, node.x + node.w - 1) } as { x: number; y: number };
    default:
      return { x: port.x, y: port.y };
  }
}

function edgeName(e: 'E' | 'S' | 'W' | 'N'): string {
  return { E: '右', S: '下', W: '左', N: '上' }[e];
}

function dirName(d: Dir): string {
  return ['右(E)', '下(S)', '左(W)', '上(N)'][d];
}

/** 节点几何（尤其尺寸）变化后，把端口重新锚定到其声明边的内部整数点 */
function reanchorPort(p: FlowPort, n: FlowNode): void {
  switch (p.dir) {
    case 0:
      p.x = n.x + n.w;
      p.y = clamp(p.y, n.y + 1, n.y + n.h - 1);
      break;
    case 1:
      p.y = n.y + n.h;
      p.x = clamp(p.x, n.x + 1, n.x + n.w - 1);
      break;
    case 2:
      p.x = n.x;
      p.y = clamp(p.y, n.y + 1, n.y + n.h - 1);
      break;
    case 3:
      p.y = n.y;
      p.x = clamp(p.x, n.x + 1, n.x + n.w - 1);
      break;
  }
}

// 供引擎在不经过 React 的情况下读取当前指纹
export { docGeometryKey };
