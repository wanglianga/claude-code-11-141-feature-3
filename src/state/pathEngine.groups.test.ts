// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore } from './store';
import { PathEngine } from './pathEngine';
import { IdGen } from './docUtils';
import { ProjectDoc } from '../types';

function twoLevelDoc(): ProjectDoc {
  return {
    name: '引擎集成',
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

function makeStore(): ProjectStore {
  const store = new ProjectStore();
  store.doc = twoLevelDoc();
  // @ts-expect-error 测试同步私有编号器，避免新建组/门 id 与既有冲突
  store.idGen = new IdGen(store.doc);
  return store;
}

describe('PathEngine 门控求解与版本一致性', () => {
  let engine: PathEngine | null = null;
  afterEach(() => engine?.dispose());

  // jsdom 不实现下载相关 API，导出测试前打桩
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() });
  HTMLAnchorElement.prototype.click = vi.fn() as unknown as () => void;

  it('门控关系求解确认并记录穿越门；删光内层门后新版本阻断且不回填旧路径', async () => {
    const store = makeStore();
    engine = new PathEngine(store);
    engine.start();

    await vi.waitFor(
      () => expect(store.runtimes['r1']?.phase).toBe('confirmed'),
      { timeout: 5000, interval: 20 },
    );
    const rt = store.runtimes['r1']!;
    expect(rt.stale).toBe(false);
    expect(rt.gatesUsed).toContain('t3');

    // 删除 g2 全部门 → 新指纹，旧结果立即 stale；求解后阻断
    expect(store.deleteGate('t3')).toBe(true);
    expect(store.deleteGate('t4')).toBe(true);
    expect(store.runtimes['r1'].stale).toBe(true);

    await vi.waitFor(
      () => expect(store.runtimes['r1']?.phase).toBe('blocked'),
      { timeout: 5000, interval: 20 },
    );
    expect(store.runtimes['r1']!.path).toBeUndefined();
    expect(store.runtimes['r1']!.reason).toContain('g2');
    // 阻断状态下全展开导出被拦截
    expect(store.exportSvg()).toBe(false);
  });

  it('折叠触发折叠运行时，展开后折叠运行时清空而全展开路由身份不变', async () => {
    const store = makeStore();
    engine = new PathEngine(store);
    engine.start();
    await vi.waitFor(
      () => expect(store.runtimes['r1']?.phase).toBe('confirmed'),
      { timeout: 5000, interval: 20 },
    );

    store.toggleFold('g2');
    await vi.waitFor(
      () => expect(store.foldedRuntimes['r1']?.phase).toBe('confirmed'),
      { timeout: 5000, interval: 20 },
    );
    const folded = store.foldedRuntimes['r1']!;
    expect(folded.route?.targetProxy?.originalPortId).toBe('p2');
    expect(folded.route?.targetGateId).toBe('t3');
    // 折叠稿可导出，全展开稿此时仍存在（r1 全展开路由不受折叠影响）
    expect(store.exportSvgFolded()).toBe(true);

    store.toggleFold('g2'); // 展开：折叠运行时在引擎下一批次清空
    await vi.waitFor(
      () => expect(store.foldedRuntimes['r1']).toBeUndefined(),
      { timeout: 5000, interval: 20 },
    );
    expect(store.doc.relations[0].sourcePortId).toBe('p1');
    expect(store.doc.relations[0].targetPortId).toBe('p2');
  });

  it('区域表缓存：未改区域不重算，且区域表组合代价与整体路由一致', async () => {
    const store = makeStore();
    engine = new PathEngine(store);
    engine.start();
    await vi.waitFor(
      () => expect(store.runtimes['r1']?.phase).toBe('confirmed'),
      { timeout: 5000, interval: 20 },
    );
    const first = engine.solveViaRegionTables('r1')!;
    expect(first.ok).toBe(true);
    const overallCost = store.runtimes['r1']!.path!.cost;
    expect(first.cost).toBe(overallCost);

    // 只移动最内组 g2 内一块障碍（直接改文档后手动触发求解）
    const doc2 = structuredClone(store.doc);
    doc2.nodes.push({ id: 'n9', title: '内层障碍', parentId: 'g2', x: 4, y: 4, w: 4, h: 4 });
    store.doc = doc2;
    const second = engine.solveViaRegionTables('r1')!;
    expect(second.ok).toBe(true);
    const rebuilt = new Map(second.regionTables.map((t) => [t.region, t.rebuilt]));
    expect(rebuilt.get('g2')).toBe(true);
    expect(rebuilt.get('g1')).toBe(false);
    expect(rebuilt.get('__root__')).toBe(false);
  });
});
