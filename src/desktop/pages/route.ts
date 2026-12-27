import type { PageContext } from '../types';
import { UI } from '../ui';
import { MetroData as D } from '../data';

/**
 * 路线详情页模块：展示行程概览、分段乘坐明细与真实换乘时长，支持收藏/加入历史。
 *
 * 页面 id：route；路由参数 params.index 指定 ctx.state.results 中的第几条路线（缺省 0）。
 * 数据：ctx.state.results（由查询页写入 / 收藏页还原）、ctx.data（换乘明细）；
 *       写入本地存储 `favorites`（收藏，上限 100 条）与 `history`（行程历史，上限 100 条）。
 * 交互：「在地图上查看」跳 map 并带 path 参数 →「收藏路线」按 path 生成 sig 去重后写入 →
 *       「加入历史」把起终点与耗时写入历史。
 */




/**
 * 渲染路线详情：按 params.index 取 state.results 中的路线；无选中路线时提示先查询。
 * 结构依次为「行程概览」卡片（4 项指标 + 操作按钮）与「分段乘坐」卡片；
 * 相邻非虚拟换乘段之间会插入一行换乘说明（站名、线路变化、步行耗时）。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {void}
 */
function render(content: HTMLElement, ctx: PageContext) {
  const result = ctx.state.results && ctx.state.results[ctx.state.params.index || 0];
  if (!result) {
    content.appendChild(UI.empty('没有选中的路线，请先查询'));
    return;
  }
  const wrap = UI.el('div');
  // ---------- 行程概览与操作按钮 ----------
  const head = UI.card('行程概览', [
    UI.el('div', { class: 'grid' }, [
      UI.tile('总耗时', result.minutes + ' 分钟'),
      UI.tile('里程', UI.fmtKm(result.distance)),
      UI.tile('换乘', result.transfers + ' 次'),
      UI.tile('票价', '¥' + result.fare)
    ]),
    UI.el('div', { class: 'btn-row' }, [
      UI.button('在地图上查看', () => ctx.go('map', { path: result.path })),
      // 收藏路线：sig 用整条站点链拼接作为唯一标识，已存在则只提示不重复写入。
      UI.button('收藏路线', async () => {
        const list = await ctx.load('favorites', []);
        const sig = result.path.join('>');
        if (list.some(f => f.sig === sig)) return ctx.toast('已收藏');
        list.unshift({ sig, start: result.path[0], end: result.path[result.path.length - 1],
          minutes: result.minutes, fare: result.fare, path: result.path,
          distance: result.distance, transfers: result.transfers,
          segments: result.segments, at: Date.now() });
        await ctx.save('favorites', list.slice(0, 100));
        ctx.toast('已收藏');
      }),
      // 加入历史：只存起终点、耗时、换乘次数与时间戳，最新的排最前。
      UI.button('加入历史', async () => {
        const list = await ctx.load('history', []);
        list.unshift({ start: result.path[0], end: result.path[result.path.length - 1],
          minutes: result.minutes, transfers: result.transfers, at: Date.now() });
        await ctx.save('history', list.slice(0, 100));
        ctx.toast('已加入历史');
      }, 'secondary')
    ])
  ]);
  wrap.appendChild(head);

  // ---------- 分段乘坐明细 ----------
  const segCard = UI.card('分段乘坐');
  result.segments.forEach((seg, i) => {
    const node = UI.el('div', { class: 'segment' }, [
      UI.el('div', {}, [
        UI.el('span', { class: 'line-dot', style: { background: seg.color, display: 'inline-block', marginRight: '8px' } }),
        UI.el('strong', { text: seg.lineName }),
        UI.el('span', { class: 'muted small', text: '  ' + seg.from + ' → ' + seg.to })
      ]),
      UI.el('div', { class: 'bar', style: { background: seg.color } }),
      UI.el('div', { class: 'small' }, [
        UI.el('span', { text: (seg.isVirtual ? '' : UI.fmtKm(seg.distance) + ' · ') + UI.fmtMinutes(seg.seconds) }),
        UI.el('span', { class: 'muted', text: seg.isVirtual ? ' · 站外换乘' : ' · ' + (seg.stations.length - 1) + ' 站' })
      ]),
      seg.isVirtual
        ? UI.el('div', {
            class: 'small muted', style: { marginTop: '4px' },
            // 与 MetroAndroid 同步：连续计价不切断票价，分段计价按两段独立计费
            text: (seg.mode === 'bus'
              ? '经公交接驳 ' + ((seg.lines || []).join(' / ') || '出站公交')
              : '出站步行换乘') + '（' + (seg.fareMode === 'continuous' ? '连续计费' : '独立计费') + '）' +
              (seg.note ? ' · ' + seg.note : '')
          })
        : UI.el('div', {
            class: 'small muted', style: { marginTop: '4px' },
            text: '发车间隔 ' + UI.fmtMinutes(seg.headwaySeconds || 300) +
              ' · 拥挤 ' + Number(seg.crowdFactor || 1).toFixed(1) + '×'
          }),
      UI.el('div', { class: 'station-chain', text: seg.stations.join(' — ') })
    ]);
    // 相邻两段之间插入换乘说明：站名、线路变化、换乘类型与步行耗时。
    if (i < result.segments.length - 1 && !seg.isVirtual && !result.segments[i + 1].isVirtual) {
      const next = result.segments[i + 1];
      const station = seg.stations[seg.stations.length - 1];
      const detail = D.transferDetail(ctx.data, station, seg.lineId, next.lineId, seg.serviceId, next.serviceId);
      // 同线换交路/支线时标明目的方向（如「14号线（开往 镇龙）」），避免只看到「14号线 → 14号线」。
      const sameLineBranch = seg.lineId === next.lineId && seg.serviceId !== next.serviceId;
      const dir = sameLineBranch && (ctx.data.raw.lines[next.lineId]?.direction || [])
        .find((d: any) => D.dirKey(next.lineId, d) === next.dirKey);
      const toName = next.lineName + (sameLineBranch && dir && dir.end ? '（开往 ' + dir.end + '）' : '');
      const walkText = detail.outStation ? '出站换乘' : '站内步行';
      node.appendChild(UI.el('div', {
        class: 'small', style: { color: '#C96A1E', marginTop: '8px' },
        text: '在 ' + station + ' 换乘，从 ' + seg.lineName + ' 至 ' + toName +
          '（' + (detail.name || detail.type) + ' · ' + walkText + '约 ' +
          Math.round(detail.seconds / 60) + ' 分钟）'
      }));
    }
    segCard.appendChild(node);
  });
  wrap.appendChild(segCard);
  content.appendChild(wrap);
}

export default { render };
