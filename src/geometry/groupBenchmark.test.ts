import { describe, expect, it } from 'vitest';
import { runGroupBenchmark } from './groupBenchmark';

describe('组特性基准：两层嵌套两门 + 近障碍 + 失效传播', () => {
  it('三算法代价一致；只改最内组障碍时未改区域表全部复用', () => {
    const report = runGroupBenchmark();
    expect(report.costAgreement).toBe(true);
    expect(report.untouchedRegionsReused).toBe(true);

    // 初始门选择避开近障碍门 t4
    expect(report.initial.gatesUsed).toContain('t3');
    expect(report.initial.gatesUsed).not.toContain('t4');

    // 接口表是方向化且非空的
    const g1 = report.initial.regionTables.find((t) => t.region === 'g1')!;
    expect(g1.entryCount).toBeGreaterThan(0);
    expect(g1.terminals).toBeGreaterThanOrEqual(5);

    // 改动后失效传播明细：g2 重建，其余复用
    const status = new Map(report.afterInnerObstacle.invalidation.map((x) => [x.region, x.rebuilt]));
    expect(status.get('g2')).toBe(true);
    expect(status.get('g1')).toBe(false);
    expect(status.get('__root__')).toBe(false);

    // 未改区域接口表大小不变
    const g1After = report.afterInnerObstacle.regionTables.find((t) => t.region === 'g1')!;
    expect(g1After.entryCount).toBe(g1.entryCount);
  });
});
