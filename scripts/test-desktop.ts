// Metro View 桌面版离线自检（TypeScript）：校验内置地图、数据层与规划器。
//
// 运行环境：Node.js CLI 测试脚本（tsx 运行，如 npm run test:desktop）。
// 覆盖范围：resources/maps 下 16 份地图的 v2 结构与双时间轴里程、北京/上海路径规划、
//           三入口 HTML 与源码集成断言、时间轴线路分类、拥挤度/换乘/票价/运营规则与自定义权重。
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

// ---------- 与 MetroAndroid 同步：删除 12/13 号线短区间、补齐三城暂缓站 ----------
const removedShortDirs = ['G12_0', 'G12_1', 'G12_2', 'G12_3', 'G13_0', 'G13_1'];
const gzDirIds = new Set<string>([
  ...(gz.raw.lines.G12.direction || []).map((d: any) => d.id),
  ...(gz.raw.lines.G13.direction || []).map((d: any) => d.id),
]);
check('广州 12/13 号线短区间已删除',
  removedShortDirs.every(id => !gzDirIds.has(id))
  && !gz.crowdRules.some((r: any) => removedShortDirs.includes(r.dirKey.split('|')[1])),
  '保留方向 ' + Array.from(gzDirIds).join(','));

const pendingCases: Array<[any, string, string, string, string, string[]]> = [
  [gz, '广州', '美的大道', '燕山', '洪圣沙', ['G7']],
  [D.create(JSON.parse(fs.readFileSync(path.join(dir, '北京地铁.json'), 'utf8')), false), '北京', '善各庄', '张郭庄', '高家园', ['B14']],
  [sh, '上海', '封浜', '桂桥路', '龙居路', ['S14']],
];
for (const [data, city, a, b, pending, lines] of pendingCases) {
  const st = data.stationByName.get(pending);
  const rulePending = st && lines.every((lid) =>
    st.lines.some((l: any) => l.id === lid && l.status === 'pending'));
  const dirPending = lines.every((lid) =>
    Object.entries(data.raw.lines || {}).some(([id, lo]: any) => id === lid &&
      (lo.direction || []).some((d: any) =>
        (d.station || []).some((s: any) => s.name === pending && s.status === 'pending'))));
  const r = P.plan(data, a, b, { weight: 'fast' })[0];
  check(city + ' 暂缓站 ' + pending + ' 两处同标且不参与规划',
    !!rulePending && !!dirPending && !!r && r.path.indexOf(pending) < 0,
    r ? r.minutes + ' 分钟 / ' + r.path.length + ' 站' : '不可达');
}
// 广州火车站仅 G11 / G14 暂缓，G2 / G5 / G22 仍可正常到达，故按线路段校验
const toGzStation = P.plan(gz, '太平', '广州火车站', { weight: 'fast' })[0];
check('广州火车站 G11/G14 暂缓且 G14 不载客至该站',
  !!toGzStation
  && ['G11', 'G14'].every(lid => gz.stationByName.get('广州火车站').lines.some((l: any) => l.id === lid && l.status === 'pending'))
  && !toGzStation.segments.some((s: any) => s.lineId === 'G14' && s.stations.indexOf('广州火车站') >= 0),
  toGzStation ? toGzStation.segments.map((s: any) => s.lineId).join(' → ') : '不可达');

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
check('换乘类型返回中文名（同步 MetroAndroid 换乘表）', transfer.name === '同台换乘', transfer.name);
check('运营公司按线路查询', !!D.operatorForLine(bj, 'B1'));
check('运营公司按城市查询', D.operatorCompanies(bj, '北京').length > 0);
check('票价规则可读', D.fareRules(bj).segments.length > 0);
check('计价方式中文映射', fs.readFileSync(path.join(srcDir, 'pages', 'city.ts'), 'utf8').indexOf("distance: '按里程分段'") >= 0);

// ---------- 自定义权重 / 星期格式化 ----------
const custom = P.plan(bj, '西直门', '国贸', {
  weights: { distance: 0.02, transfer: 0.5, money: 0.2, time: 0.01, station: 0.1, crowd: 0.1 },
  minutes: 480,
})[0];
check('自定义权重规划可用', !!custom && custom.weight === 'custom' && custom.stops > 0);
check('结果含间隔与拥挤度', !!custom && custom.segments.every((s: any) => s.headwaySeconds > 0 && s.crowdFactor > 0));

