/**
 * 路径规划引擎（模块）。
 * 状态节点 = 站点 + 当前所在线路，因此换乘耗时可以精确计入。
 * 同一份代码同时服务渲染进程与 Node 测试：优先取 window.MetroData，否则 require('./data.js')。
 *
 * 职责：在 MetroData 派生数据上构建分线路的乘车图，并用 Dijkstra（基于最小堆）搜索
 * 起点到终点的最优路线，综合耗时、里程、换乘次数、票价、拥挤惩罚与用户权重进行评价。
 * 导出：MetroPlanner —— 聚合 buildGraph / search / plan / nodeId / costOf 的对象。
 * 依赖：./data 的 MetroData（可见方向、在建站展开、换乘耗时、虚拟换乘、间隔、拥挤度、票价）。
 *
 * 图与状态模型说明：
 * - 节点 ID 由 `站名@@服务ID` 组成（nodeId），服务 ID 为「线路#交路」，同一物理站在不同线路或
 *   同一线路的不同支线/交路上都是不同节点（如广州 14 号线在新和分岔），这样换乘就变成节点之间的
 *   跳转边，便于把换乘耗时/次数计入状态，也避免未经换乘直接跨支线续乘；
 * - 边分三类：
 *   1) 乘车边（ride）：同一服务相邻两站的普速边，双向登记，记录里程 distance、耗时 seconds、
 *      线路 lineId、服务 serviceId、方向键 dirKey 与该方向该时段的拥挤惩罚 crowdPenalty；
 *   2) 站内换乘边：同站从当前服务切到其它停靠服务（含同线换交路），不移动站名，transfers+1，
 *      按 transfers + transfer_types 取耗时与状态（closed / 现在模式 pending 禁行），并附带出站换乘计价方式；
 *   3) 虚拟换乘边（isVirtual）：异名站之间出站换乘（步行/公交），通过 virtualOption 取得某方式耗时、
 *      计价方式与接驳说明，到达目标站的全部服务，transfers+1、stops+1，作为一段特殊的“WALK / BUS”边记录在 edges 中；
 * - 票价口径与 MetroAndroid FareCalculator 一致：仅 split 的出站换乘切断连续计费，
 *   continuous 不切断，纯步行区间不收起步价。
 * - 搜索状态字段：station（所在站）、lineId（所在线路）、serviceId（所在交路服务）、seconds（累计秒）、distance（累计 km）、
 *   transfers（换乘次数）、fare（预留）、stops（站数）、crowd（累计拥挤惩罚）、
 *   path（经过的站名序列）、edges（经过的边序列，用于回溯分段）、nodes（经过的节点 ID 序列）。
 */

import { MetroData as D } from './data';

// ---------- 最小堆（优先队列） ----------

/**
 * 最小堆（按 cost 升序），作为 Dijkstra/优先队列的容器。
 * @constructor
 */
class Heap {
  a: any[];
  constructor() { this.a = []; }
  /** 入堆并上浮调整，维持小顶堆性质。 */
  push(item: any): void {
  const a = this.a;
  a.push(item);
  let i = a.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (a[p].cost <= a[i].cost) break;
    const t = a[p]; a[p] = a[i]; a[i] = t;
    i = p;
  }
  }
  /** 弹出堆顶（最小 cost）并下沉调整。 */
  pop(): any {
  const a = this.a;
  if (!a.length) return null;
  const top = a[0];
  const last = a.pop();
  if (a.length) {
    a[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < a.length && a[l].cost < a[m].cost) m = l;
      if (r < a.length && a[r].cost < a[m].cost) m = r;
      if (m === i) break;
      const t = a[m]; a[m] = a[i]; a[i] = t;
      i = m;
    }
  }
  return top;
  }
  /** 返回堆中元素个数。 */
  size(): number { return this.a.length; }
}

// ---------- 图构建 ----------

/**
 * 生成搜索状态节点 ID：站名与服务 ID（线路#交路）拼接，使“同站不同线路/不同交路”成为不同节点。
 * @param {string} station 站名
 * @param {string} serviceId 服务 ID（兼容传入纯线路 ID）
 * @return {string} 节点 ID
 */
