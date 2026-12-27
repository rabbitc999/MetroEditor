import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData as D } from '../data';
import { MetroPlanner } from '../planner';

/**
 * 路线查询页模块：起终点输入、策略与自定义权重、附近站点、结果卡片。
 *
 * 页面 id：query（无路由参数）；起终点初值取自 ctx.state.start / end（可由站点页或历史页回填）。
 * 数据：ctx.data.stationByName（校验、联想、附近搜索）；本地存储 `settings`（出发时刻、虚拟换乘方式、
 *       自定义权重）、`history`（最近查询快捷回填，最多取 6 条）。
 * 交互：查询时把结果写入 ctx.state.results，最多展示 3 条结果卡片；点击卡片带 index 跳 route 详情；
 *       附近站点支持单击填起点、右键/长按 550ms 填终点。
 */




const STRATEGIES = [
  { id: 'fast', label: '最短时间' },
  { id: 'few', label: '最少换乘' },
  { id: 'short', label: '最短距离' },
  { id: 'cheap', label: '最低票价' }
];
// 与 Android SearchWeight.fromContext 默认值一致的六项权重。
const DEFAULT_WEIGHTS = {
  distance: 0.02, transfer: 0.5, money: 0.2,
  time: 0.01, station: 0.1, crowd: 0.1
};
const WEIGHT_LABELS = {
  distance: '距离', transfer: '换乘', money: '票价',
  time: '时间', station: '站点', crowd: '拥挤'
};

/**
 * 取当前地图中所有站名。
 * @param {object} data MetroData 派生数据
 * @return {string[]} 站名数组
 */
function stationNames(data): string[] {
  return Array.from<string>(data.stationByName.keys());
}

/**
 * 当前时刻的 "HH:MM" 字符串，作为出发时刻输入框默认值。
 * @return {string} 形如 "08:30"
 */
function currentHHMM() {
  const d = new Date();
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/**
 * 计算两经纬度点的球面距离（Haversine）。
 * @param {{lat:number, lon:number}} a 中心点
 * @param {{lat:number, lon:number}} b 目标点
 * @return {number} 距离（km）
 */
function haversine(a, b) {
  const R = 6371.0088;
  const p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180;
  const dp = p2 - p1, dl = (b.lon - a.lon) * Math.PI / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * 为输入框挂载站名联想下拉：输入后延迟 90ms 过滤，点击候选项回填并触发 change。
 * blur 时延迟 180ms 隐藏，避免点击候选项前下拉框提前消失。
 * @param {HTMLInputElement} input 目标输入框
 * @param {object} data MetroData 派生数据
 */
function attachSuggest(input, data) {
  const wrap = UI.el('div', { class: 'relative' });
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);
  const box = UI.el('div', { class: 'suggest', hidden: true });
  wrap.appendChild(box);
  const names = stationNames(data);
  let timer = null;
  // 输入事件：防抖 90ms 后按当前值重建候选项下拉。
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = input.value.trim();
      UI.clear(box);
      if (!q) { box.hidden = true; return; }
      // 子串匹配（区分大小写），最多 12 条，避免下拉过长。
      const hits = names.filter(n => n.indexOf(q) >= 0).slice(0, 12);
      if (!hits.length) { box.hidden = true; return; }
      for (const name of hits) {
        // 点击候选项：回填输入框、隐藏下拉，并派发 change 供外部监听者感知。
        box.appendChild(UI.el('div', {
          text: name,
          onclick: () => { input.value = name; box.hidden = true; input.dispatchEvent(new Event('change')); }
        }));
      }
      // 有匹配项时展开下拉框。
      box.hidden = false;
    }, 90);
  });
  input.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 180));
}

/**
 * 生成一条路线结果卡片：耗时/里程/换乘/票价、线路标签、站点链；点击跳转路线详情。
 * @param {object} ctx 应用上下文
 * @param {object} result 路线对象
 * @param {number} index 结果序号（用于定位 state.results）
 * @return {HTMLElement} 结果卡片节点
 */
