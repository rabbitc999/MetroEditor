/**
 * Metro View 桌面版入口：侧栏 / 路由 / 页面体系，编辑器作为其中一个功能页。
 *
 * 职责：作为 TypeScript 入口按顺序完成：安装桌面桥（开发模式兜底）→ 向 Electron 主进程
 * 暴露“编辑器是否有未保存修改”的脏标记 → 启动应用（boot）。
 * 导出：无（副作用入口，实际应用逻辑见 app.ts）。
 * 依赖：./styles.css、./bridge、./app。
 * 约定：编辑器以 iframe（#editorFrame）形式内嵌，窗口关闭/退出确认由 Electron 主进程读取
 * window.__metroIsDirty 判断是否需要弹出保存询问；优先读取 iframe 内的标记，
 * 跨域或 iframe 尚未加载时回退为 false。
 */

import './styles.css';
import { installDesktopBridge } from './bridge';
import { boot } from './app';

// 必须在 boot() 之前调用，保证页面渲染时 window.desktop 已可用。
installDesktopBridge();

// ---------- 编辑器脏标记转发 ----------

// Electron 主进程通过 window.__metroIsDirty 判断是否有未保存修改；
// 编辑器内嵌在 iframe 中，这里转发其脏标记。
Object.defineProperty(window, '__metroIsDirty', {
  configurable: true,
  get: () => {
    const frame = document.getElementById('editorFrame') as HTMLIFrameElement | null;
    try {
      return Boolean(frame?.contentWindow && (frame.contentWindow as unknown as { __metroIsDirty?: boolean }).__metroIsDirty);
    } catch {
      return false;
    }
  },
});

// 启动应用：加载设置与地图后首次渲染。
void boot();
