/**
 * 路径求解引擎：订阅 Store 的文档修订（revision），按“求解输入版本”批量求解。
 *
 * 两套路由分别保存、分别绑定版本：
 *  - 全展开门控路由 runtimes：世界视图上的压缩门控图，关系绑定原始端口；
 *  - 折叠视图路由 foldedRuntimes：折叠可见图上的代理端点多源重布线。
 *
 * 版本绑定与过期防护：
 * - 每次文档修订产生新的几何指纹 key（折叠另有 foldKey）；引擎以 debounce(0) 调度一批作业；
 * - 每批构建一次门控压缩图（按当前世界视图），各关系在同一图上求解；
 * - VersionedBatch 用 epoch 让被新批次取代的旧批次即使晚到也整体丢弃；
 * - 区域门距离表（可选分块路径）按区域几何 key 缓存：局部子组改动只使相关区域失效，
 *   未改区域表原样复用，表项携带入出方向与转向，旧 key 的表不可能命中新结构；
 * - 提交时再次校验 key/foldKey，并对结果做独立门控合法性复核；
 * - 无解关系进入 blocked 并保留关系与阻断原因，绝不产生穿墙/穿边界路径。
 */
import { ProjectStore, PathRuntime, FoldedRuntime } from './store';
import { ProjectDoc } from '../types';
import { worldView } from '../geometry/groups';
import {
  GatedCompressedGraph,
  buildGatedCompressedGraph,
  gatesUsedByRoute,
  solveGatedOnGraph,
  verifyGatedRouteLegality,
} from '../geometry/gateSolver';
import { RouteResult } from '../geometry/solver-types';
import { docGeometryKey } from './docUtils';
import { BatchJob, VersionedBatch, yieldToMacrotask } from './coordinator';
import { planFoldedRoutes } from '../geometry/foldRouting';
import {
  RegionSolveReport,
  RegionTableCache,
  solveWithRegionTables,
} from '../geometry/regionTables';

interface EngineJobInput {
  W: number;
  H: number;
  penalty: number;
  relationId: string;
  sourceId: string;
  targetId: string;
  graph: GatedCompressedGraph;
}

type EngineJob = BatchJob<EngineJobInput>;

export interface RegionCacheSnapshot {
  cachedRegions: string[];
  lastReports: Array<{ region: string; rebuilt: boolean; terminals: number; entryCount: number; freeCells: number; statesExpanded: number }>;
}

export class PathEngine {
  private runner: VersionedBatch<EngineJobInput, RouteResult>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: () => void;
  private lastRevision = -1;
  private disposed = false;
  /** 区域门距离表缓存：跨批次存活，按区域几何 key 自动失效/复用 */
  private regionCache = new RegionTableCache();
  private lastRegionReports: RegionCacheSnapshot['lastReports'] = [];

  constructor(private readonly store: ProjectStore) {
    this.runner = new VersionedBatch<EngineJobInput, RouteResult>(
      async (job) => {
        await yieldToMacrotask(); // 拖动产生的更新可在此期间取代本批次
        const doc = this.store.doc;
        const view = worldView(doc);
        const source = view.ports.find((p) => p.id === job.input.sourceId);
        const target = view.ports.find((p) => p.id === job.input.targetId);
        if (!source || !target) {
          return {
            ok: false,
            reason: `关系 ${job.input.relationId} 的端点端口缺失（数据不一致）`,
            metrics: { algorithm: 'visibility', buildMs: 0, searchMs: 0, statesExpanded: 0, relaxations: 0, pushes: 0 },
          };
        }
        return solveGatedOnGraph(job.input.graph, {
          W: job.input.W,
          H: job.input.H,
          penalty: job.input.penalty,
          nodes: view.nodes,
          groups: view.groups,
          gateGeos: [...view.gateGeos.values()],
          source,
          target,
          ports: view.ports,
        });
      },
      (job, result) => this.commit(job, result),
    );
    this.unsubscribe = store.subscribe(() => {
      if (store.revision !== this.lastRevision) {
        this.lastRevision = store.revision;
        this.schedule();
      }
    });
  }

  start(): void {
    this.lastRevision = this.store.revision;
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
  }

  /** 区域表缓存快照（失效传播观察：哪些区域重建、哪些复用、表多大） */
  regionCacheSnapshot(): RegionCacheSnapshot {
    return { cachedRegions: this.regionCache.cachedRegions, lastReports: this.lastRegionReports };
  }

