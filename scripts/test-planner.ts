// 导航（路径规划）测试：导入 MetroAndroid 数据，校验规划结果。
// 运行：npx tsx scripts/test-planner.ts
//
// 模块职责：回归 src/shared/planner.ts 的 planRoute：同线直达、跨线换乘（含不同权重）、
//           边界输入、环线、未来模式过滤，以及对齐 FareCalculator 的票价体系（特殊线路单独结算 + 计价系统累计）。
// 运行环境：Node.js CLI 测试脚本；数据源为 MetroAndroid 的 北京地铁.json（硬编码路径，需本机存在）。
// 退出码：有失败项时为 1，全部通过为 0。

import { readFileSync } from 'node:fs';
import { importMetro } from '../src/shared/metro';
import { planRoute } from '../src/shared/planner';

let failed = 0;
/**
 * 记录并打印一项断言结果；失败时累加计数器。
 * @param name 检查项名称
 * @param cond 断言是否成立
 * @param detail 附加说明（可选）
 */
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

// 读取北京地铁原始数据并转换为共享 Project 模型
const file = 'D:/Desktop/Workspace/MetroAndroid/app/src/main/assets/map/北京地铁.json';
const raw = JSON.parse(readFileSync(file, 'utf8'));
const p = importMetro(raw);
console.log(`数据：${p.key_city} · ${p.stations.length} 站 · ${p.lines.length} 线\n`);

// --- 1. 同线直达 ---
// 只挑选「普通既有线路」：站数 >= 8、非未来线、无未来/已移除站点、非环线，再取站数最多的一条
const normalLines = p.lines.filter(
  (l) => l.station_ids.length >= 8 && !l.is_future && !l.future_stops?.length && !l.removed_stops?.length && !l.is_loop,
);
const main = normalLines.sort((a, b) => b.station_ids.length - a.station_ids.length)[0];
const start = main.station_ids[0];
const end = main.station_ids[main.station_ids.length - 1];
const direct = planRoute(p, start, end, { weight: 'fast' });
console.log(`1) 同线直达：${main.name} ${start} → ${end}`);
check('有结果', !!direct);
if (direct) {
  check('单段不换乘', direct.segments.length === 1 && direct.transfers === 0, `segments=${direct.segments.length} transfers=${direct.transfers}`);
  check('里程>0 耗时>0 票价>=2', direct.distanceKm > 0 && direct.minutes > 0 && direct.fare >= 2, `${direct.distanceKm.toFixed(1)}km ${direct.minutes}min ¥${direct.fare}`);
  check('站链首尾正确', direct.path[0] === start && direct.path[direct.path.length - 1] === end, `${direct.path.length} 站`);
  console.log(`      ${direct.segments[0].lineName}: ${direct.segments[0].from} → ${direct.segments[0].to} · ${direct.segments[0].stations.length} 站 · ${direct.segments[0].direction}`);
}

// --- 2. 跨线换乘 ---
let xferStation = '';
let other = null as (typeof p.lines)[number] | null;
for (const l of p.lines) {
  if (l.id === main.id || l.is_future || l.future_stops?.length || l.removed_stops?.length) continue;
  const shared = l.station_ids.find((n) => main.station_ids.includes(n) && n !== start && n !== end);
  if (shared && l.station_ids.length >= 4) {
    xferStation = shared;
    other = l;
    break;
  }
}
console.log(`\n2) 跨线换乘：${main.name} ${end} → ${other?.name} ${other?.station_ids[other.station_ids.length - 1]}（经 ${xferStation}）`);
if (other) {
  const oEnd = other.station_ids[other.station_ids.length - 1];
  const r = planRoute(p, end, oEnd, { weight: 'fast' });
  check('有结果', !!r);
  if (r) {
    check('至少一次换乘且多段', r.transfers >= 1 && r.segments.length >= 2, `transfers=${r.transfers} segments=${r.segments.length}`);
    check('站链首尾正确', r.path[0] === end && r.path[r.path.length - 1] === oEnd);
    check('票价合理', r.fare >= 2 && r.fare < 100, `¥${r.fare}`);
    console.log('      ' + r.segments.map((s) => `${s.lineName}[${s.from}→${s.to} ${s.minutes}min]`).join(' → '));
  }
  // 不同权重都应得到结果（few=少换乘、short=最短距离、cheap=最低票价）
  for (const w of ['few', 'short', 'cheap'] as const) {
    const rw = planRoute(p, end, oEnd, { weight: w });
    check(`权重 ${w} 可得结果`, !!rw, rw ? `${rw.minutes}min ${rw.distanceKm.toFixed(1)}km 换乘${rw.transfers} ¥${rw.fare}` : '');
  }
}

// --- 3. 边界 ---
console.log('\n3) 边界情况');
const same = planRoute(p, start, start, { weight: 'fast' });
check('同站=0 段', !!same && same.segments.length === 0 && same.distanceKm === 0);
check('不存在的站返回 null', planRoute(p, '不存在的站点', end) === null);
check('空参数返回 null', planRoute(p, '', end) === null);

// --- 4. 环线 ---
const loop = p.lines.find((l) => l.is_loop);
if (loop && loop.station_ids.length >= 4) {
  const a = loop.station_ids[0];
  const b = loop.station_ids[loop.station_ids.length - 1] !== a ? loop.station_ids[loop.station_ids.length - 1] : loop.station_ids[1];
  const rl = planRoute(p, a, b, { weight: 'fast' });
  console.log(`\n4) 环线：${loop.name} ${a} → ${b}`);
  check('环线可达', !!rl && rl.segments.length >= 1, rl ? `${rl.minutes}min ${rl.distanceKm.toFixed(1)}km` : '');
  if (rl) console.log('      ' + rl.segments.map((s) => `${s.lineName}[${s.from}→${s.to}]`).join(' → '));
}

