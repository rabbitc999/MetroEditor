// 后端 API 封装。

import type {
  CityEntry,
  Project,
  ProjectMeta,
  ReverseResult,
  SearchResult,
  NearbyResult,
} from '../shared/types';

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  health: () => json<Record<string, unknown>>('/api/health'),

  search: (q: string, near?: { lat: number; lon: number }, radius = 5000, limit = 10) => {
    const p = new URLSearchParams({ q, limit: String(limit) });
    if (near) {
      p.set('lat', String(near.lat));
      p.set('lon', String(near.lon));
      p.set('radius', String(radius));
    }
    return json<SearchResult>(`/api/search?${p}`);
  },

  reverse: (lat: number, lon: number) =>
    json<ReverseResult>(`/api/reverse?lat=${lat}&lon=${lon}`),

  nearby: (opts: { q?: string; lat?: number; lon?: number; radius?: number; limit?: number }) => {
    const p = new URLSearchParams();
    if (opts.q) p.set('q', opts.q);
    if (opts.lat != null) p.set('lat', String(opts.lat));
    if (opts.lon != null) p.set('lon', String(opts.lon));
    if (opts.radius) p.set('radius', String(opts.radius));
    if (opts.limit) p.set('limit', String(opts.limit));
    return json<NearbyResult>(`/api/nearby?${p}`);
  },

  cities: () => json<{ count: number; cities: CityEntry[] }>('/api/cities'),

  import: (file: string) =>
    json<{ project: Project; stats: { stations: number; lines: number; transfers: number } }>(
      `/api/import?file=${encodeURIComponent(file)}`,
    ),

  listProjects: () => json<{ projects: ProjectMeta[] }>('/api/projects'),

  getProject: (id: string) => json<Project>(`/api/projects/${encodeURIComponent(id)}`),

  saveProject: (project: Project) =>
    json<{ id: string }>('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(project),
    }),

  deleteProject: (id: string) =>
    json<{ deleted: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  export: (project: Project) =>
    json<unknown>('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(project),
    }),

  osmbaseStatus: () =>
    json<{
      available: boolean;
      osmFile: string | null;
      osmbaseDir: string;
      meta: { grid: number; tiles: number; ways: number } | null;
      tileCount: number;
    }>('/api/osmbase'),

  osmbaseTiles: (bbox: [number, number, number, number], maxTiles = 600) =>
    json<{
      type: 'FeatureCollection';
      features: unknown[];
      truncated: boolean;
      tilesLoaded: number;
    }>(
      `/api/osmbase/tiles?bbox=${bbox.map((n) => n.toFixed(6)).join(',')}&maxTiles=${maxTiles}`,
    ),
};