check('星期显示为中文', D.formatDays(['mon', 'tue', 'wed', 'thu', 'fri']) === '工作日'
  && D.formatDays(['sat', 'sun']) === '周末'
  && D.formatDays(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']) === '每日');

// ---------- 与 MetroAndroid 同步：换乘规则与出站换乘计价 ----------
const refDir = path.join(ROOT, '..', 'MetroAndroid', 'map', 'json');
if (fs.existsSync(refDir)) {
  let synced = 0;
  for (const file of files) {
    const refPath = path.join(refDir, file);
    if (!fs.existsSync(refPath)) continue;
    const ref = JSON.parse(fs.readFileSync(refPath, 'utf8'));
    const cur = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const same = ['transfers', 'transfer_types', 'out_station_transfers']
      .every((k) => JSON.stringify(ref[k] ?? null) === JSON.stringify(cur[k] ?? null));
    if (same) synced++;
    else check(file + ' 换乘规则与 MetroAndroid 一致', false);
  }
  check('16 城换乘规则与 MetroAndroid 一致', synced === files.length, synced + '/' + files.length);
}

const shTransfer = D.transferDetail(sh, '曹杨路', 'S11', 'S14');
check('同站出站换乘状态与连续计价', shTransfer.status === 'out_station'
  && shTransfer.outStation && shTransfer.fareMode === 'continuous' && shTransfer.seconds === 480,
  shTransfer.name + ' / ' + shTransfer.seconds + ' 秒 / ' + shTransfer.fareMode);
const shSplit = D.transferDetail(sh, '国家会展中心', 'S17', 'S2');
check('同站分段计价出站换乘', shSplit.status === 'out_station' && shSplit.fareMode === 'split',
  shSplit.fareMode + ' / ' + shSplit.seconds + ' 秒');

const wh = D.create(JSON.parse(fs.readFileSync(path.join(dir, '武汉地铁.json'), 'utf8')), false);
const whVt = D.virtualOption(wh, '汉口火车站', '汉口站北广场');
check('武汉连续计价虚拟换乘与时限', !!whVt && whVt.fareMode === 'continuous'
  && whVt.limitMinutes === 45, whVt ? whVt.fareMode + ' / ' + whVt.limitMinutes + ' 分钟' : '无规则');
const rWh = P.plan(wh, '武汉火车站', '厂前', { weight: 'fast' })[0];
check('连续计价虚拟换乘不切断票价', Boolean(rWh && rWh.segments.length === 2
  && rWh.segments[0].isVirtual && rWh.segments[0].fareMode === 'continuous'
  && rWh.fare === D.fare(wh, rWh.distance, rWh.segments[1].lineId)),
  rWh ? '¥' + rWh.fare + '（单段基准 ¥' + D.fare(wh, rWh.distance, rWh.segments[1].lineId) + '）' : '不可达');

const sz = D.create(JSON.parse(fs.readFileSync(path.join(dir, '深圳地铁.json'), 'utf8')), false);
const szBus = D.virtualOption(sz, '梅塘', '深理工');
check('深圳脱网公交接驳与分段计价', !!szBus && szBus.mode === 'bus'
  && szBus.fareMode === 'split' && (szBus.lines || []).some((l: string) => l.indexOf('莞深畅行接驳线') >= 0),
  szBus ? szBus.mode + ' / ' + szBus.fareMode + ' / ' + szBus.lines.join('、') : '无规则');
const rSzSplit = P.plan(sz, '上梅林', '梅林关', { weight: 'fast' })[0];
check('分段计价虚拟换乘切断票价且纯步行不计费', Boolean(rSzSplit
  && rSzSplit.segments.some((s: any) => s.isVirtual && s.fareMode === 'split')
  && rSzSplit.fare === D.fare(sz, rSzSplit.distance, rSzSplit.segments[0].lineId)),
  rSzSplit ? '¥' + rSzSplit.fare + ' / ' + rSzSplit.segments.length + ' 段' : '不可达');
const szOut = D.transferDetail(sz, '福田口岸', 'SZ4', 'SZ10');
check('深圳福田口岸同站分段计价出站换乘', szOut.status === 'out_station'
  && szOut.fareMode === 'split' && szOut.seconds === 180,
  szOut.fareMode + ' / ' + szOut.seconds + ' 秒');

console.log('\n' + (failed ? failed + ' 项失败' : '全部通过'));
process.exit(failed ? 1 : 0);
