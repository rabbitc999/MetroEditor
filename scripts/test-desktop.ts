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
import { trackCurve } from '../src/shared/curves';
import { exportMetro, importMetro, lineGeometry } from '../src/shared/metro';
import { emptyProject } from '../src/shared/types';
import { addSegmentPt, markDirty, refreshLineGeometries, setProject, upsertLine } from '../src/web/store';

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

// 暂缓开通站应在详情站点链中可见（如北京 22 号线东大桥、金台夕照），但规划仍不载客
const bj22 = bj.raw.lines.B22.direction[0];
const bj22Pending = ['东大桥', '金台夕照'];
const bj22RawNames = (bj22.station || []).map((s: any) => s.name);
const bj22OpenNames = D.openStations(bj22).stations.map((s: any) => s.name);
check('北京 22 号线暂缓站保留在方向站表、不参与载客区间',
  bj22Pending.every(n => bj22RawNames.includes(n) && !bj22OpenNames.includes(n)
    && (bj22.station || []).some((s: any) => s.name === n && s.status === 'pending')),
  '原始 ' + bj22RawNames.length + ' 站 / 载客 ' + bj22OpenNames.length + ' 站');
const desktopSrcDir = path.join(ROOT, 'src', 'desktop');
const linePageSrc = fs.readFileSync(path.join(desktopSrcDir, 'pages', 'line.ts'), 'utf8');
const rendererSrc = fs.readFileSync(path.join(desktopSrcDir, 'map', 'renderer.ts'), 'utf8');
check('线路详情站点链展示暂缓开通站并标注',
  linePageSrc.includes('dir.station') && linePageSrc.includes('暂缓开通') && linePageSrc.includes('station-chain-status'));
// 方向标题按实际载客起讫展示：北京 22 号线数据是「东大桥→平谷」，实际「红庙→平谷」
check('方向标题不把暂缓站写成列车起讫',
  bj22OpenNames[0] === '红庙' && bj22OpenNames[bj22OpenNames.length - 1] === '平谷'
  && linePageSrc.includes('operatingList') && !linePageSrc.includes("'：' + (dir.start || '—') + ' → ' + (dir.end || '—')"));
check('地图渲染区分暂缓线路且与在营换乘站不冲突',
  rendererSrc.includes('pending-container') && rendererSrc.includes('pending-tag')
  && !rendererSrc.includes('(info.lines || []).map(l => l.status).filter(Boolean)'));

const srcDir = path.join(ROOT, 'src', 'desktop');
for (const entry of ['index.html', 'editor.html', 'map.html']) {
  check('入口存在 ' + entry, fs.existsSync(path.join(ROOT, entry)));
}
const appSrc = fs.readFileSync(path.join(srcDir, 'app.ts'), 'utf8');
const bridgeSrc = fs.readFileSync(path.join(srcDir, 'map', 'bridge.ts'), 'utf8');
check('编辑器已集成到侧栏导航', appSrc.indexOf("id: 'editor'") >= 0 && appSrc.indexOf('线路编辑') >= 0);
check('地图消息桥已移植为 TS', bridgeSrc.indexOf('metro:load') >= 0 && bridgeSrc.indexOf('__desktopPostStation') >= 0);
// 编辑器消息桥两端协议必须一致：宿主处理 metro-editor:save 与 markSaved，编辑器回复 raw 并清脏
const editorPageSrc = fs.readFileSync(path.join(srcDir, 'pages', 'editor.ts'), 'utf8');
const embedBridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'web', 'embedBridge.ts'), 'utf8');
check('编辑器与宿主保存消息协议一致',
  editorPageSrc.indexOf("'metro-editor:save'") >= 0 && editorPageSrc.indexOf("'metro-editor:markSaved'") >= 0
  && embedBridgeSrc.indexOf("'metro-editor:save'") >= 0 && embedBridgeSrc.indexOf("'metro-editor:markSaved'") >= 0);
check('不含内部 JS 源码', !fs.existsSync(path.join(srcDir, 'main.js')) && !fs.existsSync(path.join(ROOT, 'main.js')));

