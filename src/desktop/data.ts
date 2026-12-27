/* Metro View 电脑版 —— v2 地图数据层
 * 只接受 v2（stations 为数组、link/formation 为数组）的地图 JSON。
 * 同一份代码同时给浏览器渲染进程和 Node 测试脚本使用。
 *
 * 职责：解析地图原始 JSON 并构建只读派生视图（各类 Map 索引与工具函数），
 * 为页面、路径规划引擎提供里程、换乘、虚拟换乘、发车间隔、拥挤度、票价、运营公司等查询。
 * 导出：MetroData —— 聚合全部查询与工具函数（create / visibleDirections / lineLength / fare 等）的对象。
 * 依赖：无（纯数据层，不依赖 UI 或桌面桥）；规划器 planner.ts 反过来依赖本模块。
 * 关键约定：
 * - 派生视图 data.future 决定“现在 / 未来”时间轴，同一份 raw 可派生两份视图；
 * - stations 非数组（非 v2 格式）时 create 直接抛错；
 * - 方向可见性：快车方向不单独成图；未来轴隐藏 is_future_removed，现在轴隐藏 is_future；
 * - 在建站（status='pending'）不参与建图，其区间距离并入前一站 next 与 pendingBefore；
 * - 换乘口径与 MetroAndroid DataParser / StationUtils 同步：transfers + transfer_types 决定
 *   换乘状态（operating / out_station / pending / closed）与耗时，out_station_transfers 与
 *   virtual_transfers 的 fare_mode 决定出站换乘是否切断票价（continuous 连续 / split 分段）。
 */

// ---------- 换乘状态与计价方式 ----------

/** 站内换乘类型 ID：在 transfer_types 缺失时统一视为可通行（对齐 DataParser.isInStationTransferType）。 */
const IN_STATION_TRANSFER_TYPES = new Set([
  'SAME', 'HALL', 'STAIR', 'CHANNEL', 'CHANNEL_LONG', 'OPERATING',
]);

/**
 * 归一化换乘状态：优先取换乘类型的 status，其次取规则 type；
 * 站内换乘类型折叠为 operating，其余保留小写（如 out_station / closed / pending）。
 * @param {object} rule 换乘规则（raw.transfers 条目）
 * @param {object} [type] 换乘类型元信息（raw.transfer_types 条目）
 * @return {string} 归一化后的状态
 */
function normalizeTransferStatus(rule: any, type?: any): string {
  const raw = (type && type.status) || (rule && rule.type) || 'OPERATING';
  const text = String(raw).toUpperCase();
  return IN_STATION_TRANSFER_TYPES.has(text) ? 'operating' : text.toLowerCase();
}

// ---------- 基础工具：区间键与数组兜底 ----------

/**
 * 生成与顺序无关的边键（无向），用于区间、换乘等成对数据的去重与查找。
 * @param {string} a 端点一
 * @param {string} b 端点二
 * @return {string} 字典序较小的端点在前，以 '|' 连接
 */
function pairKey(a: any, b: any) {
  return a < b ? a + '|' + b : b + '|' + a;
}

/**
 * 把任意值规整为数组，非数组（含 null/undefined）统一返回空数组。
 * 地图 JSON 中许多字段既可能是数组也可能缺失，统一在此兜底。
 * @param {*} v 任意值
 * @return {Array} 原数组或空数组
 */
function asArray(v: any) {
  return Array.isArray(v) ? v : [];
}

// ---------- 方向可见性与站点展开 ----------

/**
 * 判断一个方向在当前时间轴是否可见。
 * 快车方向恒不单独成图；未来轴隐藏“未来取消”的方向，现在轴隐藏“未来开通”的方向。
 * @param {object} dir 方向对象
 * @param {boolean} future 是否处于未来时间轴
 * @return {boolean} 该方向是否参与建图
 */
function directionVisible(dir: any, future: any) {
  if (!dir || dir.is_fast) return false;
  if (future) return !dir.is_future_removed;
  return !dir.is_future;
}