function nodeId(station: any, serviceId: any) {
  return station + '@@' + (serviceId || '');
}

/**
 * 把同线可见方向按「是否必须换车」归并为交路/支线服务（service = 线路#交路）。
 * 与 MetroAndroid GraphKeyUtils.isBranchSwitch 同口径：同一交路的正反方向，或共用起点/终点的
 * 分段运营延续（如上海 5 号线奉贤新城/闵行开发区支线）属同一交路家族，不算换车；
 * 起终点都不同且非反向的分岔支线（如广州 14 号线新和站：东风—广州火车站 ↔ 新和—镇龙）
 * 拆成不同服务，乘客必须在分岔站显式换乘，不能当作一列车直接跨支线通过。
 * @param {object} data MetroData 派生数据
 * @return {{services: Map<string, {lineId:string}>, dirService: Map<string, string>}} 服务索引与方向->服务映射
 */
function buildBranches(data: any) {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    while (parent.get(x) !== r) {
      const next = parent.get(x)!;
      parent.set(x, r);
      x = next;
    }
    return r;
  };
  const union = (a: string, b: string): void => { parent.set(find(a), find(b)); };
  const allDirs: Array<{ lineId: string; key: string }> = [];
  for (const lineId of Object.keys(data.raw.lines || {})) {
    const list = D.visibleDirections(data, lineId).map((dir: any) => ({
      key: D.dirKey(lineId, dir),
      start: String(dir.start || ''),
      end: String(dir.end || ''),
    }));
    for (const d of list) {
      parent.set(d.key, d.key);
      allDirs.push({ lineId, key: d.key });
    }
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        const sameFamily = a.start === b.start || a.end === b.end
          || (a.start === b.end && a.end === b.start);
        if (sameFamily) union(a.key, b.key);
      }
    }
  }
  const services = new Map();
  const dirService = new Map();
  const groupIndex = new Map<string, number>();
  for (const { lineId, key } of allDirs) {
    const root = find(key);
    let idx = groupIndex.get(root);
    if (idx == null) {
      idx = groupIndex.size;
      groupIndex.set(root, idx);
    }
    const serviceId = lineId + '#' + idx;
    services.set(serviceId, { lineId });
    dirService.set(key, serviceId);
  }
  return { services, dirService };
}

/**
 * 构建乘车图：遍历可见方向生成相邻站点的双向乘车边，并记录每站停靠的服务（线路#交路）。
 * 运行耗时按里程/速度 + 停站时间估算，并把拥挤倍率折算为惩罚。
 * @param {object} data MetroData 派生数据
 * @param {object} [opts] 选项：excludeSpecial 排除特殊线，minutes 指定出发时刻
 * @return {{ride: Map<string, Array>, linesAt: Map<string, Set>, services: Map}} 邻接表、站点->服务集合与服务索引
 */
