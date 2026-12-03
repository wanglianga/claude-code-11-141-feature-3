/**
 * 独立 SVG 导出：输入为当前文档与“已确认且绑定当前版本”的求解路径。
 * 导出前由 store 保证所有关系都有合法确认路径；本模块再次逐条复核，
 * 绝不把待重算/无解/旧版本路径写入 SVG，也不画任何穿框/穿环墙兜底线。
 *
 * 两种稿件都带源关系身份（<g data-relation-id="r?">）：
 *  - expanded：全展开稿，世界坐标下的节点、组环墙、门与完整门控路径；
 *  - folded ：当前折叠视图稿，折叠组实体化、代理端点与折叠重布线路径，内部关系隐藏。
 */
import { ProjectDoc } from '../types';
import { fitNodeTitle, titleHaloWidth } from '../geometry/textFit';
import { RouteSolution } from '../geometry/solver-types';
import { worldView, WorldView } from '../geometry/groups';
import { verifyGatedRouteLegality } from '../geometry/gateSolver';
import { planFoldedRoutes } from '../geometry/foldRouting';
import { FoldedRuntime } from './store';

export interface ExportPathEntry {
  relationId: string;
  path: RouteSolution;
}

export class ExportBlockedError extends Error {}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function pointsAttr(points: ReadonlyArray<{ x: number; y: number }>): string {
  return points.map((p) => `${p.x},${p.y}`).join(' ');
}

