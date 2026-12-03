import { describe, expect, it } from 'vitest';
import { ProjectDoc } from '../types';
import { worldView } from './groups';
import { planFoldedRoutes, proxyRealEndpoints } from './foldRouting';

function scenarioDoc(): ProjectDoc {
  return {
    name: '折叠',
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

describe('折叠视图重布线', () => {
  it('折叠内层组：隐藏内部节点，关系经代理端点在可见图重布线且门选择为全局最优', () => {
    const doc = scenarioDoc();
    doc.foldedGroups = ['g2'];
    const { routes, folded, routingView } = planFoldedRoutes(doc);
    expect([...folded.hiddenNodeIds]).toEqual(['n2']);
    // 折叠组实体化为闭矩形障碍
    expect(routingView.nodes.some((n) => n.id === '__fold__g2')).toBe(true);
    expect(routingView.groups.some((g) => g.id === 'g2')).toBe(false);

    const route = routes[0];
    expect(route.plan.relationId).toBe('r1');
    expect(route.ok).toBe(true);
    if (!route.ok) return;
    // 目标端被代理，选用 t3 门（t4 外有近障碍），源端仍是真实端口
    expect(route.targetProxy?.originalPortId).toBe('p2');
    expect(route.targetGateId).toBe('t3');
    expect(route.sourceProxy).toBeNull();
    // 折线端点：起点是真实端口，终点落在 g2 边界门点
    const g2 = worldView(doc).groups.find((g) => g.id === 'g2')!;
    const last = route.points[route.points.length - 1];
    expect(last.x).toBeGreaterThanOrEqual(g2.x);
    expect(last.x).toBeLessThanOrEqual(g2.x + g2.w);
  });

  it('多条跨折叠关系各自独立代理，绝不合并成一条', () => {
    const doc = scenarioDoc();
    doc.foldedGroups = ['g2'];
    doc.nodes.push({ id: 'n4', title: 'C', parentId: 'g1', x: 4, y: 30, w: 6, h: 6 });
    doc.ports.push({ id: 'p4', nodeId: 'n4', x: 10, y: 33, dir: 0 });
    doc.relations.push({ id: 'r9', sourcePortId: 'p4', targetPortId: 'p2' });
    const { routes } = planFoldedRoutes(doc);
    const ids = routes.map((r) => r.plan.relationId).sort();
    expect(ids).toEqual(['r1', 'r9']);
    for (const r of routes) {
      expect(r.ok).toBe(true);
      expect(r.targetProxy?.originalPortId).toBe('p2'); // 同一真实端口，两条关系各持代理
    }
  });

  it('展开恢复原始端口身份：同文档取消折叠后回到全展开门控路由输入', () => {
    const doc = scenarioDoc();
    doc.foldedGroups = ['g2'];
    const foldedPlan = planFoldedRoutes(doc);
    expect(foldedPlan.routes[0].ok).toBe(true);

    doc.foldedGroups = [];
    const unfolded = planFoldedRoutes(doc);
    // 无折叠时没有任何折叠路由计划（所有关系走全展开引擎）
    expect(unfolded.folded.hiddenNodeIds.size).toBe(0);
    expect(unfolded.routingView.groups.map((g) => g.id)).toContain('g2');
    // 文档关系仍绑定原始端口
    expect(doc.relations[0].sourcePortId).toBe('p1');
    expect(doc.relations[0].targetPortId).toBe('p2');
  });

  it('代理端点可列出稳定真实端点清单', () => {
    const doc = scenarioDoc();
    doc.foldedGroups = ['g2'];
    const list = proxyRealEndpoints(doc);
    const item = list.find((x) => x.relationId === 'r1' && x.side === 'target');
    expect(item?.port.id).toBe('p2');
    expect(item?.nodeTitle).toBe('B');
  });

  it('折叠组无门时代理路由明确阻断而非穿墙', () => {
    const doc = scenarioDoc();
    doc.foldedGroups = ['g2'];
    doc.gates = doc.gates.filter((t) => t.groupId !== 'g2');
    const { routes } = planFoldedRoutes(doc);
    expect(routes[0].ok).toBe(false);
    expect(routes[0].reason).toContain('门');
  });
});
