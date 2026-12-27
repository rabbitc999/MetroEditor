// 同步 MetroAndroid 线网数据修订（Node CLI 脚本，tsx scripts/sync-metroandroid-map.ts [参考 map/json 目录]）。
// 职责：从参考仓库地图 JSON 同步线网与换乘元数据，同时保留 MetroEditor 自有的 background、
//   bbox、虚拟换乘增强等信息：
//   1) 删除广州 12 / 13 号线中段短区间方向（G12_0..G12_3、G13_0、G13_1）及对应的
//      crowd_rules 与 stations[].lines[] 条目，只保留贯通方向；
//   2) 按参考仓库给广州、北京、上海的在运营线路暂缓开通站补齐
//      stations[].lines[].status 与 direction[].station[].status 两处 pending 标记；
//   3) 同步根级 transfers、transfer_types、out_station_transfers 三类换乘规则，
//      并合并 virtual_transfers（参考仓库优先，保留编辑器独有的增强条目），
//      使搜索逻辑拿到连续/分段计价、出站换乘耗时、公交接驳方式等完整口径。
// 约定：不整体覆盖地图 JSON；不引入参考仓库 background 中的水系（编辑器禁止绘制水系且保留 bbox）；
//   只读参考仓库的修订项，逐字段写入 resources/maps 下对应城市文件。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REF_DIR = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(ROOT, '..', 'MetroAndroid', 'map', 'json');
const MAP_DIR = path.join(ROOT, 'resources', 'maps');

/** 待删除的短区间方向 ID -> 线路 ID（广州 12 / 13 号线中段短交路）。 */
const REMOVED_DIRS: Record<string, string[]> = {
  '广州地铁.json': ['G12_0', 'G12_1', 'G12_2', 'G12_3', 'G13_0', 'G13_1'],
};

/** 生成虚拟换乘的无向站对键，用于合并两仓库的增强条目。 */
function pairKey(a: unknown, b: unknown): string {
  const x = String(a || '');
  const y = String(b || '');
  return x < y ? x + '|' + y : y + '|' + x;
}

/**
 * 同步单个城市的线网与换乘元数据修订；返回改动摘要。
 * @param file 城市地图文件名
 * @returns 该城市的改动说明列表
 */
