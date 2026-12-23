import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroPlanner } from '../planner';

/**
 * 通勤估算页模块：保存常用住处/单位，快速估算单程与每月通勤成本。
 *
 * 页面 id：commute。
 * 数据：本地存储键 `commute`（`{ home, work }`，即上次保存的住址/单位站名）；
 *       规划结果来自 MetroPlanner.plan(ctx.data, ...)，不读写 ctx.state.params。
 * 交互：输入住处/单位 →「估算通勤」展示单程 4 项指标及按 44 趟/月 的月度估算 →
 *       「保存地址」写入本地存储并 toast 提示。
 */



/**
 * 渲染通勤页：从本地读取地址，绑定估算与保存按钮。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {Promise<void>}
 */
async function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 读取已保存的常用地址 ----------
  const saved = (await ctx.load<Record<string, any>>('commute', {})) || {};
  const home = UI.el('input', { type: 'text', value: saved.home || '', placeholder: '例如：天通苑北' });
  const work = UI.el('input', { type: 'text', value: saved.work || '', placeholder: '例如：国贸' });
  const result = UI.el('div');
  const wrap = UI.el('div');

  /**
   * 估算通勤：校验两站在当前线网后取最快路线，展示单程指标与月度估算。
   * 月度按每月 22 天、每天往返 2 次（共 44 趟）计算。
   * @return {Promise<void>}
   */
  async function calculate() {
    const a = home.value.trim(), b = work.value.trim();
    if (!ctx.data.stationByName.has(a) || !ctx.data.stationByName.has(b)) {
      return ctx.toast('请输入当前地图中的有效站点');
    }
    const r = MetroPlanner.plan(ctx.data, a, b, { weight: 'fast' })[0];
    // 清空上次结果，无可行路线时改为空状态提示。
    UI.clear(result);
    if (!r) {
      result.appendChild(UI.empty('未找到可行路线'));
      return;
    }
    result.appendChild(UI.el('div', { class: 'grid' }, [
      UI.tile('单程时间', r.minutes + ' 分钟'),
      UI.tile('单程距离', UI.fmtKm(r.distance)),
      UI.tile('换乘', r.transfers + ' 次'),
      UI.tile('单程票价', '¥' + r.fare)
    ]));
    // 44 = 22 天 × 每天往返 2 趟，即每月单程总次数。
    result.appendChild(UI.el('div', { class: 'small muted', style: { marginTop: '10px' },
      text: '按每月 22 天、每天往返 2 次估算：约 ' + UI.fmtKm(r.distance * 44) + ' / 月，¥' + (r.fare * 44).toFixed(1) + ' / 月' }));
  }

  // ---------- 页面装配：地址表单 + 结果区 ----------
  wrap.appendChild(UI.card('常用地址', [
    UI.el('div', { class: 'form-row' }, [
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '住处' }), home]),
      UI.el('div', { class: 'field' }, [UI.el('label', { text: '单位' }), work])
    ]),
    UI.el('div', { class: 'btn-row' }, [
      UI.button('估算通勤', calculate),
      // 保存地址：仅持久化两个站名（去除首尾空白），估算本身按需手动触发。
      UI.button('保存地址', async () => {
        await ctx.save('commute', { home: home.value.trim(), work: work.value.trim() });
        ctx.toast('已保存常用地址');
      }, 'secondary')
    ])
  ]));
  wrap.appendChild(UI.card('通勤估算', [result]));
  content.appendChild(wrap);
}

export default { render };
