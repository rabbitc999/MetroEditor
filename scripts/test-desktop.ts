// Metro View 桌面版离线自检（TypeScript）：校验内置地图、数据层与规划器。
//
// 运行环境：Node.js CLI 测试脚本（tsx 运行，如 npm run test:desktop）。
// 覆盖范围：resources/maps 下 16 份地图的 v2 结构与双时间轴里程、北京/上海路径规划、
//           三入口 HTML 与源码集成断言、时间轴线路分类、拥挤度/换乘/票价/运营规则、自定义权重与多站规划。
// 约定：每项检查打印 PASS/FAIL；存在失败时进程退出码为 1，全部通过为 0。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MetroData as D } from '../src/desktop/data';
import { MetroPlanner as P } from '../src/desktop/planner';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(ROOT, 'resources', 'maps');
let failed = 0;

/**
 * 记录并打印一项断言结果；失败时累加计数器（不立即中断，便于一次看完所有失败项）。
 * @param name 检查项名称
 * @param ok 断言是否成立
 * @param detail 附加说明（可选）
 */
function check(name: string, ok: boolean, detail?: string): void {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failed++;
}

// ---------- 内置地图结构与里程 ----------
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
check('16 份内置地图', files.length === 16, files.length + ' 份');

for (const file of files) {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const data = D.create(raw, false);
  check(file + ' v2 结构', Array.isArray(raw.stations) && raw.stations.length > 0, raw.stations.length + ' 站');
  const now = D.networkLength(data);
  const future = D.networkLength(D.create(raw, true));
  check(file + ' 双时间轴里程 >= 0', now > 0 && future > 0, now.toFixed(1) + ' / ' + future.toFixed(1) + ' km');
}

// ---------- 路径规划样例 ----------
const bj = D.create(JSON.parse(fs.readFileSync(path.join(dir, '北京地铁.json'), 'utf8')), false);
// 样例覆盖同线、跨线、机场/枢纽等北京常见出行场景
const cases = [['西直门', '国贸'], ['苹果园', '环球度假区'], ['北京南站', '团结湖'], ['积水潭', '劲松']];
for (const [a, b] of cases) {
  const r = P.plan(bj, a, b, { weight: 'fast' })[0];
  check('北京 ' + a + '→' + b, !!r && r.path.length > 1 && r.segments.length > 0,
    r ? r.minutes + ' 分钟 / ' + r.distance.toFixed(1) + ' km / ' + r.transfers + ' 换乘 / ¥' + r.fare : '不可达');
}

// ---------- 上海样例与源码集成断言 ----------
const sh = D.create(JSON.parse(fs.readFileSync(path.join(dir, '上海地铁.json'), 'utf8')), false);
const rs = P.plan(sh, '人民广场', '陆家嘴', { weight: 'fast' })[0];
check('上海 人民广场→陆家嘴', !!rs && rs.path.length > 1,
  rs ? rs.minutes + ' 分钟 / ' + rs.distance.toFixed(1) + ' km' : '不可达');

// 广州 14 号线在新和分岔：太平→朱村必须在 新和 换镇龙方向 14 号线，再在 镇龙 换 21 号线
const gz = D.create(JSON.parse(fs.readFileSync(path.join(dir, '广州地铁.json'), 'utf8')), false);
const rg = P.plan(gz, '太平', '朱村', { weight: 'fast' })[0];
const gzSegs = rg ? rg.segments.map((s: any) => s.lineId + ':' + s.from + '>' + s.to).join(' | ') : '';
check('广州 太平→朱村 支线换乘', !!rg && rg.transfers === 2
  && rg.segments.length === 3
  && rg.segments[0].from === '太平' && rg.segments[0].to === '新和' && rg.segments[0].lineId === 'G14'
  && rg.segments[1].from === '新和' && rg.segments[1].to === '镇龙' && rg.segments[1].lineId === 'G14'
  && rg.segments[2].from === '镇龙' && rg.segments[2].to === '朱村' && rg.segments[2].lineId === 'G21',
  rg ? rg.minutes + ' 分钟 / ' + rg.transfers + ' 换乘 / ' + gzSegs : '不可达');
