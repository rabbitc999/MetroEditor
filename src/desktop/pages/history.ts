import type { PageContext } from '../types';
import { UI } from '../ui';
import { PageTools as T } from '../tools';

/**
 * 历史行程页模块：列出最近的查询行程，支持“再查一次”与清空历史。
 *
 * 页面 id：history。
 * 数据：本地存储键 `history`（`{ start, end, minutes, transfers, at }[]`，最多保留 100 条）。
 * 交互：「再查一次」把起终点回填到 ctx.state 后跳 query 页 →「清空历史」清空存储并重渲染。
 */




/**
 * 渲染历史列表；“再查一次”把起终点回填到查询页后跳转。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {Promise<void>}
 */
async function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 读取历史列表 ----------
  const list = (await ctx.load('history', [])) || [];
  const wrap = UI.el('div');
  const box = UI.el('div', { class: 'list' });
  // ---------- 空状态与逐条渲染 ----------
  if (!list.length) {
    box.appendChild(T.emptyAction('还没有历史行程。', '开始查询', () => ctx.go('query')));
  }
  for (const item of list) {
    box.appendChild(UI.el('div', { class: 'list-item' }, [
      UI.el('div', { class: 'grow' }, [
        UI.el('div', { text: item.start + ' → ' + item.end }),
        UI.el('div', { class: 'sub', text: (item.minutes || '—') + ' 分钟 · ' + (item.transfers || 0) + ' 次换乘 · ' + T.timeAgo(item.at) })
      ]),
      UI.button('再查一次', () => {
        // 回填起终点到全局状态，查询页渲染时会读取 state.start / state.end 作为输入框初值。
        ctx.state.start = item.start;
        ctx.state.end = item.end;
        ctx.go('query');
      }, 'secondary')
    ]));
  }
  // ---------- 底部操作区 ----------
  const actions = UI.el('div', { class: 'btn-row' }, [
    UI.button('清空历史', async () => {
      await ctx.save('history', []);
      ctx.toast('历史已清空');
      ctx.render();
    }, 'ghost')
  ]);
  wrap.appendChild(UI.card('历史行程（共 ' + list.length + ' 条）', [box, actions]));
  content.appendChild(wrap);
}

export default { render };