/**
 * 展开方向站点：在建站（status=pending）不进图，其 next 距离并入前一区间，
 * 与 Android 侧 MetroGraph.parseLines 的口径一致。
 * @param {object} dir 方向对象，其 station 为站点序列
 * @return {{stations: Array<object>, tailPending: number}} 可见站点副本（含 pendingBefore 累计距离）与末尾未并入的在建距离
 */
function openStations(dir: any) {
  const list = asArray(dir.station);
  const out = [];
  let pending = 0;
  // 遇到在建站先累计其距离，挂到下一个正常站的 pendingBefore/next 上。
  for (const ds of list) {
    if (!ds || !ds.name) continue;
    if (ds.status === 'pending') {
      pending += Number(ds.next || 0);
      continue;
    }
    const copy = Object.assign({}, ds);
    copy.pendingBefore = pending;
    copy.next = Number(ds.next || 0) + pending;
    pending = 0;
    out.push(copy);
  }
  // tailPending 为末尾连续在建站（无后续正常站可并入）的距离合计。
  return { stations: out, tailPending: pending };
}

/**
 * 建图用的方向键：线路 ID + 起终点，与 Android GraphKeyUtils 同构。
 * 优先使用 dir.id，否则用 start->end 拼装，保证同一方向有稳定标识。
 * @param {string} lineId 线路 ID
 * @param {object} dir 方向对象
 * @return {string} 方向键
 */
function dirKey(lineId: any, dir: any) {
  return lineId + '|' + (dir.id || ((dir.start || '') + '->' + (dir.end || '')));
}

// ---------- 派生视图创建 ----------

/**
 * 创建数据视图：校验 v2 格式，并把地图 JSON 中的各类规则预处理成 Map 索引，
 * 便于后续里程、换乘、拥挤度等查询按 key 快速命中。
 *
 * 索引构建总览（对应 DesktopData 各字段）：
 * - stationByName：站名 -> 站点对象；
 * - crowdRules：原始 crowd_rules 的 id 是 direction.id，先建 dirId -> `线路|方向` 映射再转换；
 * - transferRules：`站名|线路A|线路B`（无向）-> 站内换乘规则（附带归一化 status）；
 * - outStationFareModes：`站名|线路A|线路B` -> 同站出站换乘计价方式（continuous / split）；
 * - virtualPairs：`站A|站B`（无向）-> 该对异名站可用的多种换乘方式（walk / bus，同方式去重）；
 * - virtualFareModes：`站A|站B` -> 异名站出站换乘计价方式（缺省 split）；
 * - typeTimes / transferTypes：换乘类型 ID -> 耗时（秒）/ 元信息；
 * - headways：线路 ID -> 发车间隔时段数组；openTimes：线路 ID -> 首末班时间规则。
 * @param {object|string} raw 地图 JSON（对象或字符串）
 * @param {boolean} future 是否未来时间轴
 * @return {object} 派生数据对象，含 stationByName、transferRules、crowdRules 等索引
 * @throws {Error} stations 非数组（非 v2 格式）时抛出
 */
