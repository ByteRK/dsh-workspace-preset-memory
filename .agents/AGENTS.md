# dsh-workspace-preset-memory 项目指南

本文件写给接手这个仓库的 AI 代理：插件怎么工作、改哪里、怎么验证、怎么发布。面向用户的介绍在 [README.md](../README.md)，那里只保留功能、安装与用户可见的限制；不要把手动存储格式、测试或发布流程写回 README。

代码、测试与 `package.json` 是事实来源；本文件与它们不一致时应更新本文件。

## 项目是什么

- DeepSeek Harness（DSH）的纯 Host bundle，npm 包名 `dsh-workspace-preset-memory`，公开（MIT），当前版本 `1.0.0`；GitHub 仓库 `ByteRK/dsh-workspace-preset-memory`。
- 每个工作区记住最近一次新建对话实际使用的 Agent 预设；普通 `session.create` 未携带 `agentPreset` 时注入该工作区的记忆，没有记忆则使用全局默认并在成功后记忆默认值。
- 没有 Client 插件、界面、配置项、命令、Remote 接口或清除入口。
- 纯 ESM JavaScript，无运行时依赖、无构建步骤；唯一导入的 Node 内置模块是 `node:async_hooks`。
- 当前安装的运行时是 DSH `0.3.0-rc.4`；需求文档写成 `0.3.0-rc.1`（生成时的运行版本）。`engines.dsh` 按需求文档保持 `^0.3.0-rc.1`，它接受 `0.3.0-rc.4`，并已在 rc.4 上安装/激活。

## 文件地图

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 入口：导出 `inject`、`apply`；实现存储、包装 `session.create`、事件监听与清理 |
| `package.json` | 包清单：版本、`files`、`exports`、`engines.dsh`、`dsh.bundle.patch` |
| `cordis.patch.yml` | 向 profile 插入 Host 行：`id: workspace-preset-memory`、`name: 'dsh-workspace-preset-memory'` |
| `locale/zh.json`、`locale/en.json` | 插件管理器显示的中文/英文 `meta.title` 与 `meta.description`；不设 `meta.detail`，详情页回退到 README |
| `icon.svg` | 36×36 原创文件夹+书签图标，透明背景，无脚本/文字/外链 |
| `README.md`、`LICENSE` | 用户文档与 MIT 协议 |
| `tests/plugin.test.mjs` | 行为、并发、卸载、持久化、错误降级测试（Node 内置 test runner，无第三方依赖） |
| `tests/package.test.mjs` | manifest、exports、files、locale、图标、README、工作流静态检查 |
| `tests/support.mjs` | 自造的最小 DSH 测试替身（Cordis effect、事件、workspace、preset、storage fixture） |
| `.github/workflows/checks.yml` | push `main` / PR：Node 24 上跑语法检查、测试、`npm pack --dry-run` |
| `.github/workflows/release.yml` | 推 `v*` 标签：校验标签与版本、测试，然后通过 npm Trusted Publishing（OIDC）执行 `npm publish` |
| `workspace-preset-memory-spec.md` | 原始开发需求（参考文档，不进入 npm 包） |

