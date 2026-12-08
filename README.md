# YorozuyaKobo-DataFlow

基于 **Vite + TypeScript + SolidJS + npm workspaces Monorepo** 构建的 **Yorozuya Kobo** 系列插件化多向数据流串口工作台（与 `YorozuyaKobo-Web` / `YorozuyaKobo-AIO` / `YorozuyaKobo-USB-Bridge` 统一品牌与青色蝠鲼标识）。

## 核心特性

- **微内核 + 分层插件边界**：
  - 数据源、编解码、主题与嵌套工具插件（`transport-serial`、`transport-mock`、`codec-streams`、`tool-loopback`、`theme-glass`）**纯 TypeScript / 原生 DOM 实现，零框架依赖，仅依赖 `@workbench/sdk`**；
  - 官方富交互界面插件（`shell-workbench`、`widget-scope`、`widget-terminal`、`widget-controls`、`manager-perf`、`manager-plugins`）通过 `@workbench/ui-solid` 桥接 SolidJS 挂载到框架无关的 `MountFn` 契约；
  - 外部动态 `.mjs` 插件通过浏览器内置 `@workbench/sdk` 桥接热加载，使用原生 DOM 或自带 ESM 视图库渲染。
- **多向数据流 + 内核强契约与原子事务**：
  - 支持一对多扇出、多对一汇聚、双向控制下发与显式 `allowLoopback` 硬件回环；
  - 内核层强制校验连线端点（节点/端口存在性、方向、`DataKind` 兼容性、同端点策略冲突拒绝）、重复注册冲突、UI 扩展运行期结构校验（含挂载级 Error Boundary）、插件 `sdkVersion` semver 范围、`required` 运行能力、`SlotOutlet` 的 `declaredSlots` 约束；
  - 工作区快照导出/导入采用 **预校验 + 原子事务回滚**：强制总大小上限（2 MiB）、循环引用/BigInt 统一包装为 `KernelError('INVALID_SNAPSHOT')`、边端点与当前已注册节点/控件/主题/视图完整性检查、控件与悬浮窗几何上下限以及 `zIndex` 顺序保留；
  - 说明：`renderSurface` 与 `preferredRuntime` 属于声明式元数据提示（不自动切换底层渲染后端；`preferredRuntime: 'worker'` 当前由内置编解码器通过 `WorkerService` 主动消费）。
  - 运行时节点状态（`statusSignal`）与持久化拓扑图严格分离，持续收流期间不触发全量图重建或高频 `localStorage` 写入（`graph().nodes[].status` 仅作初始/导出非实时快照，实时消费应订阅 `flow.getNodeStatus(nodeId)`）；本地存储写入超配额时会限频弹出错误提示，不再静默吞掉。
- **真实数据面、Worker 崩溃自愈与背压语义**：
  - `FlowEdge.policy` 仅支持三种严格策略（`bounded-fifo` / `ring-overwrite` / `throttle`）：
    - `ring-overwrite` 字节通路接入双轨 `ByteRing`：跨源隔离下走带 **Reserve/Commit 双序号无撕裂 seqlock**（`IDX_RESERVE_SEQ` 写前发布、`IDX_WRITE_SEQ` 写后提交）与 8 槽位原子读者追踪（超出 8 槽显式抛 `KernelError`）的 `SharedArrayBuffer`，非隔离下走本地环缓冲；无论 SAB 还是本地环，交付给下游前均拷贝出独立 `Uint8Array`，避免后续覆盖污染未发出 TX 或日志历史；
    - `bounded-fifo` 走严格保序的有界 FIFO 队列（上限常量 `BOUNDED_FIFO_MAX_PACKETS = 512` / `BOUNDED_FIFO_MAX_BYTES = 2 MiB`，高水位背压告警阈值 `0.85`，`ring-overwrite` 为 `0.90`；溢出时拒收并上报丢包，不阻塞上游生产者）；
    - `throttle` 走速率限流并统计丢弃包数与字节数；
  - `FlowService` 正式暴露 `setEdgePaused()` / `getEdgeFillRatio()` / `dispatchPacket(): DispatchResult`（细分 `accepted / queued / delivered / failed / droppedPackets / droppedBytes / overwrittenBytes / backpressured`，其中 `delivered` 表示目标同步回调成功接收，不含异步硬件落线确认）；
  - 二进制帧与 CSV 解析器主线程与 Web Worker 共享单一源码 `createCodecCore()`（零漂移）；Worker 具备崩溃监督（`error/messageerror` 触发自动停写、清遥测并无缝回退主线程同步解析）、输入/输出 in-flight credit 限流、CSV 单块大小与行数上限，以及 `reset()/updateConfig()` 自动跳过 SAB 积压旧字节；
  - Web Serial 具备 256 KiB 接收缓冲、32 KiB 池化 BYOB 读取（带 double-release 防护与紧致拷贝归还）、有界且防御拷贝的 TX 队列（满队同步向 `DispatchResult.failed` 反馈）、帧参数/硬件控制线、`operatePort` 串行状态机（含过期 `open` 补偿 `close` 超时保护）、正常 EOF 自动断开以及 `close` 超时故障显式标红；
  - 说明：浏览器 Web Serial 硬件边界、环交付拷贝、TX 防御拷贝与 Canvas 2D 示波器入环处均存在必要拷贝，不宣称全链路绝对零拷贝。
- **真实时间轴示波器 & 口径清晰的 Telemetry**：
  - 示波器支持 **真实时间轴（按采样时间戳映射，停顿真实留白）** 与 **样本序号轴** 切换，批量解码帧自动进行单调时间戳插值；
  - 性能监视器明确区分 **区间速率**（`吞吐 (区间)`、仅计已送达包的 `packetsPerSec`、`windowDroppedCount`）与 **累计总量**（`丢包 / 字节 (累计)`、`背压 (累计)`），并在边/Worker 销毁时即时扣减 `sabAllocatedBytes` 与清理统计累加器。

