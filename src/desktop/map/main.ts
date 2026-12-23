/**
 * D3 线路地图页入口：先加载渲染器，再挂消息桥。
 *
 * 职责：作为地图 iframe 的引导脚本，按顺序引入地图样式与 D3 渲染器（map/renderer），
 * 最后调用 installMapBridge() 监听父页面通过 postMessage 下发的 metro:* 指令。
 * 依赖：./map.css、./renderer（副作用注册渲染逻辑）、./bridge。
 * 约定：installMapBridge 必须在 renderer 之后调用，确保消息到达时 window 上的
 * loadDataFromAndroid / drawPathFromAndroid 等回调已就绪。
 */

import './map.css';
import './renderer';
import { installMapBridge } from './bridge';

installMapBridge();
