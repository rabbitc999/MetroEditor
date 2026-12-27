# AGENTS.md · 城轨图册（MyMetro）

本文件给在本仓库工作的自动化代理和贡献者阅读，约定项目的代码注释规范、常用命令与不可破坏的交互/数据约定。

## 项目概况

- **产品**：城轨图册 —— 本地运行的地铁线网编辑、路线查询、线路地图与站点信息软件。
- **形态**：Electron 独立窗口（无地址栏/前进后退/原生菜单）+ 内置本地 Node HTTP 服务；前端与脚本均为 **TypeScript**，不引入 Rust 或其他后端语言。
- **代码来源**：编辑器交互与 UI 移植自 `city-and-metro`、`MetroAndroid`、`MetroDesktop`，统一 TS 化并保留 MetroAndroid JSON 双向兼容。
- **第三方例外**：`public/vendor/d3.min.js`、`osm/*.osm.pbf`、`resources/maps/*.json`、`data/geodata/` 属于第三方或生成产物，不手工改写（地图 JSON 用 `scripts/` 下的脚本生成）。

## 注释规范（重要）

**所有新增或修改的代码都必须带中文注释**，便于人类理解与维护：

1. **模块头注释**：每个 `.ts` / `.css` 文件顶部写明职责、运行环境（浏览器 / Electron 主进程 / preload / Node CLI / 测试脚本）、对外导出与关键约定。HTML 入口页用简短 `<!-- ... -->` 说明页面用途与脚本入口。
2. **API 注释**：所有 `export` 的函数、类型、接口、常量，以及模块内的重要函数/类/组件，必须写 `/** ... */` JSDoc，说明用途；参数、返回值或副作用有业务含义时补 `@param` / `@returns`。已有 JSDoc 要保留并在需要时补充，不要重复堆叠。
3. **代码段落注释**：文件内按功能块使用 `// ---------- 段落名 ----------` 分隔（CSS 用 `/* ---------- 段落名 ---------- */`）；长函数（约 40 行以上）在关键步骤前加简短 `//` 说明该块在做什么、为什么这样做。
4. **算法与协议说明**：复杂逻辑（曲线/样条、环线里程、删除中间站重连保形、Dijkstra / 票价分段、八方向布局、消息桥协议、bbox 与 `translateExtent` 约束、标签避让等）要有说明性注释：输入输出、关键假设、边界条件与易踩的坑。
5. **注释必须真实**：注释描述实际行为，不写空话或未实现的承诺；修改逻辑时同步更新对应注释，过期注释视为缺陷。
6. **只加注释的改动**：若任务只是「补注释」，不得改动任何逻辑、类型、导入、命名、格式或删除既有注释；完成后需能通过类型检查与测试。
7. **语言与风格**：注释统一使用简体中文；保持原文件的缩进与代码风格（含 `renderer.ts` 的 4 空格无分号风格），不顺手格式化无关代码。

## 目录结构

```text
src/shared/     纯 TS 数据模型与核心算法（types / metro 导入导出 / planner / curves / lineOps / schematic*）
src/web/        Leaflet 线路编辑器（ui / map / store / dialogs / embedBridge / style.css）
src/desktop/    Metro View 界面层（app 路由、侧栏页面 pages/*、数据层 data.ts、planner、地图渲染 map/renderer.ts）
src/server/     本地 HTTP 服务（静态托管、项目/地图/地理编码/OsmBase/路线接口）
electron/       主进程 main.ts 与 preload.ts（窗口、内嵌服务、IPC）
scripts/        构建、数据生成（build-roadnet / build-geoindex / build-osmbase / restore / enhance）、测试与启动脚本
resources/maps/ 16 座城市的 MetroAndroid 兼容 JSON（含 background.bbox 与路网，不含水系）
```

## 常用命令

```bash
npm run typecheck      # 主工程 + src/desktop 两套 tsc --noEmit
npm run test:desktop   # 16 城 JSON 结构/里程、规划、票价、入口与消息桥
npm run test:virtual   # 两套规划器虚拟换乘（auto / walk / bus）
npm run build          # Vite 三入口构建（index.html / editor.html / map.html）
npm run package:exe    # 重新生成 release/win/MetroEditor.exe（会先终止旧实例）
build.ps1 / build.cmd / build.sh  # 一键构建 exe（检查依赖、补装 Electron 运行时、关闭旧实例）
npm run build:roadnet -- osm/china-261219.osm.pbf   # 按 bbox 重生成路网（需本机 Python + MetroAndroid tools）
```

改动后至少运行 `npm run typecheck` 与相关测试；涉及界面或打包时再跑 `npm run package:exe`。

## 不可破坏的约定

- **JSON 双向兼容**：读写保持 MetroAndroid 结构（`stations` / `lines` / `platform_coords` / `direction[]` / `geometry.tracks` / `spans` / `segments` / `virtual_transfers` 等），不能用 `exportMetro` 丢失字段。
- **双时间轴**：`is_future === true` 仅未来显示；`is_future_removed === true` 仅现在显示，导入导出与渲染/规划都需遵守。
- **删除中间站**：删除后前后站自动连接，并尽量保留原有轨道几何（`reconnectSegmentsAfterStationRemoval`）。
- **底图与 bbox**：只绘制 `background` 中的绿地、建筑、路网、主干道，**不绘制任何水系**（water/river/sea/coast）；地图拖动范围由 `background.bbox` 与 d3 `translateExtent` 限制。
- **交互规范**：
  - 非编辑类提示一律用应用内 Toast（`showToast`），不使用 `alert`；
  - 需要确认的破坏性操作走 Windows 原生确认（`confirmNative` → Electron `dialog:confirm`；浏览器开发兜底 `window.confirm`）；
  - 需要输入/编辑的内容做成面板内联表单并**自动同步**（`change` 即落库），不弹 `window.prompt`，编辑类操作不阻塞在模态框上；
  - 编辑器位于 iframe 中，跨边界通信统一走 `metro-editor:*` / `metro:*` 消息桥，新增消息需同步更新两端注释与校验逻辑。
- **安全与数据**：不要随意删除用户目录或 `resources/`、`data/` 下的数据；删除文件前确认来源，修改 `release/` 前先关闭正在运行的 `MetroEditor.exe`。

## 提交前自查

- [ ] 新增/修改的导出 API 均有中文 JSDoc，文件有模块头与段落注释
- [ ] 修改逻辑时同步更新了相关算法/协议注释
- [ ] `npm run typecheck` 通过，相关测试通过
- [ ] 未误改生成产物、第三方源码或与任务无关的格式化内容

## 文档与提交规范

- **文档描述**：README 与文档的段落、介绍类文字不要用「标签：说明」式写法（`LABEL：XXX`），直接写成自然完整的句子；项目符号条目（`- **功能**：说明`）不在此限。
- **提交信息**：用简短的中文直接说清改了什么，例如 `更新README.md`、`补充 AGENTS.md 文档规范`；不加 emoji，不写无意义的前缀（如 `feat:` / `chore:`）。