  /** 用区域门距离表组合求解一条关系（分块路径；与整体搜索对拍用） */
  solveViaRegionTables(relationId: string): RegionSolveReport | null {
    const doc = this.store.doc;
    const rel = doc.relations.find((r) => r.id === relationId);
    if (!rel) return null;
    const view = worldView(doc);
    const source = view.ports.find((p) => p.id === rel.sourcePortId);
    const target = view.ports.find((p) => p.id === rel.targetPortId);
    if (!source || !target) return null;
    const report = solveWithRegionTables(view, source, target, doc.turnPenalty, this.regionCache);
    this.lastRegionReports = report.regionTables;
    return report;
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runBatch();
    }, 0);
  }

  private runBatch(): void {
    if (this.disposed) return;
    const doc: ProjectDoc = this.store.doc;
    const key = docGeometryKey(doc);
    const view = worldView(doc);

    const jobs: EngineJob[] = [];
    for (const rel of doc.relations) {
      let rt: PathRuntime | undefined = this.store.runtimes[rel.id];
      if (!rt) {
        rt = { phase: 'solving', settledKey: null, currentKey: key, stale: false };
        this.store.runtimes[rel.id] = rt;
      }
      rt.currentKey = key;
      rt.stale = rt.settledKey !== key;
      if (rt.settledKey === key) continue;

      const source = view.ports.find((p) => p.id === rel.sourcePortId);
      const target = view.ports.find((p) => p.id === rel.targetPortId);
      if (!source || !target) {
        rt.phase = 'blocked';
        rt.reason = '关系的端点端口缺失（数据不一致）';
        rt.path = undefined;
        rt.settledKey = key;
        continue;
      }
      jobs.push({
        id: rel.id,
        key,
        input: {
          W: doc.width,
          H: doc.height,
          penalty: doc.turnPenalty,
          relationId: rel.id,
          sourceId: rel.sourcePortId,
          targetId: rel.targetPortId,
          graph: undefined as unknown as GatedCompressedGraph,
        },
      });
    }

    // 折叠视图重布线（同步派生 + 求解；同样受版本指纹守卫）
    this.runFoldedBatch(doc);

    if (jobs.length > 0) {
      const graph = buildGatedCompressedGraph(view);
      for (const job of jobs) job.input.graph = graph;
      this.runner.request(jobs);
    }
  }

  private runFoldedBatch(doc: ProjectDoc): void {
    const foldKey = this.store.foldKey();
    if (doc.foldedGroups.length === 0) {
      this.store.foldedRuntimes = {};
      return;
    }
    let planned;
    try {
      planned = planFoldedRoutes(doc);
    } catch (err) {
      this.setNoticeFoldError(err);
      return;
    }
    for (const route of planned.routes) {
      let rt: FoldedRuntime | undefined = this.store.foldedRuntimes[route.plan.relationId];
      if (!rt) {
        rt = { phase: 'solving', settledKey: null, stale: false };
        this.store.foldedRuntimes[route.plan.relationId] = rt;
      }
      rt.stale = rt.settledKey !== foldKey;
      if (rt.settledKey === foldKey) continue;
      if (route.ok) {
        rt.phase = 'confirmed';
        rt.route = route;
        rt.reason = undefined;
      } else {
        rt.phase = 'blocked';
        rt.route = undefined;
        rt.reason = route.reason;
      }
      rt.settledKey = foldKey;
      rt.stale = false;
    }
    // 清理已变为纯内部/已删除关系的折叠运行时
    const visibleIds = new Set(planned.routes.map((r) => r.plan.relationId));
    for (const id of Object.keys(this.store.foldedRuntimes)) {
      if (!visibleIds.has(id)) delete this.store.foldedRuntimes[id];
    }
  }

  private setNoticeFoldError(err: unknown): void {
    this.store.setNotice(`折叠视图重布线失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }

  private commit(job: EngineJob, result: RouteResult): void {
    const store = this.store;
    // 提交点二次版本守卫：文档已前进则丢弃晚到结果（旧批次/旧表晚到一律不回填）
    if (docGeometryKey(store.doc) !== job.key) return;

    const rt: PathRuntime = store.runtimes[job.id] ?? {
      phase: 'solving',
      settledKey: null,
      currentKey: job.key,
      stale: false,
    };
    store.runtimes[job.id] = rt;
    rt.currentKey = job.key;

    const view = worldView(store.doc);
    const source = view.ports.find((p) => p.id === job.input.sourceId);
    const target = view.ports.find((p) => p.id === job.input.targetId);

    if (!result.ok || !source || !target) {
      rt.phase = 'blocked';
      rt.reason = result.ok ? '端点端口缺失' : result.reason;
      rt.path = undefined;
      rt.metrics = result.ok ? undefined : result.metrics;
      rt.settledKey = job.key;
      rt.stale = false;
      rt.gatesUsed = undefined;
      store.emit();
      return;
    }

    const check = verifyGatedRouteLegality(result.points, {
      W: job.input.W,
      H: job.input.H,
      penalty: job.input.penalty,
      nodes: view.nodes,
      groups: view.groups,
      gateGeos: [...view.gateGeos.values()],
      source,
      target,
      ports: view.ports,
    });
    if (!check.ok) {
      rt.phase = 'blocked';
      rt.reason = `门控路径合法性复核失败：${check.reason}`;
      rt.path = undefined;
      rt.metrics = result.metrics;
      rt.settledKey = job.key;
      rt.stale = false;
      store.emit();
      return;
    }

    rt.phase = 'confirmed';
    rt.path = result;
    rt.reason = undefined;
    rt.metrics = result.metrics;
    rt.settledKey = job.key;
    rt.stale = false;
    rt.gatesUsed = gatesUsedByRoute(result, view);
    store.emit();
  }
}