function buildGraph(data: any, opts: any) {
  const excludeSpecial = !!(opts && opts.excludeSpecial);
  const minutes = opts && opts.minutes != null ? opts.minutes : D.minutesNow();
  const lines = data.raw.lines || {};
  const { services, dirService } = buildBranches(data);
  const ride = new Map();
  const linesAt = new Map();

  /**
   * 向乘车图写入一条无向乘车边（同时登记两端站点停靠的服务）。
   * @param {string} a 起点站名
   * @param {string} b 终点站名
   * @param {string} lineId 线路 ID
   * @param {string} serviceId 服务 ID（线路#交路）
   * @param {string} dirKey 方向键
   * @param {number} distance 区间里程（km）
   * @param {number} seconds 运行耗时（秒）
   * @param {boolean} special 是否特殊线路
   * @param {number} crowdPenalty 拥挤惩罚
   */
  function addRide(a: any, b: any, lineId: any, serviceId: any, dirKey: any, distance: any, seconds: any, special: any, crowdPenalty: any) {
    if (!a || !b || a === b || !(distance > 0)) return;
    if (excludeSpecial && special) return;
    const k1 = nodeId(a, serviceId), k2 = nodeId(b, serviceId);
    if (!ride.has(k1)) ride.set(k1, []);
    if (!ride.has(k2)) ride.set(k2, []);
    // 无向乘车边：两端各存一条方向相反的边，便于从任一节点沿线路“前进”。
    const edge = { to: b, from: a, lineId, serviceId, dirKey, distance, seconds, crowdPenalty: crowdPenalty || 0 };
    ride.get(k1).push(edge);
    ride.get(k2).push(Object.assign({}, edge, { to: a, from: b }));
    // 同步登记两站停靠的服务集合，供换乘/虚拟换乘扩展候选服务。
    if (!linesAt.has(a)) linesAt.set(a, new Set());
    if (!linesAt.has(b)) linesAt.set(b, new Set());
    linesAt.get(a).add(serviceId);
    linesAt.get(b).add(serviceId);
  }

  // 逐条线路、逐个可见方向展开相邻站区间；环线补上末站回首站的闭合区间。
  for (const lineId of Object.keys(lines)) {
    const line = lines[lineId];
    const special = !!line.special;
    // maxspeed 是线路允许的最高速度（北京 80 km/h），但站间距只有 1~2 km，
    // 实际均速远低于此；这里按 Android 侧的物理运行时长模型折成 45 km/h 均速。
    const speed = Math.min(Number(line.maxspeed || 35) || 35, 45);
    const dwell = Number((data.raw.operation_params || {}).dwell_time || 45);
    for (const dir of D.visibleDirections(data, lineId)) {
      const key = D.dirKey(lineId, dir);
      const serviceId = dirService.get(key) || lineId;
      const factor = D.crowdFactor(data, key, minutes);
      const crowdPenalty = factor > 1 ? factor - 1 : 0;
      const list = D.openStations(dir).stations;
      for (let i = 0; i < list.length - 1; i++) {
        const a = list[i], b = list[i + 1];
        const km = Number(a.next || 0);
        const seconds = Math.round(km / speed * 3600 + dwell);
        addRide(a.name, b.name, lineId, serviceId, key, km, seconds, special, crowdPenalty);
      }
      if (dir.is_loop && list.length > 1) {
        const last = list[list.length - 1];
        const km = Number(last.next || 0);
        const seconds = Math.round(km / speed * 3600 + dwell);
        addRide(last.name, list[0].name, lineId, serviceId, key, km, seconds, special, crowdPenalty);
      }
    }
  }
  return { ride, linesAt, services };
}

// ---------- 代价函数 ----------

/**
 * 计算状态的搜索代价：支持自定义多权重对象，或 fast/few/short/cheap 预设策略。
 * 代价越小越优；Dijkstra 的优先级与结果排序都以此为准。
 * @param {object} state 搜索状态（含 seconds/distance/transfers/fare/stops/crowd）
 * @param {object|string} weight 权重对象或预设策略名
 * @return {number} 代价值，越小越优
 */
function costOf(state: any, weight: any) {
  const seconds = state.seconds || 0;
  const distance = state.distance || 0;
  const transfers = state.transfers || 0;
  const fare = state.fare || 0;
  // 自定义权重：与 Android SearchWeight.computeValue 同构，票价只计最终价值。
  // 拥挤度在 buildGraph 中按方向时段折算成惩罚，只在搜索阶段累加。
  if (weight && typeof weight === 'object') {
    const w = weight;
    return distance * (w.distance || 0)
      + transfers * (w.transfer || 0)
      + fare * (w.money || 0)
      + seconds / 60 * (w.time || 0)
      + (state.stops || 1) * (w.station || 0)
      + (state.crowd || 0) * (w.crowd || 0);
  }
  // 预设策略：把耗时、换乘、里程、票价折算到同一代价尺度。
  switch (weight) {
    case 'few': return transfers * 900 + seconds * 0.12 + distance * 2;
    case 'short': return distance * 90 + seconds * 0.1 + transfers * 120;
    case 'cheap': return fare * 240 + seconds * 0.2 + transfers * 180;
    case 'fast':
    default: return seconds + transfers * 30 + distance * 2;
  }
}

