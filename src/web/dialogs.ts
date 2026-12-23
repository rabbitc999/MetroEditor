/**
 * 提示与确认服务（全站统一的用户反馈出口）。
 *
 * 约定（近期改造后）：
 *   - 非编辑类提示（成功 / 失败 / 操作引导）一律用轻量 Toast：`showToast`，不打断操作；
 *   - 需要用户确认的破坏性操作（删除站点 / 线路 / 项目）一律用 `confirmNative`，
 *     桌面壳下是 Windows 原生对话框，而不是 `window.confirm`；
 *   - 编辑类输入不再弹框，改为面板内联表单并自动同步（见 ui.ts 的 inline-*-editor）。
 *
 * 依赖关系：embedBridge.ts 收到宿主回传的 `metro-editor:confirmResult` 后调用 `resolveNativeConfirm`。
 */

// ---------- Toast 轻量提示 ----------

let toastTimer: number | undefined;

/** 轻量提示条（复用编辑器骨架中的 #toast）。重复调用会重置 2.4s 自动隐藏计时。 */
export function showToast(msg: string): void {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), 2400);
}

// ---------- 原生确认（Promise 化） ----------

/**
 * 宿主（Electron preload 暴露的 `window.desktop`）可能提供的原生确认能力；
 * 直接调用时无需消息桥，返回布尔结果。
 */
type NativeConfirmBridge = { confirm?: (message: string, title?: string) => Promise<boolean> };

let confirmSeq = 0;
/** 等待宿主回传结果的请求：key = 自增请求 id，value = 完成回调（解除 Promise 挂起）。 */
const confirmWaiters = new Map<number, (ok: boolean) => void>();

/** 接收宿主返回的原生确认结果（由 embedBridge 在收到 `metro-editor:confirmResult` 时调用）。 */
export function resolveNativeConfirm(id: number, ok: boolean): void {
  const fn = confirmWaiters.get(id);
  if (!fn) return;
  confirmWaiters.delete(id);
  fn(ok);
}

/**
 * Windows 原生确认弹框；嵌入模式下经消息桥由宿主调用 Electron dialog.showMessageBoxSync。
 *
 * 三级降级策略：
 *   1. `window.desktop.confirm` 存在 → 直接调用（Electron 直接注入）；
 *   2. 处于 iframe 内 → 向父窗口 postMessage `metro-editor:confirm`，挂起 Promise 等 `resolveNativeConfirm`；
 *      60 秒无响应按「取消」处理并清理 waiter，避免永久挂起；
 *   3. 纯浏览器打开 → 回退到 `window.confirm`。
 *
 * 注意：调用方必须以 `await` 获取结果后再执行删除等不可逆操作。
 */
export function confirmNative(message: string, title = '请确认'): Promise<boolean> {
  const desktop = (window as unknown as { desktop?: NativeConfirmBridge }).desktop;
  if (desktop?.confirm) return desktop.confirm(message, title);

  if (window.parent && window.parent !== window) {
    const id = ++confirmSeq;
    return new Promise((resolve) => {
      // 超时兜底：按取消处理，防止宿主未回传导致 Promise 永不结束
      const timer = window.setTimeout(() => {
        confirmWaiters.delete(id);
        resolve(false);
      }, 60000);
      confirmWaiters.set(id, (ok) => {
        window.clearTimeout(timer);
        resolve(ok);
      });
      window.parent.postMessage({ type: 'metro-editor:confirm', id, message, title }, '*');
    });
  }

  return Promise.resolve(window.confirm(message));
}
