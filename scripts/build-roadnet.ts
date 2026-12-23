// 借助 MetroAndroid tools/gpkg_roads.py 的 PBF 口径，按指定经纬度 bbox 重生成各城路网，
// 并合并 MetroAndroid 内置地图中 bbox 内的路网 / 绿地 / 建筑（去重补全），
// 同时删除 JSON 中的水系数据（water / river / sea / coast）。
// 用法：npx tsx scripts/build-roadnet.ts [pbf路径] [--merge-only]
//
// 模块职责：重写本仓库 resources/maps/*.json 的 background.{road,highway,green,building,bbox,source}。
// 运行环境：Node.js CLI 脚本；需本机 Python（pyosmium + 可导入的 MetroAndroid gpkg_roads.py）
//           以及 MetroAndroid 内置地图目录作为合并来源。调用方：人工/发版时执行，非服务运行期依赖。
// 参数约定：
//   argv 中的 *.osm.pbf  指定数据源（缺省 osm/china-261219.osm.pbf）
//   --merge-only         跳过 Python 侧 PBF 扫描与路网重生成，仅执行本地合并/过滤步骤
//   --cities=北京,上海    只处理文件名以这些前缀开头的地图（逗号分隔，按文件名前缀匹配）
// 坐标约定：bbox 为显式 [minLon, minLat, maxLon, maxLat]（WGS84 度）；
//           传入 gpkg_roads 时按其 x0,x1,y0,y1 口径重排。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP_DIR = path.join(ROOT, 'resources', 'maps');
const METRO_ANDROID_TOOLS = 'D:/Desktop/Workspace/MetroAndroid/tools';
const METRO_ANDROID_MAPS = 'D:/Desktop/Workspace/MetroAndroid/app/src/main/assets/map';
// CLI 开关：--merge-only 仅做合并过滤，不调用 Python 重新提取路网
const MERGE_ONLY = process.argv.includes('--merge-only');
// CLI 参数：首个 .osm.pbf 参数为 PBF 路径，否则用仓库内默认样本
const PBF = process.argv.find(a => a.endsWith('.osm.pbf')) ?? path.join(ROOT, 'osm', 'china-261219.osm.pbf');
// CLI 参数：--cities=北京,上海，仅处理这些城市（按地图文件名前缀匹配；缺省处理全部）
const CITIES_ARG = process.argv.find(a => a.startsWith('--cities='));

// 待处理地图文件与城市名（去掉「地铁.json」后缀）
const files = fs.readdirSync(MAP_DIR).filter(f => f.endsWith('.json'))
  .filter(f => !CITIES_ARG || CITIES_ARG.slice(9).split(',').some(c => f.startsWith(c.trim())));
const cities = files.map(f => f.replace(/地铁\.json$/, ''));

// 指定经纬度 bbox：站点范围外扩 20%（至少 0.15°），并保证覆盖 1280×800 初始视口
const PAD_RATIO = 0.20;
const PAD_MIN = 0.15;
const VIEW_W = 1280, VIEW_H = 800, VIEW_MARGIN = 20, VIEW_FIT = 0.94;

/**
 * 依据站点坐标计算底图 bbox：将站点范围按 1280×800 视口等比居中后，取
 * 「外扩 20%、至少 0.15°、并足以完整容纳初始视口」三者中的最大值向四周扩展。
 * @param stations 站点数组（需含经纬度）
 * @returns [minLon, minLat, maxLon, maxLat]
 */
function bboxOf(stations: { lon: number; lat: number }[]): [number, number, number, number] {
  const xs = stations.map(s => s.lon), ys = stations.map(s => s.lat);
  const minLon = Math.min(...xs), maxLon = Math.max(...xs);
  const minLat = Math.min(...ys), maxLat = Math.max(...ys);
  const lonRange = maxLon - minLon || 0.01, latRange = maxLat - minLat || 0.01;
  const scale = Math.min((VIEW_W - 2 * VIEW_MARGIN) / lonRange,
                         (VIEW_H - 2 * VIEW_MARGIN) / latRange) * VIEW_FIT;
  const drawW = lonRange * scale, drawH = latRange * scale;
  const left = (VIEW_W - drawW) / 2, top = (VIEW_H - drawH) / 2;
  const needLon = Math.max(0, Math.max(-left, left + drawW - VIEW_W) / scale);
  const needLat = Math.max(0, Math.max(-top, top + drawH - VIEW_H) / scale);
  const padLon = Math.max(lonRange * PAD_RATIO, needLon + 0.02, PAD_MIN);
  const padLat = Math.max(latRange * PAD_RATIO, needLat + 0.02, PAD_MIN);
  return [minLon - padLon, minLat - padLat, maxLon + padLon, maxLat + padLat];
}

// 目标城市 → 显式 bbox（按各城当前站点计算，后续 Python 与合并阶段共用）
const bboxes = new Map<string, [number, number, number, number]>();
for (const f of files) {
  const data = JSON.parse(fs.readFileSync(path.join(MAP_DIR, f), 'utf8'));
  bboxes.set(f, bboxOf(data.stations));
}