function create(raw: any, future: boolean): any {
  if (typeof raw === 'string') raw = JSON.parse(raw);
  if (!raw || !Array.isArray(raw.stations)) {
    throw new Error('不是 v2 地图格式：stations 必须是数组');
  }
  // 先建立空索引容器，再逐类填充。
  const data: any = {
    raw: raw,
    future: !!future,
    keyCity: raw.key_city || (raw.stations[0] && raw.stations[0].city) || '',
    stationByName: new Map(),
    transferRules: new Map(),
    outStationFareModes: new Map(),
    virtualPairs: new Map(),
    virtualFareModes: new Map(),
    typeTimes: new Map(),
    transferTypes: new Map(),
    crowdRules: [],
    headways: new Map(),
    openTimes: new Map()
  };

  // 站点按名称建索引，供各页面与规划器按站名 O(1) 查找。
  for (const st of raw.stations) {
    if (st && st.name) data.stationByName.set(st.name, st);
  }
  // 拥挤规则的 id 就是 direction.id，换成与图搜索一致的「线路|方向」键。
  const dirKeyById = new Map();
  for (const lineId of Object.keys(raw.lines || {})) {
    for (const dir of asArray((raw.lines[lineId] || {}).direction)) {
      if (dir && dir.id) dirKeyById.set(dir.id, dirKey(lineId, dir));
    }
  }
  data.crowdRules = asArray(raw.crowd_rules).map((cr: any) => ({
    dirKey: dirKeyById.get(cr.id) || cr.directionKey || '',
    periods: asArray(cr.periods),
    startTime: cr.startTime,
    endTime: cr.endTime,
    factor: Number(cr.factor || 1),
    days: asArray(cr.days)
  }));
  // 换乘类型：先建索引，供换乘规则归一化状态与回退耗时使用。
  for (const t of asArray(raw.transfer_types)) {
    data.typeTimes.set(t.id, Number(t.time || 300));
    data.transferTypes.set(t.id, t);
  }
  // 换乘规则按「站|两线路无向键」索引，查找时忽略线路先后顺序；
  // 出站换乘（out_station）另记 fare_mode，供票价分段判断是否切断计费。
  for (const t of asArray(raw.transfers)) {
    if (!t || !t.station || !t.from || !t.to) continue;
    const key = t.station + '|' + pairKey(t.from, t.to);
    const type = data.transferTypes.get(t.type);
    const status = normalizeTransferStatus(t, type);
    data.transferRules.set(key, Object.assign({}, t, { status }));
    if (status === 'out_station') {
      data.outStationFareModes.set(key, t.fare_mode === 'split' ? 'split' : 'continuous');
    }
  }
  // 同站出站换乘补充表：按站名与两条线路，补齐计价方式与换乘说明（旧版数据可能没有 fare_mode）。
  for (const ot of asArray(raw.out_station_transfers)) {
    if (!ot || !ot.station_a || !ot.station_b || ot.station_a !== ot.station_b) continue;
    const linesA = asArray(ot.lines_a);
    const linesB = asArray(ot.lines_b);
    for (const a of linesA) {
      for (const b of linesB) {
        if (a === b) continue;
        const key = ot.station_a + '|' + pairKey(a, b);
        if (!data.outStationFareModes.has(key)) {
          data.outStationFareModes.set(key, ot.fare_mode === 'split' ? 'split' : 'continuous');
        }
      }
    }
  }
  // 虚拟换乘（出站换乘）：合并 virtual_transfers 与异名站 out_station_transfers，
  // 按两站无向键索引，保留步行/公交等多种方式、耗时与连续/分段计价口径。
  // 新版地图用 modes 数组给出多方式；旧版只有 mode/time_minutes，折算成单元素 modes。
  const addVirtual = (v: any, defaultMode: 'continuous' | 'split'): void => {
    if (!v || !v.station_a || !v.station_b || v.station_a === v.station_b) return;
    const modes = (Array.isArray(v.modes) && v.modes.length ? v.modes : [
      { mode: v.mode === 'bus' ? 'bus' : 'walk', minutes: Number(v.time_minutes || 6), label: v.mode === 'bus' ? '公交' : '步行' },
    ]).filter((m: any) => m && (m.mode === 'walk' || m.mode === 'bus'));
    const key = pairKey(v.station_a, v.station_b);
    const fareMode = v.fare_mode === 'continuous' ? 'continuous' : defaultMode;
    if (!data.virtualFareModes.has(key) || fareMode === 'split') data.virtualFareModes.set(key, fareMode);
    let prev = data.virtualPairs.get(key);
    if (!prev) {
      prev = [];
      data.virtualPairs.set(key, prev);
    }
    for (const m of modes) {
      // 分钟换算为秒，最少 1 秒；lines 为该接驳方式可换乘的公交线路，note 为换乘说明。
      const rule = {
        mode: m.mode,
        seconds: Math.max(1, Math.round(Number(m.minutes || v.time_minutes || 6) * 60)),
        lines: asArray((m.lines && m.lines.length) ? m.lines : v.bus_lines),
        label: m.label || (m.mode === 'bus' ? '公交' : '步行'),
        fareMode,
        limitMinutes: Number(v.limit_minutes || 0),
        note: v.note || '',
      };
      if (!prev.some((x: any) => x.mode === rule.mode)) prev.push(rule);
    }
  };
  for (const v of asArray(raw.virtual_transfers)) addVirtual(v, 'split');
  for (const ot of asArray(raw.out_station_transfers)) addVirtual(ot, 'split');
  // 发车间隔规则按线路 ID 建索引。
  for (const h of asArray(raw.headway_rules)) {
    data.headways.set(h.id, asArray(h.periods));
  }
  // 首末班时间规则按线路 ID 建索引。
  for (const o of asArray(raw.open_times)) {
    data.openTimes.set(o.line_id, o);
  }
  return data;
}

