import { useState } from 'react';
import { BenchmarkStage } from '../geometry/benchmark';
import { GroupBenchmarkReport, runGroupBenchmark } from '../geometry/groupBenchmark';
import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';

export default function BenchmarkPanel({ store }: { store: ProjectStore }) {
  useStore(store);
  const report = store.benchmark;
  const [groupReport, setGroupReport] = useState<GroupBenchmarkReport | null>(null);
  const [groupRunning, setGroupRunning] = useState(false);

  const runGroup = () => {
    setGroupRunning(true);
    // 让按钮状态先渲染
    setTimeout(() => {
      try {
        setGroupReport(runGroupBenchmark());
      } finally {
        setGroupRunning(false);
      }
    }, 30);
  };

  return (
    <div className="panel-body benchmark-panel">
      <p className="hint">
        同一图：两个框之间三块挡板。先在紧凑小图上让<b>压缩直角可见图</b>与
        <b>小图整格参考 Dijkstra</b> 对拍最优代价；再扩出 420×220 远侧空白；
        最后平移中间挡板并记录图准备、状态展开与拖动后重建工作量。
      </p>
      <button className="btn primary block" disabled={store.benchRunning} onClick={() => void store.runBenchmarkAction()}>
        {store.benchRunning ? '正在运行基准…' : report ? '重新运行基准对照' : '运行基准对照（浏览器内）'}
      </button>

      {report && (
        <>
          <h3 className="inspect-heading">各阶段最优代价</h3>
          <div className="stage-cards">
            {report.stages.map((s) => (
              <StageCard key={s.stageId} stage={s} />
            ))}
          </div>

          <h3 className="inspect-heading">罚值扫描（小图，双算法代价一致）</h3>
          <table className="bench-table">
            <thead>
              <tr><th>P</th><th>参考代价</th><th>选定代价</th><th>长度</th><th>转向</th><th>一致</th></tr>
            </thead>
            <tbody>
              {report.penaltySweep.map((r) => (
                <tr key={r.penalty}>
                  <td>{r.penalty}</td>
                  <td>{r.referenceCost}</td>
                  <td><b>{r.chosenCost}</b></td>
                  <td>{r.chosenLength}</td>
                  <td>{r.chosenTurns}</td>
                  <td>{r.match ? <span className="badge ok">✓</span> : <span className="badge err">✗</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3 className="inspect-heading">结论（实测）</h3>
          <ul className="conclusion-list">
            {report.conclusions.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
          <p className="hint">
            命令行复现并写出完整 JSON 报告：<code>npm run benchmark</code> → <code>benchmark/report.json</code>。
          </p>
        </>
      )}

      <h3 className="inspect-heading">组门控基准（两层嵌套 · 每层两门 · 近障碍）</h3>
      <p className="hint">
        门控整格参考、门控压缩可见图、区域门距离表三路对拍；随后只改最内组一块障碍，
        记录准备量、区域展开、接口表大小与逐区域失效传播（未改区域不重算）。
      </p>
      <button className="btn block" disabled={groupRunning} onClick={runGroup}>
        {groupRunning ? '正在运行组基准…' : groupReport ? '重新运行组门控基准' : '运行组门控基准'}
      </button>
      {groupReport && (
        <>
          <table className="bench-table">
            <thead>
              <tr><th>阶段</th><th>整格参考</th><th>压缩可见图</th><th>区域表组合</th><th>穿门</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>初始</td>
                <td>{groupReport.initial.referenceCost}</td>
                <td>{groupReport.initial.visibilityCost}</td>
                <td>{groupReport.initial.regionCost}</td>
                <td className="mono">{groupReport.initial.gatesUsed.join('→')}</td>
              </tr>
              <tr>
                <td>改最内组障碍后</td>
                <td>{groupReport.afterInnerObstacle.referenceCost}</td>
                <td>{groupReport.afterInnerObstacle.visibilityCost}</td>
                <td>{groupReport.afterInnerObstacle.regionCost}</td>
                <td className="mono">{groupReport.afterInnerObstacle.gatesUsed.join('→')}</td>
              </tr>
            </tbody>
          </table>
          <h3 className="inspect-heading">区域接口表与失效传播（方向化表项）</h3>
          <table className="bench-table">
            <thead>
              <tr><th>区域</th><th>终端</th><th>表项数（初始）</th><th>表项数（改后）</th><th>改后状态</th></tr>
            </thead>
            <tbody>
              {groupReport.afterInnerObstacle.regionTables.map((t) => {
                const before = groupReport.initial.regionTables.find((q) => q.region === t.region);
                return (
                  <tr key={t.region}>
                    <td>{t.region}</td>
                    <td>{t.terminals}</td>
                    <td>{before?.entryCount ?? '—'}</td>
                    <td>{t.entryCount}</td>
                    <td>
                      {t.rebuilt ? (
                        <span className="badge warn">重建</span>
                      ) : (
                        <span className="badge ok">复用（未重算）</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="hint">
            图准备：{groupReport.preparation.graphVertices} 顶点 / {groupReport.preparation.graphEdges} 压缩段 / {groupReport.preparation.buildMs.toFixed(2)} ms；
            三算法一致 <b>{groupReport.costAgreement ? '✓' : '✗'}</b>，未改区域全部复用 <b>{groupReport.untouchedRegionsReused ? '✓' : '✗'}</b>。
          </p>
          <ul className="conclusion-list">
            {groupReport.conclusions.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function StageCard({ stage }: { stage: BenchmarkStage }) {
  const ch = stage.chosen;
  const ref = stage.reference;
  return (
    <div className="stage-card">
      <div className="stage-head">
        <b>{stage.label}</b>
        <span className={`badge ${stage.costMatch ? 'ok' : 'err'}`}>{stage.costMatch ? '代价一致 ✓' : '不一致 ✗'}</span>
      </div>
      <p className="stage-desc">{stage.description}</p>
      <table className="metric-table">
        <tbody>
          <tr><td>画布</td><td className="mono">{stage.canvas.W}×{stage.canvas.H}</td></tr>
          <tr><td>整格参考最优</td><td>{ref.ok ? `${ref.cost}（长${ref.length}/转${ref.turns}）` : ref.reason}</td></tr>
          <tr><td>压缩图最优</td><td>{ch.ok ? `${ch.cost}（长${ch.length}/转${ch.turns}）` : ch.reason}</td></tr>
          {stage.graphPrep && (
            <tr><td>搜索图准备</td><td>顶点 {stage.graphPrep.vertices} · 压缩段 {stage.graphPrep.edges} · {stage.graphPrep.buildMs.toFixed(2)} ms</td></tr>
          )}
          {ch.metrics && (
            <tr><td>压缩搜索展开</td><td>状态 {ch.metrics.statesExpanded} · 松弛 {ch.metrics.relaxations} · 入堆 {ch.metrics.pushes} · 搜索 {ch.metrics.searchMs.toFixed(2)} ms</td></tr>
          )}
          {stage.expandedReference?.metrics && (
            <tr><td>大画布整格参考</td><td>网格点 {stage.expandedReference.metrics.gridCells} · 展开 {stage.expandedReference.metrics.statesExpanded} 状态</td></tr>
          )}
          {stage.dragUpdate && (
            <>
              <tr><td>拖动更新</td><td className="mono">挡板 {stage.dragUpdate.baffleBefore.x},{stage.dragUpdate.baffleBefore.y} → {stage.dragUpdate.baffleAfter.x},{stage.dragUpdate.baffleAfter.y}（Δ{stage.dragUpdate.delta.x}, {stage.dragUpdate.delta.y}）</td></tr>
              <tr><td>重建工作量</td><td>图 {stage.dragUpdate.graphBefore.vertices}V/{stage.dragUpdate.graphBefore.edges}E → {stage.dragUpdate.graphAfter.vertices}V/{stage.dragUpdate.graphAfter.edges}E（ΔV {stage.dragUpdate.vertexDelta}，ΔE {stage.dragUpdate.edgeDelta}），{stage.dragUpdate.rebuildMs.toFixed(3)} ms；重解展开 {stage.dragUpdate.reSolve.statesExpanded} 状态</td></tr>
            </>
          )}
          {stage.blankInvariantMatch !== undefined && (
            <tr><td>空白不变性</td><td>{stage.blankInvariantMatch ? '远侧空白不改变最优代价 ✓' : '空白改变了代价 ✗'}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
