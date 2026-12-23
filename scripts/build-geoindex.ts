// 一次性脚本：从中国 OSM PBF 提取地理编码索引（纯 TS，无 Rust）。
//
// 二遍扫描：
//   第 1 遍：抽取「带名称的节点级要素」（居民地 + POI），并记录「带名称的 way 级
//           要素」的首个节点引用，待第 2 遍解析坐标；
//   第 2 遍：只解析第 1 遍需要的节点坐标，回填 way 级要素的代表点。
// 这样既能覆盖绝大多数地铁站/地标（节点），也能补上 way 表示的站点/建筑面等。
//
// 运行环境：Node.js CLI 脚本（tsx 运行）；产物 data/geodata/index.json 由 src/server/geocode.ts 加载。
// 复用口径：与 MetroAndroid 一致，用 osm-pbf-parser-node 流式解析 OSM PBF（ODbL 数据）。
// 用法：npm run build:index -- <pbf路径> [输出json路径]
//   argv[2]：PBF 文件路径（缺省为 D:/Desktop/Workspace/OSM/china-261219.osm.pbf）
//   argv[3]：输出 JSON 路径（缺省为 <cwd>/data/geodata/index.json）

import { createOSMStream } from 'osm-pbf-parser-node';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// ---------- 提取规则 ----------
// 需要保留的标签键（withTags 过滤，减少流式解析输出的字段体积）
const TAG_KEYS = [
  'name',
  'name:en',
  'int_name',
  'place',
  'railway',
  'public_transport',
  'highway',
  'amenity',
  'shop',
  'tourism',
  'leisure',
  'aeroway',
  'man_made',
  'historic',
  'office',
  'healthcare',
  'education',
  'sport',
  'craft',
  'emergency',
  'building',
];

// 站/停靠点类 railway 值（其余 railway=rail/subway/tram 等是轨道线，排除）
const RAILWAY_POI = new Set(['station', 'halt', 'stop', 'tram_stop', 'subway_entrance']);

/**
 * 判定要素的 POI 分类串（`标签_值` 组合），不属于需收录的 POI 时返回 null。
 * 过滤规则：railway 仅站/乘降所/停靠点/电车站/地铁口（rail/subway 等轨道线排除）；
 * public_transport 仅 station/stop_position；无上述标签时按 amenity/shop/tourism 等依次归类。
 */
function poiCategory(tags: Record<string, string | undefined>): string | null {
  if (tags.railway) {
    return RAILWAY_POI.has(tags.railway) ? `railway_${tags.railway}` : null;
  }
  if (tags.public_transport) {
    // 只保留站/停靠点；platform/stop_area 等噪声跳过
    return tags.public_transport === 'station' || tags.public_transport === 'stop_position'
      ? `public_transport_${tags.public_transport}`
      : null;
  }
  if (tags.highway === 'bus_stop') return 'highway_bus_stop';
  if (tags.amenity) return `amenity_${tags.amenity}`;
  if (tags.shop) return `shop_${tags.shop}`;
  if (tags.tourism) return `tourism_${tags.tourism}`;
  if (tags.leisure) return `leisure_${tags.leisure}`;
  if (tags.aeroway) return `aeroway_${tags.aeroway}`;
  if (tags.man_made) return `man_made_${tags.man_made}`;
  if (tags.historic) return `historic_${tags.historic}`;
  if (tags.office) return `office_${tags.office}`;
  if (tags.healthcare) return `healthcare_${tags.healthcare}`;
  if (tags.education) return `education_${tags.education}`;
  if (tags.sport) return `sport_${tags.sport}`;
  if (tags.craft) return `craft_${tags.craft}`;
  if (tags.emergency) return `emergency_${tags.emergency}`;
  if (tags.building === 'train_station' || tags.building === 'station' || tags.building === 'transportation')
    return 'railway_station';
  return null;
}

interface RawItem {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  refs?: number[];
  tags?: Record<string, string | undefined>;
  bbox?: unknown;
}

// 紧凑元组：[name, name_en, kindCode(0=place,1=poi), cat, lon, lat, id]
type Entry = (string | number)[];

/**
 * 二遍扫描 PBF 并输出地理编码索引。
 * 第 1 遍收集带名称的 node（直接有坐标）与带名称的 way（记录 refs[0] 待解析）；
 * 第 2 遍仅扫描所需节点坐标，回填 way 代表点后把全部条目以紧凑元组数组写入输出文件。
 * 副作用：创建输出目录、写 index.json、控制台输出进度；解析失败时进程以非零码退出。
 */