// ---------- 线路与城市查询 ----------

/**
 * 取某线路在当前派生视图时间轴下的可见方向。
 * @param {object} data MetroData 派生数据
 * @param {string} lineId 线路 ID
 * @return {Array<object>} 可见方向数组；线路不存在时为空
 */
function visibleDirections(data: any, lineId: any) {
  const line = data.raw.lines && data.raw.lines[lineId];
  if (!line) return [];
  return asArray(line.direction).filter((d: any) => directionVisible(d, data.future));
}

/**
 * 汇总地图涉及的所有城市名（主城市 + 其它城市），去重并去掉空值。
 * @param {object} data MetroData 派生数据
 * @return {string[]} 城市名数组
 */
function allCities(data: any) {
  const names = [data.keyCity];
  for (const c of asArray(data.raw.other_cities)) {
    const name = typeof c === 'string' ? c : (c.name || c.city || c.key_city);
    if (name && names.indexOf(name) < 0) names.push(name);
  }
  return names.filter(Boolean);
}

// ---------- 里程统计 ----------

/**
 * 线路里程：同一区间只算一次，避免上下行重复；环线额外补首末站闭合区间。
 * @param {object} data MetroData 派生数据
 * @param {string} lineId 线路 ID
 * @return {number} 里程（km）
 */
function lineLength(data: any, lineId: any) {
  const seen = new Set();
  let total = 0;
  for (const dir of visibleDirections(data, lineId)) {
    const list = openStations(dir).stations;
    // 相邻站用无向键去重：上下行方向对同一区间只计一次。
    for (let i = 0; i < list.length - 1; i++) {
      const k = pairKey(list[i].name, list[i + 1].name);
      if (seen.has(k)) continue;
      seen.add(k);
      total += Number(list[i].next || 0);
    }
    // 环线：末站 next 为首末站闭合区间的距离。
    if (dir.is_loop && list.length > 1) {
      const k = pairKey(list[0].name, list[list.length - 1].name);
      if (!seen.has(k)) {
        seen.add(k);
        total += Number(list[list.length - 1].next || 0);
      }
    }
  }
  return total;
}

/**
 * 全网里程：按「线路 + 区间」去重，可选按城市过滤线路。
 * @param {object} data MetroData 派生数据
 * @param {string} [city] 城市名；传入时只统计该城市线路
 * @return {number} 总里程（km）
 */
function networkLength(data: any, city?: any) {
  const seen = new Set();
  let total = 0;
  for (const lineId of Object.keys(data.raw.lines || {})) {
    const line = data.raw.lines[lineId];
    if (city && line.city && line.city !== city) continue;
    for (const dir of visibleDirections(data, lineId)) {
      const list = openStations(dir).stations;
      for (let i = 0; i < list.length - 1; i++) {
        const k = lineId + '#' + pairKey(list[i].name, list[i + 1].name);
        if (seen.has(k)) continue;
        seen.add(k);
        total += Number(list[i].next || 0);
      }
    }
  }
  return total;
}

// ---------- 站点线路归属 ----------

/**
 * 查询某站所属的线路 ID 列表（按线路去重，保持首次出现顺序）。
 * 同一条线路在 station.lines 中可能因多个方向或交路重复出现，
 * 页面展示线路归属时需去重，避免出现「8号线、8号线」这类重复项。
 * @param {object} data MetroData 派生数据
 * @param {string} stationName 站名
 * @return {string[]} 去重后的线路 ID 数组；站点不存在时为空
 */
function stationLines(data: any, stationName: any) {
  const st = data.stationByName.get(stationName);
  const ids = asArray(st && st.lines).map((l: any) => l.id).filter(Boolean);
  return Array.from(new Set(ids));
}