`package.json` 的 `files` 只打包运行时和展示所需文件：`index.js`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`、`LICENSE`。新增运行时文件必须同步 `files` 和必要的 `exports`。`.agents/`、`tests/`、`.github/`、需求文档不进入 npm 包。

## 行为契约

- **优先级**：请求显式 `agentPreset` > 工作区记忆 > DSH 全局默认（`agentPresets.defaultId`，即 `selectedDefault ?? default`）。
- **工作区识别**：有 `workspaceId` 用 `workspaceRegistry.get(id)`；只有 `cwd` 用 `workspaceRegistry.resolveByPath(cwd)`（可能抛错，必须捕获）；找不到或没有位置字段就不读写记忆。两者同时出现时优先 `workspaceId`（Host 本身会拒绝这种请求）。
- **普通创建**：请求 `agentPreset === undefined` 且成功返回 `result.agentPreset` → 跟踪会话，并记住实际生效的预设。
- **显式创建**：请求带 `agentPreset` → 按原样交给 Host；成功结果仍记入 `tracked`，但本次不写记忆。
- **预设切换**：监听 `agent-preset/selected`，仅当事件里的会话在 `tracked` 中且预设值变化时更新该会话所属工作区。DSH 自身保证首轮后不可改选。
- **失效自愈**：注入前 `await ctx.agentPresets.resolve(id)`，只有 `broken === undefined` 才可用；抛错或 `broken !== undefined` 都回退默认；成功返回后按普通创建写回实际预设。
- **存储失败**：打开、加载、写入失败只 `logger.warn`，不抛给调用方；内存值继续生效。存储失败时 `unit` 可能为 `undefined`。

## `index.js` 实现要点

- `inject = ['sessionController', 'agentPresets', 'workspaceRegistry', 'storage']`。`apply` 是 `async`，Cordis 4 会等待它完成。
- **关闭副作用边界**：`memory: Map<workspaceId, presetId>`；`revisions: Map<workspaceId, number>` 用于检测创建期间的并发更新；`tracked: Map<sessionId, { workspaceId, preset }>` 仅记录经本入口成功创建/复用的会话；`suppress: AsyncLocalStorage` 在显式创建期间屏蔽内部选择事件；`writes: Promise` 是串行写链；`closing` 在卸载开始时置位。
- **启动**：从 `ctx.storage.backend` 找后端，优先 `json`，否则顺序取第一个有合法 `kv.open` 的后端；打开 unit `workspace_preset_memory`（version 1，table `workspace_presets`，`hasGlobal: false`，不设 `layout`），`loadAll()` 后只收非空字符串值。没有后端或打开/加载失败则警告并退化为纯内存；加载失败要关闭已打开的句柄。所有存储初始化完成之后才安装包装，保证首个创建能看到已加载的记忆。
- **包装方式**：取 `ctx.sessionController` 的原型与 `create` 的原始属性描述符，用 `Object.defineProperty` 在原原型上替换为 `wrappedCreate`。`Reflect.apply(originalCreate, this, [next])` 保留 Gateway 的服务调用接收者（Gateway 每次调用都会 `Reflect.get(callReceiver, 'create')`）。注入时创建请求浅拷贝，不修改调用方对象。
- **显式抑制**：原 `create` 调用始终跑在 `suppress.run({ explicit }, ...)` 中。DSH 复用空白会话时会在内部触发 `agent-preset/selected`，ALS 让显式创建的内部切换不更新记忆；正常创建保留该事件更新路径。
- **并发保护**：读完记忆/健康检查之前记录该工作区的 `revisionAtDecision`；原 create 返回后只有在 revision 未变化时才按结果写记忆。用户在创建进行中改选了别的已记录空白会话时，新选择保留，旧创建结果不覆盖。`tracked` 仍更新为返回结果的实际预设。
- **持久化**：`remember` 同步更新 `memory`（值相同直接跳过）和 revision，再排队；写链每个任务先检查当前记忆仍是该值（被新值取代就跳过），调用 `unit.putRecord('workspace_presets', workspaceId, presetId)`，失败被链尾 `.catch` 警告吞掉。不要并发调用 `putRecord`。
- **安装**：原型替换和两个 `ctx.on` 监听在 `ctx.effect(() => install(), ...)` 的 execute 中同步安装；返回的 `cleanup` 归 Cordis effect 所有。`install` 中途失败要回滚并关闭存储。
- **卸载顺序**：`closing = true` → 还原原型 → 注销两个监听 → `tracked.clear()` → `await writes` → `await unit.close()`（失败只警告）→ 重复调用幂等。排队中的旧写仍要执行（不要在写任务里用 `closing` 跳过）；新的 `remember` 才被 `closing` 挡住。
- **多包装互操作**：还原前检查当前描述符的 `value` 是否仍是 `wrappedCreate`，是才恢复原描述符；如果别的插件在本插件之后又包装了 `create`，保留对方的包装。已卸载实例的旧 `wrappedCreate` 引用一律直接 `Reflect.apply(originalCreate, ...)` 透传。
- **异步取消路径**：在 `resolveByPath`、健康检查、原 `create` 的 `await` 之后都要检查 `closing`；已开始卸载时用原请求透传、不注入、不跟踪、不写记忆。不要把这些检查删掉。
- `apply` 不导出额外内容；插件没有 `Config`，不要为了动态记忆引入配置 schema。

## 测试与验证

无依赖、无构建步骤，不需要 `npm install`。在仓库根目录：

```bash
npm run check        # node --check index.js
npm test             # node --test，发现 tests/*.test.mjs
npm pack --dry-run   # 核对 files 白名单与实际打包文件
```

- `tests/support.mjs` 用内存 KV fixture 模拟单句柄、`loadAll`、串行记录数与 `close`；`createTestbed` 用每次新建的 `TestSessionController` 原型、假事件总线、可注入失败的 storage、可门控的 preset/cwd 解析。它不运行真实 Cordis。
- 现有用例覆盖：首次默认与默认记忆、任意已记录空白会话改选、显式创建/显式复用（含异步内部选择）、普通复用、工作区隔离、cwd/未知工作区、缺失与损坏预设自愈、写失败、写串行与过期值跳过、打开/加载失败降级、后端选择、未跟踪/已释放会话、卸载还原与刷盘、卸载与三种 await（cwd 解析、健康检查、原 create）交错、创建被拒绝、并发改选不被旧创建覆盖、多包装互操作、禁用再启用持久化、非法落盘值过滤、请求拷贝与 `this` 保持、监听注册失败回滚。当前 33 项通过。
- 另做过一次**真实 Cordis 4** 的只读烟测：用 `ELECTRON_RUN_AS_NODE=1` 运行 `DSH_NODE_EXECUTABLE`，从 `app.asar` 导入 `@deepseek-ai/cordis` 与本地 `index.js`，提供假服务后确认 `await root.plugin(plugin)` 完成、原型被包装、第二次普通创建收到注入、`await fiber.dispose()` 后原型恢复且监听清理。这项烟测依赖本机安装路径，未放进 CI。
- 当前限制：没有可用 CUA 授权，未在真实 Web GUI 中完成 §5 的端到端创建/改选、胶囊显示、重启后读取或插件管理器渲染验证；`cordis_inspect` 与 `plugin_manager` 能确认插件行 `fiberPhase: active`、禁用后 `fiberPhase: null`、再启用后 `active`。报告验证结果时区分单测、Cordis 烟测、实际安装状态与未验证项。

## 安装、重载与发布

- 本地验证安装：`plugin_manager` `action: install_bundle`、`target` 为仓库绝对目录；不要手改 profile 的 `package.json` 或 `cordis.patch.yml`。在已安装插件列表中，该插件行的 `entryId` 为 `include:workspace-preset-memory`（`patchId: workspace-preset-memory`）。改文件后用 `set_plugin enabled: true` 重组使其重新加载；`install_bundle` 对已安装 spec 返回 `already-installed`，不重载。
- 当前 DSH Desktop profile 的 `dsh-workspace-preset-memory` 是 junction 链接，直接指向本仓库；不要误删该 junction 或把仓库移动走。
- **Checks**：push `main` 或 PR 在 Node 24 上跑 `npm run check`、`npm test`、`npm pack --dry-run`；同 ref 并发取消旧运行。
- **发布**：推 `v*` 标签触发 `release.yml`（与参考项目 `dsh-conversation-cost` 一致）。它在 Node 24、`registry.npmjs.org` 上先校验 `v${package.json.version}` 与标签一致并跑测试，再执行 `npm publish`。使用 npm Trusted Publishing（OIDC，`permissions.id-token: write`），不依赖长期 npm token，也不上传 GitHub Release 资产。
- **首次发布/Trusted Publishing**：包尚不存在时 OIDC 还不能用，需要先在本机登录 npm 后手动执行 `npm publish --access public`。发布成功后在 npmjs.com 的 `dsh-workspace-preset-memory` → **Settings → Trusted publishing** 添加 GitHub Actions：Organization or user `ByteRK`、Repository `dsh-workspace-preset-memory`、Workflow filename `release.yml`、Environment 留空。之后改版本、推送 main、创建并推送对应 `v<version>` 标签即可自动发布；实际 CI 是否成功还取决于 GitHub 仓库与 npm 设置。
- 本地 npm 配置的默认 registry 是镜像，发布时显式使用 `--registry=https://registry.npmjs.org` 或确保 npmrc 指向 npmjs。2026-12-25 本机 npm 配置修复后已完成首次发布：npm 上 `dsh-workspace-preset-memory@1.0.0` 已存在，`gitHead` 为 `d0c634ae53e659d3c8bee87ca35f0dcd83f8ef91`，本地 `npm pack` 的 shasum 与 integrity 与已发布 tarball 一致。后续发版请更新版本号，并确认 npm 包的 Trusted Publisher 指向本仓库的 `release.yml` 后再推对应的 `v<version>` 标签。
- 展示资源元数据不设 `meta.detail`，详情页回退到 README；若以后添加详情图，要按 dsh-doc 的 `plugin-details.md` 同步声明 `meta.detail` 并更新 `files` 与测试。