function resultCard(ctx, result, index) {
  const card = UI.el('div', { class: 'card route-card', style: { cursor: 'pointer' } });
  const head = UI.el('div', { class: 'route-head' }, [
    UI.el('span', { class: 'big', text: result.minutes + ' 分钟' }),
    UI.el('span', { text: UI.fmtKm(result.distance) }),
    UI.el('span', { text: result.transfers + ' 次换乘' }),
    UI.el('span', { text: '¥' + result.fare })
  ]);
  card.appendChild(head);
  const first = result.segments[0] || {};
  card.appendChild(UI.el('div', {
    class: 'small muted', style: { marginTop: '4px' },
    text: '约 ' + (result.stops || result.path.length) + ' 站 · 发车间隔 ' +
      UI.fmtMinutes(first.headwaySeconds || 300) + ' · 拥挤 ' +
      Number(first.crowdFactor || 1).toFixed(1) + '×'
  }));
  const lineTags = UI.el('div', { style: { marginTop: '10px' } });
  for (const seg of result.segments) {
    lineTags.appendChild(UI.el('span', {
      class: 'tag',
      style: { color: '#fff', background: seg.color || '#12B7F5' },
      text: seg.lineName
    }));
  }
  card.appendChild(lineTags);
  card.appendChild(UI.el('div', {
    class: 'station-chain small',
    text: result.path.join(' → ')
  }));
  card.addEventListener('click', () => {
    // 点击卡片：带上当前路线在 results 中的下标跳详情页。
    ctx.state.results = ctx.state.results || [];
    ctx.go('route', { index });
  });
  return card;
}

/**
 * 渲染查询页：起终点表单、策略切换、自定义权重面板、附近站点、结果区与最近查询。
 * 页面内部通过固定 DOM id（qStart / qEnd / results / strategy）互相访问控件。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {void}
 */
