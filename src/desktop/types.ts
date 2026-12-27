/**
 * MetroDesktop v2 地图 JSON 与页面上下文类型定义。
 *
 * 职责：集中描述桌面壳（Metro View）各层共享的契约类型：
 * - Raw*：v2 地图 JSON 的原始结构（由 MetroData.create 解析并建索引）；
 * - MapMeta / DesktopBridge：桌面桥（Electron preload 或浏览器开发模式 HTTP 兜底）接口；
 * - DesktopData / PageContext / PageModule：数据层派生视图与功能页渲染约定。
 *
 * 约定：Raw* 均带 `[k: string]: unknown` 索引签名，保留地图文件中未显式声明的扩展字段。
 */

/**
 * 方向内的单个站点条目（车站序列元素）。
 * next 为到下一站的区间里程（km），在建站（status='pending'）不单独成图。
 */
export interface DirStation {
  /** 站名 */
  name: string;
  /** 到下一站的距离（km） */
  next?: number;
  /** 站点状态，如 'pending' 表示在建 */
  status?: string;
  /** 由 openStations 计算：紧邻在建站并入的累计距离（km） */
  pendingBefore?: number;
  [k: string]: unknown;
}

/**
 * 线路的运行方向（上行/下行/环线等）。
 * id 若存在则作为方向键与拥挤规则的关联依据。
 */
export interface RawDirection {
  /** 方向 ID（拥挤规则 crowd_rules.id 与之对应） */
  id?: string;
  /** 起点站名 */
  start?: string;
  /** 终点站名 */
  end?: string;
  /** 快车方向：不单独参与建图 */
  is_fast?: boolean;
  /** 未来开通：仅在“未来”时间轴可见 */
  is_future?: boolean;
  /** 未来取消：仅在“现在”时间轴可见 */
  is_future_removed?: boolean;
  /** 是否环线（首末站需闭合区间） */
  is_loop?: boolean;
  /** 站点序列 */
  station?: DirStation[];
  [k: string]: unknown;
}

/** 线路原始数据（raw.lines 的值）。 */
export interface RawLine {
  /** 线路显示名 */
  name?: string;
  /** 线路代表色（十六进制） */
  color?: string;
  /** 所属城市名 */
  city?: string;
  /** 编组信息，如 ['8A'] */
  formation?: string[];
  /** 运行方向列表 */
  direction?: RawDirection[];
  [k: string]: unknown;
}

/** 站点原始数据（raw.stations 的元素）。 */
export interface RawStation {
  /** 站名（全图唯一索引键） */
  name?: string;
  /** 所属城市名 */
  city?: string;
  /** 经度 */
  lon?: number;
  /** 纬度 */
  lat?: number;
  /** 途经线路列表（id 为线路 ID） */
  lines?: { id: string; [k: string]: unknown }[];
  [k: string]: unknown;
}

/**
 * v2 地图文件顶层结构。
 * stations 必须为数组，否则 MetroData.create 会抛出“不是 v2 地图格式”。
 */
export interface RawMap {
  /** 主城市名 */
  key_city?: string;
  /** 站点数组（v2 必须为数组） */
  stations?: RawStation[];
  /** 线路表：线路 ID -> 线路数据 */
  lines?: Record<string, RawLine>;
  /** 票价规则（分段票价、默认票价、特殊线路等） */
  price?: Record<string, unknown>;
  /** 站内换乘规则 */
  transfers?: Record<string, unknown>[];
  /** 虚拟换乘（出站换乘）规则，支持步行/公交等多方式 */
  virtual_transfers?: Record<string, unknown>[];
  /** 同站出站换乘规则（含连续/分段计价方式与时限） */
  out_station_transfers?: Record<string, unknown>[];
  /** 换乘类型元信息（名称/状态/默认耗时） */
  transfer_types?: Record<string, unknown>[];
  /** 发车间隔时段规则 */
  headway_rules?: Record<string, unknown>[];
  /** 线路首末班时间 */
  open_times?: Record<string, unknown>[];
  /** 拥挤度时段规则 */
  crowd_rules?: Record<string, unknown>[];
  /** 运营公司列表 */
  operator_companies?: Record<string, unknown>[];
  /** 地图涉及的其它城市 */
  other_cities?: (string | Record<string, unknown>)[];
  /** 运营参数（进站时间、换乘时间、停站时间等） */
  operation_params?: Record<string, unknown>;
  [k: string]: unknown;
}

/** 地图库中的一份地图文件元信息。 */
export interface MapMeta {
  /** 地图文件名，如“北京.json” */
  name: string;
  /** 来源：builtin 为内置地图，user 为用户导入 */
  origin: 'builtin' | 'user';
  /** 文件大小（字节） */
  size: number;
}

/**
 * 桌面桥接口：Electron 中由 preload 注入 window.desktop 的 IPC 实现；
 * 浏览器开发模式由 bridge.ts 的 httpBridge 兜底（走 /api/* HTTP 接口）。
 */