function midpointAlong(points: ReadonlyArray<{ x: number; y: number }>): { x: number; y: number } {
  let total = 0;
  const segLens: number[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const len = Math.abs(points[i + 1].x - points[i].x) + Math.abs(points[i + 1].y - points[i].y);
    segLens.push(len);
    total += len;
  }
  let target = total / 2;
  for (let i = 0; i < segLens.length; i++) {
    if (target <= segLens[i] || i === segLens.length - 1) {
      const a = points[i];
      const b = points[i + 1];
      const t = segLens[i] === 0 ? 0 : Math.min(1, target / segLens[i]);
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    target -= segLens[i];
  }
  return points[0];
}

function gridDefs(W: number, H: number): string[] {
  return [
    `<defs>`,
    `<marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="2.6" markerHeight="2.6" orient="auto" markerUnits="userSpaceOnUse">`,
    `<path d="M0,0 L10,5 L0,10 Z" fill="#1d4ed8"/>`,
    `</marker>`,
    `<pattern id="flow-grid-minor" width="1" height="1" patternUnits="userSpaceOnUse">`,
    `<path d="M1 0 H0 V1" fill="none" stroke="#eef2f7" stroke-width="0.08"/>`,
    `</pattern>`,
    `<pattern id="flow-grid-major" width="10" height="10" patternUnits="userSpaceOnUse">`,
    `<rect width="10" height="10" fill="url(#flow-grid-minor)"/>`,
    `<path d="M10 0 H0 V10" fill="none" stroke="#dbe3ee" stroke-width="0.14"/>`,
    `</pattern>`,
    `</defs>`,
    `<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`,
    `<rect x="0" y="0" width="${W}" height="${H}" fill="url(#flow-grid-major)"/>`,
    `<rect x="0.15" y="0.15" width="${W - 0.3}" height="${H - 0.3}" fill="none" stroke="#94a3b8" stroke-width="0.3"/>`,
  ];
}

/** 组环墙与门（世界坐标） */
function groupLayer(view: WorldView): string[] {
  const out: string[] = [];
  for (const g of view.groups) {
    out.push(
      `<g data-group-id="${escapeXml(g.id)}">`,
      `<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="1.1" ry="1.1" fill="#f1f5ff" fill-opacity="0.55" stroke="#6366f1" stroke-width="0.5" stroke-dasharray="1.4 1.0"/>`,
      `<text x="${g.x + 0.8}" y="${g.y + 1.9}" font-size="1.5" fill="#4338ca">${escapeXml(g.id)} ${escapeXml(g.title)}</text>`,
      `</g>`,
    );
  }
  for (const geo of view.gateGeos.values()) {
    out.push(
      `<g data-gate-id="${escapeXml(geo.gate.id)}" data-group-id="${escapeXml(geo.gate.groupId)}">`,
      `<rect x="${geo.point.x - 0.55}" y="${geo.point.y - 0.55}" width="1.1" height="1.1" fill="#fef3c7" stroke="#b45309" stroke-width="0.28"/>`,
      `<line x1="${geo.inward.x}" y1="${geo.inward.y}" x2="${geo.outward.x}" y2="${geo.outward.y}" stroke="#b45309" stroke-width="0.22" stroke-dasharray="0.7 0.6"/>`,
      `<text x="${geo.point.x + 0.7}" y="${geo.point.y - 0.7}" font-size="1.15" fill="#92400e">${escapeXml(geo.gate.id)}</text>`,
      `</g>`,
    );
  }
  return out;
}

function nodeLayer(view: WorldView): string[] {
  const out: string[] = [];
  for (const n of view.nodes) {
    if (n.id.startsWith('__fold__')) continue; // 折叠组实体矩形单独绘制
    const fit = fitNodeTitle(n.title, n.w, n.h);
    const titleTransform = fit.vertical ? ` transform="rotate(-90 ${n.x + n.w / 2} ${n.y + n.h / 2})"` : '';
    out.push(
      `<g data-node-id="${escapeXml(n.id)}">`,
      `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="0.9" ry="0.9" fill="#ffffff" stroke="#334155" stroke-width="0.45"/>`,
      `<text x="${n.x + 0.8}" y="${n.y + 1.9}" font-size="1.35" fill="#94a3b8">${escapeXml(n.id)}</text>`,
      `<text x="${n.x + n.w / 2}" y="${n.y + n.h / 2 + (fit.vertical ? 0 : 0.9)}" font-size="${fit.fontSize.toFixed(2)}" fill="#0f172a" ` +
        `text-anchor="middle" dominant-baseline="central" stroke="#ffffff" stroke-width="${titleHaloWidth(fit.fontSize).toFixed(2)}" paint-order="stroke"${titleTransform}>${escapeXml(n.title)}</text>`,
      `</g>`,
    );
  }
  return out;
}

function portLayer(view: WorldView): string[] {
  const out: string[] = [];
  for (const p of view.ports) {
    const v = [{ dx: 1, dy: 0 }, { dx: 0, dy: 1 }, { dx: -1, dy: 0 }, { dx: 0, dy: -1 }][p.dir];
    out.push(
      `<g data-port-id="${escapeXml(p.id)}">`,
      `<line x1="${p.x}" y1="${p.y}" x2="${p.x + v.dx * 1.15}" y2="${p.y + v.dy * 1.15}" stroke="#0f172a" stroke-width="0.28" stroke-linecap="round"/>`,
      `<circle cx="${p.x}" cy="${p.y}" r="0.62" fill="#ffffff" stroke="#0f172a" stroke-width="0.32"/>`,
      `</g>`,
    );
  }
  return out;
}

/** 全展开稿（mode 可省略，兼容两参调用） */
export function buildSvgDocument(doc: ProjectDoc, entries: readonly ExportPathEntry[], mode?: 'expanded'): string;
/** 折叠视图稿（entries 被忽略，路径取自 foldedRuntimes） */
export function buildSvgDocument(
  doc: ProjectDoc,
  entries: readonly ExportPathEntry[],
  mode: 'folded',
  foldedRuntimes: Record<string, FoldedRuntime>,
): string;
export function buildSvgDocument(
  doc: ProjectDoc,
  entries: readonly ExportPathEntry[],
  mode: 'expanded' | 'folded' = 'expanded',
  foldedRuntimes?: Record<string, FoldedRuntime>,
): string {
  const W = doc.width;
  const H = doc.height;
  const out: string[] = [];
  out.push(
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W * 4}" height="${H * 4}" viewBox="0 0 ${W} ${H}" ` +
      `data-project="${escapeXml(doc.name)}" data-export-mode="${mode}" ` +
      `font-family="ui-sans-serif, system-ui, -apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif">`,
    `<title>${escapeXml(doc.name)}（${mode === 'folded' ? '折叠视图稿' : '全展开稿'}）</title>`,
    ...gridDefs(W, H),
  );

  const view = worldView(doc);

  if (mode === 'expanded') {
    const entryByRel = new Map(entries.map((e) => [e.relationId, e.path]));
    for (const rel of doc.relations) {
      const path = entryByRel.get(rel.id);
      const source = view.ports.find((p) => p.id === rel.sourcePortId);
      const target = view.ports.find((p) => p.id === rel.targetPortId);
      if (!path || !source || !target) {
        throw new ExportBlockedError(`关系 ${rel.id} 缺少已确认门控路径，不能导出`);
      }
      const check = verifyGatedRouteLegality(path.points, {
        W,
        H,
        penalty: doc.turnPenalty,
        nodes: view.nodes,
        groups: view.groups,
        gateGeos: [...view.gateGeos.values()],
        source,
        target,
        ports: view.ports,
      });
      if (!check.ok) throw new ExportBlockedError(`关系 ${rel.id} 门控路径复核失败：${check.reason}`);
    }
    out.push(...groupLayer(view));

    for (const rel of doc.relations) {
      const path = entryByRel.get(rel.id)!;
      const mid = midpointAlong(path.points);
      out.push(
        `<g data-relation-id="${escapeXml(rel.id)}" data-source-port="${escapeXml(rel.sourcePortId)}" data-target-port="${escapeXml(rel.targetPortId)}">`,
        `<polyline points="${pointsAttr(path.points)}" fill="none" stroke="#1d4ed8" stroke-width="0.5" ` +
          `stroke-linecap="round" stroke-linejoin="round" marker-end="url(#flow-arrow)" opacity="0.92"/>`,
        `<text x="${mid.x}" y="${mid.y - 0.9}" font-size="1.7" fill="#1e40af" text-anchor="middle" ` +
          `stroke="#ffffff" stroke-width="0.55" paint-order="stroke">${escapeXml(rel.id)}</text>`,
        `</g>`,
      );
    }
    out.push(...nodeLayer(view), ...portLayer(view));
  } else {
    const runtimes = foldedRuntimes ?? {};
    // 折叠视图几何：折叠组实体化（在 foldRouting 中已验证），这里直接用运行时保存的折线
    const planned = planFoldedRoutes(doc);
    out.push(...groupLayer(planned.routingView));

    // 折叠组实体矩形 + 代理端点
    for (const gid of planned.folded.foldedRootIds) {
      const g = view.groups.find((q) => q.id === gid)!;
      out.push(
        `<g data-folded-group="${escapeXml(gid)}">`,
        `<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="1.1" ry="1.1" fill="#e0e7ff" fill-opacity="0.75" stroke="#4338ca" stroke-width="0.6"/>`,
        `<text x="${g.x + g.w / 2}" y="${g.y + 1.9}" font-size="1.6" fill="#312e81" text-anchor="middle">${escapeXml(g.id)} ${escapeXml(g.title)}（折叠）</text>`,
        `</g>`,
      );
    }

    for (const route of planned.routes) {
      const rt = runtimes[route.plan.relationId];
      if (!rt || rt.phase !== 'confirmed' || !rt.route) {
        throw new ExportBlockedError(`折叠关系 ${route.plan.relationId} 缺少当前版本确认的重布线路径`);
      }
      const mid = midpointAlong(rt.route.points);
      const proxyAttrs = [
        route.sourceProxy ? `data-source-proxy-port="${escapeXml(route.sourceProxy.originalPortId)}" data-source-gate="${escapeXml(route.sourceGateId ?? '')}"` : '',
        route.targetProxy ? `data-target-proxy-port="${escapeXml(route.targetProxy.originalPortId)}" data-target-gate="${escapeXml(route.targetGateId ?? '')}"` : '',
      ].join(' ');
      out.push(
        `<g data-relation-id="${escapeXml(route.plan.relationId)}" data-source-port="${escapeXml(route.plan.sourcePortId)}" ` +
          `data-target-port="${escapeXml(route.plan.targetPortId)}" ${proxyAttrs}>`,
        `<polyline points="${pointsAttr(rt.route.points)}" fill="none" stroke="#1d4ed8" stroke-width="0.5" ` +
          `stroke-linecap="round" stroke-linejoin="round" marker-end="url(#flow-arrow)" opacity="0.92"/>`,
        `<text x="${mid.x}" y="${mid.y - 0.9}" font-size="1.7" fill="#1e40af" text-anchor="middle" ` +
          `stroke="#ffffff" stroke-width="0.55" paint-order="stroke">${escapeXml(route.plan.relationId)}</text>`,
        `</g>`,
      );
      // 代理端点标记
      for (const proxy of [route.sourceProxy, route.targetProxy]) {
        if (!proxy) continue;
        const pt = proxy.side === 'source' ? rt.route.sourceProxy?.point : rt.route.targetProxy?.point;
        if (!pt) continue;
        out.push(
          `<g data-proxy-relation="${escapeXml(route.plan.relationId)}" data-proxy-side="${proxy.side}" data-original-port="${escapeXml(proxy.originalPortId)}">`,
          `<rect x="${pt.x - 0.7}" y="${pt.y - 0.7}" width="1.4" height="1.4" fill="#fde68a" stroke="#b45309" stroke-width="0.3"/>`,
          `</g>`,
        );
      }
    }
    out.push(...nodeLayer(planned.routingView), ...portLayer(planned.routingView));
  }

  out.push(`</svg>`);
  return out.join('\n');
}

/** 触发浏览器下载 */
export function downloadSvg(filename: string, svg: string): void {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function safeFileName(name: string): string {
  return (
    name
      .trim()
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .slice(0, 40) || 'flow-project'
  );
}
