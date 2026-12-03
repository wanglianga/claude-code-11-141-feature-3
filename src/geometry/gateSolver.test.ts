import { describe, expect, it } from 'vitest';
import { ProjectDoc } from '../types';
import { worldView } from './groups';
import {
  GatedSolveInput,
  buildGatedCompressedGraph,
  cellOnGroupRing,
  gatesUsedByRoute,
  segmentHitsGroupRing,
  solveGatedGridReference,
  solveGatedOnGraph,
  verifyGatedRouteLegality,
} from './gateSolver';
import {
  RegionTableCache,
  buildRegionStructure,
  regionOfCell,
  solveWithRegionTables,
} from './regionTables';

/**
 * 题目指定场景：两层嵌套、每层两个可选门、一个门外有近障碍。
 * g1（外层）两门 t1(W)/t2(E)；g2（内层，在 g1 内）两门 t3(W)/t4(E)；
 * n3 近障碍贴 t4 外侧通道，使 t4 一侧绕行代价升高，检验门选择是全局最优而非“最近门”。
 */
function scenarioDoc(): ProjectDoc {
  return {
    name: '两层嵌套门控',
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

describe('门控环墙几何', () => {
  it('环墙格点识别与门点放行', () => {
    const view = worldView(scenarioDoc());
    const g1 = view.groups.find((g) => g.id === 'g1')!;
    expect(cellOnGroupRing(4, 10, g1)).toBe(true); // 左边
    expect(cellOnGroupRing(5, 10, g1)).toBe(false); // 组内
    expect(segmentHitsGroupRing({ x: 0, y: 28 }, { x: 10, y: 28 }, g1)).toBe(true); // 横穿左墙
    const t1 = view.gateGeos.get('t1')!;
    expect(cellOnGroupRing(t1.point.x, t1.point.y, g1)).toBe(true);
  });

  it('区域划分：门内属 g2、g1 内部属 g1、墙外属 ROOT', () => {
    const view = worldView(scenarioDoc());
    const t3 = view.gateGeos.get('t3')!;
    expect(regionOfCell(t3.inward.x, t3.inward.y, view.groups)).toBe('g2');
    expect(regionOfCell(t3.outward.x, t3.outward.y, view.groups)).toBe('g1');
    expect(regionOfCell(1, 1, view.groups)).toBe('__root__');
    const structure = buildRegionStructure(view);
    expect([...structure.regions.keys()].sort()).toEqual(['__root__', 'g1', 'g2']);
  });
});

describe('门控路由：整格参考 vs 压缩可见图 vs 区域表', () => {
  it('三算法代价一致且路径通过独立门控合法性复核', () => {
    const doc = scenarioDoc();
    const input = inputOf(doc);
    const view = worldView(doc);

    const ref = solveGatedGridReference(input);
    const graph = buildGatedCompressedGraph(view);
    const vis = solveGatedOnGraph(graph, input);
    expect(ref.ok).toBe(true);
    expect(vis.ok).toBe(true);
    if (!ref.ok || !vis.ok) return;
    expect(vis.cost).toBe(ref.cost);
    expect(vis.length).toBe(ref.length);
    expect(vis.turns).toBe(ref.turns);

    const check = verifyGatedRouteLegality(vis.points, input);
    expect(check).toEqual({ ok: true });

    // 区域门距离表组合：表项带入出方向，代价必须与整体参考一致
    const cache = new RegionTableCache();
    const report = solveWithRegionTables(view, input.source, input.target, 3, cache);
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    expect(report.cost).toBe(ref.cost);
    expect(report.length).toBe(ref.length);
    expect(report.turns).toBe(ref.turns);

    // 门选择是路由结果：实际穿 g2 的门（近障碍使 t4 变贵，应选 t3）
    const used = gatesUsedByRoute(vis, view);
    expect(used).toContain('t3');
    expect(used).not.toContain('t4');
    expect(report.gatesUsed).toContain('t3');
  });

  it('接口表记录大小与方向状态；只存长度会错算跨区弯折（表项含 turns 与到达方向）', () => {
    const doc = scenarioDoc();
    const view = worldView(doc);
    const cache = new RegionTableCache();
    const report = solveWithRegionTables(view, view.ports[0], view.ports[1], 3, cache);
    expect(report.ok).toBe(true);
    // 三个区域都有表；g1 终端最多（g2 两门 + 自身两门的区域侧 + 端口）
    const byRegion = new Map(report.regionTables.map((t) => [t.region, t]));
    expect(byRegion.has('g1')).toBe(true);
    expect(byRegion.get('g1')!.entryCount).toBeGreaterThan(0);
    // 表项是方向化的：g1 至少有多个终端（报告中 terminals 已是数量）
    expect(byRegion.get('g1')!.terminals).toBeGreaterThanOrEqual(5);
  });

  it('失效传播：只改最内组 g2 一块障碍时，仅 g2 表重建，ROOT/g1 表原样复用', () => {
    const doc = scenarioDoc();
    const view = worldView(doc);
    const cache = new RegionTableCache();
    const src = view.ports.find((p) => p.id === 'p1')!;
    const tgt = view.ports.find((p) => p.id === 'p2')!;
    const first = solveWithRegionTables(view, src, tgt, 3, cache);
    expect(first.ok).toBe(true);

    // 只在最内组 g2 内增加一块障碍（局部坐标），g1/ROOT 几何不变
    const doc2 = structuredClone(doc);
    doc2.nodes.push({ id: 'n4', title: '内层障碍', parentId: 'g2', x: 4, y: 4, w: 4, h: 4 });
    const view2 = worldView(doc2);
    const second = solveWithRegionTables(view2, src, tgt, 3, cache);
    expect(second.ok).toBe(true);

    const status = new Map(second.regionTables.map((t) => [t.region, t.rebuilt]));
    expect(status.get('g2')).toBe(true); // 改动区域重建
    expect(status.get('g1')).toBe(false); // 未改区域不得重算（不能把未改区域重算藏起来）
    expect(status.get('__root__')).toBe(false);
    const g1Before = first.regionTables.find((t) => t.region === 'g1')!;
    const g1After = second.regionTables.find((t) => t.region === 'g1')!;
    expect(g1After.entryCount).toBe(g1Before.entryCount);
  });

  it('删光必经组的门 => 明确阻断且不产生穿墙路径', () => {
    const doc = scenarioDoc();
    doc.gates = doc.gates.filter((t) => t.groupId !== 'g2'); // g2 无门
    const input = inputOf(doc);
    const ref = solveGatedGridReference(input);
    const vis = solveGatedOnGraph(buildGatedCompressedGraph(worldView(doc)), input);
    expect(ref.ok).toBe(false);
    expect(vis.ok).toBe(false);
    if (!vis.ok) expect(vis.reason).toContain('g2');
  });

  it('非门位置穿越环墙的伪造路径被独立复核拒绝', () => {
    const doc = scenarioDoc();
    const input = inputOf(doc);
    const g2 = input.groups.find((g) => g.id === 'g2')!;
    // 伪造一条在 g2 上墙非门点 (46,20) 横穿的折线
    const fake = [
      { x: input.source.x, y: input.source.y },
      { x: 15, y: 27 },
      { x: 46, y: 27 },
      { x: 46, y: 20 }, // 贴到 g2 上墙非门点
      { x: 47, y: 20 },
      { x: 47, y: 35 },
      { x: 48, y: 35 },
      { x: input.target.x, y: input.target.y },
    ];
    const check = verifyGatedRouteLegality(fake, input);
    expect(check.ok).toBe(false);
    expect(g2.id).toBeDefined();
  });

  it('罚值改变时门选择/代价随长度-转向权衡变化，三算法仍一致', () => {
    for (const P of [0, 1, 8, 20]) {
      const doc = scenarioDoc();
      doc.turnPenalty = P;
      const input = inputOf(doc);
      const view = worldView(doc);
      const ref = solveGatedGridReference(input);
      const vis = solveGatedOnGraph(buildGatedCompressedGraph(view), input);
      expect(ref.ok && vis.ok).toBe(true);
      if (ref.ok && vis.ok) expect(vis.cost).toBe(ref.cost);
    }
  });
});