// --- 5. 未来模式过滤 ---
const futureLine = p.lines.find((l) => l.is_future && l.station_ids.length >= 2);
if (futureLine) {
  const a = futureLine.station_ids[0];
  const b = futureLine.station_ids[futureLine.station_ids.length - 1];
  const nowR = planRoute(p, a, b, { weight: 'fast', future: false });
  const futR = planRoute(p, a, b, { weight: 'fast', future: true });
  console.log(`\n5) 未来线路 ${futureLine.name}: 现在=${nowR ? '可达' : '不可达'} 未来=${futR ? '可达' : '不可达'}`);
  check('未来线路现在模式不可见', nowR === null || nowR.segments.every((s) => s.lineId !== futureLine.id));
  check('未来线路未来模式可用', !!futR);
}

// --- 6. 票价（对齐 FareCalculator：特殊线路单独结算 + 计价系统累计） ---
console.log('\n6) 票价体系');
if (direct) check('同线直达 安河桥北→天宫院 票价 ¥8', direct.fare === 8, `¥${direct.fare}（${direct.distanceKm.toFixed(1)}km）`);
const sdz = planRoute(p, '2号航站楼', '左家庄', { weight: 'fast' });
check('2号航站楼→左家庄 有结果', !!sdz);
if (sdz) {
  console.log('      分段:', sdz.segments.map((s) => `${s.lineName}(${s.from}→${s.to} ${s.distanceKm.toFixed(1)}km)`).join(' | '));
  console.log('      明细:', sdz.fareDetails.map((d) => `${d.lineName}[${d.systemName}] ${d.distanceKm.toFixed(1)}km ¥${d.total}`).join(' + '));
  // 同步 MetroAndroid 换乘耗时后路径与 Android 侧一致：首都机场线 ¥25 + 普通地铁 ¥4 = ¥29
  check('机场线 ¥25 + 普通地铁 ¥4 = ¥29', sdz.fare === 29, `实际 ¥${sdz.fare}`);
  check('明细含特殊线路与地铁两段', sdz.fareDetails.length >= 2 && sdz.fareDetails.some((d) => d.isSpecial && d.total === 25));
}
const sdOnly = planRoute(p, '2号航站楼', '三元桥', { weight: 'fast' });
if (sdOnly) check('首都机场线单段 ¥25', sdOnly.fare === 25, `¥${sdOnly.fare}`);
const dxj1 = planRoute(p, '大兴机场', '草桥', { weight: 'fast' });
if (dxj1) {
  console.log('      大兴机场→草桥:', `¥${dxj1.fare}`, dxj1.fareDetails.map((d) => `${d.lineName}[${d.systemName}] ¥${d.total}`).join(' + '));
  check('大兴机场线 大兴机场→草桥 ¥35', dxj1.fare === 35, `¥${dxj1.fare}`);
}
const dxj2 = planRoute(p, '大兴机场', '大兴新城', { weight: 'fast' });
if (dxj2) {
  console.log('      大兴机场→大兴新城:', `¥${dxj2.fare}`, dxj2.fareDetails.map((d) => `${d.lineName}[${d.systemName}] ¥${d.total}`).join(' + '));
  check('大兴机场线 大兴机场→大兴新城 ¥25', dxj2.fare === 25, `¥${dxj2.fare}`);
}

// --- 7. 出站换乘计价口径（与 MetroAndroid FareCalculator 同步） ---
console.log('\n7) 出站换乘连续 / 分段计价');
const mapDir = 'D:/Desktop/Workspace/MetroAndroid/map/json/';
const pWh = importMetro(JSON.parse(readFileSync(mapDir + '武汉地铁.json', 'utf8')));
const rWh = planRoute(pWh, '武汉火车站', '厂前', { weight: 'fast' });
check('武汉连续计价虚拟换乘不切断票价', !!rWh && rWh.fareDetails.length === 1
  && rWh.segments.some((s) => s.isVirtual && s.fareMode === 'continuous'),
  rWh ? `¥${rWh.fare} / ${rWh.fareDetails.length} 段明细` : '不可达');
const pSz = importMetro(JSON.parse(readFileSync(mapDir + '深圳地铁.json', 'utf8')));
const rBus = planRoute(pSz, '梅塘', '深理工', { weight: 'fast' });
check('纯公交接驳区间票价为 0', !!rBus && rBus.fare === 0
  && rBus.segments.some((s) => s.isVirtual && s.fareMode === 'split'),
  rBus ? `¥${rBus.fare} / ${rBus.segments[0].mode}` : '不可达');
const rSz = planRoute(pSz, '上梅林', '梅林关', { weight: 'fast' });
check('分段计价虚拟换乘切断票价', !!rSz && rSz.fare === 2
  && rSz.segments.some((s) => s.isVirtual && s.fareMode === 'split'),
  rSz ? `¥${rSz.fare} / ${rSz.fareDetails.length} 段明细` : '不可达');

console.log(`\n${failed === 0 ? '全部通过 ✓' : `${failed} 项失败 ✗`}`);
process.exitCode = failed === 0 ? 0 : 1;