// 通勤距离、覆盖预览、历史行程、收藏路线已删除：页面文件、导航与相关入口均不应残留
const removedPages = ['commute', 'coverage', 'history', 'favorites'];
const pagesIndexSrc = fs.readFileSync(path.join(srcDir, 'pages', 'index.ts'), 'utf8');
const routePageSrc = fs.readFileSync(path.join(srcDir, 'pages', 'route.ts'), 'utf8');
const queryPageSrc = fs.readFileSync(path.join(srcDir, 'pages', 'query.ts'), 'utf8');
const settingsPageSrc = fs.readFileSync(path.join(srcDir, 'pages', 'settings.ts'), 'utf8');
check('已移除通勤/覆盖预览/历史行程/收藏路线功能',
  removedPages.every(id => !fs.existsSync(path.join(srcDir, 'pages', id + '.ts')))
  && removedPages.every(id => !appSrc.includes("id: '" + id + "'") && !pagesIndexSrc.includes("'" + id + "'"))
  && !routePageSrc.includes('收藏路线') && !routePageSrc.includes('加入历史')
  && !queryPageSrc.includes('最近查询') && !settingsPageSrc.includes('清空历史'));

// ---------- 时间轴线路分类、方向与规则数据 ----------
const nowIds = D.visibleLineIds(bj, false);
const futureIds = D.visibleLineIds(D.create(JSON.parse(fs.readFileSync(path.join(dir, '北京地铁.json'), 'utf8')), true), true);
const planned = D.futureOnlyLineIds(bj);
check('时间轴线路分类无交叉', nowIds.every(id => planned.indexOf(id) < 0),
  '现有 ' + nowIds.length + ' / 规划 ' + planned.length + ' / 未来可见 ' + futureIds.length);
check('规划线路属于未来线网', planned.every(id => futureIds.indexOf(id) >= 0));
const directions = D.stationDirections(bj, '西直门', false);
check('站点方向查询可用', directions.length > 0 && directions.every(d => d.lineId && d.lineName), directions.length + ' 个方向');
const anhuaLines = D.stationLines(bj, '安华桥');
check('站点所属线路按 ID 去重', anhuaLines.length === 2 && new Set(anhuaLines).size === anhuaLines.length,
  anhuaLines.join('、'));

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

// ---------- 编辑器轨道 polyline：编辑完成 / 画完线路 / 保存时按插值曲线生成 ----------
const proj = emptyProject('测试');
proj.stations = [
  { name: 'A', lon: 116.0, lat: 40.0 },
  { name: 'B', lon: 116.1, lat: 40.0 },
];
proj.lines = [{
  id: 'L1', name: '测试线', color: '#ff0000',
  station_ids: ['A', 'B'],
  geometry: [[116.0, 40.0], [116.1, 40.0]], // 导入时固化的直线折线
  segments: [{ a: 'A', b: 'B', curve: 'smooth', pts: [[116.05, 40.06]] }],
}];
setProject(proj);
check('载入项目按插值曲线规范化轨道折线', proj.lines[0].geometry.length > 2,
  proj.lines[0].geometry.length + ' 点');
// 模拟画完线路：upsertLine 触发 markDirty，自动按插值曲线生成折线
proj.lines[0].segments![0].pts = [[116.05, 40.12]];
upsertLine(proj.lines[0]);
check('画完线路按插值曲线生成轨道折线', proj.lines[0].geometry.some(p => p[1] > 40.06),
  '最高纬度 ' + Math.max(...proj.lines[0].geometry.map(p => p[1])).toFixed(4));
// 模拟曲线调整后编辑完成：markDirty 刷新缓存折线
proj.lines[0].segments![0].pts = [[116.05, 39.94]];
markDirty();
check('编辑完成后自动按插值曲线更新轨道折线', proj.lines[0].geometry.some(p => p[1] < 39.98),
  '最低纬度 ' + Math.min(...proj.lines[0].geometry.map(p => p[1])).toFixed(4));
// 模拟保存：refreshLineGeometries 显式刷新缓存折线
proj.lines[0].geometry = [[116.0, 40.0], [116.1, 40.0]];
refreshLineGeometries(proj);
check('保存时自动按插值曲线更新轨道 polyline', proj.lines[0].geometry.some(p => p[1] < 39.98),
  proj.lines[0].geometry.length + ' 点');
// 纯平滑线形（无转弯点）：整线 Hermite 插值应在站处圆顺，不再退化为折线
proj.stations[1].lon = 116.05;
proj.stations[1].lat = 40.05;
proj.stations.push({ name: 'C', lon: 116.1, lat: 40.0 });
proj.lines[0].station_ids = ['A', 'B', 'C'];
proj.lines[0].segments = [
  { a: 'A', b: 'B', curve: 'smooth' },
  { a: 'B', b: 'C', curve: 'smooth' },
];
refreshLineGeometries(proj);
const smoothPath = proj.lines[0].geometry;
// 与 A→B→C 直连折线对比：平滑曲线在 B 附近应向内圆顺（偏离直线）
const straightLatAt = (lon: number) => lon <= 116.05
  ? 40.0 + (lon - 116.0)
  : 40.05 - (lon - 116.05);