## 仓库结构

```text
YorozuyaKobo-DataFlow/
├── apps/workbench/               # 极薄 Vite 启动壳（COOP/COEP 头、蝠鲼 Logo、SDK 桥接）
├── packages/
│   ├── sdk/                      # @workbench/sdk（零依赖契约、KernelError、Signal、Reserve/Commit SPMC RingBuffer）
│   ├── kernel/                   # @workbench/kernel（插件宿主、强校验流图、硬件服务与 SAB 记账、Telemetry）
│   ├── ui-solid/                 # @workbench/ui-solid（内置 UI 插件的 SolidJS -> MountFn 桥接）
│   └── plugins/                  # 11 个内置插件（5 个纯 SDK/DOM 插件 + 6 个 Solid UI 插件）
├── tools/
│   ├── serve.mjs                 # 直接服务 dist/ 且注入 COOP/COEP 头的静态预览服务
│   └── browser-check.mjs         # 静态构建产物与 COOP/COEP 响应头 HTTP 冒烟检查
└── tests/                        # Vitest 单测（含真实 worker_threads SAB 并发撕裂压测与故障状态机测试）
```

## 开发、测试与构建

```bash
npm install
npm run dev         # 启动开发服务器（http://localhost:4173，已配 COOP/COEP 头）
npm run typecheck   # 全仓严格 TypeScript 类型检查
npm test            # 运行 Vitest 单元测试与多线程并发回归测试
npm run build       # 构建纯静态产物到 dist/
npm run smoke       # 先重建 dist/ 再启动 tools/serve.mjs 做静态产物、COOP/COEP 头、蝠鲼 Logo 与 JS 入口 HTTP 冒烟检查（不含无头浏览器执行）
npm run preview     # 预览静态构建产物（已配 COOP/COEP 头）
```

## 生产部署与跨源隔离（COOP / COEP）要求

`SharedArrayBuffer` 无锁共享内存与高精度 `measureUserAgentSpecificMemory()` 依赖浏览器跨源隔离（`window.crossOriginIsolated === true`）：

- **开发/预览**：`npm run dev`、`npm run preview` 与构建后的 `node tools/serve.mjs`（默认托管 `dist/`）均已自动注入所需响应头。
- **普通静态托管（Nginx / Cloudflare Pages / Vercel / GitHub Pages 等）**：若不配置以下两个 HTTP 响应头，`SharedArrayBuffer` 会**静默降级为 Transferable `ArrayBuffer` / 本地环缓冲**（功能完全可用，但无法启用共享内存模式）：

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

Nginx 示例配置：

```nginx
location / {
  add_header Cross-Origin-Opener-Policy "same-origin" always;
  add_header Cross-Origin-Embedder-Policy "credentialless" always;
  try_files $uri $uri/ /index.html;
}
```

## 编写外部动态插件示例

> [!WARNING]
> **安全边界提示**：外部动态 `.mjs` 插件运行在与主工作台**同一浏览器源（Same-Origin）**的上下文中，拥有完整的 DOM、存储与 Web Serial 硬件访问权限；同时内核禁止外部插件使用与内置插件冲突的 `manifest.id` 覆盖内置核心插件。请**仅从可信来源加载外部插件**。

外部插件仅需从 `@workbench/sdk` 导入（宿主会自动注入浏览器全局 SDK 桥接），使用原生 DOM 挂载。保存为任意 `.mjs` 文件后，在 **插件与工程 → 导入本地 .mjs 插件** 即可热加载：

```js
import { definePlugin } from '@workbench/sdk';

export default definePlugin({
  manifest: {
    id: 'my.custom.widget',
    name: '自定义插件示例',
    version: '1.0.0',
    sdkVersion: '^1.0.0',
    runtime: 'main',
  },
  setup(ctx) {
    ctx.registerWidget({
      type: 'my-widget',
      title: '自定义卡片',
      renderSurface: 'dom',
      ports: [{ id: 'in', label: '输入', direction: 'in', kinds: ['channels', 'text'] }],
      defaultConfig: {},
      mount(container, props) {
        container.textContent = '等待数据…';
        return props.onPacket('in', (pkt) => {
          container.textContent = JSON.stringify(pkt.payload).slice(0, 120);
        });
      },
    });
  },
});
```

## 在线插件市场与部署（Vercel / GitHub Pages）

- **官方在线插件市场**：插件管理器默认拉取 [yorozuyakoboproject/plugins](https://github.com/yorozuyakoboproject/plugins) 的 jsDelivr CDN 注册表（`https://cdn.jsdelivr.net/gh/yorozuyakoboproject/plugins@dist/dataflow/registry.json`），安装展开包时逐文件校验 `manifest.json`、入口脚本与样式的 SHA-256 哈希。
- **Vercel 部署**：根目录内置 [vercel.json](vercel.json)，自动以 `npm run build` 构建 `dist/` 并下发 `COOP: same-origin` + `COEP: credentialless` 响应头，直接启用 `SharedArrayBuffer` 同时兼容跨源 CDN 拉取插件。
- **GitHub Pages 部署**：内置 `.github/workflows/deploy-pages.yml`、相对 `base: './'` 与按需启用的 `coi-serviceworker.js`（仅在未跨源隔离的 HTTPS 静态托管环境注册，Vercel 与本地开发自动跳过），在仓库 Settings → Pages 将 Source 选为 **GitHub Actions** 即可自动发布。
