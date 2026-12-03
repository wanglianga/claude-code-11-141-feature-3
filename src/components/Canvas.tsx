/**
 * SVG 画布：模型坐标 → 屏幕变换（zoom/tx/ty）只影响呈现。
 * 组特性渲染：
 * - 节点/端口/组全部按世界坐标绘制（文档存父组局部坐标，worldView 统一换算）；
 * - 组以虚线环墙呈现，门以琥珀方块+法向短段呈现；折叠组实体化为实心容器并隐藏后代；
 * - 折叠时跨组关系改由 foldedRuntimes 的代理折线呈现，代理方块带稳定真实端点提示；
 * - 组标题栏提供折叠/展开按钮，组体可整体拖动（子孙局部坐标不变）。
 */
import { useEffect, useRef, useState } from 'react';
import { DIRS, Pt } from '../types';
import { distanceToPolyline, validatePort } from '../geometry/grid';
import { polylineMidpoint } from '../geometry/labels';
import { fitNodeTitle, titleHaloWidth } from '../geometry/textFit';
import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';
import { deriveFoldedView } from '../geometry/groups';

interface CanvasProps {
  store: ProjectStore;
}

interface WindowDrag {
  onMove: (e: PointerEvent) => void;
  onEnd: (e: PointerEvent) => void;
}

