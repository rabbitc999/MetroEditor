// 为长距离虚拟换乘补全公交接驳方式与分钟数（依据公开公交/机场官方资料，2026-12 查询），
// 同时写入 MyMetro 与 MetroAndroid 两个仓库的城市 JSON。
// 用法：npx tsx scripts/enhance-virtual-transfers.ts
//
// 模块职责：对 ENHANCEMENTS 中登记的虚拟换乘站点对，写入 `time_minutes / mode / bus_lines / modes / note`
//           字段（modes 同时给出步行与公交两种方案）；双向匹配 station_a/station_b。
// 运行环境：Node.js CLI 脚本；副作用为原位重写两仓库中对应城市的地图 JSON（未命中的文件跳过）。
// 注意：数据为一次性人工核对结果，重复运行幂等（覆盖写入相同字段）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = 'D:/Desktop/Workspace/MetroAndroid';

/** 虚拟换乘的一种可选方式（写入 virtual_transfers[].modes）。 */
interface ModeOption {
  /** 方式：步行或公交。 */
  mode: 'walk' | 'bus';
  /** 预计耗时（分钟）。 */
  minutes: number;
  /** 中文显示名（步行 / 公交）。 */
  label: string;
  /** 公交线路列表（仅 mode='bus' 时提供）。 */
  lines?: string[];
}

/** 单条人工核对的补全数据。 */
interface Enhancement {
  /** 城市名（对应 `<city>地铁.json`）。 */
  city: string;
  /** 站点 A 名称。 */
  a: string;
  /** 站点 B 名称。 */
  b: string;
  /** 公交接驳预计耗时（分钟），同时写入 time_minutes。 */
  busMinutes: number;
  /** 步行预计耗时（分钟）。 */
  walkMinutes: number;
  /** 可用公交线路名称列表。 */
  busLines: string[];
  /** 数据来源/说明备注。 */
  note: string;
}

// ---------- 人工核对的补全表 ----------
const ENHANCEMENTS: Enhancement[] = [
  {
    city: '北京', a: '南口', b: '昌平西山口',
    busMinutes: 45, walkMinutes: 105,
    busLines: ['949路', '昌69路', '376路', '655路', '870路'],
    note: '949路/昌69路 南口→地铁昌平西山口站直达；北京公交集团 S2 线接驳公告',
  },
  {
    city: '北京', a: '2号航站楼', b: '3号航站楼',
    busMinutes: 15, walkMinutes: 35,
    busLines: ['首都机场免费陆侧中转摆渡车'],
    note: '首都机场官网：T2 到达层7号门↔T3 到达层7-9号门，车程约10分钟，含等候约15分钟',
  },
  {
    city: '上海', a: '金闻路', b: '浦东1号2号航站楼',
    busMinutes: 65, walkMinutes: 150,
    busLines: ['机场八线'],
    note: '机场八线 金闻路闻居路↔浦东1号航站楼，车程约40分钟，含两端步行约65分钟',
  },
  {
    city: '广州', a: '智湖', b: '南庄',
    busMinutes: 95, walkMinutes: 200,
    busLines: ['521路', '525路', '536路', 'K500区间线'],
    note: '高明有轨电车智湖站乘 521/525/536 至高明客运站，换 K500区间线至地铁南庄站',
  },
  {
    city: '深圳', a: '梅塘', b: '深理工',
    busMinutes: 22, walkMinutes: 50,
    busLines: ['莞深畅行接驳线（莞747路区间线）'],
    note: '东莞1号线梅塘站A口↔深圳6号线支线深理工站，一站直达，全程约22分钟',
  },
];

// ---------- 写入两仓库地图 ----------
// 待处理的目标文件：本仓库 resources/maps 与 MetroAndroid 资源目录各一份（按补全表出现的城市去重前先列出全部）
const files = [
  ...ENHANCEMENTS.map(e => ({ root: ROOT, rel: `resources/maps/${e.city}地铁.json` })),
  ...ENHANCEMENTS.map(e => ({ root: ANDROID, rel: `app/src/main/assets/map/${e.city}地铁.json` })),
];

// 记录每个文件的实际更新条数，便于最后核对
const seen = new Map<string, { file: string; count: number }>();

for (const { root, rel } of files) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) continue;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list: any[] = data.virtual_transfers ?? [];
  let count = 0;
  // 只处理属于当前城市文件的补全项；站点对按无序（A-B / B-A）双向匹配
  for (const e of ENHANCEMENTS) {
    if (e.city + '地铁.json' !== path.basename(rel)) continue;
    for (const v of list) {
      if (!((v.station_a === e.a && v.station_b === e.b) || (v.station_a === e.b && v.station_b === e.a))) continue;
      // 写入：默认采用公交方案（time_minutes=busMinutes），同时保留步行作为可选项
      const modes: ModeOption[] = [
        { mode: 'walk', minutes: e.walkMinutes, label: '步行' },
        { mode: 'bus', minutes: e.busMinutes, label: '公交', lines: e.busLines },
      ];
      v.time_minutes = e.busMinutes;
      v.mode = 'bus';
      v.bus_lines = e.busLines;
      v.modes = modes;
      v.note = e.note;
      count++;
    }
  }
  if (count) {
    data.virtual_transfers = list;
    fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  }
  const key = root + '|' + rel;
  seen.set(key, { file, count });
}

for (const [k, v] of seen) {
  console.log(`[vt] ${k} updated=${v.count}`);
}
