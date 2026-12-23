// 一次性脚本：从中国 OSM PBF 提取底图要素（道路/铁路/水系），按网格分块输出 GeoJSON。
//
// 二遍扫描 + SQLite 中间存储（node:sqlite，Node 22+ 内置），内存有界，可处理全国数据：
//   第 1 遍：收集带 highway/railway/waterway 标签的 way（含 refs 与分类），写入 SQLite；
//   第 2 遍：只解析这些 way 需要的节点坐标，写入 SQLite；
//   随后 join 坐标，按 0.1° 网格把每条 way 写入其 bbox 覆盖的分块文件。
//
// 用途：本地矢量底图，替代/加速云端瓦片显示；产物由 src/server/osmbase.ts 读取。
// 复用口径：与 MetroAndroid 路网提取保持同一道路等级集合（motorway/trunk/primary/secondary/tertiary 及 _link）；
// 过滤规则：仅保留主干及以上道路、主要轨道（rail/subway/light_rail/tram/narrow_gauge）、主要水系（river/canal），
//           其余 highway/railway/waterway 值丢弃；无 refs 的 way 丢弃。
// 网格约定：GRID=0.1°；分块键 `gx_gy`，gx=floor((lon+180)/GRID)、gy=floor((lat+90)/GRID)（与服务端 osmbase.ts 一致）；
//           几何不按分块裁剪，way 的 bbox 覆盖到的每个分块都会写入完整要素。
// 运行环境：Node.js CLI 脚本（tsx 运行）；用法：npm run build:osmbase -- <pbf路径> [输出目录]

import { DatabaseSync } from 'node:sqlite';
import { createOSMStream } from 'osm-pbf-parser-node';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// ---------- 网格与要素白名单 ----------
// 分块网格（度）：约 11km × 11km
const GRID = 0.1;

// 底图需要的标签键（withTags 过滤，只读这三类标签）
const TAG_KEYS = ['highway', 'railway', 'waterway'];

// 道路等级（主干及以上，含连接线）
const HIGHWAY = new Set([
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
]);
const RAILWAY = new Set(['rail', 'subway', 'light_rail', 'tram', 'narrow_gauge']);
const WATERWAY = new Set(['river', 'canal']);

// 需要坐标的节点 id 分片（避开 V8 Set 单个 2^24 上限）
const SHARDS = 32;
const need = Array.from({ length: SHARDS }, () => new Set<number>());
const shardOf = (id: number): number => id % SHARDS;

interface RawItem {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  refs?: number[];
  tags?: Record<string, string | undefined>;
}

interface WayMeta {
  id: number;
  kind: string;
  cls: string;
  refs: number[];
}

/** 生成分块键（即文件名，不含 .json）：`${gx}_${gy}`。 */
function gridKey(gx: number, gy: number): string {
  return `${gx}_${gy}`;
}

// ---------- 主流程 ----------
/**
 * 二遍扫描 PBF → SQLite 暂存 → join 坐标并分块 → 写出 `gx_gy.json` 与 meta.json。
 * 副作用：在系统临时目录创建 SQLite 数据库（结束删除），写入/覆盖输出目录分块文件。
 */
