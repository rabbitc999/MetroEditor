import type { PageContext } from '../types';
import { UI } from '../ui';

/**
 * 地图库页模块：列出内置/导入地图，支持导入 JSON、切换使用、删除用户地图。
 *
 * 页面 id：maps。
 * 数据：window.desktop.listMaps() 返回的 MapMeta[]（name / origin / size）；
 *       当前使用地图记录在 ctx.state.mapName，不使用 ctx.state.params。
 * 交互：「导入 JSON」调桌面桥选择文件 →「使用」加载该地图并跳查询页 →
 *       用户地图可「删除」（删的是当前地图时会回退加载默认地图）。
 */



/**
 * 渲染地图库：先放操作按钮，再异步拉取地图清单逐条渲染。
 * 异步返回时若页面已被替换（box 脱离 DOM）则放弃写入，防止旧结果污染新页面。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {Promise<void>}
 */
async function render(content: HTMLElement, ctx: PageContext) {
  const wrap = UI.el('div');
  // ---------- 操作区与说明卡片（先于异步列表挂载） ----------
  const box = UI.el('div', { class: 'list' });
  wrap.appendChild(UI.card('地图文件', [
    UI.el('div', { class: 'btn-row' }, [
      UI.button('导入 JSON', async () => {
        const name = await window.desktop.importMap();
        if (!name) return;
        ctx.toast('已导入：' + name);
        ctx.render();
      }),
      UI.button('刷新列表', () => ctx.render(), 'secondary')
    ]),
    box
  ]));
  wrap.appendChild(UI.card('说明', [
    UI.el('div', { class: 'small muted', text: '内置地图随应用提供，不可在应用内删除；导入的地图保存在本机用户目录，可随时删除。' })
  ]));
  content.appendChild(wrap);

  // ---------- 异步加载地图清单 ----------
  const maps = await window.desktop.listMaps();
  // 异步竞态保护：渲染期间用户可能已离开本页。
  if (!document.body.contains(box)) return;
  // ---------- 逐条渲染地图（内置仅可切换，用户导入可删除） ----------
  for (const m of maps) {
    const row = UI.el('div', { class: 'list-item' }, [
      UI.el('div', { class: 'grow' }, [
        UI.el('div', { text: m.name }),
        UI.el('div', { class: 'sub', text: (m.origin === 'builtin' ? '内置' : '用户导入') + ' · ' + Math.round(m.size / 1024) + ' KB' })
      ]),
      UI.button('使用', async () => {
        await ctx.loadData(m.name);
        ctx.go('query');
      }, 'secondary'),
      m.origin === 'user'
        ? UI.button('删除', async () => {
          const ok = await window.desktop.deleteMap(m.name);
          ctx.toast(ok ? '已删除：' + m.name : '删除失败');
          if (ctx.state.mapName === m.name) {
            await ctx.loadData();
          }
          ctx.render();
        }, 'ghost')
        : null
    ]);
    // 当前正在使用的地图高亮显示。
    if (m.name === ctx.state.mapName) row.classList.add('active');
    box.appendChild(row);
  }
}

export default { render };