const maxBend = Math.max(...smoothPath.map(p => Math.abs(p[1] - straightLatAt(p[0]))));
check('纯平滑线形按整线插值生成圆顺曲线', smoothPath.length > 8 && maxBend > 0.0005,
  smoothPath.length + ' 点 / 最大偏离 ' + maxBend.toFixed(5) + '°');

// ---------- 整线控制点插值：某段插值后后续段自动插值，且起止切线沿首末控制弦 ----------
const segProj = emptyProject('整线插值');
segProj.stations = [
  { name: 'A', lon: 116.00, lat: 40.00 },
  { name: 'B', lon: 116.02, lat: 40.03 },
  { name: 'C', lon: 116.06, lat: 40.05 },
  { name: 'D', lon: 116.10, lat: 40.02 },
];
segProj.lines = [{
  id: 'L1', name: '插值线', color: '#ff0000',
  station_ids: ['A', 'B', 'C', 'D'],
  whole_interp: true,
  geometry: [],
  segments: [
    { a: 'A', b: 'B', curve: 'smooth' },
    { a: 'B', b: 'C', curve: 'smooth', pts: [[116.03, 40.09]] },
    { a: 'C', b: 'D', curve: 'smooth' },
  ],
}];
const segMap = new Map(segProj.stations.map((s) => [s.name, s]));
const segPath = lineGeometry(segProj.lines[0], segMap);
// 最后一段（C→D，无 pts）不再是直连折线，而随整线插值产生弯曲
const chordLat = (lon: number) => 40.05 + (40.02 - 40.05) * (lon - 116.06) / (116.10 - 116.06);
const tailBend = Math.max(...segPath.filter((p) => p[0] >= 116.06).map((p) => Math.abs(p[1] - chordLat(p[0]))));
check('某段插值后后续无控制点段自动插值不断成折线', tailBend > 0.0005,
  '末段最大偏离 ' + tailBend.toFixed(5) + '°');
// 全部控制点必须精确落在插值曲线上
const ctrlCandidates: [number, number][] = [
  [116.00, 40.00], [116.02, 40.03], [116.03, 40.09], [116.06, 40.05], [116.10, 40.02],
];
const maxCtrlMiss = Math.max(...ctrlCandidates.map((c) =>
  Math.min(...segPath.map((p) => Math.hypot(p[0] - c[0], p[1] - c[1])))));
check('整线插值穿过全部站点与控制点', maxCtrlMiss < 1e-6, '最大偏离 ' + maxCtrlMiss.toFixed(8) + '°');
// 起止切线方向约束：起点沿 A→B、终点沿 C→D
const dirOf = (a: [number, number], b: [number, number]) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
  return [dx / L, dy / L];
};
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1];
const startDot = dot(dirOf(segPath[0], segPath[3]), dirOf([116.00, 40.00], [116.02, 40.03]));
const endDot = dot(dirOf(segPath[segPath.length - 4], segPath[segPath.length - 1]), dirOf([116.06, 40.05], [116.10, 40.02]));
check('整线插值起止切线沿首末控制弦', startDot > 0.999 && endDot > 0.999,
  '起点 ' + startDot.toFixed(5) + ' / 终点 ' + endDot.toFixed(5));
// 导出 / 导入保留整线插值标记与可编辑控制点（防止保存后几何信息丢失）
const roundTrip = importMetro(exportMetro(segProj));
const rtSegs = roundTrip.lines[0].segments ?? [];
check('整线插值标记经导出导入保持', roundTrip.lines[0].whole_interp === true);
check('保存后区间控制点不丢失', rtSegs.length === 3
  && rtSegs[1].pts?.length === 1
  && Math.abs(rtSegs[1].pts![0][0] - 116.03) < 1e-7
  && Math.abs(rtSegs[1].pts![0][1] - 40.09) < 1e-7
  && rtSegs[0].curve === 'smooth' && rtSegs[2].curve === 'smooth',
  rtSegs.map((s) => s.pts?.length ?? 0).join('/'));