/**
 * 线路在指定时间轴是否有可见方向。
 * @param {object} data MetroData 派生数据
 * @param {string} lineId 线路 ID
 * @param {boolean} future 是否未来时间轴
 * @return {boolean} 是否可见
 */
function isLineVisible(data: any, lineId: any, future: any) {
  const line = (data.raw.lines || {})[lineId];
  return asArray(line && line.direction).some((d: any) => directionVisible(d, future));
}

/**
 * 取指定时间轴下所有可见线路的 ID。
 * @param {object} data MetroData 派生数据
 * @param {boolean} future 是否未来时间轴
 * @return {string[]} 线路 ID 数组
 */
function visibleLineIds(data: any, future: any) {
  return Object.keys(data.raw.lines || {}).filter((id: any) => isLineVisible(data, id, future));
}

/**
 * 只在未来时间轴可见、现在不可见的线路（规划线路）。
 * @param {object} data MetroData 派生数据
 * @return {string[]} 规划线路 ID 数组
 */
function futureOnlyLineIds(data: any) {
  return visibleLineIds(data, true).filter((id: any) => !isLineVisible(data, id, false));
}

/**
 * 线路时间轴标签：current 现在有行程，future 纯规划线，closed 未来也不可见。
 * 与 Android 城市详情页的「现有线路 / 规划线路」口径一致。
 * @param {object} data MetroData 派生数据
 * @param {string} lineId 线路 ID
 * @return {'current'|'future'|'closed'} 线路状态
 */
function lineStatus(data: any, lineId: any) {
  if (isLineVisible(data, lineId, false)) return 'current';
  if (isLineVisible(data, lineId, true)) return 'future';
  return 'closed';
}

/**
 * 查询某站在指定时间轴实际停靠的线路方向（在建站不计入）。
 * @param {object} data MetroData 派生数据
 * @param {string} stationName 站名
 * @param {boolean} future 是否未来时间轴
 * @return {Array<{lineId:string, lineName:string, color:string, dir:object}>} 停靠方向列表
 */
function stationDirections(data: any, stationName: any, future?: any) {
  const out = [];
  for (const lineId of Object.keys(data.raw.lines || {})) {
    const line = data.raw.lines[lineId];
    for (const dir of asArray(line.direction)) {
      if (!directionVisible(dir, future)) continue;
      if (asArray(dir.station).some((ds: any) => ds && ds.name === stationName && ds.status !== 'pending')) {
        out.push({ lineId, lineName: line.name || lineId, color: line.color || '#12B7F5', dir });
      }
    }
  }
  return out;
}

// ---------- 换乘耗时 ----------

/**
 * 换乘耗时（秒）：先查显式规则，再按换乘类型回退，是 transferDetail 的简化入口。
 * @param {object} data MetroData 派生数据
 * @param {string} station 换乘站名
 * @param {string} fromLine 当前线路 ID
 * @param {string} toLine 目标线路 ID
 * @return {number} 换乘耗时（秒）
 */
function transferSeconds(data: any, station: any, fromLine: any, toLine: any, fromService?: any, toService?: any) {
  return transferDetail(data, station, fromLine, toLine, fromService, toService).seconds;
}

/**
 * 查询两站之间的虚拟换乘可用方式与耗时。
 * @param {object} data MetroData 派生数据
 * @param {string} a 站名一
 * @param {string} b 站名二
 * @param {string} [pref] 方式偏好：auto / walk / bus
 * @return {{mode:string, seconds:number, lines:string[], label:string, fareMode:string, limitMinutes:number, note:string}|null}
 */
function virtualOption(data: any, a: any, b: any, pref = 'auto') {
  const key = pairKey(a, b);
  const rules = data.virtualPairs.get(key);
  if (!rules || !rules.length) return null;
  // pref='auto' 时在全部方式中取耗时最短者；否则只保留对应方式。
  const pool = pref === 'auto' ? rules : rules.filter((r: any) => r.mode === pref);
  if (!pool.length) return null;
  const best = pool.reduce((x: any, r: any) => (r.seconds < x.seconds ? r : x));
  return Object.assign({}, best, {
    // 异名站出站换乘缺省按分段计价（与 StationUtils.getCrossStationFareMode 一致）
    fareMode: best.fareMode || data.virtualFareModes.get(key) || 'split',
  });
}

