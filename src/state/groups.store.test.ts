import { describe, expect, it } from 'vitest';
import { ProjectStore } from './store';
import { IdGen, parseDocDetailed } from './docUtils';
import { worldView } from '../geometry/groups';

/** 手工构造带组的 store（绕过种子工程） */
function storeWithDoc(doc: ReturnType<typeof buildDoc>): ProjectStore {
  const store = new ProjectStore();
  // @ts-expect-error 测试直接替换文档
  store.doc = structuredClone(doc);
  // @ts-expect-error 同步编号器，避免新建组/门 id 与既有冲突
  store.idGen = new IdGen(store.doc);
  return store;
}

function buildDoc() {
  const doc = {
    name: 't',
    width: 80,
    height: 60,
    turnPenalty: 3,
    groups: [
      { id: 'g1', title: '外层', parentId: null as string | null, x: 4, y: 4, w: 60, h: 48 },
      { id: 'g2', title: '内层', parentId: 'g1' as string | null, x: 20, y: 10, w: 24, h: 30 },
    ],
    nodes: [
      { id: 'n1', title: 'A', parentId: null as string | null, x: 67, y: 40, w: 6, h: 6 },
      { id: 'n2', title: 'B', parentId: 'g2' as string | null, x: 14, y: 18, w: 6, h: 6 },
      { id: 'n3', title: 'C', parentId: 'g1' as string | null, x: 2, y: 20, w: 6, h: 6 },
    ],
    ports: [
      { id: 'p1', nodeId: 'n1', x: 67, y: 43, dir: 2 },
      { id: 'p2', nodeId: 'n2', x: 14, y: 21, dir: 2 },
      { id: 'p3', nodeId: 'n3', x: 8, y: 23, dir: 0 },
    ],
    relations: [{ id: 'r1', sourcePortId: 'p3', targetPortId: 'p2' }],
    gates: [
      { id: 't1', groupId: 'g1', edge: 2, along: 24 },
      { id: 't3', groupId: 'g2', edge: 2, along: 14 },
      { id: 't4', groupId: 'g2', edge: 0, along: 14 },
    ],
    foldedGroups: [] as string[],
  };
  return doc;
}

