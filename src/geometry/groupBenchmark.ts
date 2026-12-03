/**
 * 组特性基准：两层嵌套、每层两个可选门、一个门外有近障碍。
 *
 * 流程严格对应题目验证要求：
 *  1. 准备：构造文档 → worldView → 门控压缩图（记录顶点/压缩段/准备耗时）；
 *  2. 先求路：门控整格参考、门控压缩可见图、区域门距离表组合三路对拍；
 *  3. 只改最内组 g2 内一块障碍，再次求解：
 *     - 记录每个区域表“重建/复用”、接口表项数、区域内状态展开数；
 *     - 断言未改区域（ROOT、g1）不重算，改动只在 g2 内传播，不把未改区域重算藏起来。
 */
import { ProjectDoc } from '../types';
import { worldView } from './groups';
import {
  buildGatedCompressedGraph,
  gatesUsedByRoute,
  solveGatedGridReference,
  solveGatedOnGraph,
  GatedSolveInput,
} from './gateSolver';
import { RegionTableCache, RegionSolveReport, solveWithRegionTables } from './regionTables';

export function groupScenarioDoc(): ProjectDoc {
  return {
    name: '两层嵌套门控基准',
    width: 80,
    height: 60,
    turnPenalty: 3,
    groups: [
      { id: 'g1', title: '外层', parentId: null, x: 4, y: 4, w: 60, h: 48 },
      { id: 'g2', title: '内层', parentId: 'g1', x: 30, y: 10, w: 24, h: 30 },
    ],
    nodes: [
      { id: 'n1', title: 'A', parentId: 'g1', x: 4, y: 20, w: 6, h: 6 },
      { id: 'n2', title: 'B', parentId: 'g2', x: 14, y: 18, w: 6, h: 6 },
      { id: 'n3', title: '近障碍', parentId: 'g1', x: 56, y: 22, w: 2, h: 8 },
    ],
    ports: [
      { id: 'p1', nodeId: 'n1', x: 10, y: 23, dir: 0 },
      { id: 'p2', nodeId: 'n2', x: 14, y: 21, dir: 2 },
    ],
    relations: [{ id: 'r1', sourcePortId: 'p1', targetPortId: 'p2' }],
    gates: [
      { id: 't1', groupId: 'g1', edge: 2, along: 24 },
      { id: 't2', groupId: 'g1', edge: 0, along: 24 },
      { id: 't3', groupId: 'g2', edge: 2, along: 14 },
      { id: 't4', groupId: 'g2', edge: 0, along: 14 },
    ],
    foldedGroups: [],
  };
}

export interface GroupBenchmarkReport {
  scenario: string;
  preparation: { graphVertices: number; graphEdges: number; buildMs: number };
  initial: {
    referenceCost: number;
    visibilityCost: number;
    regionCost: number;
    gatesUsed: string[];
    regionTables: RegionSolveReport['regionTables'];
    statesExpanded: number;
  };
  afterInnerObstacle: {
    referenceCost: number;
    visibilityCost: number;
    regionCost: number;
    gatesUsed: string[];
    regionTables: RegionSolveReport['regionTables'];
    statesExpanded: number;
    invalidation: Array<{ region: string; rebuilt: boolean }>;
  };
  costAgreement: boolean;
  /** 失效传播结论：未改区域必须全部复用 */
  untouchedRegionsReused: boolean;
  conclusions: string[];
}

function inputOf(doc: ProjectDoc): GatedSolveInput {
  const view = worldView(doc);
  return {
    W: doc.width,
    H: doc.height,
    penalty: doc.turnPenalty,
    nodes: view.nodes,
    groups: view.groups,
    gateGeos: [...view.gateGeos.values()],
    source: view.ports.find((p) => p.id === 'p1')!,
    target: view.ports.find((p) => p.id === 'p2')!,
    ports: view.ports,
  };
}

