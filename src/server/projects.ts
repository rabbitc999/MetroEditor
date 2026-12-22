// 项目落盘（纯 TS，文件系统 JSON）。

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Project } from '../shared/types';

export interface ProjectMeta {
  id: string;
  name: string;
  key_city: string;
  updated_at: string;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function fmtTime(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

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

export async function loadProject(dir: string, id: string): Promise<Project> {
  const text = await readFile(path.join(dir, `${id}.json`), 'utf-8');
  const p = JSON.parse(text) as Project;
  p.id = id;
  return p;
}

function generateId(): string {
  const ts = Date.now();
  const rand = Math.floor(Math.random() * 100000);
  return `${ts}-${String(rand).padStart(5, '0')}`;
}

export async function saveProject(dir: string, id: string | null, project: Project): Promise<string> {
  await mkdir(dir, { recursive: true }).catch(() => {});
  const finalId = id || generateId();
  project.id = finalId;
  if (!project.name) project.name = project.key_city;
  await writeFile(path.join(dir, `${finalId}.json`), JSON.stringify(project, null, 2), 'utf-8');
  return finalId;
}

export async function deleteProject(dir: string, id: string): Promise<boolean> {
  const p = path.join(dir, `${id}.json`);
  try {
    await rm(p);
    return true;
  } catch {
    return false;
  }
}
