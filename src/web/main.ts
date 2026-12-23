/**
 * 编辑器网页入口（对应 editor.html）。
 *
 * 职责：按固定顺序装配四块能力，本身不含业务逻辑：
 *   1. buildSkeleton() —— 生成全部静态 DOM（顶栏 / 左右面板 / 状态栏 / #map / #modal / #toast）；
 *   2. initMap(#map) —— 初始化 Leaflet 地图、图层与交互，并订阅 store 重绘；
 *   3. initUI() —— 绑定工具栏 / 搜索 / 顶栏按钮 / 模态框，订阅 store 刷新面板；
 *   4. initEmbedBridge() —— 仅当被需要本地文件的宿主 iframe 嵌入时，建立消息桥（独立浏览器打开时为空操作）。
 *
 * 约定：buildSkeleton 必须先于其余三步，因为地图容器 #map、#toast、#hudTop 等都依赖它生成的 DOM。
 */

import './style.css';
import { initMap } from './map';
import { buildSkeleton, initUI } from './ui';
import { initEmbedBridge } from './embedBridge';

// ---------- 启动顺序 ----------

buildSkeleton(); // 1. 建立页面骨架，后续模块通过 id 查找节点
initMap(document.getElementById('map')!); // 2. 挂载地图并完成首次渲染
initUI(); // 3. 绑定所有控件并完成首次面板渲染
initEmbedBridge(); // 4. 嵌入模式下向宿主宣告就绪并同步初始状态
