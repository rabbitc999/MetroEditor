import type { PageContext } from '../types';
import { UI } from '../ui';
import { PageTools as T } from '../tools';

/**
 * 站点打卡记录页模块：按站聚合打卡次数，支持查看详情与清空记录。
 *
 * 页面 id：checkin。
 * 数据：本地存储键 `checkins`（`{ name, city, at }[]`，由站点详情页/多站规划页写入）；
 *       渲染时不使用 ctx.state.params。
 * 交互：按站名汇总次数并降序展示（副标题取该站最近一次打卡时间）→「详情」跳转站点页 →
 *       「清空记录」将 `checkins` 写回空数组后重渲染。
 */




/**
 * 渲染打卡页：从本地存储读取打卡列表，按站名汇总并按次数降序排列。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {Promise<void>}
 */
async function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 读取本地记录并聚合 ----------
  // ctx.load 为统一本地存储读取约定：键不存在时返回默认值。
  const list = (await ctx.load('checkins', [])) || [];
  // 按站名统计打卡次数；同一站保留首次出现的记录用于展示“最近”时间。
  const counts = new Map();
  for (const item of list) counts.set(item.name, (counts.get(item.name) || 0) + 1);
  const box = UI.el('div', { class: 'list' });
  // ---------- 按次数降序生成站点列表 / 空状态 ----------
  for (const [name, count] of Array.from(counts.entries()).sort((a, b) => b[1] - a[1])) {
    const latest = list.find(i => i.name === name);
    box.appendChild(UI.el('div', { class: 'list-item' }, [
      UI.el('div', { class: 'grow' }, [
        UI.el('div', { text: name }),
        UI.el('div', { class: 'sub', text: count + ' 次 · 最近 ' + T.timeAgo(latest.at) })
      ]),
      UI.button('详情', () => ctx.go('station', { name }), 'secondary')
    ]));
  }
  if (!list.length) box.appendChild(T.emptyAction('还没有打卡记录，去站点详情页打卡。', '找站点', () => ctx.go('station')));

  // ---------- 页面装配：概览卡片 + 记录卡片 ----------
  const wrap = UI.el('div');
  wrap.appendChild(UI.card('打卡概览', [
    UI.el('div', { class: 'grid' }, [
      UI.tile('打卡次数', list.length + ' 次'),
      UI.tile('不同站点', counts.size + ' 个')
    ])
  ]));
  wrap.appendChild(UI.card('打卡记录', [
    box,
    UI.el('div', { class: 'btn-row' }, [
      UI.button('清空记录', async () => {
        await ctx.save('checkins', []);
        ctx.render();
      }, 'ghost')
    ])
  ]));
  content.appendChild(wrap);
}

export default { render };