// ---------- 时间、发车间隔与拥挤度 ----------

/**
 * 查询两站之间的虚拟换乘耗时（秒）。
 * @param {object} data MetroData 派生数据
 * @param {string} a 站名一
 * @param {string} b 站名二
 * @param {string} [pref] 方式偏好：auto / walk / bus
 * @return {number} 耗时（秒），无规则时为 0
 */
function virtualSeconds(data: any, a: any, b: any, pref = 'auto') {
  return virtualOption(data, a, b, pref)?.seconds || 0;
}

/**
 * 取当前星期几的英文缩写，用于匹配按星期配置的规则。
 * @return {string} sun/mon/tue/wed/thu/fri/sat
 */
function dayName() {
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  return dayNames[new Date().getDay()];
}

/**
 * 把英文星期数组显示成中文，并合并为「每日 / 工作日 / 周末 / 周X至周Y / 顿号列举」。
 * @param {string[]} days 英文星期缩写数组
 * @return {string} 中文可读描述；空数组返回“每日”
 */
function formatDays(days?: any) {
  const list = asArray(days);
  if (!list.length) return '每日';
  const zh: Record<string, string> = { sun: '周日', mon: '周一', tue: '周二', wed: '周三',
    thu: '周四', fri: '周五', sat: '周六' };
  const names = list.map((d: any) => zh[d] || d);
  const order = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const idx = list.map((d: any) => order.indexOf(d)).filter((i: any) => i >= 0).sort((a: any, b: any) => a - b);
  // 全部 7 天 → 每日
  if (idx.length === 7) return '每日';
  // 工作日 → 工作日；周末 → 周末
  const work = ['mon', 'tue', 'wed', 'thu', 'fri'];
  const weekend = ['sat', 'sun'];
  const same = (a: any, b: any) => a.length === b.length && a.every((x: any) => b.indexOf(x) >= 0);
  if (same(list, work)) return '工作日';
  if (same(list, weekend)) return '周末';
  // 连续区间 → 周一至周五
  if (idx.length >= 2 && idx[idx.length - 1] - idx[0] === idx.length - 1) {
    return zh[order[idx[0]]] + '至' + zh[order[idx[idx.length - 1]]];
  }
  return idx.map((i: any) => zh[order[i]]).join('、');
}

/**
 * 当前时刻换算为当天分钟数（0–1439）。
 * @return {number} 小时*60+分钟
 */
function minutesNow() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * 发车间隔（秒）：按当前时刻（或指定分钟）匹配 periods，多个命中取最小值。
 * @param {object} data MetroData 派生数据
 * @param {string} lineId 线路 ID
 * @param {number} [minutes] 指定分钟数；省略则用当前时刻
 * @return {number} 发车间隔（秒），无匹配时为 300
 */
function headwaySeconds(data: any, lineId: any, minutes?: any) {
  const periods = data.headways.get(lineId) || [];
  const now = minutes == null ? minutesNow() : minutes;
  const today = dayName();
  let best = null;
  // 同时满足星期限制且当前分钟落在 [from, to) 的时段即为候选，取最小间隔。
  for (const p of periods) {
    const days = asArray(p.days);
    if (days.length && days.indexOf(today) < 0) continue;
    const from = toMinutes(p.from);
    const to = toMinutes(p.to);
    if (now < from || now >= to) continue;
    const sec = Number(p.seconds || 300);
    if (best == null || sec < best) best = sec;
  }
  return best == null ? 300 : best;
}

/**
 * 拥挤倍率：规则 id 对应 direction.id，按星期与时段匹配；找不到为 1。
 * 与原项目 TimeCalculator.findCrowdFactor 一致。
 * @param {object} data MetroData 派生数据
 * @param {string} directionKey 方向键（dirKey 生成）
 * @param {number} [minutes] 指定分钟数；省略则用当前时刻
 * @return {number} 拥挤倍率（>1 表示拥挤）
 */
