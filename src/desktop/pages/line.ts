import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData as D } from '../data';
import { PageTools as T } from '../tools';

/**
 * 线路详情模块：按 id 展示方向、站点链、编组、运营时间与资料链接；无 id 时展示线路列表。
 *
 * 页面 id：line；路由参数 params.id 指定线路（缺省展示列表）。
 * 数据：ctx.data.raw.lines / open_times / headway_rules 及 MetroData 派生方法；
 *       方向可见性取决于当前时间轴 ctx.state.future，只读不写本地存储。
 * 交互：站点链中站名为链接（#/station?{name}）→ 详情页顶栏提供「地图查看」（带 lineIds）与「返回列表」。
 */





/**
 * 生成单个方向的详情卡片：站点链、首末班、拥挤倍率与拥挤时段明细。
 * @param {object} ctx 应用上下文
 * @param {string} id 线路 ID
 * @param {object} dir 方向对象
 * @param {number} index 方向序号（用于标题）
 * @return {HTMLElement} 方向卡片节点
 */
function directionCard(ctx, id, dir, index) {
  // 站点链：列出方向中的全部站点（含暂缓开通/临时停运的过站不停站），
  // 站与站之间用长横线连接，站名为站内链接；未载客站紧跟状态说明，
  // 避免北京 22 号线东大桥、金台夕照这类站在详情里凭空消失。
  // 注意：里程与路径规划仍走 openStations（过站不停的站不计入载客区间）。
  const statusLabels: Record<string, string> = {
    pending: '暂缓开通',
    deferred: '暂缓开通',
    closed: '临时停运'
  };
  const list = D.asArray(dir.station).filter((st: any) => st && st.name);
  const pendingCount = list.filter((st: any) => statusLabels[st.status]).length;
  // 方向起讫取实际载客的首末站：direction.start/end 可能包含暂缓开通（过站不停）的端点，
  // 例如北京 22 号线数据写「东大桥 → 平谷」，但列车实际从红庙始发、到不了东大桥。
  const operatingList = list.filter((st: any) => !statusLabels[st.status]);
  const startName = (operatingList[0] || list[0] || {}).name || dir.start || '—';
  const endName = (operatingList[operatingList.length - 1] || list[list.length - 1] || {}).name || dir.end || '—';
  const chain = UI.el('div', { class: 'station-chain' });
  list.forEach((st: any, i: number) => {
    if (i) chain.appendChild(document.createTextNode(' — '));
    chain.appendChild(UI.el('a', {
      href: '#/station?' + encodeURIComponent(JSON.stringify({ name: st.name })),
      text: st.name
    }));
    // 未载客站用弱化橙色标注，与普通运营站区分
    if (statusLabels[st.status]) {
      chain.appendChild(UI.el('span', {
        class: 'station-chain-status',
        text: '（' + statusLabels[st.status] + '）'
      }));
    }
  });
  // 方向标签：环线/双向、快车、大站快车停靠数、未来开通/未来取消。
  const tags = UI.el('div', { style: { marginBottom: '8px' } });
  tags.appendChild(UI.el('span', { class: 'tag', text: dir.is_loop ? '环线' : '双向' }));
  if (dir.is_fast) tags.appendChild(UI.el('span', { class: 'tag warn', text: '快车' }));
  if (D.asArray(dir.express_stops).length) {
    tags.appendChild(UI.el('span', { class: 'tag warn', text: '大站快车 ' + D.asArray(dir.express_stops).length + ' 站' }));
  }
  if (dir.is_future) tags.appendChild(UI.el('span', { class: 'tag warn', text: '未来开通' }));
  if (dir.is_future_removed) tags.appendChild(UI.el('span', { class: 'tag danger', text: '未来取消' }));

  const tiles = [
    UI.tile('车站数', list.length + ' 站'),
    UI.tile('方向里程', UI.fmtKm(D.lineLength(T.viewFor(ctx.data, ctx.state.future), id)))
  ];
  if (pendingCount) tiles.push(UI.tile('暂缓开通', pendingCount + ' 站'));
  // 首末班：从 open_times 按线路取（原项目 DirectionInfo 顶部也展示）。
  const open = D.asArray(ctx.data.raw.open_times).find(o => o.line_id === id);
  if (open && (open.start_time || open.end_time)) {
    tiles.push(UI.tile('首末班', (open.start_time || '—') + '–' + (open.end_time || '—')));
  }
  // 拥挤倍率：当前时刻该方向的拥挤系数（对齐原项目 crowd_rules 展示）。
  const dirKey = D.dirKey(id, dir);
  const crowd = D.crowdFactor(ctx.data, dirKey);
  if (crowd > 1) tiles.push(UI.tile('当前拥挤', '×' + crowd));

  const children = [tags, UI.el('div', { class: 'grid' }, tiles)];

  // 拥挤时段明细（早/晚高峰），方便对照当前拥挤来源。
  const rule = ctx.data.crowdRules.find(r => r.dirKey === dirKey && r.periods.length);
  if (rule) {
    const rows = rule.periods.map(p => UI.row(
      D.formatDays(p.days) + ' ' + (p.from || '') + '–' + (p.to || ''),
      '×' + Number(p.factor || 1)
    ));
    children.push(UI.card('拥挤时段', rows));
  }
  children.push(UI.el('div', { style: { marginTop: '12px' } }, chain));

  // 数据端点本身暂缓开通时补一句说明，避免与上方实际起讫混淆
  const pendingEnds = Array.from(new Set([list[0], list[list.length - 1]]
    .filter((st: any) => st && statusLabels[st.status])
    .map((st: any) => st.name)));
  const note = pendingEnds.length
    ? pendingEnds.join('、') + ' 暂缓开通（过站不停），列车实际起讫为 ' + startName + ' → ' + endName
    : '';
  return UI.card('方向 ' + (index + 1) + '：' + startName + ' → ' + endName, children, note);
}