function render(content: HTMLElement, ctx: PageContext) {
  const data = ctx.data;
  const state = ctx.state;
  const wrap = UI.el('div');

  // ---- 起终点与策略 ----
  // weightPanel 为「更多选项」折叠面板（默认隐藏）：出发时刻、虚拟换乘方式、自定义权重。
  const weightPanel = UI.el('div', { class: 'card', hidden: true });
  const customCheck = UI.el('input', { type: 'checkbox' });
  const savedWeights = Object.assign({}, DEFAULT_WEIGHTS, state.settings.weights || {});
  customCheck.checked = !!state.settings.useCustomWeights;
  const timeInput = UI.el('input', {
    type: 'time', value: state.settings.departTime || currentHHMM(),
    title: '用于估算发车间隔与拥挤度'
  });
  // 六项权重输入框（对应 WEIGHT_LABELS）；保存时统一写回 settings.weights。
  const weightInputs = {};
  const weightRows = UI.el('div', { class: 'grid' });
  for (const key of Object.keys(WEIGHT_LABELS)) {
    const input = UI.el('input', {
      type: 'number', min: '0', step: '0.01', value: String(savedWeights[key])
    });
    weightInputs[key] = input;
    weightRows.appendChild(UI.el('div', { class: 'field' }, [
      UI.el('label', { text: WEIGHT_LABELS[key] }), input
    ]));
  }
  const virtualSelect = UI.el('select', { id: 'virtualMode' }, [
    UI.el('option', { value: 'auto', text: '自动（最快）', selected: (state.settings.virtualMode || 'auto') === 'auto' ? true : null }),
    UI.el('option', { value: 'walk', text: '仅步行', selected: state.settings.virtualMode === 'walk' ? true : null }),
    UI.el('option', { value: 'bus', text: '优先公交', selected: state.settings.virtualMode === 'bus' ? true : null })
  ]);
  weightPanel.appendChild(UI.el('div', { class: 'grid' }, [
    UI.el('div', { class: 'field' }, [UI.el('label', { text: '出发时刻' }), timeInput]),
    UI.el('div', { class: 'field' }, [UI.el('label', { text: '虚拟换乘方式' }), virtualSelect])
  ]));
  weightPanel.appendChild(UI.el('label', { class: 'mode-switch', style: { marginTop: '12px' } }, [
    customCheck, UI.el('span', { text: '使用自定义权重（关闭时用上面的策略）' })
  ]));
  weightPanel.appendChild(UI.el('div', { style: { marginTop: '10px' } }, weightRows));
  weightPanel.appendChild(UI.el('div', {
    class: 'small muted', style: { marginTop: '10px' },
    text: '权重越大越偏向该目标；拥挤与发车间隔按出发时刻和方向规则估算。'
  }));

  // 策略分段按钮：点击只切换内存中的 state.weight 与激活样式，查询时随 opts.weight 传入。
  const form = UI.card('起终点', [
    UI.el('div', { class: 'form-row' }, [
      UI.el('div', { class: 'field' }, [
        UI.el('label', { text: '起点站' }),
        UI.el('input', { type: 'text', id: 'qStart', placeholder: '输入起点站', value: state.start })
      ]),
      UI.el('div', { class: 'field' }, [
        UI.el('label', { text: '终点站' }),
        UI.el('input', { type: 'text', id: 'qEnd', placeholder: '输入终点站', value: state.end })
      ])
    ]),
    UI.el('div', { style: { marginTop: '14px' } }, [
      UI.el('div', { class: 'seg', id: 'strategy' }, STRATEGIES.map(s =>
        UI.el('button', {
          class: s.id === state.weight ? 'active' : '',
          text: s.label,
          'data-id': s.id,
          onclick: (e) => {
            state.weight = s.id;
            for (const b of e.target.parentNode.children) b.classList.remove('active');
            e.target.classList.add('active');
          }
        })
      ))
    ]),
    UI.el('div', { class: 'btn-row' }, [
      // 查询路线：校验起终点 → 汇总表单选项并持久化到 settings → 调 MetroPlanner.plan。
      UI.button('查询路线', async () => {
        const startEl = document.getElementById('qStart');
        const endEl = document.getElementById('qEnd');
        const start = startEl.value.trim();
        const end = endEl.value.trim();
        if (!start || !end) return ctx.toast('请填写起点和终点');
        if (!data.stationByName.has(start) || !data.stationByName.has(end)) {
          return ctx.toast('起点或终点不在当前线网中');
        }
        state.start = start; state.end = end;
        // 汇总本次查询选项（策略、出发时刻、虚拟换乘方式）；自定义权重在持久化后按需附上。
        const opts: any = {
          weight: state.weight,
          minutes: D.toMinutes(timeInput.value),
          virtualMode: virtualSelect.value
        };
        const weights = {};
        for (const key of Object.keys(weightInputs)) {
          weights[key] = Number(weightInputs[key].value) || 0;
        }
        state.settings.weights = weights;
        state.settings.useCustomWeights = customCheck.checked;
        state.settings.departTime = timeInput.value;
        state.settings.virtualMode = virtualSelect.value;
        await ctx.save('settings', state.settings);
        // 仅勾选自定义时把权重对象传给规划器，否则沿用预设策略。
        if (customCheck.checked) opts.weights = weights;
        const resultsBox = document.getElementById('results');
        UI.clear(resultsBox);
        resultsBox.appendChild(UI.empty('正在计算…'));
        // 让出一帧，使“正在计算…”提示先绘制，再执行同步的规划计算。
        await new Promise(r => setTimeout(r, 10));
        const results = MetroPlanner.plan(data, start, end, opts);
        state.results = results;
        UI.clear(resultsBox);
        if (!results.length) {
          resultsBox.appendChild(UI.empty('未找到可行路线'));
          return;
        }
        results.slice(0, 3).forEach((r, i) => resultsBox.appendChild(resultCard(ctx, r, i)));
      }),
      // 交换：对调起点与终点输入框内容。
      UI.button('交换', () => {
        const a = document.getElementById('qStart'), b = document.getElementById('qEnd');
        const t = a.value; a.value = b.value; b.value = t;
      }, 'secondary'),
      // 更多选项：展开/收起出发时刻与权重面板。
      UI.button('更多选项', () => { weightPanel.hidden = !weightPanel.hidden; }, 'ghost'),
      // 清空：清掉输入框与结果区（不动 state.results）。
      UI.button('清空', () => {
        document.getElementById('qStart').value = '';
        document.getElementById('qEnd').value = '';
        UI.clear(document.getElementById('results'));
      }, 'ghost')
    ])
  ]);
  wrap.appendChild(form);
  wrap.appendChild(weightPanel);

  // ---- 附近站点 ----
  // 搜索中心默认取起点站坐标；起点无效时退回首个有坐标的站，再退回天安门附近默认值。
  const stations = Array.from(data.stationByName.values()).filter(s => Number(s.lon) && Number(s.lat));
  const anchor = data.stationByName.get(state.start);
  const initial = anchor && anchor.lon && anchor.lat
    ? { lon: Number(anchor.lon), lat: Number(anchor.lat) }
    : (stations[0] ? { lon: Number(stations[0].lon), lat: Number(stations[0].lat) }
      : { lon: 116.397, lat: 39.908 });
  const nearLon = UI.el('input', { type: 'text', value: String(initial.lon), placeholder: '经度' });
  const nearLat = UI.el('input', { type: 'text', value: String(initial.lat), placeholder: '纬度' });
  const nearList = UI.el('div', { class: 'list' });
  /**
   * 重算附近站点：以输入经纬度为中心，展示 2 km 内最近的 12 个站。
   */
  function updateNearby() {
    const center = { lon: Number(nearLon.value), lat: Number(nearLat.value) };
    UI.clear(nearList);
    if (!Number.isFinite(center.lon) || !Number.isFinite(center.lat)) {
      nearList.appendChild(UI.empty('请输入有效经纬度'));
      return;
    }
    // 2 km 半径、最多 12 条：控制列表规模，避免附近站过多。
    const hits = stations.map(s => ({ s, km: haversine(center, s) }))
      .filter(x => x.km <= 2).sort((a, b) => a.km - b.km).slice(0, 12);
    if (!hits.length) {
      nearList.appendChild(UI.empty('该半径内没有站点'));
      return;
    }
    for (const hit of hits) {
      const name = hit.s.name;
      // 单击填起点；右键或长按（550ms）填终点。longPressed 抑制长按后的 click 副作用。
      let longPressed = false;
      let timer = null;
      const row = UI.el('div', { class: 'list-item', style: { cursor: 'pointer' } }, [
        UI.el('div', { class: 'grow' }, [
          UI.el('div', { text: name }),
          UI.el('div', { class: 'sub', text: hit.km.toFixed(2) + ' km' })
        ]),
        UI.el('span', { class: 'muted small', text: '点击→起点 · 长按→终点' })
      ]);
      row.addEventListener('click', () => {
        if (longPressed) { longPressed = false; return; }
        document.getElementById('qStart').value = name;
      });
      /** 把当前站填入终点输入框并提示。 */
      function fillEnd() { document.getElementById('qEnd').value = name; ctx.toast('已填入终点 ' + name); }
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); fillEnd(); });
      row.addEventListener('pointerdown', () => {
        timer = setTimeout(() => { longPressed = true; fillEnd(); }, 550);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev =>
        row.addEventListener(ev, () => clearTimeout(timer)));
      nearList.appendChild(row);
    }
  }
  updateNearby();
  wrap.appendChild(UI.card('附近站点（2 km 内）', [
    UI.el('div', { class: 'form-row' }, [
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '经度' }), nearLon]),
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '纬度' }), nearLat])
    ]),
    UI.el('div', { class: 'btn-row' }, [UI.button('重新查找', updateNearby, 'secondary')]),
    nearList
  ]));

  // ---------- 查询结果区 ----------
  // 再次进入本页时若 state.results 仍有内容（如从详情返回），直接回显前 3 条。
  const results = UI.el('div', { id: 'results' });
  if (state.results && state.results.length) {
    state.results.slice(0, 3).forEach((r, i) => results.appendChild(resultCard(ctx, r, i)));
  } else {
    results.appendChild(UI.empty('填写起终点后查询'));
  }
  wrap.appendChild(UI.card('查询结果', [results]));

  // ---------- 最近查询（异步读取 history，页面已卸载则放弃插入） ----------
  // 只展示最近 6 条，点击仅回填起终点输入框，不自动触发查询。
  ctx.load('history', []).then(history => {
    if (!history.length || !document.body.contains(wrap)) return;
    const box = UI.el('div', { class: 'btn-row' });
    for (const item of history.slice(0, 6)) {
      box.appendChild(UI.button(item.start + ' → ' + item.end, () => {
        document.getElementById('qStart').value = item.start;
        document.getElementById('qEnd').value = item.end;
      }, 'secondary'));
    }
    wrap.appendChild(UI.card('最近查询', [box]));
  });

  content.appendChild(wrap);
  // ---------- 绑定站名联想下拉 ----------
  // 两个输入框沿用自身 id，联想容器包在其外层并绝对定位下拉。
  attachSuggest(document.getElementById('qStart'), data);
  attachSuggest(document.getElementById('qEnd'), data);
}

export default { render };