function crowdFactor(data: any, directionKey: any, minutes?: any) {
  const now = minutes == null ? minutesNow() : minutes;
  const today = dayName();
  for (const rule of data.crowdRules) {
    if (!directionKey || rule.dirKey !== directionKey) continue;
    // 优先匹配 rule.periods 中命中星期与时段的分段规则。
    for (const p of rule.periods) {
      const days = asArray(p.days);
      if (days.length && days.indexOf(today) < 0) continue;
      const from = toMinutes(p.from);
      const to = toMinutes(p.to);
      if (now >= from && now < to) return Number(p.factor || 1);
    }
    // 兼容老格式：规则直接写在 rule 上而没有 periods。
    if (rule.periods.length === 0 && rule.factor > 1) {
      const from = toMinutes(rule.startTime);
      const to = toMinutes(rule.endTime);
      if (now >= from && now < to) return rule.factor;
    }
  }
  return 1;
}

// ---------- 换乘明细与时间换算 ----------

/**
 * 换乘明细：按 MetroAndroid DataParser / StationUtils 口径解析换乘状态、耗时与计价方式。
 * 耗时优先级：显式 transfers[].time > transfer_types[].time > 出站换乘时间 / 站内换乘默认时间。
 * @param {object} data MetroData 派生数据
 * @param {string} station 换乘站名
 * @param {string} fromLine 当前线路 ID
 * @param {string} toLine 目标线路 ID
 * @param {string} [fromService] 当前交路服务 ID（同线换交路时用于区分）
 * @param {string} [toService] 目标交路服务 ID
 * @return {{seconds:number, type:string, name:string, status:string, outStation:boolean, fareMode:string}} 换乘信息
 */
function transferDetail(data: any, station: any, fromLine: any, toLine: any, fromService?: any, toService?: any) {
  const params = data.raw.operation_params || {};
  const fallback = Number(params.inner_transfer_time || 300);
  if (fromLine === toLine && fromService === toService) {
    return { seconds: 0, type: '同线', status: 'operating', name: '站内换乘', outStation: false, fareMode: 'continuous' };
  }
  const key = station + '|' + pairKey(fromLine, toLine);
  const direct = data.transferRules.get(key);
  const type = direct ? data.transferTypes.get(direct.type) : null;
  // 同线不同交路/支线换乘（如广州 14 号线在新和换镇龙方向）：乘客需下车换车，按站内换乘耗时计。
  if (fromLine === toLine) {
    return { seconds: fallback, type: '同线换交路', status: 'operating', name: '站内换乘', outStation: false, fareMode: 'continuous' };
  }
  const status = direct ? (direct.status || normalizeTransferStatus(direct, type)) : 'operating';
  const outStation = status === 'out_station';
  const explicit = direct && Number(direct.time) > 0 ? Number(direct.time) : 0;
  const typeTime = type && Number(type.time) > 0 ? Number(type.time) : 0;
  // 出站换乘在缺显式耗时时用 out_station_transfer_time，其余用 inner_transfer_time。
  const seconds = explicit > 0 ? explicit
    : (typeTime > 0 ? typeTime : (outStation ? Number(params.out_station_transfer_time || 900) : fallback));
  return {
    seconds,
    type: direct ? (direct.type || '站内换乘') : '站内换乘',
    name: type ? (type.name || direct.type) : (direct ? direct.type : '站内换乘'),
    status,
    outStation,
    // 同站出站换乘缺省连续计价（旧数据兼容），与 StationUtils.getOutStationFareMode 一致
    fareMode: outStation ? (data.outStationFareModes.get(key) || 'continuous') : 'continuous',
  };
}

/**
 * 把 "HH:MM" 形式的时间字符串换算为当天分钟数。
 * @param {string} text 形如 "08:30" 的时间；空值返回 0
 * @return {number} 分钟数
 */
function toMinutes(text?: any) {
  if (!text) return 0;
  const parts = String(text).split(':').map(Number);
  return (parts[0] || 0) * 60 + (parts[1] || 0);
}

// ---------- 票价与运营公司 ----------