/**
 * 渲染线路详情：概览指标、各方向卡片、运营时间、发车间隔与外部资料链接。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @param {string} id 线路 ID
 */
function renderDetail(content, ctx, id) {
  const data = ctx.data;
  const line = (data.raw.lines || {})[id];
  if (!line) {
    content.appendChild(UI.empty('当前地图没有线路 ' + id));
    return;
  }
  // ---------- 线路概览卡片（里程/开通年份/速度/编组 + 状态标签） ----------
  const dirs = D.visibleDirections(data, id);
  const wrap = UI.el('div');
  wrap.appendChild(UI.card(line.name || id, [
    UI.el('div', { class: 'grid' }, [
      UI.tile('线路里程', UI.fmtKm(D.lineLength(data, id))),
      UI.tile('开通年份', line.open_year || '—'),
      UI.tile('最高速度', line.maxspeed ? line.maxspeed + ' km/h' : '—'),
      UI.tile('编组', D.asArray(line.formation).join('/') || '—')
    ]),
    UI.el('div', { style: { marginTop: '12px' } }, [
      T.statusTag(ctx, id),
      line.city ? UI.el('span', { class: 'tag', text: line.city }) : null,
      line.special ? UI.el('span', { class: 'tag warn', text: '特殊票价' }) : null
    ])
  ]));

  // ---------- 各方向卡片（按当前时间轴过滤） ----------
  if (dirs.length) dirs.forEach((dir, i) => wrap.appendChild(directionCard(ctx, id, dir, i)));
  else wrap.appendChild(UI.empty('当前时间轴下该线路暂不可见'));

  // ---------- 运营时间（open_times 字段转中文标签展示） ----------
  const open = (data.raw.open_times || []).find(o => o.line_id === id);
  if (open) {
    const labels = { start_time: '首班时间', end_time: '末班时间' };
    const rows = [];
    for (const key of Object.keys(open)) {
      if (key === 'line_id') continue;
      const label = labels[key] || key;
      rows.push(UI.row(label, typeof open[key] === 'object' ? JSON.stringify(open[key]) : String(open[key])));
    }
    wrap.appendChild(UI.card('运营时间', rows));
  }

  // ---------- 发车间隔（按分时段展示，单位由秒换算为分钟） ----------
  const headways = D.asArray((data.raw.headway_rules || []).find(h => h.id === id || h.line_id === id)?.periods);
  if (headways.length) {
    const rows = headways.map(p => UI.row(
      D.formatDays(p.days) + ' ' + (p.from || '') + '–' + (p.to || ''),
      Math.round(Number(p.seconds || 300) / 60) + ' 分钟'
    ));
    wrap.appendChild(UI.card('发车间隔', rows));
  }

  // ---------- 外部资料链接（经系统浏览器打开） ----------
  const links = D.asArray(line.link);
  if (links.length) {
    const box = UI.el('div', { class: 'btn-row' });
    links.forEach((url, i) => box.appendChild(UI.button('参考资料 ' + (i + 1),
      () => window.desktop.openExternal(url), 'secondary')));
    wrap.appendChild(UI.card('外部资料', [box]));
  }

  content.appendChild(wrap);
  // 顶栏操作按钮：在地图中只高亮本线路，或返回线路列表。
  ctx.setRight([
    UI.button('地图查看', () => ctx.go('map', { lineIds: [id] }), 'secondary'),
    UI.button('返回列表', () => ctx.go('line'), 'ghost')
  ]);
}

/**
 * 渲染线路列表：分“现有线路”与“规划线路”两组。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function renderList(content, ctx) {
  const data = ctx.data;
  const current = D.visibleLineIds(T.viewFor(data, false), false);
  // futureOnlyLineIds 只含规划/未来线路，与「现有线路」互斥，两组不会重复。
  const futureOnly = D.futureOnlyLineIds(data);
  const wrap = UI.el('div');
  wrap.appendChild(UI.card('现有线路（共 ' + current.length + ' 条）', [
    T.lineList(ctx, current, { future: false, showStatus: false })
  ]));
  wrap.appendChild(UI.card('规划线路（共 ' + futureOnly.length + ' 条）', [
    T.lineList(ctx, futureOnly, { future: true, showStatus: false })
  ]));
  content.appendChild(wrap);
}

/**
 * 页面入口：有 id 参数时展示详情，否则展示列表。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function render(content: HTMLElement, ctx: PageContext) {
  const id = ctx.state.params.id;
  if (id) renderDetail(content, ctx, id);
  else renderList(content, ctx);
}

export default { render };