function syncCity(file: string): string[] {
  const targetPath = path.join(MAP_DIR, file);
  const refPath = path.join(REF_DIR, file);
  const target = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  const ref = JSON.parse(fs.readFileSync(refPath, 'utf8'));
  const changes: string[] = [];

  // ---------- 1) 删除短区间方向、拥挤规则与站点线路归属条目 ----------
  const removed = new Set(REMOVED_DIRS[file] || []);
  const removedPairs = new Map<string, Set<string>>();
  for (const [lid, lo] of Object.entries<any>(target.lines || {})) {
    const dirs = lo.direction || [];
    const kept = dirs.filter((d: any) => {
      if (!removed.has(d.id)) return true;
      if (!removedPairs.has(lid)) removedPairs.set(lid, new Set());
      removedPairs.get(lid)!.add((d.start || '') + '|' + (d.end || ''));
      changes.push('删除方向 ' + d.id);
      return false;
    });
    if (kept.length !== dirs.length) lo.direction = kept;
  }
  if (removed.size && Array.isArray(target.crowd_rules)) {
    const before = target.crowd_rules.length;
    target.crowd_rules = target.crowd_rules.filter((r: any) => !removed.has(r.id));
    const deleted = before - target.crowd_rules.length;
    if (deleted) changes.push('删除 crowd_rules ' + deleted + ' 条');
  }
  for (const st of target.stations || []) {
    const before = (st.lines || []).length;
    st.lines = (st.lines || []).filter((l: any) => {
      const pairs = removedPairs.get(l.id);
      return !(pairs && pairs.has((l.start || '') + '|' + (l.end || '')));
    });
    if (st.lines.length !== before) changes.push(st.name + ' 移除短区间线路归属');
  }

  // ---------- 2) 同步暂缓开通站：两处标记（stations[].lines[] 与 direction[].station[]）同标 ----------
  const refPendingStations = new Map<string, Set<string>>();
  for (const st of ref.stations || []) {
    const set = new Set<string>();
    for (const l of st.lines || []) {
      if (l.status === 'pending') set.add(l.id + '|' + (l.start || '') + '|' + (l.end || ''));
    }
    if (set.size) refPendingStations.set(st.name, set);
  }
  for (const st of target.stations || []) {
    const set = refPendingStations.get(st.name);
    if (!set) continue;
    for (const l of st.lines || []) {
      if (set.has(l.id + '|' + (l.start || '') + '|' + (l.end || '')) && l.status !== 'pending') {
        l.status = 'pending';
        changes.push(st.name + '(' + l.id + ') 标为暂缓开通');
      }
    }
  }
  for (const [lid, lo] of Object.entries<any>(ref.lines || {})) {
    const tLine = target.lines?.[lid];
    if (!tLine) continue;
    const refDirs = new Map<string, any[]>();
    for (const d of lo.direction || []) refDirs.set(d.id, d.station || []);
    for (const d of tLine.direction || []) {
      const refStations = refDirs.get(d.id);
      if (!refStations) continue;
      const pendingNames = new Set(
        refStations.filter((s: any) => s && s.status === 'pending').map((s: any) => s.name),
      );
      for (const s of d.station || []) {
        if (pendingNames.has(s.name) && s.status !== 'pending') {
          s.status = 'pending';
          changes.push(d.id + ' ' + s.name + ' 标为暂缓开通');
        }
      }
    }
  }

  // ---------- 3) 同步换乘规则与出站换乘计价元数据 ----------
  // transfers / transfer_types / out_station_transfers 以 MetroAndroid 为准：
  // 三者共同决定换乘状态（operating / out_station / closed）、耗时与是否切断票价。
  for (const key of ['transfers', 'transfer_types', 'out_station_transfers']) {
    if (!Array.isArray(ref[key])) continue;
    const changed = JSON.stringify(target[key] ?? null) !== JSON.stringify(ref[key]);
    if (!changed) continue;
    target[key] = ref[key];
    changes.push('同步 ' + key + ' ' + ref[key].length + ' 条');
  }

  // 虚拟换乘按无向站对合并：参考仓库带完整的 fare_mode / limit_minutes / mode / bus_lines / note / modes，
  // 编辑器独有的增强条目（如北京 3 号航站楼↔2 号航站楼）保留，避免同步造成回退。
  if (Array.isArray(ref.virtual_transfers)) {
    const refKeys = new Set<string>();
    const merged: any[] = [];
    for (const v of ref.virtual_transfers) {
      const k = pairKey(v?.station_a, v?.station_b);
      if (!k || k === '|' || refKeys.has(k)) continue;
      refKeys.add(k);
      merged.push(v);
    }
    for (const v of Array.isArray(target.virtual_transfers) ? target.virtual_transfers : []) {
      const k = pairKey(v?.station_a, v?.station_b);
      if (!k || k === '|' || refKeys.has(k)) continue;
      refKeys.add(k);
      merged.push(v);
    }
    if (JSON.stringify(target.virtual_transfers ?? null) !== JSON.stringify(merged)) {
      target.virtual_transfers = merged;
      changes.push('同步 virtual_transfers ' + merged.length + ' 条');
    }
  }

  if (changes.length) {
    // 内置地图 JSON 为紧凑单行格式，写回时保持一致以免产生整文件无意义 diff
    fs.writeFileSync(targetPath, JSON.stringify(target), 'utf8');
  }
  return changes;
}

/** 遍历编辑器内置地图，逐城同步参考仓库的线网与换乘元数据。 */
function main(): void {
  const files = fs.readdirSync(MAP_DIR).filter((f) => f.endsWith('.json')).sort();
  for (const file of files) {
    if (!fs.existsSync(path.join(REF_DIR, file))) {
      console.log(file + ': 参考目录缺少对应文件，跳过');
      continue;
    }
    const changes = syncCity(file);
    console.log(file + ': ' + (changes.length ? changes.join('；') : '无需改动'));
  }
}

main();
