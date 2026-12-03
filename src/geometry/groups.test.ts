import { describe, expect, it } from 'vitest';
import { ProjectDoc } from '../types';
import {
  deriveFoldedView,
  validateGroupDoc,
  worldView,
  buildFoldedRelationPlans,
  WorldView,
} from './groups';

/** 构造最小合法文档（单组 + 两节点），测试在此基础上改坏 */
function baseDoc(): ProjectDoc {
  return {
    name: 't',
    width: 80,
    height: 60,
    turnPenalty: 3,
    groups: [{ id: 'g1', title: '组一', parentId: null, x: 4, y: 4, w: 40, h: 40 }],
    nodes: [
      { id: 'n1', title: 'A', parentId: 'g1', x: 2, y: 2, w: 6, h: 6 },
      { id: 'n2', title: 'B', parentId: null, x: 50, y: 10, w: 6, h: 6 },
    ],
    ports: [
      { id: 'p1', nodeId: 'n1', x: 8, y: 5, dir: 0 },
      { id: 'p2', nodeId: 'n2', x: 50, y: 13, dir: 2 },
    ],
    relations: [{ id: 'r1', sourcePortId: 'p1', targetPortId: 'p2' }],
    gates: [{ id: 't1', groupId: 'g1', edge: 0, along: 5 }],
    foldedGroups: [],
  };
}

describe('组树：局部/世界坐标换算', () => {
  it('节点世界坐标 = 各级父组原点累加；端口随节点换算', () => {
    const doc = baseDoc();
    doc.groups.push({ id: 'g2', title: '子组', parentId: 'g1', x: 10, y: 10, w: 20, h: 20 });
    doc.nodes.push({ id: 'n3', title: 'C', parentId: 'g2', x: 2, y: 3, w: 4, h: 4 });
    doc.ports.push({ id: 'p3', nodeId: 'n3', x: 2, y: 5, dir: 2 });
    const view = worldView(doc);
    const n3 = view.nodes.find((n) => n.id === 'n3')!;
    // g1 世界原点 (4,4)，g2 局部 (10,10) → 世界 (14,14)；n3 局部 (2,3) → 世界 (16,17)
    expect([n3.x, n3.y]).toEqual([16, 17]);
    const p3 = view.ports.find((p) => p.id === 'p3')!;
    expect([p3.x, p3.y]).toEqual([16, 19]);
    expect(validateGroupDoc(doc)).toEqual([]);
  });
});

describe('组树：不变量校验定位拒绝', () => {
  it('循环父链被定位拒绝', () => {
    const doc = baseDoc();
    doc.groups.push({ id: 'g2', title: '子', parentId: 'g1', x: 2, y: 2, w: 10, h: 10 });
    doc.groups.find((g) => g.id === 'g1')!.parentId = 'g2'; // g1→g2→g1
    const errors = validateGroupDoc(doc);
    expect(errors.some((e) => e.code === 'cycle')).toBe(true);
  });

  it('悬空父组/悬空门/悬空折叠标记分别报错', () => {
    const doc = baseDoc();
    doc.nodes.find((n) => n.id === 'n2')!.parentId = 'g-missing';
    expect(validateGroupDoc(doc).some((e) => e.code === 'dangling-parent')).toBe(true);

    const doc2 = baseDoc();
    doc2.gates[0].groupId = 'g-missing';
    expect(validateGroupDoc(doc2).some((e) => e.code === 'dangling-gate')).toBe(true);

    const doc3 = baseDoc();
    doc3.foldedGroups = ['g-missing'];
    expect(validateGroupDoc(doc3).some((e) => e.code === 'dangling-folded')).toBe(true);
  });

  it('孩子不满足 1 格边界通道时 containment 拒绝', () => {
    const doc = baseDoc();
    doc.nodes.find((n) => n.id === 'n1')!.x = 0; // 局部 0 → 世界 x=4 贴组左墙，通道为 0
    expect(validateGroupDoc(doc).some((e) => e.code === 'containment')).toBe(true);
    const doc2 = baseDoc();
    doc2.nodes.find((n) => n.id === 'n1')!.w = 37; // 局部右 39 → 世界右 43 = 组世界右-1，恰留 1 格，合法
    expect(validateGroupDoc(doc2).filter((e) => e.code === 'containment')).toEqual([]);
    doc2.nodes.find((n) => n.id === 'n1')!.w = 38; // 世界右 44 = 组右，通道 0 → 拒绝
    expect(validateGroupDoc(doc2).some((e) => e.code === 'containment')).toBe(true);
  });

  it('同父兄弟矩形相触即拒绝（节点间与组间）', () => {
    const doc = baseDoc();
    doc.nodes.push({ id: 'n4', title: 'D', parentId: 'g1', x: 8, y: 2, w: 6, h: 6 });
    // n1 占 [2,8]×[2,8]，n4 从 x=8 起 → 闭矩形边界相触
    expect(validateGroupDoc(doc).some((e) => e.code === 'sibling-overlap')).toBe(true);

    const doc2 = baseDoc();
    doc2.groups.push({ id: 'g2', title: '子', parentId: 'g1', x: 2, y: 10, w: 6, h: 6 });
    doc2.groups.push({ id: 'g3', title: '子2', parentId: 'g1', x: 8, y: 10, w: 6, h: 6 }); // 与 g2 相触
    expect(validateGroupDoc(doc2).some((e) => e.code === 'sibling-overlap')).toBe(true);
  });

  it('门 along 越界（角点/边外）被拒', () => {
    const doc = baseDoc();
    doc.gates[0].along = 0; // 角点
    expect(validateGroupDoc(doc).some((e) => e.code === 'bad-gate-along')).toBe(true);
    doc.gates[0].along = 40; // 超过 h-1=39
    expect(validateGroupDoc(doc).some((e) => e.code === 'bad-gate-along')).toBe(true);
  });

  it('关系源端口丢失被定位拒绝', () => {
    const doc = baseDoc();
    doc.relations[0].sourcePortId = 'p-missing';
    expect(validateGroupDoc(doc).some((e) => e.code === 'dangling-relation-port')).toBe(true);
  });

  it('合法基线文档无错误', () => {
    expect(validateGroupDoc(baseDoc())).toEqual([]);
  });
});