export interface DesktopBridge {
  /** 列出可用地图文件 */
  listMaps: () => Promise<MapMeta[]>;
  /** 读取指定地图 JSON 文本；不存在时返回 null */
  readMap: (name: string) => Promise<string | null>;
  /** 导入地图（Electron 为文件选择框），返回地图名；取消返回 null */
  importMap: () => Promise<string | null>;
  /** 删除指定地图，返回是否成功 */
  deleteMap: (name: string) => Promise<boolean>;
  /** 保存地图 JSON 文本，返回实际保存的文件名 */
  saveMap: (name: string, text: string) => Promise<string>;
  /** 读取持久化的键值存储（设置、收藏、历史等） */
  readStore: (key: string) => Promise<unknown>;
  /** 写入持久化的键值存储，返回是否成功 */
  writeStore: (key: string, value: unknown) => Promise<boolean>;
  /** 读取应用版本号 */
  appVersion: () => Promise<string>;
  /** 用系统默认浏览器打开外部链接，返回是否成功 */
  openExternal: (url: string) => Promise<boolean>;
  /** 询问用户是否保存未提交的修改：'save' | 'discard' | 'cancel' */
  confirmSave: (action: 'leave' | 'exit') => Promise<'save' | 'discard' | 'cancel'>;
  /** Windows 原生确认弹框（返回是否点击确定） */
  confirm: (message: string, title?: string) => Promise<boolean>;
}

/**
 * MetroData.create 生成的派生数据视图：raw 为原始 JSON，其余字段为预处理后的索引。
 * 各 Map 的键约定：
 * - stationByName：站名 -> RawStation；
 * - transferRules：`站名|线路A|线路B`（两线路无向排序）-> 换乘规则（附带归一化 status）；
 * - outStationFareModes：`站名|线路A|线路B` -> 同站出站换乘计价方式（continuous / split）；
 * - virtualPairs：`站A|站B`（两站无向排序）-> 虚拟换乘多方式规则数组（walk/bus）；
 * - virtualFareModes：`站A|站B` -> 异名站出站换乘计价方式（缺省 split）；
 * - typeTimes：换乘类型 ID -> 耗时（秒）；
 * - transferTypes：换乘类型 ID -> 类型元信息对象；
 * - headways：线路 ID -> 发车间隔时段数组；
 * - openTimes：线路 ID -> 首末班时间规则。
 */
export interface DesktopData {
  /** 原始地图 JSON */
  raw: any;
  /** 是否处于“未来”时间轴视图 */
  future: boolean;
  /** 主城市名 */
  keyCity: string;
  /** 站名 -> 站点原始数据 */
  stationByName: Map<string, any>;
  /** `站名|线路A|线路B` -> 站内换乘规则 */
  transferRules: Map<string, any>;
  /** `站名|线路A|线路B` -> 同站出站换乘计价方式 */
  outStationFareModes: Map<string, any>;
  /** `站A|站B` -> 虚拟换乘方式数组 */
  virtualPairs: Map<string, any>;
  /** `站A|站B` -> 异名站出站换乘计价方式 */
  virtualFareModes: Map<string, any>;
  /** 换乘类型 ID -> 换乘耗时（秒） */
  typeTimes: Map<string, any>;
  /** 换乘类型 ID -> 换乘类型元信息 */
  transferTypes: Map<string, any>;
  /** 拥挤度规则列表（已把方向 id 换成 `线路|方向` 键） */
  crowdRules: any[];
  /** 线路 ID -> 发车间隔时段数组 */
  headways: Map<string, any>;
  /** 线路 ID -> 首末班时间规则 */
  openTimes: Map<string, any>;
}

/**
 * 传给每个页面模块 render() 的上下文。
 * 页面通过 ctx 读写全局状态、路由跳转、弹出提示、读写本地存储并操作顶栏。
 */
export interface PageContext {
  /** 全局可变状态（地图数据、查询条件、结果、设置等） */
  state: {
    /** 当前地图文件名 */
    mapName: string;
    /** 原始地图 JSON */
    raw: any;
    /** 派生数据视图 */
    data: DesktopData;
    /** 是否“未来”时间轴 */
    future: boolean;
    /** 查询起点站名 */
    start: string;
    /** 查询终点站名 */
    end: string;
    /** 路径权重策略名或自定义权重对象 */
    weight: string;
    /** 最近一次规划结果列表 */
    results: any[];
    /** 当前选中的结果项 */
    selected: any;
    /** 用户设置 */
    settings: any;
    /** 当前路由参数 */
    params: any;
    [k: string]: any;
  };
  /** 当前派生地图数据（只读引用，随 state.data 变化） */
  readonly data: DesktopData;
  /** 跳转到指定页面并附带参数 */
  go: (page: string, params?: Record<string, unknown>) => void;
  /** 返回上一页 */
  back: () => void;
  /** 底部轻提示 */
  toast: (message: string) => void;
  /** 读取本地存储，缺失时返回默认值 */
  load: <T>(key: string, def: T) => Promise<T>;
  /** 写入本地存储 */
  save: (key: string, value: unknown) => Promise<boolean>;
  /** 重置顶栏右侧操作区并放入给定节点 */
  setRight: (nodes: HTMLElement | HTMLElement[] | null) => void;
  /** 设置顶栏标题 */
  setTitle: (title: string) => void;
  /** 加载并解析地图数据；可指定地图名或直接传入 raw 覆盖 */
  loadData: (name?: string, raw?: any) => Promise<void>;
  /** 按当前 hash 重绘页面 */
  render: () => void;
  /** 线路编辑页向宿主同步未保存状态与保存回调 */
  setEditorState: (dirty: boolean, save?: () => Promise<boolean>) => void;
}

/** 功能页模块接口：注册到 Pages 后由 app.render 按路由调用。 */
export interface PageModule {
  /** 渲染页面：向 content 容器写入内容，ctx 为宿主上下文 */
  render: (content: HTMLElement, ctx: PageContext) => void | Promise<void>;
}
