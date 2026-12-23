import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData as D } from '../data';
import { PageTools as T } from '../tools';

/**
 * 城市详情页模块：现有线路与纯规划线路分开，与 Android 城市详情页口径一致。
 *
 * 页面 id：city；路由参数 params.city 指定城市（缺省取当前地图 keyCity）。
 * 数据：ctx.data.raw.lines 与 MetroData 派生方法（lineStatus / networkLength / fareRules /
 *       operatorCompanies / allCities），只读不写本地存储。
 * 交互：展示线网概览、现有/规划线路、票价规则、特殊线路票价、运营公司；
 *       多城市时在顶栏（ctx.setRight）放城市下拉框，切换即 ctx.go('city', { city })。
 */





/**
 * 按城市把线路分为“现有”与“规划”两类，并计算现在/未来总里程。
 * @param {object} ctx 应用上下文
 * @param {string} city 城市名
 * @return {{current:string[], planned:string[], nowKm:number, futureKm:number}} 分类结果与里程
 */
function classify(ctx, city) {
  const data = ctx.data;
  const nowView = T.viewFor(data, false);
  const futureView = T.viewFor(data, true);
  const current = [];
  const planned = [];
  for (const id of Object.keys(data.raw.lines || {})) {
    const line = data.raw.lines[id];
    const lineCity = line.city || data.keyCity;
    if (city && lineCity !== city) continue;
    const status = D.lineStatus(data, id);
    // 仅统计「现有」与「规划」两类；未开通/待定线路不计入前两个列表（里程仍按各自视图统计）。
    if (status === 'current') current.push(id);
    else if (status === 'future') planned.push(id);
  }
  return {
    current,
    planned,
    nowKm: D.networkLength(nowView, city),
    futureKm: D.networkLength(futureView, city)
  };
}

/**
 * 渲染城市详情：线网概览、现有/规划线路、票价规则、特殊线路与运营公司。
 * 多城市时在顶栏提供城市切换下拉框。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function render(content: HTMLElement, ctx: PageContext) {
  const data = ctx.data;
  const cities = D.allCities(data);
  const city = ctx.state.params.city || data.keyCity || cities[0];
  const info = classify(ctx, city);

  const wrap = UI.el('div');
  // ---------- 线网概览（里程/线路数/数据版本） ----------
  wrap.appendChild(UI.card(city + ' · 线网概览', [
    UI.el('div', { class: 'grid' }, [
      UI.tile('现在总里程', UI.fmtKm(info.nowKm)),
      UI.tile('未来总里程', UI.fmtKm(info.futureKm)),
      UI.tile('现有线路', info.current.length + ' 条'),
      UI.tile('规划线路', info.planned.length + ' 条')
    ]),
    UI.el('div', { class: 'muted small', style: { marginTop: '12px' } },
      '数据版本 ' + (data.raw.version || '—') + ' · 更新于 ' + (data.raw.update_date || '—'))
  ]));

  // ---------- 现有线路 / 规划线路列表 ----------
  const currentCard = UI.card('现有线路（共 ' + info.current.length + ' 条）', [
    T.lineList(ctx, info.current, { future: false, showStatus: false })
  ]);
  const plannedCard = UI.card('规划线路（共 ' + info.planned.length + ' 条）', [
    T.lineList(ctx, info.planned, { future: true, showStatus: false })
  ]);
  wrap.appendChild(currentCard);
  wrap.appendChild(plannedCard);

  // ---------- 票价规则（计价方式、分段、线性延伸、换乘优惠） ----------
  // 票价规则：与 Android 城市详情页一致，展示分段、特殊线路与换乘优惠。
  const rules = D.fareRules(data);
  const pricingNames = {
    distance: '按里程分段', flat: '单一票价', section: '按区间计价',
    zoned: '按区域计价', distance_section: '分段计价'
  };
  const fareRows = [
    UI.row('计价方式', pricingNames[rules.pricingType] || rules.pricingType || '—'),
    UI.row('起步价', '¥' + rules.defaultFare),
    UI.row('货币', rules.currency)
  ];
  if (rules.fareCap != null) fareRows.push(UI.row('票价上限', '¥' + rules.fareCap));
  for (const seg of rules.segments) {
    fareRows.push(UI.row(
      Number(seg.rangeStart) + '–' + Number(seg.rangeEnd) + ' km',
      '¥' + Number(seg.fare)
    ));
  }
  if (rules.linearExtension) {
    const ext = rules.linearExtension;
    fareRows.push(UI.row('超出 ' + ext.threshold + ' km',
      '¥' + ext.baseFare + ' + ¥' + ext.ratePerKm + '/km'));
  }
  if (rules.transferDiscount && rules.transferDiscount.enabled) {
    const td = rules.transferDiscount;
    fareRows.push(UI.row('换乘优惠', '¥' + td.discount_amount + '（' + td.time_limit_minutes + ' 分钟内）'));
  }
  wrap.appendChild(UI.card('票价规则', fareRows));

  // ---------- 特殊线路票价 ----------
  if (rules.specialLines.length) {
    const parts = rules.specialLines.map(s => {
      const name = ((data.raw.lines || {})[s.line] || {}).name || s.line;
      return name + ' ¥' + s.fare + (s.segment ? '（' + s.segment.from + '–' + s.segment.to + '）' : '');
    });
    wrap.appendChild(UI.card('特殊线路票价（共 ' + parts.length + ' 条）',
      parts.map(p => UI.el('div', { class: 'small', style: { padding: '5px 0' }, text: p }))));
  }

  // ---------- 运营公司（名称/简称、网址/热线、负责线路、简介） ----------
  // 运营公司：按城市过滤，每家公司独立成块，名称/网址/热线/线路分行展示。
  const operators = D.operatorCompanies(data, city);
  const opRows = [];
  for (const op of operators) {
    const lineNames = (op.Lines || []).map(id => {
      const line = (data.raw.lines || {})[id];
      return line ? (line.name || id) : null;
    }).filter(Boolean);
    const block = UI.el('div', { class: 'op-block' });
    const title = [op.Name];
    if (op.ShortName && op.ShortName !== op.Name) title.push('（' + op.ShortName + '）');
    block.appendChild(UI.el('div', { class: 'op-title', text: title.join(' ') }));
    const meta = [];
    if (op.Website) meta.push(op.Website);
    if (op.Hotline) meta.push('热线 ' + op.Hotline);
    if (meta.length) block.appendChild(UI.el('div', {
      class: 'small muted', text: meta.join(' · ')
    }));
    if (lineNames.length) block.appendChild(UI.el('div', {
      class: 'small', style: { marginTop: '4px' }, text: '负责线路：' + lineNames.join('、')
    }));
    if (op.Description) block.appendChild(UI.el('div', {
      class: 'small muted', style: { marginTop: '4px' }, text: op.Description
    }));
    opRows.push(block);
  }
  wrap.appendChild(UI.card('运营公司（共 ' + operators.length + ' 家）',
    opRows.length ? opRows : [UI.empty('暂无运营公司信息')]));

  content.appendChild(wrap);

  // ---------- 顶栏城市切换 ----------
  // 多城市地图：切换城市时通过路由参数重新渲染本页。
  if (cities.length > 1) {
    const select = UI.el('select');
    for (const name of cities) {
      select.appendChild(UI.el('option', {
        value: name, text: name, selected: name === city ? true : null
      }));
    }
    select.addEventListener('change', () => ctx.go('city', { city: select.value }));
    ctx.setRight([UI.el('span', { class: 'small muted', text: '城市' }), select]);
  }
}

export default { render };