describe('折叠视图派生与代理端点', () => {
  function twoLevelDoc(): ProjectDoc {
    const doc = baseDoc();
    doc.groups = [
      { id: 'g1', title: '外层', parentId: null, x: 4, y: 4, w: 60, h: 48 },
      { id: 'g2', title: '内层', parentId: 'g1', x: 20, y: 10, w: 24, h: 30 },
    ];
    doc.nodes = [
      { id: 'n1', title: 'A', parentId: 'g1', x: 4, y: 20, w: 6, h: 6 },
      { id: 'n2', title: 'B', parentId: 'g2', x: 14, y: 18, w: 6, h: 6 },
    ];
    doc.ports = [
      { id: 'p1', nodeId: 'n1', x: 10, y: 23, dir: 0 },
      { id: 'p2', nodeId: 'n2', x: 14, y: 21, dir: 2 },
    ];
    doc.relations = [{ id: 'r1', sourcePortId: 'p1', targetPortId: 'p2' }];
    doc.gates = [
      { id: 't1', groupId: 'g1', edge: 2, along: 24 },
      { id: 't3', groupId: 'g2', edge: 2, along: 14 },
      { id: 't4', groupId: 'g2', edge: 0, along: 14 },
    ];
    return doc;
  }

  it('折叠 g2 后只藏 g2 后代节点，g1 与 n1 仍可见', () => {
    const doc = twoLevelDoc();
    doc.foldedGroups = ['g2'];
    const view = worldView(doc);
    const folded = deriveFoldedView(view);
    expect([...folded.hiddenNodeIds]).toEqual(['n2']);
    expect(folded.visibleNodes.map((n) => n.id)).toContain('n1');
    expect(folded.visibleGroups.map((g) => g.id)).toContain('g1');
    expect(folded.foldedRootIds).toEqual(['g2']);
  });

  it('跨折叠边界关系生成代理端点并保留原始端口身份；纯内部关系被隐藏', () => {
    const doc = twoLevelDoc();
    doc.foldedGroups = ['g2'];
    // 再加一条 g2 内部关系（两端都被藏）
    doc.ports.push({ id: 'p3', nodeId: 'n2', x: 20, y: 21, dir: 0 });
    doc.relations.push({ id: 'r2', sourcePortId: 'p2', targetPortId: 'p3' });
    const view = worldView(doc);
    const folded = deriveFoldedView(view);
    const plans = buildFoldedRelationPlans(doc, view, folded);
    const r1 = plans.find((p) => p.relationId === 'r1')!;
    expect(r1.targetHidden).toBe(true);
    expect(r1.targetProxy?.originalPortId).toBe('p2');
    expect(r1.targetProxy?.groupId).toBe('g2');
    expect(r1.sourceProxy).toBeNull();
    // r2 两端都在折叠组内 → 不出现在可见计划中
    expect(plans.find((p) => p.relationId === 'r2')).toBeUndefined();
  });

  it('折叠标记不改写文档拓扑：展开后节点/组/门数量与身份完全一致', () => {
    const doc = twoLevelDoc();
    const before = JSON.stringify({ n: doc.nodes, g: doc.groups, t: doc.gates, r: doc.relations });
    doc.foldedGroups = ['g2'];
    const view: WorldView = worldView(doc);
    deriveFoldedView(view);
    const after = JSON.stringify({ n: doc.nodes, g: doc.groups, t: doc.gates, r: doc.relations });
    expect(after).toBe(before);
  });
});