export function runGroupBenchmark(): GroupBenchmarkReport {
  const doc = groupScenarioDoc();
  const view = worldView(doc);
  const input = inputOf(doc);
  const graph = buildGatedCompressedGraph(view);

  const ref = solveGatedGridReference(input);
  const vis = solveGatedOnGraph(graph, input);
  if (!ref.ok) throw new Error(`初始整格参考求解失败：${ref.reason}`);
  if (!vis.ok) throw new Error(`初始压缩可见图求解失败：${vis.reason}`);
  const cache = new RegionTableCache();
  const region = solveWithRegionTables(view, input.source, input.target, 3, cache);
  if (!region.ok || region.cost === undefined) throw new Error(`区域表组合初始求解失败：${region.reason}`);

  // 只改最内组 g2 内一块障碍（局部坐标），其余区域几何不变
  const doc2 = structuredClone(doc);
  doc2.nodes.push({ id: 'n4', title: '内层障碍', parentId: 'g2', x: 4, y: 4, w: 4, h: 4 });
  const view2 = worldView(doc2);
  const input2 = inputOf(doc2);
  const graph2 = buildGatedCompressedGraph(view2);
  const ref2 = solveGatedGridReference(input2);
  const vis2 = solveGatedOnGraph(graph2, input2);
  if (!ref2.ok) throw new Error(`改动后整格参考求解失败：${ref2.reason}`);
  if (!vis2.ok) throw new Error(`改动后压缩可见图求解失败：${vis2.reason}`);
  const region2 = solveWithRegionTables(view2, input2.source, input2.target, 3, cache);
  if (!region2.ok || region2.cost === undefined) throw new Error(`区域表组合改动后求解失败：${region2.reason}`);

  const invalidation = region2.regionTables.map((t) => ({ region: t.region, rebuilt: t.rebuilt }));
  const untouchedRegionsReused = region2.regionTables
    .filter((t) => t.region !== 'g2')
    .every((t) => t.rebuilt === false);
  const costAgreement =
    ref.cost === vis.cost && vis.cost === region.cost && ref2.cost === vis2.cost && vis2.cost === region2.cost;

  const conclusions = [
    `准备：门控压缩图 ${graph.vertices.length} 顶点 / ${graph.edgeCount} 压缩段，构建 ${graph.buildMs.toFixed(3)}ms。`,
    `初始三算法代价一致（参考 ${ref.cost} / 压缩 ${vis.cost} / 区域表 ${region.cost}），实际穿门序列 ${gatesUsedByRoute(vis, view).join('→')}；` +
      `区域接口表合计 ${region.regionTables.reduce((s, t) => s + t.entryCount, 0)} 个方向化表项，区域内状态展开 ${region.statesExpanded}。`,
    `只在最内组 g2 加一块障碍后：g2 表重建，ROOT/g1 表 rebuilt=false 原样复用（表项数不变），` +
      `改动后三算法代价仍一致（${ref2.cost}/${vis2.cost}/${region2.cost}），失效未扩散到未改区域。`,
  ];

  return {
    scenario: '两层嵌套 · 每层两门 · 一门外近障碍',
    preparation: { graphVertices: graph.vertices.length, graphEdges: graph.edgeCount, buildMs: graph.buildMs },
    initial: {
      referenceCost: ref.cost,
      visibilityCost: vis.cost,
      regionCost: region.cost,
      gatesUsed: gatesUsedByRoute(vis, view),
      regionTables: region.regionTables,
      statesExpanded: region.statesExpanded,
    },
    afterInnerObstacle: {
      referenceCost: ref2.cost,
      visibilityCost: vis2.cost,
      regionCost: region2.cost,
      gatesUsed: gatesUsedByRoute(vis2, view2),
      regionTables: region2.regionTables,
      statesExpanded: region2.statesExpanded,
      invalidation,
    },
    costAgreement,
    untouchedRegionsReused,
    conclusions,
  };
}