// ---------- 单次 Dijkstra 搜索 ----------

/**
 * 单次搜索：以站点+线路为状态的 Dijkstra，扩展乘车、站内换乘与虚拟换乘三类边。
 * @param {object} data MetroData 派生数据
 * @param {string} start 起点站名
 * @param {string} end 终点站名
 * @param {object} [opts] 选项：weight/weights、minutes、excludeSpecial、virtualMode（auto/walk/bus）
 * @return {object|null} 终点最优状态（经 finish 整理为路线对象），不可达返回 null
 */
function search(data: any, start: any, end: any, opts: any) {
  opts = opts || {};
  const weight = opts.weights || opts.weight || 'fast';
  const virtualMode = opts.virtualMode || 'auto';
  const graph = buildGraph(data, opts);
  if (!graph.linesAt.has(start) || !graph.linesAt.has(end)) return null;

  // 进站时间作为基础耗时；每个起点服务（线路#交路）各建一个初始状态，等待时间取发车间隔的一半。
  const entry = Number((data.raw.operation_params || {}).entry_time || 120);
  const best = new Map();
  const heap = new Heap();
  const startServices = Array.from(graph.linesAt.get(start));
  for (const serviceId of startServices) {
    const lineId = (graph.services.get(serviceId) || {}).lineId || serviceId;
    const wait = D.headwaySeconds(data, lineId, opts.minutes) / 2;
    const state = {
      station: start, lineId, serviceId, seconds: entry + wait, distance: 0,
      transfers: 0, fare: 0, stops: 1, crowd: 0,
      path: [start], edges: [], nodes: [nodeId(start, serviceId)]
    };
    const id = nodeId(start, serviceId);
    best.set(id, state);
    heap.push({ id, cost: costOf(state, weight) });
  }

  let goal = null;
  // 限制最大换乘次数，避免搜索空间爆炸；到达终点即提前结束。
  const maxTransfers = 8;
  while (heap.size()) {
    const cur = heap.pop();
    const state = best.get(cur.id);
    // 惰性删除：堆中旧条目代价已不是最优时跳过。
    if (!state || cur.cost > costOf(state, weight) + 1e-6) continue;
    if (state.station === end) { goal = state; break; }

    // 乘车：沿当前服务的边前进，累加耗时/里程/站数/拥挤惩罚。
    for (const edge of graph.ride.get(cur.id) || []) {
      const next = {
        station: edge.to, lineId: state.lineId, serviceId: edge.serviceId,
        seconds: state.seconds + edge.seconds,
        distance: state.distance + edge.distance,
        transfers: state.transfers, fare: state.fare,
        stops: state.stops + 1,
        crowd: (state.crowd || 0) + (edge.crowdPenalty || 0),
        path: state.path.concat([edge.to]),
        edges: state.edges.concat([edge]),
        nodes: state.nodes.concat([nodeId(edge.to, edge.serviceId)])
      };
      const id = nodeId(edge.to, edge.serviceId);
      const old = best.get(id);
      if (!old || costOf(next, weight) < costOf(old, weight) - 1e-6) {
        best.set(id, next);
        heap.push({ id, cost: costOf(next, weight) });
      }
    }

    // 站内换乘：同站切换到其它停靠服务（含同线不同支线/交路），换乘次数 +1 并计入换乘耗时。
    if (state.transfers < maxTransfers) {
      for (const other of graph.linesAt.get(state.station) || []) {
        if (other === state.serviceId) continue;
        const toLine = (graph.services.get(other) || {}).lineId || other;
        const detail = D.transferDetail(data, state.station, state.lineId, toLine, state.serviceId, other);
        // 关闭或现在模式暂缓开通的换乘不可通行；未来模式下 pending 可参与规划（同 Android StationUtils.isClosed）。
        if (detail.status === 'closed' || (detail.status === 'pending' && !data.future)) continue;
        const next = {
          station: state.station, lineId: toLine, serviceId: other,
          seconds: state.seconds + detail.seconds, distance: state.distance,
          transfers: state.transfers + 1, fare: state.fare,
          stops: state.stops, crowd: state.crowd || 0,
          path: state.path.slice(),
          edges: state.edges.concat([{
            isTransfer: true, outStation: detail.outStation,
            fareMode: detail.fareMode, transferName: detail.name,
            seconds: detail.seconds,
          }]),
          nodes: state.nodes.concat([nodeId(state.station, other)])
        };
        const id = nodeId(state.station, other);
        const old = best.get(id);
        if (!old || costOf(next, weight) < costOf(old, weight) - 1e-6) {
          best.set(id, next);
          heap.push({ id, cost: costOf(next, weight) });
        }
      }
      // 虚拟换乘（异名站出站换乘，可选步行 / 公交等方式）
      // 遍历图中所有站名，查询当前站到异名站是否存在虚拟换乘规则；
      // 命中后构造一条 isVirtual 边（lineId 记为 BUS / WALK），并连接到目标站的全部服务。
      const names = Array.from(graph.linesAt.keys());
      for (const other of names) {
        const vt = D.virtualOption(data, state.station, other, virtualMode);
        if (!vt) continue;
        const vtEdge = {
          isVirtual: true, mode: vt.mode, lines: vt.lines,
          seconds: vt.seconds, from: state.station, to: other,
          lineId: vt.mode === 'bus' ? 'BUS' : 'WALK',
          fareMode: vt.fareMode || 'split', note: vt.note || '',
        };
        for (const sid of graph.linesAt.get(other)) {
          const lineId = (graph.services.get(sid) || {}).lineId || sid;
          const next = {
            station: other, lineId, serviceId: sid,
            seconds: state.seconds + vt.seconds, distance: state.distance,
            transfers: state.transfers + 1, fare: state.fare,
            stops: state.stops + 1, crowd: state.crowd || 0,
            path: state.path.concat([other]), edges: state.edges.concat([vtEdge]),
            nodes: state.nodes.concat([nodeId(other, sid)])
          };
          const id = nodeId(other, sid);
          const old = best.get(id);
          if (!old || costOf(next, weight) < costOf(old, weight) - 1e-6) {
            best.set(id, next);
            heap.push({ id, cost: costOf(next, weight) });
          }
        }
      }
    }
  }
  if (!goal) return null;
  return finish(data, goal, opts);
}

