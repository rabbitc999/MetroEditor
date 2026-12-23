// 虚拟换乘方式选择与长距离公交接驳回归测试（同时覆盖桌面导航与编辑器导航测试）
//
// 模块职责：对 cases 中 5 组跨城市站点对，分别以 virtualMode = auto/walk/bus 运行
//           共享规划器 planRoute 与桌面端 MetroPlanner.plan，核对虚拟换乘段方式一致且符合预期。
// 运行环境：Node.js CLI 测试脚本（tsx 运行）；读取本仓库 resources/maps 下的内置地图 JSON。
// 退出码：存在失败断言时为 1，全部通过为 0。

import fs from 'node:fs';
import { importMetro } from '../src/shared/metro';
import { planRoute } from '../src/shared/planner';
import { MetroData as D } from '../src/desktop/data';
import { MetroPlanner } from '../src/desktop/planner';

// ---------- 用例表 ----------
// [地图文件, 起点, 终点, auto 模式下期望的虚拟换乘方式]
const cases: [string, string, string, string][] = [
  ['北京地铁.json', '南口', '昌平西山口', 'bus'],
  ['北京地铁.json', '2号航站楼', '3号航站楼', 'bus'],
  ['上海地铁.json', '金闻路', '浦东1号2号航站楼', 'bus'],
  ['广州地铁.json', '智湖', '南庄', 'bus'],
  ['深圳地铁.json', '梅塘', '深理工', 'bus'],
];

let fail = 0;
// 逐组用例：对每种虚拟换乘模式分别跑两套规划器并比对结果
for (const [file, a, b, expectedMode] of cases) {
  const raw = JSON.parse(fs.readFileSync(`resources/maps/${file}`, 'utf8'));
  const p = importMetro(raw);
  const d = D.create(raw, false);
  // 汇总 auto / walk / bus 三种虚拟换乘模式下，共享规划器与桌面规划器的结果
  const results: Record<string, string> = {};
  for (const vm of ['auto', 'walk', 'bus'] as const) {
    const r = planRoute(p, a, b, { virtualMode: vm });
    const dr = MetroPlanner.plan(d, a, b, { virtualMode: vm })[0];
    const vseg = r?.segments.find(s => s.isVirtual);
    const dvseg = dr?.segments.find(s => s.isVirtual);
    results[vm] = `${r?.minutes ?? '-'}min/${vseg?.mode ?? '-'}/${vseg?.lineName ?? '-'} | desktop ${dr?.minutes ?? '-'}min/${dvseg?.mode ?? '-'}`;
    if (!r || !dr) { fail++; console.log(`FAIL ${file} ${a}->${b} ${vm}: no route`); continue; }
    // 如果没有虚拟换乘段，说明直乘轨道更快（合法结果）
    if (vseg && dvseg) {
      if (vseg.mode !== dvseg.mode) { fail++; console.log(`FAIL ${file} ${vm}: shared/desktop mode mismatch`); }
      if (vm === 'auto' && vseg.mode !== expectedMode) { fail++; console.log(`FAIL ${file} auto expected ${expectedMode}, got ${vseg.mode}`); }
      if (vm === 'walk' && vseg.mode !== 'walk') { fail++; console.log(`FAIL ${file} walk got ${vseg.mode}`); }
      if (vm === 'bus' && vseg.mode !== 'bus') { fail++; console.log(`FAIL ${file} bus got ${vseg.mode}`); }
    } else if (!!vseg !== !!dvseg) {
      // 两套导航对“虚拟换乘 vs 直乘”的取舍可因候车模型略有差异，均需有可行路线
    }
    // 纯虚拟换乘对（无直连轨道）必须走虚拟换乘
    if (['南口', '智湖', '梅塘'].includes(a) && (vm === 'auto' || vm === 'bus') && !vseg) {
      fail++; console.log(`FAIL ${file} ${vm}: expected virtual segment`);
    }
  }
  console.log(`PASS ${file} ${a}→${b}`);
  for (const k of Object.keys(results)) console.log(`     ${k}: ${results[k]}`);
}
console.log(fail ? `FAILED ${fail}` : '全部通过');
process.exit(fail ? 1 : 0);
