import type { PageContext } from '../types';
import { UI } from '../ui';

/**
 * 设置页模块：昵称、默认查询策略、默认时间轴，以及本地数据清理。
 *
 * 页面 id：settings。
 * 数据：本地存储键 `settings`（profileName / weight / futureMode 等，旅行查询页还会追加
 *       departTime / virtualMode / weights / useCustomWeights）；不使用 ctx.state.params。
 * 交互：「保存设置」同步 ctx.state 与顶栏控件（#futureToggle / #profileName）→ 写本地存储 →
 *       重载地图数据 → 重渲染；「本地数据」区可一键清空历史/收藏/打卡。
 */



/**
 * 渲染设置页：保存设置时同步更新全局状态与顶栏显示，并重载地图数据。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {Promise<void>}
 */
async function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 表单控件初始化（值来自本地设置与当前状态） ----------
  const s = (await ctx.load<Record<string, any>>('settings', {})) || {};
  const name = UI.el('input', { type: 'text', value: s.profileName || '地铁乘客' });
  const weight = UI.el('select');
  for (const [id, label] of [['fast', '最短时间'], ['few', '最少换乘'], ['short', '最短距离'], ['cheap', '最低票价']]) {
    weight.appendChild(UI.el('option', { value: id, text: label, selected: (ctx.state.weight || s.weight || 'fast') === id ? true : null }));
  }
  const future = UI.el('input', { type: 'checkbox' });
  future.checked = !!ctx.state.future;
  future.style.accentColor = '#12B7F5';

  const wrap = UI.el('div');
  // ---------- 个人设置卡片 ----------
  wrap.appendChild(UI.card('个人设置', [
    UI.el('div', { class: 'form-row' }, [
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '昵称' }), name]),
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '默认查询策略' }), weight])
    ]),
    UI.el('label', { class: 'mode-switch', style: { marginTop: '14px' } }, [
      future, UI.el('span', { text: '默认显示未来线路' })
    ]),
    UI.el('div', { class: 'btn-row' }, [
      UI.button('保存设置', async () => {
        // 先更新内存状态并回写顶栏（未来模式开关、昵称），再持久化并重载数据。
        ctx.state.settings.profileName = name.value.trim() || '地铁乘客';
        ctx.state.settings.weight = weight.value;
        ctx.state.settings.futureMode = future.checked;
        ctx.state.weight = weight.value;
        ctx.state.future = future.checked;
        document.getElementById('futureToggle').checked = future.checked;
        document.getElementById('profileName').textContent = ctx.state.settings.profileName;
        await ctx.save('settings', ctx.state.settings);
        await ctx.loadData(ctx.state.mapName);
        ctx.toast('设置已保存');
        ctx.render();
      })
    ])
  ]));

  // ---------- 本地数据清理区 ----------
  // 各按钮仅覆盖对应存储键为空数组，不改动当前页面状态，也不影响已加载的地图数据。
  wrap.appendChild(UI.card('本地数据', [
    UI.el('div', { class: 'small muted', text: '收藏、历史、打卡、通勤地址都保存在本机，不会上传。' }),
    UI.el('div', { class: 'btn-row' }, [
      UI.button('清空历史', async () => { await ctx.save('history', []); ctx.toast('已清空历史'); }, 'ghost'),
      UI.button('清空收藏', async () => { await ctx.save('favorites', []); ctx.toast('已清空收藏'); }, 'ghost'),
      UI.button('清空打卡', async () => { await ctx.save('checkins', []); ctx.toast('已清空打卡'); }, 'ghost')
    ])
  ]));
  content.appendChild(wrap);
}

export default { render };
