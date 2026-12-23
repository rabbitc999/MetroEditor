import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData as D } from '../data';
import { MetroPlanner } from '../planner';

/**
 * 多站规划页模块：固定起终点，勾选中间站，按贪心 + 2-opt 排顺序后逐段规划。
 *
 * 页面 id：multistop；不使用 ctx.state.params（起终点初值取自 ctx.state.start / end，
 * 与查询页共享同一对起终点状态）。
 * 数据：ctx.data.stationByName（站名联想/校验）、ctx.state.weight（策略）与
 *       ctx.state.settings.departTime（出发时刻，用于估算发车间隔与拥挤度）。
 * 交互：勾选中间站 →「规划行程」调 MetroData.multiStopOrder 定序并逐段 MetroPlanner.plan →
 *       每段卡片可「地图查看」或「打卡终点」（写入本地存储 checkins，上限 200 条）。
 */




/**
 * 渲染多站规划页：起终点输入、中间站多选列表、规划按钮与分段结果区。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {Promise<void>}
 */
async function render(content: HTMLElement, ctx: PageContext) {
  const data = ctx.data;
  // ---------- 控件与数据源 ----------
  // 站名按中文排序，作为 datalist 联想与中间站勾选列表的数据源。
  const names = Array.from(data.stationByName.keys()).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  // selected 保存勾选的中间站名集合，与勾选框状态保持同步。
  const selected = new Set();

  const datalist = UI.el('datalist', { id: 'msStations' });
  for (const name of names) datalist.appendChild(UI.el('option', { value: name }));
  const start = UI.el('input', {
    type: 'text', list: 'msStations', value: ctx.state.start || '',
    placeholder: '起点站'
  });
  const end = UI.el('input', {
    type: 'text', list: 'msStations', value: ctx.state.end || '',
    placeholder: '终点站'
  });
  const search = UI.el('input', { type: 'search', placeholder: '筛选中间站' });
  const list = UI.el('div', {
    class: 'list', style: { maxHeight: '300px', overflowY: 'auto' }
  });
  const selectedText = UI.el('div', { class: 'small muted', style: { marginTop: '8px' } });
  const resultBox = UI.el('div');

  /**
   * 刷新“已选 N 站”提示文本。
   */
  function updateSelected() {
    selectedText.textContent = selected.size
      ? '已选 ' + selected.size + ' 站：' + Array.from(selected).join('、')
      : '未选择中间站；将只规划起点 → 终点。';
  }
  /**
   * 按搜索词重建中间站勾选列表，最多展示 300 条以控制 DOM 规模。
   */
  function updateList() {
    const q = search.value.trim();
    UI.clear(list);
    const hits = names.filter(n => !q || n.indexOf(q) >= 0).slice(0, 300);
    for (const name of hits) {
      // 勾选/取消即时更新 selected 与“已选 N 站”提示；重建列表时用 selected 回显勾选态。
      const checkbox = UI.el('input', { type: 'checkbox' });
      checkbox.checked = selected.has(name);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(name);
        else selected.delete(name);
        updateSelected();
      });
      const row = UI.el('label', { class: 'list-item', style: { cursor: 'pointer' } }, [
        checkbox,
        UI.el('div', { class: 'grow', text: name })
      ]);
      list.appendChild(row);
    }
    if (!hits.length) list.appendChild(UI.empty('没有匹配的站点'));
  }
  search.addEventListener('input', updateList);
  updateList();
  updateSelected();

  /**
   * 生成一段行程的结果卡片：指标、线路标签、站点链与地图/打卡操作。
   * @param {number} index 段序号
   * @param {string} from 起点站名
   * @param {string} to 终点站名
   * @param {object} route 该段路线（可为 null）
   * @return {HTMLElement} 分段卡片节点
   */
  function stepCard(index, from, to, route) {
    const card = UI.el('div', { class: 'card' });
    card.appendChild(UI.el('h2', {
      text: '步骤 ' + (index + 1) + '：' + from + ' → ' + to
    }));
    if (!route) {
      card.appendChild(UI.empty('这段暂无可行路线'));
      return card;
    }
    // 分段结果四格指标 + 各段线路色标标签 + 站点链。
    card.appendChild(UI.el('div', { class: 'grid' }, [
      UI.tile('耗时', route.minutes + ' 分钟'),
      UI.tile('里程', UI.fmtKm(route.distance)),
      UI.tile('换乘', route.transfers + ' 次'),
      UI.tile('票价', '¥' + route.fare)
    ]));
    const tags = UI.el('div', { style: { marginTop: '10px' } });
    for (const seg of route.segments) {
      tags.appendChild(UI.el('span', {
        class: 'tag',
        style: { color: '#fff', background: seg.color || '#12B7F5' },
        text: seg.lineName
      }));
    }
    card.appendChild(tags);
    card.appendChild(UI.el('div', {
      class: 'station-chain small', style: { marginTop: '8px' },
      text: route.path.join(' → ')
    }));
    card.appendChild(UI.el('div', { class: 'btn-row', style: { marginTop: '10px' } }, [
      // 地图查看：带 path 参数跳地图页高亮本段线路。
      UI.button('地图查看', () => ctx.go('map', { path: route.path }), 'secondary'),
      // 打卡终点：写入本地存储 checkins（最新在前，最多保留 200 条）。
      UI.button('打卡终点', async () => {
        const list = await ctx.load('checkins', []);
        list.unshift({ name: to, city: (data.stationByName.get(to) || {}).city || data.keyCity, at: Date.now() });
        await ctx.save('checkins', list.slice(0, 200));
        ctx.toast('已打卡：' + to);
      }, 'ghost')
    ]));
    return card;
  }

  /**
   * 执行多站规划：校验起终点，用 multiStopOrder 定序，再逐段调用规划器。
   * 出发时刻取自设置，用于估算发车间隔与拥挤度。
   */
  function plan() {
    const a = start.value.trim(), b = end.value.trim();
    if (!data.stationByName.has(a) || !data.stationByName.has(b)) {
      return ctx.toast('请输入当前地图中的有效起终点');
    }
    const points = Array.from(selected).filter(n => n !== a && n !== b);
    // 贪心 + 2-opt 得到访问顺序：起点 → 中间站… → 终点。
    const order = D.multiStopOrder(data, a, b, points);
    // 每次规划先清空旧结果，再输出顺序与逐段卡片。
    UI.clear(resultBox);
    resultBox.appendChild(UI.el('div', {
      class: 'small muted', style: { marginBottom: '10px' },
      text: '规划顺序：' + order.join(' → ')
    }));
    for (let i = 0; i < order.length - 1; i++) {
      const route = MetroPlanner.plan(data, order[i], order[i + 1], {
        weight: ctx.state.weight,
        minutes: ctx.state.settings.departTime
          ? D.toMinutes(ctx.state.settings.departTime) : undefined
      })[0];
      resultBox.appendChild(stepCard(i, order[i], order[i + 1], route));
    }
  }

  // ---------- 页面装配：行程设置卡片 + 分段结果卡片 ----------
  const wrap = UI.el('div');
  wrap.appendChild(UI.card('行程设置', [
    UI.el('div', { class: 'form-row' }, [
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '起点' }), start]),
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '终点' }), end])
    ]),
    datalist,
    UI.el('div', { style: { marginTop: '12px' } }, [
      UI.el('label', { class: 'small muted', text: '中间站（可搜索多选）' }),
      search, list, selectedText
    ]),
    UI.el('div', { class: 'btn-row', style: { marginTop: '12px' } }, [
      // 清空中间站选择：只重置 selected 并刷新列表与提示，不动起点/终点输入框。
      UI.button('规划行程', plan),
      UI.button('清空选择', () => { selected.clear(); updateSelected(); updateList(); }, 'secondary')
    ])
  ]));
  wrap.appendChild(UI.card('分段结果', [resultBox]));
  content.appendChild(wrap);
}

export default { render };