function attachWindowDrag({ onMove, onEnd }: WindowDrag): void {
  const move = (e: PointerEvent) => onMove(e);
  const up = (e: PointerEvent) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    onEnd(e);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 16;
const HIT_TOL_PX = 8;

export default function Canvas({ store }: CanvasProps) {
  useStore(store);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const fittedRef = useRef(false);

  const [size, setSize] = useState({ w: 1000, h: 700 });
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [connectPoint, setConnectPoint] = useState<Pt | null>(null);
  const [hoverPort, setHoverPort] = useState<string | null>(null);
  const [hoverRel, setHoverRel] = useState<string | null>(null);
  const [draggingKind, setDraggingKind] = useState<'node' | 'group' | null>(null);
  const [blockedMove, setBlockedMove] = useState(false);
  const dragActiveRef = useRef(false);

  const view = store.world();
  const folded = deriveFoldedView(view);
  const hasFold = view.foldedGroups.length > 0;
  const hiddenNodeIds = folded.hiddenNodeIds;
  const worldNodeById = new Map(view.nodes.map((n) => [n.id, n]));
  const worldPortById = new Map(view.ports.map((p) => [p.id, p]));

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const toModel = (clientX: number, clientY: number): Pt => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const v = store.view;
    return { x: (sx - v.tx) / v.zoom, y: (sy - v.ty) / v.zoom };
  };

  const zoomAtScreen = (cx: number, cy: number, nextZoom: number): void => {
    const v = store.view;
    const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, nextZoom));
    const mx = (cx - v.tx) / v.zoom;
    const my = (cy - v.ty) / v.zoom;
    store.setView({ zoom: z, tx: cx - mx * z, ty: cy - my * z });
  };

  const fitView = (): void => {
    const el = wrapRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const pad = 48;
    const z = Math.max(
      ZOOM_MIN,
      Math.min(ZOOM_MAX, Math.min((w - pad * 2) / store.doc.width, (h - pad * 2) / store.doc.height)),
    );
    store.setView({
      zoom: z,
      tx: (w - store.doc.width * z) / 2,
      ty: (h - store.doc.height * z) / 2,
    });
  };

  useEffect(() => {
    if (!fittedRef.current && size.w > 100 && size.h > 100) {
      fittedRef.current = true;
      fitView();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAtScreen(cx, cy, store.view.zoom * factor);
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);

  const portAtClient = (clientX: number, clientY: number, excludeId?: string) => {
    const m = toModel(clientX, clientY);
    const radius = 13 / store.view.zoom;
    let best: (typeof view.ports)[number] | null = null;
    let bestD = radius;
    for (const p of view.ports) {
      if (p.id === excludeId) continue;
      if (hiddenNodeIds.has(p.nodeId)) continue; // 折叠隐藏的端口不可连线
      const d = Math.hypot(p.x - m.x, p.y - m.y);
      if (d <= bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  };

  const edgesAtClient = (clientX: number, clientY: number): string[] => {
    const m = toModel(clientX, clientY);
    const tol = HIT_TOL_PX / store.view.zoom;
    const hits: string[] = [];
    if (hasFold) {
      for (const [relId, rt] of Object.entries(store.foldedRuntimes)) {
        const pts = rt.phase === 'confirmed' ? rt.route?.points : undefined;
        if (pts && distanceToPolyline(m, pts) <= tol) hits.push(relId);
      }
      return hits;
    }
    for (const rel of store.doc.relations) {
      const rt = store.runtimes[rel.id];
      const pts = rt?.phase === 'confirmed' ? rt.path?.points : undefined;
      if (!pts) continue;
      if (distanceToPolyline(m, pts) <= tol) hits.push(rel.id);
    }
    return hits;
  };

  const handleBackgroundClick = (clientX: number, clientY: number): void => {
    const candidates = edgesAtClient(clientX, clientY);
    if (candidates.length === 0) {
      store.select(null);
      return;
    }
    const sel = store.selection;
    if (sel?.kind === 'relation') {
      const idx = candidates.indexOf(sel.id);
      if (idx >= 0) {
        const next = candidates[(idx + 1) % candidates.length];
        store.select({ kind: 'relation', id: next });
        return;
      }
    }
    store.select({ kind: 'relation', id: candidates[0] });
  };

  // ---------- 节点拖动（世界坐标） ----------
  const onNodePointerDown = (e: React.PointerEvent<SVGGElement>, nodeId: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    store.select({ kind: 'node', id: nodeId });
    const wn = worldNodeById.get(nodeId);
    if (!wn) return;
    const startClient = { x: e.clientX, y: e.clientY };
    const startPos = { x: wn.x, y: wn.y };
    let moved = false;
    dragActiveRef.current = true;
    setDraggingKind('node');
    setBlockedMove(false);
    store.beginDrag('node', nodeId);
    attachWindowDrag({
      onMove: (ev) => {
        if (Math.abs(ev.clientX - startClient.x) + Math.abs(ev.clientY - startClient.y) > 3) moved = true;
        const z = store.view.zoom;
        const dx = (ev.clientX - startClient.x) / z;
        const dy = (ev.clientY - startClient.y) / z;
        const ok = store.dragNodeTo(nodeId, startPos.x + dx, startPos.y + dy);
        setBlockedMove(moved && !ok);
      },
      onEnd: () => {
        dragActiveRef.current = false;
        setDraggingKind(null);
        setBlockedMove(false);
        store.endDrag();
      },
    });
  };

  // ---------- 组整体拖动 ----------
  const onGroupPointerDown = (e: React.PointerEvent<SVGGElement>, groupId: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    store.select({ kind: 'group', id: groupId });
    const g = view.groups.find((q) => q.id === groupId);
    if (!g) return;
    const startClient = { x: e.clientX, y: e.clientY };
    const startPos = { x: g.x, y: g.y };
    let moved = false;
    dragActiveRef.current = true;
    setDraggingKind('group');
    setBlockedMove(false);
    store.beginDrag('group', groupId);
    attachWindowDrag({
      onMove: (ev) => {
        if (Math.abs(ev.clientX - startClient.x) + Math.abs(ev.clientY - startClient.y) > 3) moved = true;
        const z = store.view.zoom;
        const ok = store.dragGroupTo(groupId, startPos.x + (ev.clientX - startClient.x) / z, startPos.y + (ev.clientY - startClient.y) / z);
        setBlockedMove(moved && !ok);
      },
      onEnd: () => {
        dragActiveRef.current = false;
        setDraggingKind(null);
        setBlockedMove(false);
        store.endDrag();
      },
    });
  };

  // ---------- 端口连线 ----------
  const onPortPointerDown = (e: React.PointerEvent<SVGGElement>, portId: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const p = worldPortById.get(portId);
    if (!p) return;
    store.select({ kind: 'port', id: portId });
    dragActiveRef.current = true;
    setConnectFrom(portId);
    setConnectPoint(toModel(e.clientX, e.clientY));
    setHoverPort(null);
    attachWindowDrag({
      onMove: (ev) => {
        setConnectPoint(toModel(ev.clientX, ev.clientY));
        const target = portAtClient(ev.clientX, ev.clientY, portId);
        setHoverPort(target?.id ?? null);
      },
      onEnd: (ev) => {
        dragActiveRef.current = false;
        const target = portAtClient(ev.clientX, ev.clientY, portId);
        if (target) store.addRelation(portId, target.id);
        setConnectFrom(null);
        setConnectPoint(null);
        setHoverPort(null);
      },
    });
  };

  const onRootPointerDown = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    const startClient = { x: e.clientX, y: e.clientY };
    const startView = { ...store.view };
    let moved = false;
    dragActiveRef.current = true;
    attachWindowDrag({
      onMove: (ev) => {
        const dx = ev.clientX - startClient.x;
        const dy = ev.clientY - startClient.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        store.setView({ zoom: startView.zoom, tx: startView.tx + dx, ty: startView.ty + dy });
      },
      onEnd: (ev) => {
        dragActiveRef.current = false;
        if (!moved && e.button === 0) handleBackgroundClick(ev.clientX, ev.clientY);
      },
    });
  };

  const onSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>): void => {
    const m = toModel(e.clientX, e.clientY);
    store.setCursorModel({ x: Math.round(m.x), y: Math.round(m.y) });
    if (dragActiveRef.current) return;
    const hits = edgesAtClient(e.clientX, e.clientY);
    const next = hits.length > 0 ? hits[0] : null;
    setHoverRel((prev) => (prev === next ? prev : next));
  };

  const zoomButton = (factor: number) => {
    const el = wrapRef.current;
    if (!el) return;
    zoomAtScreen(el.clientWidth / 2, el.clientHeight / 2, store.view.zoom * factor);
  };

  const { doc } = store;
  const summary = hasFold ? store.foldedSummary() : store.pathSummary();
  const connectSource = connectFrom ? worldPortById.get(connectFrom) ?? null : null;
  const cursorStyle = hoverRel ? 'pointer' : 'default';
  const foldedRootSet = new Set(folded.foldedRootIds);
  const visibleGroupIds = new Set(folded.visibleGroups.map((g) => g.id));

  return (
    <div className="canvas-wrap" ref={wrapRef}>
      <svg
        ref={svgRef}
        className="canvas-svg"
        style={{ cursor: cursorStyle }}
        onPointerDown={onRootPointerDown}
        onPointerMove={onSvgPointerMove}
        onDoubleClick={fitView}
        role="img"
        aria-label="流程图画布"
      >
        <defs>
          <marker id="fo-arrow-blue" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="2.1" markerHeight="2.1" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L10,5 L0,10 Z" fill="#1d4ed8" />
          </marker>
          <marker id="fo-arrow-orange" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="2.1" markerHeight="2.1" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L10,5 L0,10 Z" fill="#ea580c" />
          </marker>
          <marker id="fo-arrow-amber" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="2.1" markerHeight="2.1" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L10,5 L0,10 Z" fill="#d97706" />
          </marker>
          <pattern id="fo-grid-minor" width="1" height="1" patternUnits="userSpaceOnUse">
            <path d="M1 0 H0 V1" fill="none" stroke="#eef2f7" strokeWidth="0.07" />
          </pattern>
          <pattern id="fo-grid-major" width="10" height="10" patternUnits="userSpaceOnUse">
            <rect width="10" height="10" fill="url(#fo-grid-minor)" />
            <path d="M10 0 H0 V10" fill="none" stroke="#dbe3ee" strokeWidth="0.13" />
          </pattern>
        </defs>

        <g transform={`translate(${store.view.tx} ${store.view.ty}) scale(${store.view.zoom})`}>
          <rect x={0} y={0} width={doc.width} height={doc.height} fill="#fbfdff" />
          <rect x={0} y={0} width={doc.width} height={doc.height} fill="url(#fo-grid-major)" />
          <rect x={0.1} y={0.1} width={doc.width - 0.2} height={doc.height - 0.2} fill="none" stroke="#94a3b8" strokeWidth={1.4} vectorEffect="non-scaling-stroke" />

          {/* 组环墙层（折叠根组以实心样式另画） */}
          {folded.visibleGroups.map((g) => {
            const selected = store.selection?.kind === 'group' && store.selection.id === g.id;
            const isFoldedRoot = foldedRootSet.has(g.id);
            return (
              <g
                key={g.id}
                className="group-shape"
                onPointerDown={(e) => onGroupPointerDown(e, g.id)}
                style={{ cursor: draggingKind === 'group' ? (blockedMove ? 'not-allowed' : 'grabbing') : 'grab' }}
              >
                <rect
                  x={g.x}
                  y={g.y}
                  width={g.w}
                  height={g.h}
                  rx={1.2}
                  ry={1.2}
                  fill={isFoldedRoot ? '#e0e7ff' : '#f1f5ff'}
                  fillOpacity={isFoldedRoot ? 0.85 : 0.5}
                  stroke={selected ? '#ea580c' : '#6366f1'}
                  strokeWidth={selected ? 2.4 : 1.6}
                  strokeDasharray={isFoldedRoot ? undefined : '5 3'}
                  vectorEffect="non-scaling-stroke"
                />
                <text x={g.x + 0.8} y={g.y + 1.9} fontSize={1.5} fill="#4338ca" pointerEvents="none">
                  {g.id} {g.title}{isFoldedRoot ? '（折叠）' : ''}
                </text>
                <g
                  className="fold-toggle"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                  }}
                  onPointerUp={(e) => {
                    e.stopPropagation();
                    store.toggleFold(g.id);
                  }}
                >
                  <rect x={g.x + g.w - 3.2} y={g.y + 0.4} width={2.6} height={2.2} rx={0.4} fill="#ffffff" stroke="#6366f1" strokeWidth={0.25} />
                  <text x={g.x + g.w - 1.9} y={g.y + 2.05} fontSize={1.6} fill="#4338ca" textAnchor="middle">
                    {isFoldedRoot ? '+' : '−'}
                  </text>
                  <title>{isFoldedRoot ? '展开组（恢复内部节点与原始端口路由）' : '折叠组（隐藏内部节点，边界显示代理端点）'}</title>
                </g>
              </g>
            );
          })}

          {/* 门标记（仅可见组；折叠根组实体化后其门不单独绘制） */}
          {[...view.gateGeos.values()]
            .filter((geo) => visibleGroupIds.has(geo.gate.groupId) && !foldedRootSet.has(geo.gate.groupId))
            .map((geo) => {
            const selected = store.selection?.kind === 'group' && store.selection.id === geo.gate.groupId;
            return (
              <g key={geo.gate.id} className="gate-marker" pointerEvents="none">
                <rect x={geo.point.x - 0.55} y={geo.point.y - 0.55} width={1.1} height={1.1} fill="#fef3c7" stroke={selected ? '#ea580c' : '#b45309'} strokeWidth={0.3} />
                <line x1={geo.inward.x} y1={geo.inward.y} x2={geo.outward.x} y2={geo.outward.y} stroke="#b45309" strokeWidth={0.25} strokeDasharray="0.7 0.6" />
                <title>{`门 ${geo.gate.id}（组 ${geo.gate.groupId} 边${['E', 'S', 'W', 'N'][geo.gate.edge]} along=${geo.gate.along}）：只允许法向直穿`}</title>
              </g>
            );
          })}

          {/* 关系折线层 */}
          <g className="edge-layer" pointerEvents="none">
            {!hasFold &&
              doc.relations.map((rel) => {
                const rt = store.runtimes[rel.id];
                const path = rt?.phase === 'confirmed' ? rt.path : undefined;
                if (!path) return null;
                const selected = store.selection?.kind === 'relation' && store.selection.id === rel.id;
                const stale = !!rt?.stale;
                const color = selected ? '#ea580c' : stale ? '#d97706' : '#1d4ed8';
                const marker = selected ? 'url(#fo-arrow-orange)' : stale ? 'url(#fo-arrow-amber)' : 'url(#fo-arrow-blue)';
                const pts = path.points.map((p) => `${p.x},${p.y}`).join(' ');
                return (
                  <g key={rel.id}>
                    {selected && <polyline points={pts} fill="none" stroke="#ffffff" strokeWidth={6.5} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" opacity={0.85} />}
                    <polyline points={pts} fill="none" stroke={color} strokeWidth={selected ? 3.4 : 2.4} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" strokeDasharray={stale ? '7 5' : undefined} opacity={stale ? 0.55 : 0.95} markerEnd={marker} />
                  </g>
                );
              })}

            {/* 折叠视图代理折线 */}
            {hasFold &&
              Object.values(store.foldedRuntimes).map((rt) => {
                if (rt.phase !== 'confirmed' || !rt.route) return null;
                const relId = rt.route.plan.relationId;
                const selected = store.selection?.kind === 'relation' && store.selection.id === relId;
                const pts = rt.route.points.map((p) => `${p.x},${p.y}`).join(' ');
                return (
                  <g key={`fold-${relId}`}>
                    {selected && <polyline points={pts} fill="none" stroke="#ffffff" strokeWidth={6.5} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" opacity={0.85} />}
                    <polyline points={pts} fill="none" stroke={selected ? '#ea580c' : '#7c3aed'} strokeWidth={selected ? 3.4 : 2.4} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" markerEnd={selected ? 'url(#fo-arrow-orange)' : 'url(#fo-arrow-blue)'} strokeDasharray="2 2" opacity={0.95} />
                  </g>
                );
              })}

            {/* 代理端点方块（带稳定真实端点提示，不合并关系） */}
            {hasFold &&
              Object.values(store.foldedRuntimes).flatMap((rt) => {
                if (rt.phase !== 'confirmed' || !rt.route) return [];
                return [rt.route.sourceProxy, rt.route.targetProxy].filter((p): p is NonNullable<typeof p> => !!p).map((proxy) => {
                  const pt = proxy.side === 'source' ? rt.route!.sourceProxy!.point : rt.route!.targetProxy!.point;
                  return (
                    <g key={`proxy-${rt.route!.plan.relationId}-${proxy.side}`}>
                      <rect x={pt.x - 0.8} y={pt.y - 0.8} width={1.6} height={1.6} fill="#fde68a" stroke="#b45309" strokeWidth={0.32} />
                      <title>{`代理端点（关系 ${rt.route!.plan.relationId} · ${proxy.side === 'source' ? '源' : '目标'}）→ 原始端口 ${proxy.originalPortId} / 节点 ${proxy.originalNodeId}，经门 ${proxy.gateId ?? '?'}`}</title>
                    </g>
                  );
                });
              })}

            {connectSource && connectPoint && (
              <line x1={connectSource.x} y1={connectSource.y} x2={connectPoint.x} y2={connectPoint.y} stroke="#16a34a" strokeWidth={2.4} vectorEffect="non-scaling-stroke" strokeDasharray="7 5" strokeLinecap="round" />
            )}
          </g>

          {/* 节点层（折叠隐藏的不画） */}
          {folded.visibleNodes.map((n) => {
            const selected = store.selection?.kind === 'node' && store.selection.id === n.id;
            const isDragging = draggingKind === 'node';
            const titleFit = fitNodeTitle(n.title, n.w, n.h);
            return (
              <g key={n.id} transform={`translate(${n.x} ${n.y})`} className="node-shape" onPointerDown={(e) => onNodePointerDown(e, n.id)} style={{ cursor: isDragging ? (blockedMove ? 'not-allowed' : 'grabbing') : 'grab' }}>
                <rect width={n.w} height={n.h} rx={0.9} ry={0.9} fill={selected ? '#fff7ed' : '#ffffff'} stroke={selected ? '#ea580c' : blockedMove && isDragging ? '#dc2626' : '#475569'} strokeWidth={selected ? 2.4 : 1.6} vectorEffect="non-scaling-stroke" />
                <text x={0.9} y={1.9} fontSize={1.35} fill="#94a3b8" pointerEvents="none">{n.id}</text>
                <text x={n.w / 2} y={n.h / 2 + (titleFit.vertical ? 0 : 0.7)} fontSize={titleFit.fontSize} fill="#0f172a" textAnchor="middle" dominantBaseline="central" pointerEvents="none" transform={titleFit.vertical ? `rotate(-90 ${n.w / 2} ${n.h / 2})` : undefined} stroke="#ffffff" strokeWidth={titleHaloWidth(titleFit.fontSize)} paintOrder="stroke">
                  {n.title}
                </text>
              </g>
            );
          })}

          {/* 端口层（折叠隐藏节点的端口不画） */}
          {view.ports.filter((p) => !hiddenNodeIds.has(p.nodeId)).map((p) => {
            const owner = worldNodeById.get(p.nodeId);
            const validity = validatePort(p, owner, view.nodes, doc.width, doc.height);
            const invalid = !validity.valid;
            const selected = store.selection?.kind === 'port' && store.selection.id === p.id;
            const isHoverTarget = hoverPort === p.id;
            const blockedRel = doc.relations.some((r) => (r.sourcePortId === p.id || r.targetPortId === p.id) && store.runtimes[r.id]?.phase === 'blocked');
            const accent = invalid || blockedRel ? '#dc2626' : selected ? '#ea580c' : '#0f172a';
            const dv = DIRS[p.dir];
            return (
              <g key={p.id} className="port-marker" onPointerDown={(e) => onPortPointerDown(e, p.id)} style={{ cursor: 'crosshair' }}>
                <circle cx={p.x} cy={p.y} r={13 / store.view.zoom} fill="transparent" pointerEvents="all" />
                <line x1={p.x} y1={p.y} x2={p.x + dv.dx * 1.15} y2={p.y + dv.dy * 1.15} stroke={accent} strokeWidth={1.5} vectorEffect="non-scaling-stroke" strokeLinecap="round" pointerEvents="none" />
                <circle cx={p.x} cy={p.y} r={0.62} fill={invalid || blockedRel ? '#fee2e2' : '#ffffff'} stroke={accent} strokeWidth={1.7} vectorEffect="non-scaling-stroke" pointerEvents="none" />
                {isHoverTarget && <circle cx={p.x} cy={p.y} r={1.5} fill="none" stroke="#16a34a" strokeWidth={2.2} vectorEffect="non-scaling-stroke" pointerEvents="none" />}
                {selected && !isHoverTarget && <circle cx={p.x} cy={p.y} r={1.15} fill="none" stroke="#ea580c" strokeWidth={1.8} vectorEffect="non-scaling-stroke" pointerEvents="none" />}
                <title>{`${p.id}（${owner?.title ?? p.nodeId}）朝${dv.label}出线${invalid ? `；无效：${validity.reason}` : ''}`}</title>
              </g>
            );
          })}

          {/* 阻断徽标 */}
          <g className="label-layer" pointerEvents="none">
            {doc.relations.map((rel) => {
              const rt = store.runtimes[rel.id];
              const selected = store.selection?.kind === 'relation' && store.selection.id === rel.id;
              const hovered = hoverRel === rel.id;
              if (rt?.phase === 'blocked') {
                const s = worldPortById.get(rel.sourcePortId);
                const t = worldPortById.get(rel.targetPortId);
                if (!s || !t) return null;
                const mid = { x: (s.x + t.x) / 2, y: (s.y + t.y) / 2 };
                return <Chip key={`chip-${rel.id}`} at={mid} text={`阻断 ${rel.id}`} tone="red" title={rt.reason ?? '无解'} />;
              }
              const path = rt?.phase === 'confirmed' ? rt.path : undefined;
              if (!path || hasFold) return null;
              if (!selected && !hovered && !rt.stale) return null;
              const mid = polylineMidpoint(path.points);
              const text = rt.stale ? '待重算' : selected ? `${rel.id} · 代价${path.cost} · 长${path.length} · 转${path.turns}` : rel.id;
              return <Chip key={`chip-${rel.id}`} at={mid} text={text} tone={rt.stale ? 'amber' : selected ? 'orange' : 'blue'} title={rt.stale ? '文档已变化，路径正在重新求解' : `关系 ${rel.id}`} />;
            })}
          </g>
        </g>
      </svg>

      <div className="canvas-hint">
        <span><b>拖框/组</b> 移动（组整体平移，连线自动重路由）</span>
        <span><b>点组右上角 −/+</b> 折叠/展开 · <b>拖端口</b> 建立关系</span>
        <span><b>点折线</b> 容差选中轮选 · <b>滚轮</b> 缩放 · <b>拖空白</b> 平移</span>
      </div>

      {summary.total > 0 && (summary.blocked > 0 || summary.solving > 0 || summary.stale > 0) && (
        <div className={`canvas-banner ${summary.blocked > 0 ? 'is-error' : 'is-warn'}`}>
          {summary.blocked > 0 && <span>⛔ {summary.blocked} 条关系阻断（无可用门或被隔断，保留关系不画穿墙线）</span>}
          {(summary.solving > 0 || summary.stale > 0) && <span>↻ {summary.solving + summary.stale} 条路径待重算/求解中，完成前禁止导出</span>}
        </div>
      )}

      {doc.nodes.length === 0 && (
        <div className="canvas-empty">
          <p>画布还是空的</p>
          <button className="btn primary" onClick={() => store.addNode()}>＋ 添加第一个矩形节点</button>
        </div>
      )}

      <div className="zoom-controls">
        <button className="zoom-btn" onClick={() => zoomButton(1 / 1.2)} title="缩小">−</button>
        <button className="zoom-label" title="恢复 100%" onClick={() => { const el = wrapRef.current; if (el) zoomAtScreen(el.clientWidth / 2, el.clientHeight / 2, 1); }}>
          {Math.round(store.view.zoom * 100)}%
        </button>
        <button className="zoom-btn" onClick={() => zoomButton(1.2)} title="放大">＋</button>
        <button className="zoom-btn" onClick={fitView} title="适应画布（双击空白）">⤢</button>
      </div>
    </div>
  );
}

function Chip({ at, text, tone, title }: { at: Pt; text: string; tone: 'red' | 'amber' | 'orange' | 'blue'; title?: string }) {
  const fontSize = text.length > 8 ? 1.5 : 1.7;
  const width = text.length * fontSize * 0.92 + 1.6;
  const height = fontSize * 1.75;
  const palette = {
    red: { fill: '#fef2f2', stroke: '#dc2626', text: '#b91c1c' },
    amber: { fill: '#fffbeb', stroke: '#d97706', text: '#92400e' },
    orange: { fill: '#fff7ed', stroke: '#ea580c', text: '#9a3412' },
    blue: { fill: '#eff6ff', stroke: '#1d4ed8', text: '#1e40af' },
  }[tone];
  return (
    <g transform={`translate(${at.x} ${at.y})`}>
      <title>{title}</title>
      <rect x={-width / 2} y={-height / 2} width={width} height={height} rx={0.5} ry={0.5} fill={palette.fill} stroke={palette.stroke} strokeWidth={0.22} />
      <text x={0} y={0.05} fontSize={fontSize} fill={palette.text} textAnchor="middle" dominantBaseline="central">{text}</text>
    </g>
  );
}