// ---------- 结果整理与入口 ----------

/**
 * 把终点搜索状态整理为可展示路线：按线路合并连续乘车边成分段，补算票价与展示字段。
 * 虚拟换乘边单独成段（灰色“出站步行 / 公交接驳”），不与乘车段合并。
 * @param {object} data MetroData 派生数据
 * @param {object} state 终点状态
 * @param {object} opts 规划选项（含 minutes 用于查间隔/拥挤）
 * @return {object} 路线对象：path/nodes/segments/distance/seconds/minutes/transfers/fare/stops 等
 */
function finish(data: any, state: any, opts: any) {
  const edges = state.edges;
  const segments = [];
  // 票价区间累计器：只有「分段计价（split）」的出站换乘才切断连续计费，
  // 连续计价（continuous）不切断；纯步行区间不收起步价（对齐 FareCalculator）。
  let totalFare = 0;
  let partDist = 0;
  let partLine = '';
  const flushFare = () => {
    if (partDist > 0) totalFare += D.fare(data, partDist, partLine);
    partDist = 0;
    partLine = '';
  };
  // 步骤一：沿边序列分段。虚拟换乘边独立成段；同一服务（线路+交路）的连续乘车边合并入上一段。
  // 站内换乘边（isTransfer）只参与票价切点判断，不产生展示分段（由服务变化自然切分）。
  for (const e of edges) {
    if (e.isTransfer) {
      if (e.outStation && e.fareMode === 'split') flushFare();
      continue;
    }
    if (e.isVirtual) {
      if (e.fareMode !== 'continuous') flushFare();
      const lines = e.lines || [];
      segments.push({
        lineId: e.lineId,
        lineName: e.mode === 'bus'
          ? (lines.length ? '公交接驳 · ' + lines.join(' / ') : '公交接驳')
          : '出站步行',
        color: '#9AA5B1',
        from: e.from, to: e.to, stations: [e.from, e.to],
        distance: 0, seconds: e.seconds,
        isVirtual: true, mode: e.mode, lines,
        fareMode: e.fareMode || 'split', note: e.note || '',
      });
      continue;
    }
    if (partDist === 0) partLine = e.lineId;
    partDist += e.distance;
    const last = segments[segments.length - 1];
    if (last && !last.isVirtual && last.serviceId === e.serviceId) {
      last.to = e.to;
      last.stations.push(e.to);
      last.distance += e.distance;
      last.seconds += e.seconds;
    } else {
      segments.push({
        lineId: e.lineId,
        serviceId: e.serviceId,
        lineName: (data.raw.lines[e.lineId] || {}).name || e.lineId,
        color: (data.raw.lines[e.lineId] || {}).color || '#12B7F5',
        from: e.from, to: e.to, stations: [e.from, e.to],
        distance: e.distance, seconds: e.seconds,
        dirKey: e.dirKey,
        headwaySeconds: D.headwaySeconds(data, e.lineId, opts.minutes),
        crowdFactor: D.crowdFactor(data, e.dirKey, opts.minutes)
      });
    }
  }
  flushFare();
  // 步骤二：应用票价封顶并汇总展示字段（分钟数至少为 1）。
  const cap = Number((data.raw.price || {}).fare_cap || 0);
  if (cap > 0) totalFare = Math.min(totalFare, cap);
  return {
    path: state.path,
    nodes: state.nodes,
    segments,
    distance: state.distance,
    seconds: state.seconds,
    minutes: Math.max(1, Math.round(state.seconds / 60)),
    transfers: state.transfers,
    fare: totalFare,
    stops: state.stops || state.path.length,
    crowdPenalty: state.crowd || 0,
    weight: opts.weights ? 'custom' : (opts.weight || 'fast')
  };
}

