import { describe, expect, it } from 'vitest';
import { createSeedDoc } from './docUtils';
import { buildGraphForDoc, solveOnGraph } from '../geometry/visibility';
import { buildSvgDocument, ExportBlockedError } from './svgExport';
import { ProjectDoc } from '../types';
import { planFoldedRoutes } from '../geometry/foldRouting';

describe('SVG 导出', () => {
  it('使用当前版本确认的完整路径与箭头，包含节点/端口/关系编号', () => {
    const doc = createSeedDoc();
    const graph = buildGraphForDoc(doc);
    const rel = doc.relations[0];
    const source = doc.ports.find((p) => p.id === rel.sourcePortId)!;
    const target = doc.ports.find((p) => p.id === rel.targetPortId)!;
    const result = solveOnGraph(graph, {
      W: doc.width,
      H: doc.height,
      nodes: doc.nodes,
      ports: doc.ports,
      source,
      target,
      penalty: doc.turnPenalty,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);

    const svg = buildSvgDocument(doc, [{ relationId: rel.id, path: result }]);
    expect(svg).toContain('<svg');
    expect(svg).toContain('marker-end="url(#flow-arrow)"');
    expect(svg).toContain('<polyline');
    // 完整路径的关键端点都在导出中
    expect(svg).toContain(`${source.x},${source.y}`);
    expect(svg).toContain(`${target.x},${target.y}`);
    expect(svg).toContain(rel.id);
    expect(svg).toContain('双框三挡板示例');
    expect(svg).toContain('挡板二（可拖）');
    // XML 转义安全（标题含括号等不影响）
    expect(svg).not.toContain('undefined');
  });

  it('缺少某关系的确认路径时拒绝导出（不输出兜底线）', () => {
    const doc = createSeedDoc();
    expect(() => buildSvgDocument(doc, [])).toThrow(ExportBlockedError);
  });

  it('路径与文档端口不一致（旧版本/伪造路径）时复核拦截', () => {
    const doc = createSeedDoc();
    const rel = doc.relations[0];
    const source = doc.ports.find((p) => p.id === rel.sourcePortId)!;
    const target = doc.ports.find((p) => p.id === rel.targetPortId)!;
    const graph = buildGraphForDoc(doc);
    const result = solveOnGraph(graph, {
      W: doc.width,
      H: doc.height,
      nodes: doc.nodes,
      ports: doc.ports,
      source,
      target,
      penalty: doc.turnPenalty,
    });
    if (!result.ok) throw new Error(result.reason);
    // 篡改路径点（穿框兜底线）后导出复核必须失败
    const tampered = { ...result, points: [{ x: 0, y: 0 }, ...result.points.slice(1)] };
    expect(() => buildSvgDocument(doc, [{ relationId: rel.id, path: tampered }])).toThrow(ExportBlockedError);
  });

  it('折叠视图稿：含代理端点、源关系身份与折叠组，且不泄露内部节点', () => {
    const doc: ProjectDoc = {
      name: '折叠导出',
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
      foldedGroups: ['g2'],
    };
    const planned = planFoldedRoutes(doc);
    const route = planned.routes[0];
    expect(route.ok).toBe(true);
    if (!route.ok) throw new Error(route.reason);
    const svg = buildSvgDocument(
      doc,
      [],
      'folded',
      { r1: { phase: 'confirmed', settledKey: 'k', stale: false, route } },
    );
    expect(svg).toContain('data-export-mode="folded"');
    expect(svg).toContain('data-relation-id="r1"');
    expect(svg).toContain('data-target-proxy-port="p2"'); // 源关系/真实端口身份
    expect(svg).toContain('data-folded-group="g2"');
    // 被藏节点 n2 不作为普通节点导出
    expect(svg).not.toContain('data-node-id="n2"');
  });
});
