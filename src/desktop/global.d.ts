/**
 * 桌面渲染进程全局类型声明。
 *
 * 职责：为 src/desktop 下的页面与工具代码声明 window / document 上的扩展成员：
 * - window.desktop：桌面桥（Electron preload 提供 IPC 实现，浏览器开发模式由 bridge.ts 兜底）；
 * - 地图/编辑器 iframe 与宿主之间的回调（__mapMessageHandler、loadDataFromAndroid 等）；
 * - 地图页入口向父页面暴露的 __desktopPostStation 与 Android 消息总线模拟对象。
 *
 * 约定：这些成员仅在运行时按需挂载，故全部声明为可选；引入本文件即可获得类型提示。
 */
import type { DesktopBridge } from './types';

declare global {
  interface Window {
    /** 桌面桥：地图存储、键值存储、确认弹框等（Electron 由 preload 注入） */
    desktop: DesktopBridge;
    /** 地图 iframe 消息处理器（由父页面挂载） */
    __mapMessageHandler?: (event: MessageEvent) => void;
    /** 地图页上报点击站点给父页面 */
    __desktopPostStation?: (name: string) => void;
    /** 地图页接收：加载地图原始数据（raw/mode/suffix） */
    loadDataFromAndroid?: (raw: unknown, mode: string, suffix: string) => void;
    /** 地图页接收：按站名序列绘制规划路线 */
    drawPathFromAndroid?: (stations: string[]) => void;
    /** 地图页接收：高亮指定线路 ID */
    highlightLinesFromAndroid?: (ids: string[]) => void;
    /** 地图页接收：清除当前路线 */
    clearRouteFromAndroid?: () => void;
    /** 地图页接收：缩放到指定站点 */
    zoomToStationsFromAndroid?: (names: string[]) => void;
    /** 地图页接收：缩放到指定线路 */
    zoomToLinesFromAndroid?: (ids: string[]) => void;
    /** 地图页接收：显示错误提示 */
    showErrorFromAndroid?: (msg: string) => void;
    /** 模拟 Android 原生桥对象（地图页内部使用） */
    Android?: Record<string, unknown>;
  }

  // MetroDesktop 原 JS 把 DOM 查询当作动态节点使用（.value / .checked 等），
  // 迁移期保持同样的动态访问语义，避免全量改写 17 个页面。
  interface Document {
    getElementById(elementId: string): any;
  }
}

export {};
