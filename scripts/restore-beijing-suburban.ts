// 从 MetroAndroid 删除前提交（430088a^ = 4123271）恢复北京 S2 / HMX / TMX 三条市郊铁路，
// 按站名合并进两个仓库当前的北京地铁.json，保留后续版本的所有新数据（含 bbox 底图）。
// 用法：npx tsx scripts/restore-beijing-suburban.ts
//
// 模块职责：以 git show 读取 MetroAndroid 历史提交中的北京地图，把三条线的线路对象、
//           相关站点、线路引用、每线独立站台坐标、运营时间、发车间隔与 S2 虚拟换乘，
//           按「站名 + 去重键」幂等合并进本仓库与 MetroAndroid 当前的北京地铁.json。
// 运行环境：Node.js CLI 脚本；依赖本机 git 与 MetroAndroid 仓库历史（OLD_COMMIT 必须存在）。
// 写入策略：只在当前缺少对应项时补入，已有数据一律保留（不覆盖新版本字段）。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = 'D:/Desktop/Workspace/MetroAndroid';
// 三条市郊铁路删除前的最后一个提交短哈希
const OLD_COMMIT = '4123271';
// 需要恢复的线路 id（S2=北京市郊铁路S2线，HMX=怀密线，TMX=通密线）
const LINE_IDS = ['S2', 'HMX', 'TMX'];
const LINE_ID_SET = new Set(LINE_IDS);

// ---------- 读取历史版本 ----------
// 从 MetroAndroid 历史提交读取旧版北京地图 JSON
const oldRaw = execFileSync('git', ['show', `${OLD_COMMIT}:app/src/main/assets/map/北京地铁.json`], {
  cwd: ANDROID,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
// 历史版本内容（仅内存使用，不落盘）
const old = JSON.parse(oldRaw);

// 收集三条线路direction涉及的全部站名
const relatedStations = new Set<string>();
for (const id of LINE_IDS) {
  const line = old.lines[id];
  if (!line) throw new Error(`历史版本缺少线路 ${id}`);
  for (const dir of line.direction ?? []) {
    for (const s of dir.station ?? []) relatedStations.add(s.name);
  }
}

// 待合并的两个仓库目标文件：本仓库内置地图 + MetroAndroid 资源地图
const targets = [
  path.join(ROOT, 'resources', 'maps', '北京地铁.json'),
  path.join(ANDROID, 'app', 'src', 'main', 'assets', 'map', '北京地铁.json'),
];

for (const target of targets) {
  // 读取当前版本（后续所有合并均基于此对象，保留新版本已有字段）
  const cur = JSON.parse(fs.readFileSync(target, 'utf8'));

  // 1. 恢复线路对象
  let linesAdded = 0;
  for (const id of LINE_IDS) {
    if (!cur.lines[id]) {
      cur.lines[id] = old.lines[id];
      linesAdded++;
    }
  }

  // 2. 按站名恢复站点及其线路引用 / 平台坐标
  let stationsAdded = 0;
  let stationRefsAdded = 0;
  const curByName = new Map<string, any>(cur.stations.map((s: any) => [s.name, s]));
  for (const oldStation of old.stations) {
    const refs = (oldStation.lines ?? []).filter((l: any) => LINE_ID_SET.has(l.id));
    if (!refs.length && !relatedStations.has(oldStation.name)) continue;
    const existing = curByName.get(oldStation.name);
    if (!existing) {
      cur.stations.push(oldStation);
      curByName.set(oldStation.name, oldStation);
      stationsAdded++;
      continue;
    }
    existing.lines = existing.lines ?? [];
    const seen = new Set(existing.lines.map((l: any) => JSON.stringify(l)));
    for (const ref of refs) {
      const key = JSON.stringify(ref);
      if (!seen.has(key)) {
        existing.lines.push(ref);
        seen.add(key);
        stationRefsAdded++;
      }
    }
    if (oldStation.platform_coords) {
      existing.platform_coords = existing.platform_coords ?? {};
      for (const id of LINE_IDS) {
        if (oldStation.platform_coords[id] && !existing.platform_coords[id]) {
          existing.platform_coords[id] = oldStation.platform_coords[id];
        }
      }
    }
  }

  // 3. 恢复运营时间与发车间隔
  /**
   * 按 getKey 去重后把 additions 追加进 arr（不修改已有项）。
   * @param arr 目标数组（就地修改）
   * @param additions 候选新增项
   * @param getKey 计算去重键的函数
   */
  const addByKey = (arr: any[], additions: any[], getKey: (x: any) => string) => {
    const seen = new Set(arr.map(getKey));
    for (const item of additions) {
      const key = getKey(item);
      if (!seen.has(key)) {
        arr.push(item);
        seen.add(key);
      }
    }
  };
  addByKey(cur.open_times ??= [], old.open_times.filter((x: any) => LINE_ID_SET.has(x.line_id)), (x: any) => x.line_id);
  addByKey(cur.headway_rules ??= [], old.headway_rules.filter((x: any) => LINE_ID_SET.has(x.id)), (x: any) => x.id);

  // 4. 恢复 S2 南口 ↔ 昌平西山口 虚拟换乘
  addByKey(
    cur.virtual_transfers ??= [],
    old.virtual_transfers.filter((x: any) =>
      ['南口', '昌平西山口'].includes(x.station_a) && ['南口', '昌平西山口'].includes(x.station_b)),
    (x: any) => JSON.stringify([x.station_a, x.station_b]),
  );

  // 5. 原位写回紧凑 JSON，并输出本次新增的线路/站点/引用统计
  fs.writeFileSync(target, JSON.stringify(cur), 'utf8');
  console.log(`[restore] ${target} lines=${Object.keys(cur.lines).length} stations=${cur.stations.length}` +
    ` (+${linesAdded} 线 / +${stationsAdded} 站 / +${stationRefsAdded} 线路引用)`);
}
