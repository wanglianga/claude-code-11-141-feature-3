/**
 * 流程图编排应用 —— 领域模型类型
 *
 * 坐标约定：整数网格，y 轴向下（与 SVG 一致）。
 * 画布为有限整数网格 [0, W] × [0, H]，所有模型坐标均为整数。
 * 节点是闭矩形 [x, x+w] × [y, y+h]，其边界同样不可被任何线段触碰。
 *
 * 组（FlowGroup）形成无环单父树：每个节点/子组只有一个直接父组（parentId=null
 * 表示直接挂在画布根下）。节点与子组的坐标一律以**父组局部整数坐标**保存，
 * 根级对象的局部坐标即世界坐标；世界矩形由 geometry/groups.ts 自根向下累加。
 */

/** 方向编号：固定次序 E(0, +x) → S(1, +y) → W(2, -x) → N(3, -y) */
export type Dir = 0 | 1 | 2 | 3;

export interface DirVec {
  dx: number;
  dy: number;
  /** 单字母标识，用于固定次序与调试 */
  name: 'E' | 'S' | 'W' | 'N';
  /** 中文方位 */
  label: string;
}

/** 声明的固定搜索/平局次序：东、南、西、北 */
export const DIRS: readonly DirVec[] = [
  { dx: 1, dy: 0, name: 'E', label: '右' },
  { dx: 0, dy: 1, name: 'S', label: '下' },
  { dx: -1, dy: 0, name: 'W', label: '左' },
  { dx: 0, dy: -1, name: 'N', label: '上' },
];

export const DIR_ORDER: readonly Dir[] = [0, 1, 2, 3];

export function dirVec(d: Dir): DirVec {
  return DIRS[d];
}

/** 反方向（路线末端沿目标端口固定短段进入时使用） */
export function oppositeDir(d: Dir): Dir {
  return ((d + 2) % 4) as Dir;
}

export interface Pt {
  x: number;
  y: number;
}

/** 闭矩形节点：包含四条边界。x/y 为**父组局部整数坐标** */
export interface FlowNode {
  id: string;
  /** 稳定编号之外的用户标题 */
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 直接父组 id；null 表示直接位于画布根下 */
  parentId: string | null;
}

/**
 * 端口：位于某节点某条边的内部整数点（不是角点），
 * dir 为声明的朝外方向；从端口先沿 dir 走一格形成固定出线短段。
 * x/y 与所属节点同一坐标系（父组局部坐标）。
 */
export interface FlowPort {
  id: string;
  nodeId: string;
  x: number;
  y: number;
  dir: Dir;
}

/** 有向关系：从 sourcePort 的固定短段出发，到 targetPort 的固定短段进入。
 *  关系永远绑定原始端口身份，折叠视图只做代理呈现，不修改/合并关系。 */
export interface FlowRelation {
  id: string;
  sourcePortId: string;
  targetPortId: string;
}

/**
 * 可嵌套矩形容器组。x/y/w/h 为**父组局部整数坐标**（根级组即世界坐标）。
 * 不变量（由 geometry/groups.ts 的 validateGroupDoc 强制）：
 * - parentId 构成无环树，父组必须存在；
 * - 每个孩子的世界闭矩形严格位于父组世界矩形内，四边各至少留 1 格边界通道；
 * - 同父兄弟矩形（节点间、组间、节点与组间）闭矩形互不相交；
 * - 组的边界是路由墙：跨组关系只能经由该组声明的边界门穿过。
 */
export interface FlowGroup {
  id: string;
  title: string;
  parentId: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 边界门：组某条边上的内部整数点，路由穿越该组边界的唯一合法位置。
 * 穿越段必须沿门的法向（edge 的朝外方向）走固定短段：内侧点 → 门点 → 外侧点。
 * along 为沿边局部坐标：E/W 边取局部 y（1..h-1），N/S 边取局部 x（1..w-1）。
 * 门的世界位置不冗余存储，由组世界矩形与 edge/along 推导，避免双源不一致。
 */
export interface BoundaryGate {
  id: string;
  groupId: string;
  edge: Dir;
  along: number;
}

/** 工程文档（IndexedDB 中持久化的唯一内容；不持久化任何求解路径） */
export interface ProjectDoc {
  name: string;
  width: number;
  height: number;
  /** 用户给定的非负整数转向罚值（每个转向附加代价） */
  turnPenalty: number;
  nodes: FlowNode[];
  ports: FlowPort[];
  relations: FlowRelation[];
  /** 组树（可为空数组；旧版文档载入时补空） */
  groups: FlowGroup[];
  /** 各组声明的边界门 */
  gates: BoundaryGate[];
  /** 当前折叠的组 id 集合；折叠只改变视图，不改变文档拓扑 */
  foldedGroups: string[];
}

export type SelectionKind = 'node' | 'port' | 'relation' | 'group';

export interface Selection {
  kind: SelectionKind;
  id: string;
}

/** 视图变换（只影响屏幕呈现，绝不进入模型坐标与最优代价） */
export interface ViewState {
  zoom: number;
  tx: number;
  ty: number;
}

export const DEFAULT_DOC: ProjectDoc = {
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
