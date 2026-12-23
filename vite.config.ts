import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  optimizeDeps: {
    // 预打包 leaflet，避免首次打开时临时优化等待
    include: ['leaflet'],
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
    watch: {
      // 生成的数据目录（osmbase 8.6 万个分块、osm 1.6GB、geodata）不要进文件监听，
      // 否则 chokidar 启动扫描会拖慢开发服务器、首次打开要等很久
      ignored: ['**/data/**', '**/osm/**', '**/dist/**', '**/node_modules/**'],
    },
  },
});