/**
 * 规划入口：先排除特殊线、再放开的两次搜索，结果按站序去重；
 * 若都失败则用 few/short/fast 预设兜底，最后按代价排序返回。
 * @param {object} data MetroData 派生数据
 * @param {string} start 起点站名
 * @param {string} end 终点站名
 * @param {object} [opts] 规划选项
 * @return {Array<object>} 排序后的路线数组（最多 3 条）
 */
function plan(data: any, start: any, end: any, opts: any) {
  opts = opts || {};
  const results = [];
  const seen = new Set();
  const configs = [
    Object.assign({}, opts, { excludeSpecial: true }),
    Object.assign({}, opts, { excludeSpecial: false })
  ];
  // 候选方案：第一轮排除特殊线，第二轮放开特殊线；同一组经过站序只保留一份。
  for (const cfg of configs) {
    const r = search(data, start, end, cfg);
    if (!r) continue;
    const key = r.path.join('>');
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(r);
    if (results.length >= 3) break;
  }
  if (!results.length) {
    // 尝试其它权重兜底
    for (const w of ['few', 'short', 'fast']) {
      const r = search(data, start, end, Object.assign({}, opts, { weight: w }));
      if (r) { results.push(r); break; }
    }
  }
  // 最终按统一代价对候选路线排序，代价低者在前。
  const rank = (r: any) => costOf({
    seconds: r.seconds, distance: r.distance, transfers: r.transfers,
    fare: r.fare, stops: r.stops, crowd: r.crowdPenalty
  }, opts.weights || opts.weight || 'fast');
  return results.sort((a: any, b: any) => rank(a) - rank(b));
}

/**
 * 规划引擎对外接口：聚合图构建、单次搜索、多方案规划、节点 ID 生成与代价计算。
 */
const api = { buildGraph, search, plan, nodeId, costOf };
/** 路径规划引擎：供渲染进程与 Node 测试脚本共用。 */
export const MetroPlanner = api;