const branchTransfer = D.transferDetail(gz, '新和', 'G14', 'G14', 'G14#0', 'G14#1');
check('同线换交路计入换乘耗时', branchTransfer.seconds > 0, branchTransfer.seconds + ' 秒');

const srcDir = path.join(ROOT, 'src', 'desktop');
for (const entry of ['index.html', 'editor.html', 'map.html']) {
  check('入口存在 ' + entry, fs.existsSync(path.join(ROOT, entry)));
}
const appSrc = fs.readFileSync(path.join(srcDir, 'app.ts'), 'utf8');
const bridgeSrc = fs.readFileSync(path.join(srcDir, 'map', 'bridge.ts'), 'utf8');
check('编辑器已集成到侧栏导航', appSrc.indexOf("id: 'editor'") >= 0 && appSrc.indexOf('线路编辑') >= 0);
check('地图消息桥已移植为 TS', bridgeSrc.indexOf('metro:load') >= 0 && bridgeSrc.indexOf('__desktopPostStation') >= 0);
check('不含内部 JS 源码', !fs.existsSync(path.join(srcDir, 'main.js')) && !fs.existsSync(path.join(ROOT, 'main.js')));

// ---------- 时间轴线路分类、方向与规则数据 ----------
const nowIds = D.visibleLineIds(bj, false);
const futureIds = D.visibleLineIds(D.create(JSON.parse(fs.readFileSync(path.join(dir, '北京地铁.json'), 'utf8')), true), true);
const planned = D.futureOnlyLineIds(bj);
check('时间轴线路分类无交叉', nowIds.every(id => planned.indexOf(id) < 0),
  '现有 ' + nowIds.length + ' / 规划 ' + planned.length + ' / 未来可见 ' + futureIds.length);
check('规划线路属于未来线网', planned.every(id => futureIds.indexOf(id) >= 0));
const directions = D.stationDirections(bj, '西直门', false);
check('站点方向查询可用', directions.length > 0 && directions.every(d => d.lineId && d.lineName), directions.length + ' 个方向');

check('拥挤度规则映射', bj.crowdRules.length > 0 && bj.crowdRules[0].dirKey.indexOf('|') > 0, bj.crowdRules.length + ' 条');
check('非高峰拥挤倍率中性', D.crowdFactor(bj, 'B2|B2_0', 600) === 1);
const transfer = D.transferDetail(bj, '西直门', 'B2', 'B4');
check('换乘类型明细可用', transfer.seconds > 0 && !!transfer.name, transfer.name + ' / ' + transfer.seconds + ' 秒');
check('换乘类型返回中文名', transfer.name === '站厅换乘', transfer.name);
check('运营公司按线路查询', !!D.operatorForLine(bj, 'B1'));
check('运营公司按城市查询', D.operatorCompanies(bj, '北京').length > 0);
check('票价规则可读', D.fareRules(bj).segments.length > 0);
check('计价方式中文映射', fs.readFileSync(path.join(srcDir, 'pages', 'city.ts'), 'utf8').indexOf("distance: '按里程分段'") >= 0);

// ---------- 自定义权重 / 多站顺序 / 星期格式化 ----------
const custom = P.plan(bj, '西直门', '国贸', {
  weights: { distance: 0.02, transfer: 0.5, money: 0.2, time: 0.01, station: 0.1, crowd: 0.1 },
  minutes: 480,
})[0];
check('自定义权重规划可用', !!custom && custom.weight === 'custom' && custom.stops > 0);
check('结果含间隔与拥挤度', !!custom && custom.segments.every((s: any) => s.headwaySeconds > 0 && s.crowdFactor > 0));

const order = D.multiStopOrder(bj, '西直门', '国贸', ['积水潭', '建国门', '鼓楼大街']);
check('多站规划顺序完整', order[0] === '西直门' && order[order.length - 1] === '国贸' && order.length === 5, order.join(' → '));
check('星期显示为中文', D.formatDays(['mon', 'tue', 'wed', 'thu', 'fri']) === '工作日'
  && D.formatDays(['sat', 'sun']) === '周末'
  && D.formatDays(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']) === '每日');

console.log('\n' + (failed ? failed + ' 项失败' : '全部通过'));
process.exit(failed ? 1 : 0);
