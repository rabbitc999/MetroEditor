/**
 * 页面注册表：键与侧栏导航 id 一一对应。
 *
 * 每个页面模块都导出 `{ render(content, ctx) }`（见 PageModule）；
 * 宿主 app.ts 按路由 hash 的页面段从本表取模块并调用 render：
 *   - checkin / favorites / history / settings：本地记录类页面（读 ctx.load / ctx.save）
 *   - city / coverage / line / station / detector：线网数据浏览与检索
 *   - query / route / multistop / commute：路线规划及其详情
 *   - map / maps / editor：地图展示、地图库与 iframe 线路编辑器
 * 本文件无自身数据与交互，不读写 ctx / 本地存储，仅作为页面 id → 渲染模块的静态映射。
 */

import type { PageModule } from '../types';
import checkin from './checkin';
import city from './city';
import commute from './commute';
import coverage from './coverage';
import detector from './detector';
import favorites from './favorites';
import history from './history';
import line from './line';
import map from './map';
import maps from './maps';
import multistop from './multistop';
import query from './query';
import route from './route';
import settings from './settings';
import station from './station';
import editor from './editor';

export const Pages: Record<string, PageModule> = {
  checkin, city, commute, coverage, detector, favorites, history,
  line, map, maps, multistop, query, route, settings, station, editor,
} as unknown as Record<string, PageModule>;