async function main(): Promise<void> {
  // CLI 参数：argv[2]=PBF 路径，argv[3]=输出目录（默认 <cwd>/data/osmbase）
  const pbf = process.argv[2] ?? 'D:/Desktop/Workspace/MyMetro/osm/china-261219.osm.pbf';
  const outDir = process.argv[3] ?? path.join(process.cwd(), 'data', 'osmbase');
  await mkdir(outDir, { recursive: true });
  const t0 = Date.now();

  // 临时数据库：WAL + 关闭同步以减少全国级写入的耗时
  const tmpDb = path.join(os.tmpdir(), `osmbase-${process.pid}-${Date.now()}.db`);
  const db = new DatabaseSync(tmpDb);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec('PRAGMA synchronous=OFF;');
  db.exec('PRAGMA temp_store=MEMORY;');
  db.exec('PRAGMA cache_size=-200000;'); // 200MB 页缓存
  db.exec('CREATE TABLE ways(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, cls TEXT NOT NULL);');
  db.exec('CREATE TABLE refs(way_id INTEGER NOT NULL, seq INTEGER NOT NULL, node_id INTEGER NOT NULL);');
  db.exec('CREATE TABLE nodes(id INTEGER PRIMARY KEY, lon REAL NOT NULL, lat REAL NOT NULL);');
  db.exec('CREATE TABLE tiles(tile_key TEXT NOT NULL, feature_json TEXT NOT NULL);');
  db.exec('CREATE INDEX idx_refs_way ON refs(way_id, seq);');
  db.exec('CREATE INDEX idx_tiles ON tiles(tile_key);');

  const insWay = db.prepare('INSERT INTO ways(id,kind,cls) VALUES(?,?,?)');
  const insRef = db.prepare('INSERT INTO refs(way_id,seq,node_id) VALUES(?,?,?)');
  const insNode = db.prepare('INSERT INTO nodes(id,lon,lat) VALUES(?,?,?)');
  const insTile = db.prepare('INSERT INTO tiles(tile_key,feature_json) VALUES(?,?)');

  // --- 第 1 遍：收集 way ---
  console.log(`第 1 遍：解析 ${pbf} ...`);
  let wayCount = 0;
  let refCount = 0;
  db.exec('BEGIN');
  for await (const raw of createOSMStream(pbf, {
    withTags: { node: false, way: TAG_KEYS, relation: false },
    withInfo: false,
  })) {
    const item = raw as RawItem;
    if (!item || item.type !== 'way') continue;
    const tags = item.tags ?? {};
    const refs = item.refs ?? [];
    if (!refs.length) continue;
    let kind: string | null = null;
    let cls = '';
    // 分类优先级：highway（road）→ railway（rail）→ waterway（water）；均不在白名单则跳过
    if (tags.highway && HIGHWAY.has(tags.highway)) {
      kind = 'road';
      cls = tags.highway;
    } else if (tags.railway && RAILWAY.has(tags.railway)) {
      kind = 'rail';
      cls = tags.railway;
    } else if (tags.waterway && WATERWAY.has(tags.waterway)) {
      kind = 'water';
      cls = tags.waterway;
    }
    if (!kind) continue;
    // way 元信息入库，每个节点引用按顺序写入 refs，并把节点 id 加入待解析分片集合
    const id = item.id ?? 0;
    insWay.run(id, kind, cls);
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      insRef.run(id, i, r);
      need[shardOf(r)].add(r);
      refCount++;
    }
    wayCount++;
    if (wayCount % 200_000 === 0) {
      const needTotal = need.reduce((s, x) => s + x.size, 0);
      console.log(
        `  way ${(wayCount / 1e4).toFixed(0)}万，ref ${(refCount / 1e6).toFixed(1)}M，需坐标 ${(needTotal / 1e6).toFixed(1)}M`,
      );
    }
  }
  db.exec('COMMIT');
  const needTotal = need.reduce((s, x) => s + x.size, 0);
  console.log(`第 1 遍完成：way ${wayCount}，ref ${refCount}，需坐标 ${needTotal}`);

  // --- 第 2 遍：解析坐标 ---
  console.log('第 2 遍：解析坐标 ...');
  let nodeCount = 0;
  let scannedNode = 0;
  db.exec('BEGIN');
  for await (const raw of createOSMStream(pbf, { withTags: false, withInfo: false })) {
    const item = raw as RawItem;
    if (!item || item.type !== 'node') continue;
    scannedNode++;
    const id = item.id ?? 0;
    const s = need[shardOf(id)];
    if (s.has(id)) {
      s.delete(id);
      insNode.run(id, item.lon ?? 0, item.lat ?? 0);
      nodeCount++;
      if (nodeCount % 5_000_000 === 0) {
        console.log(`  node ${(nodeCount / 1e6).toFixed(1)}M（扫描 ${(scannedNode / 1e6).toFixed(1)}M）`);
      }
    }
  }
  db.exec('COMMIT');
  console.log(`第 2 遍完成：解析坐标 ${nodeCount}（扫描节点 ${scannedNode}）`);

  // 释放分片集合内存
  for (const s of need) s.clear();

  // --- join 坐标并分块累积（流式）---
  console.log('join 坐标并分配分块 ...');
  db.exec('BEGIN');
  const join = db.prepare(
    `SELECT r.way_id AS wid, w.kind AS kind, w.cls AS cls, r.seq AS seq, n.lon AS lon, n.lat AS lat
       FROM refs r
       JOIN ways w ON w.id = r.way_id
       LEFT JOIN nodes n ON n.id = r.node_id
      ORDER BY r.way_id, r.seq`,
  );
  let curWid = -1;
  let curKind = '';
  let curCls = '';
  let pts: [number, number][] = [];
  let tileRows = 0;

  /**
   * 把一个 way 的坐标序列写入其 bbox 覆盖的所有分块（不裁剪几何，跨块元素会重复）。
   * 少于 2 个点的退化线直接忽略。
   */
  const flushWay = (): void => {
    if (pts.length < 2) return;
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const [lon, lat] of pts) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    const gxMin = Math.floor((minLon + 180) / GRID);
    const gxMax = Math.floor((maxLon + 180) / GRID);
    const gyMin = Math.floor((minLat + 90) / GRID);
    const gyMax = Math.floor((maxLat + 90) / GRID);
    const feature = {
      type: 'Feature',
      properties: { kind: curKind, cls: curCls },
      geometry: { type: 'LineString', coordinates: pts },
    };
    const json = JSON.stringify(feature);
    for (let gx = gxMin; gx <= gxMax; gx++) {
      for (let gy = gyMin; gy <= gyMax; gy++) {
        insTile.run(gridKey(gx, gy), json);
        tileRows++;
      }
    }
  };

  let joinWays = 0;
  // 按 (way_id, seq) 有序输出流式拼接折线；way 切换时刷出上一段，左连接缺失坐标的节点跳过
  for (const row of join.iterate()) {
    const wid = row.wid as number;
    if (wid !== curWid) {
      if (curWid !== -1) flushWay();
      curWid = wid;
      curKind = row.kind as string;
      curCls = row.cls as string;
      pts = [];
      joinWays++;
    }
    if (row.lon != null && row.lat != null) pts.push([row.lon as number, row.lat as number]);
  }
  if (curWid !== -1) flushWay();
  db.exec('COMMIT');
  console.log(`join 完成：way ${joinWays}，分块记录 ${tileRows}`);

  // 统计最终写入的 way 数；joinWays 仅用于输出日志与 meta
  // --- 落盘 ---
  console.log('写入分块文件 ...');
  const tileKeys = db.prepare('SELECT DISTINCT tile_key AS k FROM tiles').all() as Array<{ k: string }>;
  const getFeats = db.prepare('SELECT feature_json AS f FROM tiles WHERE tile_key=?');
  let written = 0;
  for (const { k } of tileKeys) {
    const rows = getFeats.all(k) as Array<{ f: string }>;
    const body = rows.map((r) => r.f).join(',');
    await writeFile(path.join(outDir, `${k}.json`), `{"type":"FeatureCollection","features":[${body}]}`, 'utf-8');
    written++;
    if (written % 5000 === 0) console.log(`  已写 ${written}/${tileKeys.length}`);
  }
  await writeFile(
    path.join(outDir, 'meta.json'),
    JSON.stringify({ grid: GRID, tiles: written, ways: joinWays }),
    'utf-8',
  );
  console.log(`完成：way ${joinWays}，分块 ${written} → ${outDir}（${((Date.now() - t0) / 1000).toFixed(1)}s）`);

  // 清理临时数据库
  db.close();
  await rm(tmpDb, { force: true }).catch(() => {});
  await rm(tmpDb + '-wal', { force: true }).catch(() => {});
  await rm(tmpDb + '-shm', { force: true }).catch(() => {});
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