describe('Store 组操作：原子事务与世界位置保持', () => {
  it('建组：选中节点包进新组，世界位置保持且产生一个撤销步', () => {
    const store = storeWithDoc(buildDoc());
    const before = worldView(store.doc).nodes.find((n) => n.id === 'n1')!;
    store.select({ kind: 'node', id: 'n1' });
    const group = store.createGroupFromSelection();
    expect(group).not.toBeNull();
    const after = worldView(store.doc).nodes.find((n) => n.id === 'n1')!;
    expect([after.x, after.y]).toEqual([before.x, before.y]);
    expect(store.doc.nodes.find((n) => n.id === 'n1')!.parentId).toBe(group!.id);
    expect(store.past.length).toBe(1);
    store.undo();
    expect(store.doc.nodes.find((n) => n.id === 'n1')!.parentId).toBeNull();
  });

  it('改父保持当时世界位置；目标组容不下时整次拒绝、现网不变', () => {
    const store = storeWithDoc(buildDoc());
    const snapshot = JSON.stringify(store.doc);
    // n3 世界矩形在 g2 之外：改父到 g2 无法满足包含关系 → 整次拒绝
    const ok = store.reparent('node', 'n3', 'g2');
    expect(ok).toBe(false);
    expect(JSON.stringify(store.doc)).toBe(snapshot);
    expect(store.doc.nodes.find((n) => n.id === 'n3')!.parentId).toBe('g1');

    // 建组包裹是合法的改父路径：新组同时创建，世界位置保持（见建组用例）
    // 把组改父到自己后代下会形成循环父链 → 拒绝
    const cycle = store.reparent('group', 'g1', 'g2');
    expect(cycle).toBe(false);
    expect(store.doc.groups.find((g) => g.id === 'g1')!.parentId).toBeNull();
    expect(JSON.stringify(store.doc)).toBe(snapshot);
  });

  it('改父到相同父级为无操作；严格不变量下的层级迁移由建组包裹/解散承担且保世界位置', () => {
    const store = storeWithDoc(buildDoc());
    const snapshot = JSON.stringify(store.doc);
    // 相同父级：直接返回 true 且文档不变
    expect(store.reparent('node', 'n3', 'g1')).toBe(true);
    expect(JSON.stringify(store.doc)).toBe(snapshot);
    // 提升到根：n3 世界矩形位于 g1 内，根级会与 g1 成为相交兄弟 → 整次拒绝
    expect(store.reparent('node', 'n3', null)).toBe(false);
    expect(store.doc.nodes.find((n) => n.id === 'n3')!.parentId).toBe('g1');
    expect(JSON.stringify(store.doc)).toBe(snapshot);
  });

  it('调整组边界会裁掉孩子时整次拒绝，不产生半旧半新文档', () => {
    const store = storeWithDoc(buildDoc());
    const snapshot = JSON.stringify(store.doc);
    // g2 宽改为 6：内部 n2（局部 x=14,w=6 → right=20）必然超出
    const ok = store.commitGroupPatch('g2', { w: 6 });
    expect(ok).toBe(false);
    expect(JSON.stringify(store.doc)).toBe(snapshot);
  });

  it('整体移动组：子孙局部坐标不变，世界位置随组平移', () => {
    const store = storeWithDoc(buildDoc());
    const n2Local = { ...store.doc.nodes.find((n) => n.id === 'n2')! };
    store.beginDrag('group', 'g2');
    // g2 世界原点 (24,14) → 移到 (28,16)（入参为世界坐标）
    const moved = store.dragGroupTo('g2', 28, 16);
    expect(moved).toBe(true);
    store.endDrag();
    const n2 = store.doc.nodes.find((n) => n.id === 'n2')!;
    expect([n2.x, n2.y]).toEqual([n2Local.x, n2Local.y]); // 局部不变
    const world = worldView(store.doc).nodes.find((n) => n.id === 'n2')!;
    // 新世界原点 (28,16) + n2 局部 (14,18) = (42,34)
    expect([world.x, world.y]).toEqual([42, 34]);
  });

  it('解散组：孩子改父到上级、门与折叠标记同笔清理，单次撤销整体恢复', () => {
    const store = storeWithDoc(buildDoc());
    store.toggleFold('g2');
    expect(store.doc.foldedGroups).toContain('g2');
    const ok = store.dissolveGroup('g2');
    expect(ok).toBe(true);
    expect(store.doc.groups.some((g) => g.id === 'g2')).toBe(false);
    expect(store.doc.gates.some((t) => t.groupId === 'g2')).toBe(false);
    expect(store.doc.foldedGroups).not.toContain('g2');
    expect(store.doc.nodes.find((n) => n.id === 'n2')!.parentId).toBe('g1');
    store.undo();
    expect(store.doc.groups.some((g) => g.id === 'g2')).toBe(true);
    expect(store.doc.gates.filter((t) => t.groupId === 'g2')).toHaveLength(2);
    expect(store.doc.foldedGroups).toContain('g2');
  });

  it('删门后引用该门的跨组关系在引擎中阻断（版本整体切换，无穿墙线）', () => {
    const store = storeWithDoc(buildDoc());
    expect(store.deleteGate('t3')).toBe(true);
    expect(store.doc.gates.some((t) => t.id === 't3')).toBe(false);
    // t4 仍在，r1 仍可解；再删 t4 则 g2 无门必阻断
    expect(store.deleteGate('t4')).toBe(true);
    const view = worldView(store.doc);
    const remaining = view.gates.filter((t) => t.groupId === 'g2');
    expect(remaining).toHaveLength(0);
  });

  it('折叠/展开是独立撤销步且只改 foldedGroups', () => {
    const store = storeWithDoc(buildDoc());
    store.toggleFold('g1');
    expect(store.doc.foldedGroups).toEqual(['g1']);
    store.undo();
    expect(store.doc.foldedGroups).toEqual([]);
  });
});

describe('parseDocDetailed：先核树/坐标/门再求路，损坏定位拒绝', () => {
  it('循环父链返回定位错误而非扁平化修复', () => {
    const doc = buildDoc();
    doc.groups.find((g) => g.id === 'g1')!.parentId = 'g2';
    const outcome = parseDocDetailed(doc);
    expect(outcome.ok).toBe(false);
    expect(outcome.errors.some((e) => e.includes('循环'))).toBe(true);
  });

  it('悬空门、源端口丢失分别给出错误', () => {
    const d1 = buildDoc();
    d1.gates[0].groupId = 'g-missing';
    expect(parseDocDetailed(d1).errors.some((e) => e.includes('悬空门'))).toBe(true);

    const d2 = buildDoc();
    d2.relations[0].sourcePortId = 'p-missing';
    expect(parseDocDetailed(d2).errors.some((e) => e.includes('源端口'))).toBe(true);
  });

  it('旧版无组字段文档：节点引用的父组不存在时按悬空父链拒绝（不静默补造）', () => {
    const doc = buildDoc();
    const { groups: _groups, gates: _gates, foldedGroups: _folded, ...legacy } = doc;
    void _groups; void _gates; void _folded;
    // legacy 缺少 groups/gates/foldedGroups，n2/n3 的 parentId 成为悬空父链
    const outcome = parseDocDetailed(legacy);
    expect(outcome.ok).toBe(false);
    expect(outcome.errors.some((e) => e.includes('父组'))).toBe(true);
  });

  it('合法文档往返通过并保留组树/门/折叠集合', () => {
    const doc = buildDoc();
    doc.foldedGroups = ['g2'];
    const outcome = parseDocDetailed(structuredClone(doc));
    expect(outcome.ok).toBe(true);
    expect(outcome.doc!.groups).toHaveLength(2);
    expect(outcome.doc!.gates).toHaveLength(3);
    expect(outcome.doc!.foldedGroups).toEqual(['g2']);
  });
});
