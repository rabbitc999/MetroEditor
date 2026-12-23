import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData as D } from '../data';
import { PageTools as T } from '../tools';

/**
 * 覆盖预览页模块：对比现在与未来两个时间轴的线路条数与里程，并列出新增线路。
 *
 * 页面 id：coverage。
 * 数据：ctx.data（经 PageTools.viewFor 构造 future=false/true 两个视图）+ ctx.state.params 未使用。
 * 交互：纯展示，无表单与状态修改；里程差与新增线路由当前数据实时计算。
 */





/**
 * 渲染覆盖预览：构造 now/future 两个数据视图，找出未来新增线路。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 构造现在/未来两个数据视图 ----------
  const data = ctx.data;
  const nowView = T.viewFor(data, false);
  const futureView = T.viewFor(data, true);
  // ---------- 统计线路条数、新增线路与总里程 ----------
  const nowLines = D.visibleLineIds(nowView, false);
  const futureLines = D.visibleLineIds(futureView, true);
  // 新增线路 = 未来可见但当前不可见的线路。
  const added = futureLines.filter(id => nowLines.indexOf(id) < 0);
  const nowKm = D.networkLength(nowView);
  const futureKm = D.networkLength(futureView);

  const wrap = UI.el('div');
  // ---------- 线网规模卡片（现在 vs 未来） ----------
  wrap.appendChild(UI.card('线网规模', [
    UI.el('div', { class: 'grid' }, [
      UI.tile('现有线路', nowLines.length + ' 条'),
      UI.tile('未来线路', futureLines.length + ' 条'),
      UI.tile('现在里程', UI.fmtKm(nowKm)),
      UI.tile('未来里程', UI.fmtKm(futureKm))
    ]),
    UI.el('div', { class: 'small muted', style: { marginTop: '10px' },
      text: '未来较现在增加 ' + (futureKm - nowKm).toFixed(1) + ' km，' + added.length + ' 条新线路。' })
  ]));
  // ---------- 未来新增线路列表 ----------
  wrap.appendChild(UI.card('新增线路', [
    T.lineList(ctx, added, { future: true, showStatus: false })
  ]));
  content.appendChild(wrap);
}

export default { render };
