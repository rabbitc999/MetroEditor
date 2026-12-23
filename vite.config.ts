// Vite 配置：构建多页面前端（Metro View 主界面 / 线路编辑器 / D3 地图渲染页）并提供开发服务器。
// 运行环境：Node.js（vite CLI / npm run dev / npm run build 读取）。
// 产物输出到 dist/，由 src/server/index.ts 托管，也随 Electron 壳一起分发。

import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  build: {
    // 构建输出目录（对应服务端 Config.distDir 默认值）；每次构建前清空
    outDir: 'dist',
    emptyOutDir: true,
    // 多入口：三个独立 HTML 页面共享同一套依赖与源码
    rollupOptions: {
      input: {
        // Metro View 桌面版主界面（含线路编辑功能页）
        index: path.resolve(process.cwd(), 'index.html'),
        // 线路编辑器嵌入页
        editor: path.resolve(process.cwd(), 'editor.html'),
        // D3 线路地图渲染页
        map: path.resolve(process.cwd(), 'map.html'),
      },
    },
  },
  optimizeDeps: {
    // 预打包 leaflet，避免首次打开时临时优化等待
    include: ['leaflet'],
  },
  server: {
    // 开发服务器端口；/api 反向代理到本地 API 服务（src/server/index.ts 默认 8787）
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
    watch: {
      // 生成的数据目录（osmbase 8.6 万个分块、osm 1.6GB、geodata）不要进文件监听，
      // 否则 chokidar 启动扫描会拖慢开发服务器、首次打开要等很久
      ignored: ['**/data/**', '**/osm/**', '**/dist/**', '**/node_modules/**', '**/resources/maps/**'],
    },
  },
});
