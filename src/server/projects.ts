// 项目落盘（纯 TS，文件系统 JSON）。
// 模块职责：把编辑器的 Project 对象按 `projectsDir/<id>.json` 存取、列举、删除。
// 运行环境：Node.js；调用方为 src/server/index.ts 的 /api/projects 系列路由。
// 约定：项目 id 由「时间戳-随机数」生成，文件名即 `<id>.json`；文件内容为格式化后的 Project JSON。

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Project } from '../shared/types';

/** 项目列表项（轻量元信息，不包含完整的 stations/lines 数据）。 */
export interface ProjectMeta {
  /** 项目 id（即文件名去掉 .json 后的部分）。 */
  id: string;
  /** 项目显示名；缺失时回退为 key_city 或空串。 */
  name: string;
  /** 项目所属城市标识（来自 Project.key_city）。 */
  key_city: string;
  /** 文件最后修改时间，格式 `YYYY-MM-DD HH:mm:ss`。 */
  updated_at: string;
}

// ---------- 时间工具 ----------
/** 两位补零。 */
function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 把 Date 格式化为本地时间 `YYYY-MM-DD HH:mm:ss`。 */
function fmtTime(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ---------- 对外 API ----------
/**
 * 列举目录下全部项目（仅取元信息），按更新时间倒序（最新在前）。
 * 副作用：目录不存在时会先补建；损坏或无法解析的 JSON 文件被跳过。
 * @param dir 项目目录
 * @returns ProjectMeta 数组
 */
export async function listProjects(dir: string): Promise<ProjectMeta[]> {
  await mkdir(dir, { recursive: true }).catch(() => {});
  const files = await readdir(dir);
  const metas: ProjectMeta[] = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -'.json'.length);
    try {
      const st = await stat(path.join(dir, f));
      const text = await readFile(path.join(dir, f), 'utf-8');
      const data = JSON.parse(text);
      const name = String(data.name || data.key_city || '');
      const keyCity = String(data.key_city || '');
      metas.push({ id, name: name || keyCity, key_city: keyCity, updated_at: fmtTime(st.mtime) });
    } catch {
      /* 跳过损坏文件 */
    }
  }
  metas.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  return metas;
}

/**
 * 按 id 读取完整项目；文件内容中的 id 字段会被强制对齐为传入的 id。
 * @param dir 项目目录
 * @param id 项目 id
 * @returns Project 对象；文件不存在或 JSON 非法时抛出异常
 */
export async function loadProject(dir: string, id: string): Promise<Project> {
  const text = await readFile(path.join(dir, `${id}.json`), 'utf-8');
  const p = JSON.parse(text) as Project;
  p.id = id;
  return p;
}

/** 生成新项目 id：毫秒时间戳 + 5 位随机数，如 `1730000000000-04231`。 */
function generateId(): string {
  const ts = Date.now();
  const rand = Math.floor(Math.random() * 100000);
  return `${ts}-${String(rand).padStart(5, '0')}`;
}

/**
 * 保存（新建或覆盖）项目。
 * 副作用：目录不存在时自动创建；就地补全传入对象的 `id` 与 `name`（name 为空时取 key_city），
 * 并以 2 空格缩进写入 `<id>.json`。
 * @param dir 项目目录
 * @param id 已有项目 id；传 null 表示新建并自动生成
 * @param project 项目数据
 * @returns 最终保存使用的项目 id
 */
export async function saveProject(dir: string, id: string | null, project: Project): Promise<string> {
  await mkdir(dir, { recursive: true }).catch(() => {});
  const finalId = id || generateId();
  project.id = finalId;
  if (!project.name) project.name = project.key_city;
  await writeFile(path.join(dir, `${finalId}.json`), JSON.stringify(project, null, 2), 'utf-8');
  return finalId;
}

/**
 * 删除指定项目文件。
 * @returns 实际删除成功返回 true；文件不存在或删除失败返回 false
 */
export async function deleteProject(dir: string, id: string): Promise<boolean> {
  const p = path.join(dir, `${id}.json`);
  try {
    await rm(p);
    return true;
  } catch {
    return false;
  }
}