const rtPath = lineGeometry(roundTrip.lines[0], new Map(roundTrip.stations.map((s) => [s.name, s])));
check('保存后轨道几何与编辑时一致', maxCtrlMiss < 1e-6 && rtPath.length === segPath.length
  && rtPath.every((p, i) => Math.hypot(p[0] - segPath[i][0], p[1] - segPath[i][1]) < 1e-9),
  rtPath.length + ' 点');
// 底图背景（bbox / 路网 / 绿地等几何）保存往返不丢失
segProj.background = { bbox: [115.9, 39.9, 116.2, 40.1], road: [[[116.0, 40.0], [116.1, 40.1]]] };
const bgRoundTrip = importMetro(exportMetro(segProj));
check('保存后底图背景几何与 bbox 不丢失',
  JSON.stringify(bgRoundTrip.background) === JSON.stringify(segProj.background));
// 闭合线路首尾切线统一取首末弦角平分线，接缝圆顺
const loopPath = trackCurve([[116.00, 40.00], [116.02, 40.03], [116.06, 40.05], [116.10, 40.02], [116.04, 39.98], [116.00, 40.00]]);
const loopDot = dot(dirOf(loopPath[0], loopPath[3]), dirOf(loopPath[loopPath.length - 4], loopPath[loopPath.length - 1]));
check('闭合线路首尾切线连续', loopDot > 0.99, '切线点积 ' + loopDot.toFixed(5));
// 导入的旧线路（无 whole_interp 标记）新增控制点后应自动启用整线插值，控制点立即生效
const legacyProj = emptyProject('旧线');
legacyProj.stations = [
  { name: 'A', lon: 116.00, lat: 40.00 },
  { name: 'B', lon: 116.02, lat: 40.03 },
  { name: 'C', lon: 116.06, lat: 40.05 },
  { name: 'D', lon: 116.10, lat: 40.02 },
];
legacyProj.lines = [{
  id: 'L1', name: '旧线', color: '#ff0000',
  station_ids: ['A', 'B', 'C', 'D'],
  geometry: [],
  segments: [
    { a: 'A', b: 'B', curve: 'smooth' },
    { a: 'B', b: 'C', curve: 'smooth' },
    { a: 'C', b: 'D', curve: 'smooth' },
  ],
}];
setProject(legacyProj);
addSegmentPt('L1', 1, [116.03, 40.09]);
const legacyPath = legacyProj.lines[0].geometry;
const legacyCtrlMiss = Math.min(...legacyPath.map((p) => Math.hypot(p[0] - 116.03, p[1] - 40.09)));
const legacyTailBend = Math.max(...legacyPath.filter((p) => p[0] >= 116.06).map((p) => Math.abs(p[1] - chordLat(p[0]))));
check('旧线路添加控制点自动启用整线插值', legacyProj.lines[0].whole_interp === true
  && legacyCtrlMiss < 1e-6 && legacyTailBend > 0.0005,
  '控制点偏离 ' + legacyCtrlMiss.toFixed(7) + '° / 末段弯曲 ' + legacyTailBend.toFixed(5) + '°');

