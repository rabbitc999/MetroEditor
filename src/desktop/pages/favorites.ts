import type { PageContext } from '../types';
import { UI } from '../ui';
import { PageTools as T } from '../tools';

/**
 * 收藏路线页模块：列出已收藏路线，支持查看（还原到路线详情）与删除。
 *
 * 页面 id：favorites。
 * 数据：本地存储键 `favorites`（路线摘要数组，由路线详情页「收藏路线」写入，含 sig/start/end/path/…）。
 * 交互：「查看」把摘要还原为 result 结构写入 ctx.state.results 后跳 route 页 →
 *       「删除」按 sig 过滤后写回本地存储并重渲染。
 */




/**
 * 渲染收藏列表：从本地读取收藏项；“查看”时把收藏的路线还原进 state.results 再跳转。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {Promise<void>}
 */
async function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 读取收藏列表 ----------
  const list = (await ctx.load('favorites', [])) || [];
  const wrap = UI.el('div');
  const box = UI.el('div', { class: 'list' });
  // ---------- 空状态与逐条渲染 ----------
  if (!list.length) {
    box.appendChild(T.emptyAction('还没有收藏路线，先在路线详情里收藏一条。', '去查询', () => ctx.go('query')));
  }
  for (const item of list) {
    box.appendChild(UI.el('div', { class: 'list-item' }, [
      UI.el('div', { class: 'grow' }, [
        UI.el('div', { text: item.start + ' → ' + item.end }),
        UI.el('div', { class: 'sub', text: (item.minutes || '—') + ' 分钟 · ¥' + (item.fare || '—') + ' · ' + T.timeAgo(item.at) })
      ]),
      // 收藏只存路线摘要，查看时重建为路线详情所需的 result 结构。
      UI.button('查看', () => {
        ctx.state.results = [{
          path: item.path || [item.start, item.end],
          segments: item.segments || [],
          minutes: item.minutes, distance: item.distance || 0,
          transfers: item.transfers || 0, fare: item.fare
        }];
        ctx.go('route', { index: 0 });
      }, 'secondary'),
      UI.button('删除', async () => {
        // 按 sig（路线签名）精确移除该条收藏，写回本地存储后整页重渲染。
        const rest = list.filter(f => f.sig !== item.sig);
        await ctx.save('favorites', rest);
        ctx.render();
      }, 'ghost')
    ]));
  }
  wrap.appendChild(UI.card('收藏路线（共 ' + list.length + ' 条）', [box]));
  content.appendChild(wrap);
}

export default { render };
