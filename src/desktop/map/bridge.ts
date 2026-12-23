/**
 * 桌面版地图消息桥：父页面通过 postMessage 下发数据与视图指令。
 *
 * 职责：在地图 iframe（D3 渲染器）与宿主页面之间做指令转发：监听 `metro:*` 消息，
 * 调用渲染器挂在 window 上的 `*FromAndroid` 回调（loadDataFromAndroid / drawPathFromAndroid 等），
 * 并把站点点击等事件通过 postMessage 回传父页面。
 * 导出：installMapBridge() —— 注册 message 事件监听并接管分发。
 * 依赖：window 上的地图渲染器回调（map/main.ts 先引入 renderer 再调用本模块）。
 * 约定：
 * - 地图数据（metro:load）到达前，路径/高亮/缩放等指令先进入 queued 队列，
 *   load 成功后再按序重放，避免指令丢失；
 * - 处理异常时向父页面回传 `metro:error` 消息。
 */

/** 地图渲染器在 window 上暴露的回调集合（沿用 Android 桥命名）。 */
interface AndroidBridge {
  /** 加载地图原始数据；mode 为时间轴模式（now/future），suffix 为文件名后缀 */
  loadDataFromAndroid: (raw: unknown, mode: string, suffix: string) => void;
  /** 按站名序列绘制路线 */
  drawPathFromAndroid: (stations: string[]) => void;
  /** 缩放到指定站点 */
  zoomToStationsFromAndroid: (names: string[]) => void;
  /** 高亮指定线路 */
  highlightLinesFromAndroid: (ids: string[]) => void;
  /** 缩放到指定线路 */
  zoomToLinesFromAndroid: (ids: string[]) => void;
  /** 清除当前绘制路线 */
  clearRouteFromAndroid: () => void;
}

/** 父页面下发的消息结构，type 以 `metro:` 开头，其余字段按消息类型选用。 */
interface MapMessage {
  /** 消息类型：metro:load / path / lines / stationZoom / clear / reset 等 */
  type?: string;
  /** 地图原始数据（metro:load） */
  raw?: unknown;
  /** 时间轴模式（metro:load），默认 'now' */
  mode?: string;
  /** 路线站点序列（metro:path） */
  stations?: string[];
  /** 线路 ID 列表（metro:lines） */
  ids?: string[];
  /** 站点名（metro:stationZoom） */
  name?: string;
}

// 消息桥内部状态：ready 表示是否已收到 metro:load；lastLoad 用于 metro:reset 重载；
// queued 暂存加载完成前到达的视图指令。
const android = window as unknown as AndroidBridge & { Android?: unknown };
let ready = false;
let lastLoad: { raw: unknown; mode: string } | null = null;
const queued: MapMessage[] = [];

// ---------- 向父页面发送消息 ----------

/**
 * 向父窗口发送消息；当前页面非 iframe（没有父窗口）时不发送。
 * @param message 消息对象
 */
function post(message: Record<string, unknown>): void {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, '*');
  }
}

// ---------- 对宿主暴露的回调 ----------

// 地图页点击站点时上报给父页面。
(window as unknown as Record<string, unknown>).__desktopPostStation = (name: string) => {
  post({ type: 'metro:station', name });
};

// 模拟 Android 原生桥，供渲染器在就绪/长按站点时回调。
android.Android = {
  onMapReady: () => post({ type: 'metro:ready' }),
  onStationLongClick: (name: string) => post({ type: 'metro:station', name }),
};

// ---------- 消息分发 ----------

/**
 * 按消息类型调用渲染器回调；未就绪时的视图指令进入队列等待重放。
 * @param msg 父页面下发的消息
 */
function dispatch(msg: MapMessage): void {
  switch (msg.type) {
    // 加载地图：首次加载成功后重放队列中积压的指令。
    case 'metro:load':
      lastLoad = { raw: msg.raw, mode: msg.mode || 'now' };
      ready = true;
      android.loadDataFromAndroid(msg.raw, msg.mode || 'now', '');
      while (queued.length) dispatch(queued.shift()!);
      break;
    // 绘制规划路线，站数大于 1 时顺带缩放到路线范围。
    case 'metro:path':
      if (!ready) { queued.push(msg); break; }
      android.drawPathFromAndroid(msg.stations || []);
      if ((msg.stations || []).length > 1) android.zoomToStationsFromAndroid(msg.stations!);
      break;
    // 高亮指定线路并缩放到线路范围。
    case 'metro:lines':
      if (!ready) { queued.push(msg); break; }
      android.highlightLinesFromAndroid(msg.ids || []);
      if ((msg.ids || []).length) android.zoomToLinesFromAndroid(msg.ids!);
      break;
    // 缩放到单个站点。
    case 'metro:stationZoom':
      if (!ready) { queued.push(msg); break; }
      android.zoomToStationsFromAndroid([msg.name].filter(Boolean) as string[]);
      break;
    // 清除路线绘制。
    case 'metro:clear':
      if (ready) android.clearRouteFromAndroid();
      break;
    // 重置视图：清除路线并用上次数据重新加载（保持时间轴模式不变）。
    case 'metro:reset':
      if (ready && lastLoad) {
        android.clearRouteFromAndroid();
        android.loadDataFromAndroid(lastLoad.raw, lastLoad.mode, '');
      }
      break;
    default:
      break;
  }
}

// ---------- 消息监听安装 ----------

/**
 * 安装地图消息桥：监听 window 的 message 事件，仅处理 `metro:` 前缀的消息。
 * 分发过程中抛出的异常会转换为 `metro:error` 消息回传父页面。
 */
export function installMapBridge(): void {
  window.addEventListener('message', (event: MessageEvent) => {
    const msg = (event.data || {}) as MapMessage;
    if (!String(msg.type || '').startsWith('metro:')) return;
    try {
      dispatch(msg);
    } catch (e) {
      console.error('桌面地图消息处理失败', e);
      post({ type: 'metro:error', message: e instanceof Error ? e.message : String(e) });
    }
  });
}