// ---------- 与 MetroAndroid map.js 线路级几何口径对齐（不修改 map.js 原样显示插值曲线） ----------
/** 复刻 map.js 的 kmBetweenLonLat，地球半径 6371.0088 km。 */
function mapJsKm(a: number[], b: number[]): number {
  const r = 6371.0088;
  const p1 = (a[1] * Math.PI) / 180;
  const p2 = (b[1] * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((b[0] - a[0]) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 复刻 map.js 的 trackCumKm。 */
function mapJsCumKm(track: Record<string, unknown>): number[] {
  const path = track.path as number[][];
  const cd = [0];
  for (let i = 1; i < path.length; i++) cd.push(cd[i - 1] + mapJsKm(path[i - 1], path[i]));
  return cd;
}

/** 复刻 map.js 的 trackPointAtKm。 */
function mapJsPointAtKm(track: Record<string, unknown>, km: number, cd: number[]): number[] {
  const pts = track.path as number[][];
  if (km <= cd[0]) return pts[0];
  if (km >= cd[cd.length - 1]) return pts[pts.length - 1];
  let lo = 0;
  let hi = cd.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cd[mid] <= km) lo = mid;
    else hi = mid;
  }
  const seg = cd[hi] - cd[lo];
  const t = seg > 0 ? (km - cd[lo]) / seg : 0;
  return [pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t, pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t];
}

/** 复刻 map.js 的 sliceLinear / trackSlicePoints，按 spans 里程切片轨道。 */
function mapJsSlice(track: Record<string, unknown>, fromKm: number, toKm: number): number[][] {
  const pts = track.path as number[][];
  const cd = mapJsCumKm(track);
  const rev = toKm < fromKm;
  const lo = Math.min(fromKm, toKm);
  const hi = Math.max(fromKm, toKm);
  const out: number[][] = [mapJsPointAtKm(track, lo, cd)];
  for (let i = 0; i < pts.length; i++) {
    if (cd[i] > lo && cd[i] < hi) out.push(pts[i]);
  }
  out.push(mapJsPointAtKm(track, hi, cd));
  if (rev) out.reverse();
  return out;
}

const mapJsOut = exportMetro(segProj) as Record<string, any>;
const b1 = mapJsOut.lines.L1;
const b1Track = b1.geometry.tracks[0];
const b1Spans = b1.geometry.spans as Record<string, unknown>[];
const b1Cd = mapJsCumKm(b1Track);
check('导出线路级几何同时包含 tracks 与 spans',
  b1Track.path.length === segPath.length && b1Spans.length >= 6
  && b1Spans.some((s) => s.from === 'B' && s.to === 'C')
  && b1Spans.some((s) => s.from === 'C' && s.to === 'B'),
  'tracks ' + b1Track.path.length + ' 点 / spans ' + b1Spans.length + ' 条');
const b1Pair = new Map(b1Spans.map((s) => [s.from + '|' + s.to, s]));
const bcSpan = b1Pair.get('B|C')!;
const bcSlice = mapJsSlice(b1Track, bcSpan.from_km as number, bcSpan.to_km as number);
const bcCtrlMiss = Math.min(...bcSlice.map((p) => Math.hypot(p[0] - 116.03, p[1] - 40.09)));
const bcChordMax = Math.max(...bcSlice.map((p) => Math.abs(p[1] - 40.03 - (40.05 - 40.03) * (p[0] - 116.02) / (116.06 - 116.02))));
check('map.js 按 spans 切片还原原样插值曲线与控制点',
  bcSlice.length > 10 && bcCtrlMiss < 1e-6 && bcChordMax > 0.001,
  bcSlice.length + ' 点 / 控制点偏离 ' + bcCtrlMiss.toFixed(8) + '° / 弦高 ' + bcChordMax.toFixed(5) + '°');
const b1Dir0 = b1.direction[0].station as Record<string, unknown>[];
const nextMatchesSpan = b1Dir0.slice(0, -1).every((st, i) => {
  const sp = b1Pair.get(st.name + '|' + b1Dir0[i + 1].name);
  return sp && Math.abs(Number(st.next) - Math.abs(Number(sp.to_km) - Number(sp.from_km))) < 0.0011;
});
check('direction[].station[].next 与 spans 里程一致', nextMatchesSpan);
check('spans 里程与 tracks 累计里程同口径',
  b1Spans.every((s) => Number(s.from_km) <= b1Cd[b1Cd.length - 1] + 1e-6
    && Number(s.to_km) <= b1Cd[b1Cd.length - 1] + 1e-6));

// 16 城导出后所有方向相邻站对都能在 spans 中找到（map.js 不会退回站点间默认折线）
let allSpanPairs = 0;
let missingSpanPairs = 0;
for (const file of files) {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const exported = exportMetro(importMetro(raw)) as Record<string, any>;
  for (const l of Object.values<any>(exported.lines)) {
    const pair = new Map<string, unknown>();
    for (const s of l.geometry.spans || []) pair.set(s.from + '|' + s.to, s);
    for (const dir of l.direction) {
      const names = (dir.station as Record<string, unknown>[]).map((s) => String(s.name));
      const seq = dir.is_loop && names.length > 2 && names[0] !== names[names.length - 1]
        ? [...names, names[0]]
        : names;
      for (let i = 0; i + 1 < seq.length; i++) {
        allSpanPairs++;
        if (!pair.has(seq[i] + '|' + seq[i + 1])) missingSpanPairs++;
      }
    }
  }
}
check('16 城导出线路级 spans 覆盖全部方向站对', allSpanPairs > 5000 && missingSpanPairs === 0,
  allSpanPairs + ' 站对 / 缺失 ' + missingSpanPairs);

console.log('\n' + (failed ? failed + ' 项失败' : '全部通过'));
process.exit(failed ? 1 : 0);