/**
 * 分段票价：优先匹配线路特殊规则，再按里程区间，最后线性外推或默认票价。
 * @param {object} data MetroData 派生数据
 * @param {number} distanceKm 乘车里程（km）
 * @param {string} lineId 线路 ID（用于匹配特殊票价）
 * @return {number} 票价（元）
 */
function fare(data: any, distanceKm: any, lineId?: any) {
  const price = data.raw.price || {};
  const specials = asArray(price.specialLines);
  // 步骤一：线路专属票价规则优先。
  const sp = specials.find((s: any) => s.line === lineId);
  if (sp) {
    if (sp.all) return Number(sp.fare || price.default_fare || 3);
    return Number(sp.fare || price.default_fare || 3);
  }
  // 步骤二：按里程分段（左开右闭区间）匹配固定票价。
  const segments = asArray(price.segments);
  for (const seg of segments) {
    const lo = Number(seg.rangeStart || 0);
    const hi = Number(seg.rangeEnd || Infinity);
    if (distanceKm > lo && distanceKm <= hi) return Number(seg.fare);
  }
  // 步骤三：超出阈值后按每公里单价线性递增；均未命中则取默认票价。
  const ext = price.linearExtension;
  if (ext && distanceKm > Number(ext.threshold || Infinity)) {
    return Number(ext.baseFare || 0) +
      Math.ceil((distanceKm - Number(ext.threshold)) / 1) * Number(ext.ratePerKm || 0);
  }
  return Number(price.default_fare || 3);
}

/**
 * 运营公司列表：不传城市时返回全部，否则按公司 City 或其负责线路所属城市过滤。
 * @param {object} data MetroData 派生数据
 * @param {string} [city] 城市名
 * @return {Array<object>} 运营公司对象数组
 */
function operatorCompanies(data: any, city?: any) {
  const lines = data.raw.lines || {};
  return asArray(data.raw.operator_companies).filter((o: any) => {
    if (!city) return true;
    if (o.City && o.City === city) return true;
    return asArray(o.Lines).some((id: any) => {
      const line = lines[id];
      return line && (!line.city || line.city === city);
    });
  });
}

/**
 * 查找负责某线路的运营公司。
 * @param {object} data MetroData 派生数据
 * @param {string} lineId 线路 ID
 * @return {object|null} 运营公司对象；未找到返回 null
 */
function operatorForLine(data: any, lineId: any) {
  return asArray(data.raw.operator_companies)
    .find((o: any) => asArray(o.Lines).indexOf(lineId) >= 0) || null;
}

/**
 * 整理票价规则供城市详情页展示（不参与单次乘车计算），对缺失字段给默认值。
 * @param {object} data MetroData 派生数据
 * @return {object} 含货币、计价方式、分段、外推、换乘优惠等字段的展示对象
 */
function fareRules(data: any) {
  const price = data.raw.price || {};
  return {
    currency: price.currency || 'CNY',
    pricingType: price.pricingType || 'distance',
    defaultFare: Number(price.default_fare || 3),
    fareCap: price.fare_cap == null ? null : Number(price.fare_cap),
    segments: asArray(price.segments),
    linearExtension: price.linearExtension || null,
    transferDiscount: price.transferDiscount || null,
    specialLines: asArray(price.specialLines),
    systems: asArray(price.systems),
    mergeAcrossSystems: !!price.mergeAcrossSystems
  };
}

// ---------- 导出 ----------

/**
 * 数据层全部能力聚合对象。
 * 包含 create（建视图）、pairKey / asArray / openStations / dirKey 等基础工具，
 * 里程、站点线路、换乘、虚拟换乘、发车间隔、拥挤度、票价、运营公司等查询函数。
 */
const api = {
  create, pairKey, asArray, directionVisible, openStations, dirKey,
  visibleDirections, allCities, lineLength, networkLength,
  stationLines, isLineVisible, visibleLineIds, futureOnlyLineIds, lineStatus,
  stationDirections, transferSeconds, transferDetail, virtualSeconds, virtualOption,
  headwaySeconds, crowdFactor, dayName, formatDays, minutesNow, toMinutes, fare,
  operatorCompanies, operatorForLine, fareRules
};

/** 地图数据层（派生视图与查询工具集），规划器与各功能页均通过此对象读取数据。 */
export const MetroData = api;
