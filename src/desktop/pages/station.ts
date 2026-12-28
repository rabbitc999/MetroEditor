import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData as D } from '../data';
import { PageTools as T } from '../tools';

/**
 * 站点信息模块：站点查询、线路归属、无障碍设施、换乘时间与外链。
 *
 * 页面 id：station；路由参数 params.name 指定站名（缺省展示站点列表）。
 * 数据：ctx.data.stationByName（站点）、stationDirections / stationLines（线路与方向）、
 *       raw.transfers（换乘时间）、accessibility（无障碍设施）、link（外部资料）。
 * 交互：设为起点/终点写入 ctx.state.start/end →「从这里出发」跳查询页 →
 *       顶栏「地图定位」（带 station 参数）与「返回列表」。
 */





/**
 * 生成外部资料链接卡片；无链接时返回 null。
 * @param {string[]} links 链接数组
 * @return {HTMLElement|null} 资料卡片或 null
 */
function linksCard(links) {
  if (!links || !links.length) return null;
  const box = UI.el('div', { class: 'btn-row' });
  links.forEach((url, i) => {
    box.appendChild(UI.button('参考资料 ' + (i + 1), () => window.desktop.openExternal(url), 'secondary'));
  });
  return UI.card('外部资料', [box]);
}

/**
 * 生成无障碍设施卡片：把各类设施数组整理成可读文本，无内容时返回 null。
 * @param {object} acc 站点 accessibility 对象
 * @return {HTMLElement|null} 设施卡片或 null
 */
function accessibilityCard(acc) {
  if (!acc) return null;
  const rows = [];
  const labels = {
    toilets: '卫生间', nursing: '母婴室', elevators: '电梯',
    ramps: '坡道', helpPoints: '求助按钮', extras: '其它设施'
  };
  for (const key of Object.keys(labels)) {
    const list = acc[key];
    if (!list || !list.length) continue;
    const text = list.map(item => {
      if (typeof item === 'string') return item;
      if (item.where && item.where !== '/') return item.where;
      if (item.name) return item.name + (item.where && item.where !== '/' ? '（' + item.where + '）' : '');
      return '有';
    }).filter(Boolean).join('；');
    if (text) rows.push(UI.row(labels[key], text));
  }
  if (!rows.length) return null;
  return UI.card('无障碍设施', rows, acc.updated ? '更新于 ' + acc.updated : null);
}

/**
 * 渲染站点详情：归属线路标签、快捷操作、停靠方向、换乘时间、无障碍设施与外链。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @param {string} name 站名
 */