// 通过 pyosmium 一次扫描 PBF，分类与抽稀参数完全复用 MetroAndroid gpkg_roads.py
// 关键复用：参数与 gpkg_roads 默认值一致（eps=0.0004 抽稀、max_pts=40、min_len=2、min_metre=300），
// 仅把 city_bbox 替换为上面的显式经纬度 bbox；输出写入 background.road / background.highway / bbox / source。
const py = `
import sys, json, argparse
sys.path.insert(0, r'${METRO_ANDROID_TOOLS}')
import gpkg_roads
gpkg_roads.MAP_DIR = r'${MAP_DIR}'
bboxes = json.loads(r'''${JSON.stringify(Object.fromEntries(bboxes))}''')

pbf = r'${PBF.replace(/\\/g, '\\\\')}'
cities = ${JSON.stringify(cities)}
args = argparse.Namespace(pad=0.0, eps=0.0004, max_pts=40, min_len=2,
                          min_metre=300, replace=True, dry=False)
import osmium

# 覆盖 city_bbox，使用显式经纬度 bbox（脚本口径为 x0,x1,y0,y1）
def explicit_city_bbox(city, pad):
    b = bboxes[city + '地铁.json']
    jp = gpkg_roads.MAP_DIR + '\\\\' + city + '地铁.json'
    return (b[0], b[2], b[1], b[3]), json.load(open(jp, encoding='utf-8')), jp

gpkg_roads.city_bbox = explicit_city_bbox

info, out, cnt = gpkg_roads.collect_pbf(pbf, cities, args)
tag = 'OSM PBF ' + pbf.split('\\\\')[-1] + ' (ODbL)'
for city in cities:
    jp = gpkg_roads.MAP_DIR + '\\\\' + city + '地铁.json'
    data = info[city]['data']
    bg = data.get('background') or {}
    bg['road'] = out[city]['road']
    bg['highway'] = out[city]['highway']
    bg['bbox'] = bboxes[city + '地铁.json']
    bg['source'] = tag
    data['background'] = bg
    with open(jp, 'w', encoding='utf-8', newline='\\n') as fp:
        json.dump(data, fp, ensure_ascii=False, separators=(',', ':'))
    print('  %s road=%d highway=%d bbox=%s' % (city, len(out[city]['road']), len(out[city]['highway']), [round(v,3) for v in bboxes[city + '地铁.json']]))
`;

// ---------- 第一阶段：PBF → 各城路网 ----------
// 非 --merge-only 时执行：调用 Python（pyosmium + MetroAndroid gpkg_roads）重写路网字段
if (!MERGE_ONLY) {
  console.log(`[roadnet] 使用 MetroAndroid gpkg_roads.py 扫描 ${PBF}，重生成 ${cities.length} 城路网 ...`);
  execFileSync('python', ['-c', py], { stdio: 'inherit', maxBuffer: 32 * 1024 * 1024 });
}

// ---------- 第二阶段：删除水系 + bbox 过滤 + 合并 MetroAndroid 数据 ----------
// 删除水系字段，按 bbox 过滤全部背景元素（路网/绿地/建筑），
// 并合并 MetroAndroid 内置地图中 bbox 内的同类元素（去重，补全路网）。
/** 几何去重键：对坐标逐点保留 5 位小数后拼串（近似判断两条折线/多边形是否相同）。 */
const geomKey = (pts: number[][]): string =>
  pts.map(p => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(';');

for (const f of files) {
  const jp = path.join(MAP_DIR, f);
  const data = JSON.parse(fs.readFileSync(jp, 'utf8'));
  const bg = data.background ?? {};
  // 1) 删除水系相关字段（water/river/sea/coast/coastline），底图不再内置水系
  for (const k of Object.keys(bg)) {
    if (/^(water|river|sea|coast|coastline)$/i.test(k)) delete bg[k];
  }
  // bbox 优先沿用上次结果，缺失时用按站点计算的 bbox
  bg.bbox = bg.bbox ?? bboxes.get(f)!;
  const box: [number, number, number, number] = bg.bbox;
  /** 判断几何包围盒是否与城市 bbox 相交（任一坐标非法时跳过该点）。 */
  const inBbox = (pts: number[][]): boolean => {
    if (!Array.isArray(pts) || pts.length < 2) return false;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      if (p[0] < x0) x0 = p[0];
      if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[1] > y1) y1 = p[1];
    }
    return x0 <= box[2] && x1 >= box[0] && y0 <= box[3] && y1 >= box[1];
  };

  // 2) 读取 MetroAndroid 同名地图的 background 作为合并来源（文件不存在则视为空）
  const androidPath = path.join(METRO_ANDROID_MAPS, f);
  const androidBg = fs.existsSync(androidPath)
    ? (JSON.parse(fs.readFileSync(androidPath, 'utf8')).background ?? {})
    : {};

  // 3) 按类别合并去重：先保留本城已有元素，再补入 Android 中 bbox 内且几何未重复的元素
  const merged: Record<string, number> = {};
  for (const k of ['road', 'highway', 'green', 'building']) {
    const seen = new Set<string>();
    const list: number[][][] = [];
    let added = 0;
    /** 逐条几何过滤：与 bbox 相交且去重键未出现过才保留。 */
    const push = (arr: unknown) => {
      if (!Array.isArray(arr)) return;
      for (const pts of arr as number[][][]) {
        if (!inBbox(pts)) continue;
        const key = geomKey(pts);
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(pts);
        added++;
      }
    };
    push(bg[k]);
    push(androidBg[k]); // 只并路网/绿地/建筑，绝不并入 water / river
    bg[k] = list;
    merged[k] = added;
  }
  data.background = bg;
  fs.writeFileSync(jp, JSON.stringify(data), 'utf8');
  console.log(`[roadnet] ${f} bbox=${box.map(v => v.toFixed(3)).join(',')} green=${merged.green} building=${merged.building} road=${merged.road} highway=${merged.highway}`);
}
