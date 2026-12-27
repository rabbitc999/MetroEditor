/**
 * 嵌入 Metro View 桌面版时的消息桥：由父窗口顶栏驱动编辑器，并回传最新 JSON。
 *
 * 使用场景：编辑器页面被宿主（Electron 主窗口的 iframe，URL 带 `?embed`）加载时启用；
 * 独立在浏览器打开时 `window.parent === window`，`initEmbedBridge` 直接返回，不做任何事。
 *
 * 消息桥协议（均为 `window.postMessage`，type 前缀 `metro-editor:`）：
 *   宿主 → 编辑器（本文件处理）
 *     · { type:'metro-editor:load', raw }                 载入一份 MetroAndroid/编辑器 JSON（导入 → 写入 store → 适配视野）
 *     · { type:'metro-editor:markSaved' }                 宿主已把内容写入地图库，清除编辑器脏标记
 *     · { type:'metro-editor:confirmResult', id, ok }      回传原生确认框结果（转交 dialogs.resolveNativeConfirm）
 *     · { type:'metro-editor:cmd', cmd }                   命令：undo / redo / requestRaw / markSaved，
 *                                                          其余值按 `#btn-<cmd>` 查找工具栏按钮并触发点击（转发给 UI）
 *   编辑器 → 宿主（本文件发出）
 *     · { type:'metro-editor:ready' }                      桥接就绪
 *     · { type:'metro-editor:loaded', name }               载入完成，附带城市名
 *     · { type:'metro-editor:error', message }             载入失败原因
 *     · { type:'metro-editor:dirty', dirty }               未保存标记（宿主在切页/退出时据此弹保存确认）
 *     · { type:'metro-editor:raw', raw, name }             当前项目导出后的完整 JSON（防抖 200ms 回传）
 *     · { type:'metro-editor:save', raw, name }            编辑器内点击「保存」，请求宿主写入其地图库
 *
 * 约定：所有 postMessage 都发往 `'*'`（本地 iframe，无需校验源）；导出失败只打日志，不打断编辑。
 */

import { exportMetro, importMetro } from '../shared/metro';
import { resolveNativeConfirm } from './dialogs';
import { fitProject } from './map';
import { getState, markSaved, redo, refreshLineGeometries, setProject, subscribe, undo } from './store';

/** 宿主/自身消息的宽松结构：按 type、cmd 分派，其余字段随消息类型而定。 */
type EmbedMessage = { type?: string; cmd?: string; raw?: any; name?: string; id?: number; ok?: boolean };

/** 向父窗口发送消息；非嵌入场景静默忽略。 */
function post(msg: Record<string, unknown>): void {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(msg, '*');
  }
}

/**
 * 嵌入模式下点击「保存」：按最新插值曲线刷新轨道 polyline，导出完整 JSON 并请求宿主写入地图库。
 * 编辑器自身不落盘到独立的 projects 目录，由宿主按 `<城市>_编辑.json` 保存并回传 markSaved 清脏。
 */
export function saveToHost(): void {
  const p = getState().project;
  refreshLineGeometries(p);
  post({ type: 'metro-editor:save', raw: exportMetro(p), name: p.key_city || '' });
}

/**
 * 初始化嵌入桥（仅在 iframe 内生效）。
 * 流程：切换嵌入样式 → 订阅 store 做脏标记/数据回传 → 监听宿主消息 → 宣告 ready 并推送初始状态。
 */
export function initEmbedBridge(): void {
  // 独立打开（非 iframe）时不启用消息桥
  if (window.parent === window) return;
  const embed = new URLSearchParams(location.search).has('embed');
  document.getElementById('hudTop')?.classList.toggle('embedded', embed);

  // ---------- 状态回传：脏标记即时发，数据防抖 200ms 发 ----------
  let timer: number | undefined;
  const sendRaw = () => {
    try {
      const p = getState().project;
      // 回传给宿主的 JSON 也按最新插值曲线更新轨道 polyline，保证宿主保存的 tracks.path 与曲线一致
      refreshLineGeometries(p);
      post({ type: 'metro-editor:raw', raw: exportMetro(p), name: p.key_city || '' });
    } catch (e) {
      console.error('回传编辑器数据失败', e);
    }
  };

  // 脏标记实时同步给宿主：切换页面 / 退出程序时据此弹保存确认
  const sendDirty = () => post({ type: 'metro-editor:dirty', dirty: getState().dirty });
  subscribe(() => {
    sendDirty();
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(sendRaw, 200);
  });

  // ---------- 宿主 → 编辑器 消息分派 ----------
  window.addEventListener('message', (event: MessageEvent) => {
    const msg = (event.data || {}) as EmbedMessage;
    // 1) 载入项目：解析失败要回报错误，成功后适配视野并立即回传规范化结果
    if (msg.type === 'metro-editor:load' && msg.raw) {
      try {
        const p = importMetro(msg.raw);
        setProject(p);
        fitProject();
        post({ type: 'metro-editor:loaded', name: p.key_city });
        sendRaw();
      } catch (e) {
        post({ type: 'metro-editor:error', message: (e as Error).message });
      }
      return;
    }
    // 2) 宿主已落盘：清除编辑器脏标记并同步给宿主
    if (msg.type === 'metro-editor:markSaved') {
      markSaved();
      sendDirty();
      return;
    }
    // 3) 原生确认框结果：解除 dialogs 中挂起的 confirmNative Promise
    if (msg.type === 'metro-editor:confirmResult' && typeof msg.id === 'number') {
      resolveNativeConfirm(msg.id, !!msg.ok);
      return;
    }
    // 4) 顶栏命令：撤销/重做/取数据/清除脏标记由本模块直接处理；
    //    其余命令（新建、打开、保存、导出、票价、导航、简图、未来模式等）转发为工具栏按钮点击，
    //    复用 ui.ts 已绑定的行为，避免两处各维护一套逻辑。
    if (msg.type === 'metro-editor:cmd') {
      switch (msg.cmd) {
        case 'undo': undo(); break;
        case 'redo': redo(); break;
        case 'requestRaw': sendRaw(); break;
        case 'markSaved': markSaved(); sendDirty(); break;
        default: {
          const btn = document.getElementById('btn-' + msg.cmd);
          if (btn) btn.click();
          break;
        }
      }
    }
  });

  // ---------- 就绪握手：通知宿主后可接收命令，并推送初始脏标记与数据 ----------
  post({ type: 'metro-editor:ready' });
  sendDirty();
  sendRaw();
}