function renderDetail(content, ctx, name) {
  const data = ctx.data;
  const st = data.stationByName.get(name);
  if (!st) {
    content.appendChild(UI.empty('当前地图中没有站点 ' + name));
    return;
  }
  const wrap = UI.el('div');
  // ---------- 停靠线路与方向（按当前时间轴） ----------
  const dirs = D.stationDirections(data, name, ctx.state.future);
  // 用 Map 按线路 ID 去重，保证每条线路只显示一个标签。
  const lineMap = new Map();
  for (const d of dirs) {
    if (!lineMap.has(d.lineId)) lineMap.set(d.lineId, d);
  }
  for (const l of D.stationLines(data, name)) {
    if (!lineMap.has(l)) {
      const raw = (data.raw.lines || {})[l] || {};
      lineMap.set(l, { lineId: l, lineName: raw.name || l, color: raw.color || '#12B7F5' });
    }
  }

  // 暂缓开通（过站不停）/临时停运的线路单独标注：stations[].lines[] 里带 status，
  // 但 stationDirections 会排除这些不载客方向，需在此补上「暂缓开通」说明
  // （例：北京东大桥、金台夕照的 22 号线）。
  const operatingLineIds = new Set(dirs.map(d => d.lineId));
  const pendingLineIds = new Set(
    (st.lines || [])
      .filter((l: any) => l.status === 'pending' || l.status === 'deferred' || l.status === 'closed')
      .map((l: any) => l.id)
      .filter((id: string) => !operatingLineIds.has(id))
  );
  const tagBox = UI.el('div', { style: { marginTop: '10px' } });
  for (const d of lineMap.values()) {
    const pending = pendingLineIds.has(d.lineId);
    tagBox.appendChild(UI.el('span', {
      class: 'tag' + (pending ? ' warn' : ''),
      style: pending ? null : { color: '#fff', background: d.color },
      text: d.lineName + (pending ? '（暂缓开通）' : '')
    }));
  }
  if (!lineMap.size) tagBox.appendChild(UI.el('span', { class: 'muted small', text: '当前时间轴无停靠线路' }));

  // ---------- 站点概览卡片（城市/线路数/经纬度/线路标签/曾用名） ----------
  wrap.appendChild(UI.card(name, [
    UI.el('div', { class: 'grid' }, [
      UI.tile('城市', st.city || data.keyCity || '—'),
      UI.tile('线路', lineMap.size + ' 条'),
      UI.tile('经度', Number(st.lon || 0).toFixed(6)),
      UI.tile('纬度', Number(st.lat || 0).toFixed(6))
    ]),
    tagBox,
    st.otherNames && st.otherNames.length
      ? UI.el('div', { class: 'small muted', style: { marginTop: '10px' }, text: '曾用名 / 别名 ' + st.otherNames.join('、') })
      : null
  ]));

  // ---------- 快捷操作（设为起终点 / 从这出发） ----------
  wrap.appendChild(UI.card('快捷操作', [
    UI.el('div', { class: 'btn-row' }, [
      // 设为起点：写入 ctx.state.start，查询页渲染时会读取该值作为起点初值。
      UI.button('设为起点', () => {
        ctx.state.start = name;
        ctx.toast('已设为起点 ' + name);
      }),
      UI.button('设为终点', () => {
        ctx.state.end = name;
        ctx.toast('已设为终点 ' + name);
      }, 'secondary'),
      // 从这里出发：设为起点并直接跳到查询页。
      UI.button('从这里出发', () => {
        ctx.state.start = name;
        ctx.go('query');
      }, 'secondary')
    ])
  ]));

  // ---------- 停靠方向列表 ----------
  if (dirs.length) {
    // 按实际载客的首末站展示起讫，避免暂缓开通端点出现在方向里（如北京 22 号线东大桥）
    const rows = dirs.map(d => {
      const stops = D.asArray(d.dir.station).filter((s: any) => s && s.name && s.status !== 'pending');
      const from = (stops[0] && stops[0].name) || d.dir.start || '—';
      const to = (stops[stops.length - 1] && stops[stops.length - 1].name) || d.dir.end || '—';
      return UI.row(d.lineName, from + ' → ' + to);
    });
    wrap.appendChild(UI.card('停靠方向', rows));
  }

  // ---------- 换乘时间（raw.transfers 中该站的每条换乘规则） ----------
  const transfers = D.asArray(data.raw.transfers).filter(t => t && t.station === name);
  if (transfers.length) {
    const rows = transfers.map(t => {
      const detail = D.transferDetail(data, name, t.from, t.to);
      const label = (detail && detail.name) ||
        ((data.transferTypes && data.transferTypes.get(t.type) &&
          data.transferTypes.get(t.type).name) || '站内换乘');
      // 换乘双方用线路名展示，避免直接露出 B8 / B12 这类内部线路 ID
      const fromName = ((data.raw.lines || {})[t.from] || {}).name || t.from || '—';
      const toName = ((data.raw.lines || {})[t.to] || {}).name || t.to || '—';
      return UI.row(
        fromName + ' → ' + toName,
        UI.fmtMinutes(detail.seconds) + ' · ' + label
      );
    });
    wrap.appendChild(UI.card('换乘时间', rows));
  }

  // ---------- 无障碍设施与外部资料（无数据时对应卡片不挂载） ----------
  const acc = accessibilityCard(st.accessibility);
  if (acc) wrap.appendChild(acc);
  const links = linksCard(st.link);
  if (links) wrap.appendChild(links);

  content.appendChild(wrap);
  // 顶栏操作：跳到地图并定位本站，或回到站点列表。
  ctx.setRight([
    UI.button('地图定位', () => ctx.go('map', { station: name }), 'secondary'),
    UI.button('返回列表', () => ctx.go('station'), 'ghost')
  ]);
}

/**
 * 渲染站点列表：站名按中文排序，提供搜索框，最多展示 300 条。
 * 每行副标题为该站停靠线路名称；点击行跳转站点详情。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function renderList(content: HTMLElement, ctx: PageContext) {
  const names: string[] = Array.from(ctx.data.stationByName.keys()).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const list = UI.el('div', { class: 'list' });
  /**
   * 按搜索词重建站点列表。
   * @param {string} query 搜索词
   */
  function update(query) {
    UI.clear(list);
    // T.filtered 为站名子串过滤（忽略大小写/空查询原样返回）；下方渲染时最多取前 300 条。
    const hits = T.filtered(names, query);
    list.appendChild(UI.el('div', { class: 'small muted', style: { padding: '6px 4px' },
      text: '共 ' + hits.length + ' 个站点' }));
    hits.slice(0, 300).forEach(name => {
      const lines = D.stationLines(ctx.data, name);
      // 同名线路可能对应不同线路 ID（如支线/交路），展示时再按名称去重并保留首次顺序
      const names = Array.from(new Set(lines.map(id => ((ctx.data.raw.lines || {})[id] || {}).name || id)));
      const sub = names.join('、');
      list.appendChild(T.stationItem(ctx, name, sub));
    });
  }
  update('');
  const search = T.searchInput('搜索站名', update);
  content.appendChild(UI.card('站点列表', [search, list]));
}

/**
 * 页面入口：有 name 参数时展示站点详情，否则展示站点列表。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function render(content: HTMLElement, ctx: PageContext) {
  const name = ctx.state.params.name;
  if (name) renderDetail(content, ctx, name);
  else renderList(content, ctx);
}

export default { render };
