import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData } from '../data';
import { PageTools as T } from '../tools';

/**
 * 站点探测器页模块：按给定经纬度与半径查找附近车站。
 *
 * 页面 id：detector。
 * 数据：ctx.data.stationByName 中带有效经纬度的站点；不读写本地存储，也不使用 ctx.state.params。
 * 交互：经度/纬度/半径输入 →「重新查找」按 Haversine 距离过滤并升序 → 每条结果可跳转站点详情。
 */




/**
 * 计算两经纬度点的球面距离（Haversine）。
 * @param {{lat:number, lon:number}} a 中心点
 * @param {{lat:number, lon:number}} b 目标点
 * @return {number} 距离（km）
 */
function km(a, b) {
  const R = 6371.0088;
  const p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180;
  const dp = p2 - p1, dl = (b.lon - a.lon) * Math.PI / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * 渲染探测器页：只纳入有有效经纬度的站点，绑定重新查找按钮。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 表单控件与数据源 ----------
  // 仅保留经纬度可用的站点，过滤掉 lon/lat 为 0 或缺失的记录。
  const stations = Array.from(ctx.data.stationByName.values()).filter(s => Number(s.lon) && Number(s.lat));
  const lon = UI.el('input', { type: 'text', value: '116.397', placeholder: '经度' });
  const lat = UI.el('input', { type: 'text', value: '39.908', placeholder: '纬度' });
  const radius = UI.el('input', { type: 'text', value: '2', placeholder: '半径 km' });
  const list = UI.el('div', { class: 'list' });

  /**
   * 重新查找附近站点：按半径过滤、按距离升序，最多展示 100 条。
   */
  function update() {
    const center = { lon: Number(lon.value), lat: Number(lat.value) };
    const r = Number(radius.value) || 2;
    if (!Number.isFinite(center.lon) || !Number.isFinite(center.lat)) return;
    // 逐站计算球面距离，过滤到半径内后按由近到远排序，最多展示 100 条。
    const hits = stations.map(s => ({ s, km: km(center, s) }))
      .filter(x => x.km <= r).sort((a, b) => a.km - b.km).slice(0, 100);
    UI.clear(list);
    if (!hits.length) list.appendChild(UI.empty('该半径内没有站点'));
    for (const hit of hits) {
      // 副标题拼接该站停靠线路名称；「详情」跳转站点详情页。
      const lineNames = T.filtered(DIds(ctx, hit.s.name), '').join('、');
      list.appendChild(UI.el('div', { class: 'list-item' }, [
        UI.el('div', { class: 'grow' }, [
          UI.el('div', { text: hit.s.name }),
          UI.el('div', { class: 'sub', text: hit.km.toFixed(2) + ' km · ' + lineNames })
        ]),
        UI.button('详情', () => ctx.go('station', { name: hit.s.name }), 'secondary')
      ]));
    }
  }
  /**
   * 取某站停靠线路的展示名称数组。
   * @param {object} ctx 应用上下文
   * @param {string} name 站名
   * @return {string[]} 线路名称数组
   */
  function DIds(ctx, name) {
    return MetroData.stationLines(ctx.data, name)
      .map(id => ((ctx.data.raw.lines || {})[id] || {}).name || id);
  }

  // ---------- 首次渲染与页面装配 ----------
  // 先按默认经纬度执行一次查询，再把表单与结果卡片挂到内容区。
  update();
  content.appendChild(UI.card('附近站点查询', [
    UI.el('div', { class: 'form-row' }, [
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '经度' }), lon]),
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '纬度' }), lat]),
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '半径（km）' }), radius])
    ]),
    UI.el('div', { class: 'btn-row' }, [UI.button('重新查找', update)])
  ]));
  content.appendChild(UI.card('查询结果', [list]));
}

export default { render };
