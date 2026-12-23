import type { PageContext } from '../types';
import { UI } from '../ui';

/**
 * 线路地图页模块：在 iframe 中复用 web 地图渲染器，通过 postMessage 消息桥注入数据。
 * 这是渲染进程与 iframe 地图脚本之间的通信层。
 *
 * 页面 id：map；路由参数（均可选）：
 *   - params.path：站点链，叠加高亮一条路径（metro:path）
 *   - params.lineIds：线路 ID 数组，高亮指定线路（metro:lines）
 *   - params.station：站名，定位并缩放（metro:stationZoom）
 * 宿主 → iframe（postMessage，目标 '*'）：metro:load（raw + mode）、metro:path、
 *   metro:lines、metro:stationZoom、metro:reset（复位视图）。
 * iframe → 宿主：metro:ready（地图脚本就绪；宿主据此补发数据）。
 * 数据：ctx.state.raw / future / mapName / params；不使用 ctx.load / ctx.save。
 */



/**
 * 渲染地图页：建立 iframe、地图选择框、消息桥与站点信息卡，并注册消息监听。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 */
function render(content: HTMLElement, ctx: PageContext) {
  // ---------- 创建 iframe 与地图选择框 ----------
  const page = UI.el('div', { class: 'map-page' });
  const frame = UI.el('iframe', {
    id: 'mapFrame',
    src: 'map.html',
    title: '线路地图',
    allowtransparency: 'true'
  });

  // 地图下拉：列出本机内置/导入地图，当前地图标记（导入）后缀；切换后加载并重渲染本页。
  const mapSelect = UI.el('select');
  window.desktop.listMaps().then(maps => {
    for (const m of maps) {
      mapSelect.appendChild(UI.el('option', {
        value: m.name,
        text: m.name.replace(/\.json$/i, '') + (m.origin === 'user' ? '（导入）' : ''),
        selected: m.name === ctx.state.mapName ? true : null
      }));
    }
  }).catch(() => {});
  mapSelect.addEventListener('change', async () => {
    await ctx.loadData(mapSelect.value);
    ctx.go('map');
  });

  // ---------- 悬浮工具栏与复位按钮 ----------
  const toolbar = UI.el('div', { class: 'map-toolbar' }, [
    UI.el('span', { class: 'small muted', text: '地图' }),
    mapSelect,
    UI.el('span', { class: 'map-tip small', text: '滚轮缩放 · 拖动平移' })
  ]);
  const resetBtn = UI.button('复位视图', () => post({ type: 'metro:reset' }), 'ghost map-reset-btn');
  page.appendChild(frame);
  page.appendChild(toolbar);
  page.appendChild(resetBtn);
  content.appendChild(page);

  // ---------- 消息桥：宿主 → iframe 的数据注入 ----------
  // lastPost 记录最后一条指令（备用）；sentData 防止数据重复注入。
  let lastPost = null;
  let sentData = false;
  /**
   * 向 iframe 地图脚本发送一条消息（跨源故目标设为 '*'）。
   * @param {object} message 消息体，带 type 字段
   */
  function post(message) {
    lastPost = message;
    // iframe 尚未挂载完成时 contentWindow 为空，静默跳过，待 load/ready 后再发。
    if (frame.contentWindow) frame.contentWindow.postMessage(message, '*');
  }
  /**
   * 首次注入地图数据，并按路由参数叠加路径/线路高亮/站点定位指令。
   */
  function sendData() {
    sentData = true;
    post({
      type: 'metro:load',
      raw: ctx.state.raw,
      mode: ctx.state.future ? 'future' : 'now'
    });
    const params = ctx.state.params || {};
    if (params.path && params.path.length > 1) {
      post({ type: 'metro:path', stations: params.path });
    } else if (params.lineIds && params.lineIds.length) {
      post({ type: 'metro:lines', ids: params.lineIds });
    } else if (params.station) {
      post({ type: 'metro:stationZoom', name: params.station });
    }
  }
  frame.addEventListener('load', sendData);
  // iframe 可能在监听器绑定前就完成加载；补发一次，map.html 会缓存指令直到地图就绪。
  setTimeout(() => { if (!sentData) sendData(); }, 120);

  // ---------- 监听 iframe 就绪消息并兜底补发 ----------
  // 先移除旧监听：页面可能反复渲染，避免多个 handler 并存导致重复响应。
  if (window.__mapMessageHandler) {
    window.removeEventListener('message', window.__mapMessageHandler);
  }
  /**
   * 接收 iframe 地图脚本发来的消息：地图就绪时补发数据（不弹站点卡片）。
   * @param {MessageEvent} event 消息事件，data 为消息体
   */
  const onMessage = (event) => {
    const msg = event.data || {};
    // 地图脚本就绪后兜底补发一次，避免 iframe 加载事件早于监听器绑定的情况。
    if (msg.type === 'metro:ready' && !sentData) sendData();
  };
  window.__mapMessageHandler = onMessage;
  window.addEventListener('message', onMessage);
}

export default { render };
