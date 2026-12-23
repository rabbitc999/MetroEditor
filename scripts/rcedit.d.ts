// rcedit 5.x 的 package.json exports 未声明 types，这里补充最小类型声明
// 作用域：仅编译期类型；运行期由 node_modules/rcedit 提供实现，被 scripts/build-electron.ts 调用。
declare module 'rcedit' {
  /**
   * 修改 Windows PE 可执行文件的资源（图标、版本字符串等）。
   * @param exePath 目标 exe 路径
   * @param options 要写入的资源项：icon 图标文件、version-string 版本信息表等
   * @returns 完成回调的 Promise
   */
  export function rcedit(
    exePath: string,
    options: {
      /** .ico 图标文件路径。 */
      icon?: string;
      /** 版本字符串表（FileDescription / ProductName 等）。 */
      'version-string'?: Record<string, string>;
      /** 文件版本号。 */
      'file-version'?: string;
      /** 产品版本号。 */
      'product-version'?: string;
    },
  ): Promise<void>;
}