async function main(): Promise<void> {
  // CLI 参数：argv[2]=PBF 路径，argv[3]=输出 JSON 路径（均有默认值）
  const pbf = process.argv[2] ?? 'D:/Desktop/Workspace/OSM/china-261219.osm.pbf';
  const out = process.argv[3] ?? path.join(process.cwd(), 'data', 'geodata', 'index.json');
  await mkdir(path.dirname(out), { recursive: true });
  const t0 = Date.now();

  const entries: Entry[] = [];
  // way 级待解析要素：{ entry(缺坐标), ref = 首个节点 id 作为代表点 }
  const pendingWays: { entry: Entry; ref: number }[] = [];
  const needCoords = new Set<number>();
  const coords = new Map<number, [number, number]>();

  // 第 1 遍：解析带标签的 node/way；重名要素不去重，保留 OSM 原始 id 供后续区分
  console.log(`第 1 遍：解析 ${pbf} ...`);
  let scanned = 0;
  for await (const raw of createOSMStream(pbf, {
    withTags: { node: TAG_KEYS, way: TAG_KEYS, relation: false },
    withInfo: false,
  })) {
    const item = raw as RawItem;
    if (!item || !item.type) continue;
    if (item.type === 'node') {
      scanned++;
      const tags = item.tags ?? {};
      const name = (tags.name ?? '').trim();
      if (!name) continue;
      const en = (tags['name:en'] ?? tags.int_name ?? '').trim();
      // 居民地（place）优先，否则尝试按 POI 分类；不支持的类型直接忽略
      if (tags.place) {
        entries.push([name, en, 0, tags.place, item.lon ?? 0, item.lat ?? 0, item.id ?? 0]);
      } else {
        const cat = poiCategory(tags);
        if (cat) entries.push([name, en, 1, cat, item.lon ?? 0, item.lat ?? 0, item.id ?? 0]);
      }
    } else if (item.type === 'way') {
      const refs = item.refs ?? [];
      if (!refs.length) continue;
      const tags = item.tags ?? {};
      const name = (tags.name ?? '').trim();
      if (!name) continue;
      const en = (tags['name:en'] ?? tags.int_name ?? '').trim();
      // way 级要素：先以 refs[0]（首节点）为代表点登记，坐标留到第 2 遍回填
      const ref = refs[0];
      if (tags.place) {
        pendingWays.push({ entry: [name, en, 0, tags.place, 0, 0, item.id ?? 0], ref });
        needCoords.add(ref);
      } else {
        const cat = poiCategory(tags);
        if (cat) {
          pendingWays.push({ entry: [name, en, 1, cat, 0, 0, item.id ?? 0], ref });
          needCoords.add(ref);
        }
      }
    }
    if (scanned && scanned % 10_000_000 === 0) {
      console.log(`  节点 ${(scanned / 1e6).toFixed(0)}M，节点命中 ${entries.length}，way 待解析 ${pendingWays.length}`);
    }
  }

  // 第 2 遍：不读标签，流式扫描 node，仅暂存第 1 遍登记的节点坐标（找齐即提前退出）
  console.log(`第 2 遍：解析坐标（需 ${needCoords.size} 个节点）...`);
  for await (const raw of createOSMStream(pbf, {
    withTags: false,
    withInfo: false,
  })) {
    const item = raw as RawItem;
    if (!item || item.type !== 'node') continue;
    const id = item.id ?? 0;
    if (needCoords.has(id)) {
      coords.set(id, [item.lon ?? 0, item.lat ?? 0]);
      needCoords.delete(id);
      if (needCoords.size === 0) break;
    }
  }

  // 回填 way 级要素坐标
  for (const pw of pendingWays) {
    const c = coords.get(pw.ref);
    if (!c) continue;
    pw.entry[4] = c[0];
    pw.entry[5] = c[1];
    entries.push(pw.entry);
  }

  // 落盘：紧凑元组数组 [name, name_en, kindCode, cat, lon, lat, id] 的 JSON
  await writeFile(out, JSON.stringify(entries), 'utf-8');
  const s = ((Date.now() - t0) / 1000).toFixed(1);
  const mb = (Buffer.byteLength(JSON.stringify(entries)) / 1024 / 1024).toFixed(1);
  console.log(`完成：节点 ${scanned}，共提取 ${entries.length} 条 → ${out}（${mb} MB，${s}s）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
