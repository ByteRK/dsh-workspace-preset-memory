# dsh-workspace-preset-memory 项目指南

本文件写给接手这个仓库的 AI 代理：插件怎么工作、改哪里、怎么安装、怎么验证、怎么发布。面向用户的 [README.md](../README.md) **只写装上这个插件以后能带来什么**，文案简洁口语化（参考 [dsh-peak-valley 的 README](https://github.com/dmscode/dsh-peak-valley) 的直白口吻，但更短）：一两句话说清收益，再用几条短好处补充，不展开完整规则、限制或实现。安装、API/服务名、工作区识别机制、存储格式、工程、测试、发布以及完整的用户可见规则都写在本文件，不要写回 README。

代码、测试与 `package.json` 是事实来源；本文件或 README 与它们不一致时应更新文档。

## 项目是什么

- DeepSeek Harness（DSH）的纯 Host bundle，npm 包名 `dsh-workspace-preset-memory`，公开（MIT），当前版本 `1.1.0`；GitHub 仓库 `ByteRK/dsh-workspace-preset-memory`。
- 每个工作区记住最近一次新建对话实际使用的 Agent 预设；普通 `session.create` 未携带 `agentPreset` 时注入该工作区的记忆，没有记忆则使用全局默认并在成功后记忆默认值。
- 没有 Client 插件、界面、配置项、命令、Remote 接口或清除入口。
- 纯 ESM JavaScript，无运行时依赖、无构建步骤；唯一导入的 Node 内置模块是 `node:async_hooks`。
- 目标与验证运行时是 DSH `0.4.0-rc.1`；`engines.dsh` 为 `^0.4.0-rc.1`，`engines.node` 跟随 DSH 0.4 为 `^24.22.3 || >=26.13.1`。0.3.x 不再声明兼容：DSH 0.4 起目录不再决定工作区归属，本实现按新的会话归属语义工作。

## 文件地图

| 路径 | 作用 |
| --- | --- |
| `index.js` | Host 入口：导出 `inject`、`apply`；实现存储、包装 `session.create`、事件监听与清理 |
| `package.json` | 包清单：版本、`files`、`exports`、`engines.dsh`、`dsh.bundle.patch` |
| `cordis.patch.yml` | 向 profile 插入 Host 行：`id: workspace-preset-memory`、`name: 'dsh-workspace-preset-memory'` |
| `locale/zh.json`、`locale/en.json` | 插件管理器显示的中文/英文 `meta.title` 与 `meta.description`；不设 `meta.detail`，详情页回退到 README |
| `icon.svg` | 36×36 原创文件夹+书签图标，透明背景，无脚本/文字/外链 |
| `README.md` | 仅介绍装上后的收益，简洁口语化；不写完整规则、限制、安装、工程或实现 |
| `LICENSE` | MIT 协议 |
| `.agents/AGENTS.md` | 本文件：AI 代理了解项目、修改、安装、验证与发布的依据 |
| `tests/plugin.test.mjs` | 行为、并发、卸载、持久化、错误降级测试（Node 内置 test runner，无第三方依赖） |
| `tests/package.test.mjs` | manifest、exports、files、locale、图标、README、工作流静态检查 |
| `tests/support.mjs` | 自造的最小 DSH 测试替身（Cordis effect、事件、workspace 归属、preset、storage fixture） |
| `.github/workflows/checks.yml` | push `main` / PR：Node 24 上跑语法检查、测试、`npm pack --dry-run` |
| `.github/workflows/release.yml` | 推 `v*` 标签：校验标签与版本、测试，然后通过 npm Trusted Publishing（OIDC）执行 `npm publish` |
| `workspace-preset-memory-spec.md` | 原始开发需求（基于 0.3.0-rc.1 的历史参考文档，不进入 npm 包；0.4 适配以本文件与代码为准） |

`package.json` 的 `files` 只打包运行时和展示所需文件：`index.js`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`、`LICENSE`。新增运行时文件必须同步 `files` 和必要的 `exports`。`.agents/`、`tests/`、`.github/`、需求文档不进入 npm 包。

## 行为契约

- **优先级**：请求显式 `agentPreset` > 工作区记忆 > DSH 全局默认（`agentPresets.defaultId`，即 `selectedDefault ?? default`）。
- **工作区识别（DSH 0.4）**：
  - 请求带 `workspaceId` → `workspaceRegistry.get(id)`；找不到就不读写记忆。
  - 只有 `cwd` 不再把会话加入任何工作区，因此**不按目录推断、也不调用 `resolveByPath`**；仅带 `cwd` 的新会话不读写工作区记忆。
  - 请求未带 `workspaceId` 但带 `sessionId`（复用空白会话）→ 创建前用 `workspaceRegistry.resolveBySession(sessionId)` 读取该会话当前归属，有归属才使用该工作区记忆。
  - 创建成功后一律用 `workspaceRegistry.resolveBySession(result.sessionId)` 确认真实归属；只有真实归属存在才跟踪会话、写记忆。`workspaceId` 与 `cwd` 同时出现时原样交给 Host 拒绝。
  - 归属查询抛错、返回无 id 或缺少 `resolveBySession` 都按“无归属”处理，不得阻断创建。
- **普通创建**：请求 `agentPreset === undefined` 且成功返回 `result.agentPreset` → 若会话归属某个工作区，跟踪会话并记住实际生效的预设。
- **显式创建**：请求带 `agentPreset` → 按原样交给 Host；成功结果若归属某个工作区仍记入 `tracked`，但本次不写记忆。
- **预设切换**：监听 `agent-preset/selected`，仅当事件里的会话在 `tracked` 中且预设值变化时，用 `resolveBySession(sessionId)` 查询它**当前**所属工作区并更新该工作区记忆（会话在创建后被移到别的工作区，就更新新的工作区）；已被移出所有工作区则只更新 tracked 中已知的预设值、不写记忆。DSH 自身保证首轮后不可改选。
- **失效自愈**：注入前 `await ctx.agentPresets.resolve(id)`，只有 `broken === undefined` 才可用；抛错或 `broken !== undefined` 都回退默认；成功返回后按普通创建写回实际预设。
- **存储失败**：打开、加载、写入失败只 `logger.warn`，不抛给调用方；内存值继续生效。存储失败时 `unit` 可能为 `undefined`。

## 生效范围（用户可见，也是实现契约）

- **覆盖**：Web GUI 的普通新建会话（侧栏新建、工作区行新建、快捷键等，最终都走带 `workspaceId` 的 `session.create`）；复用仍归属某个工作区的空白会话的普通创建请求；自动化任务等通过 `session.create` 指定 `workspaceId` 的创建流程；其他客户端经 `session.create` 指定 `workspaceId` 的创建流程。
- **不影响**：仅带 `cwd` 且不属于任何工作区的新会话（DSH 0.4 起目录不决定工作区归属，本插件不读取也不写入任何工作区记忆）；已有会话的恢复（继续使用各自记录的预设）；`session.fork` 与子代理（继承父会话的预设版本）；显式 `agentPreset` 的创建（只影响该次会话、不写记忆）；直接调用 `ctx.agents.create` 的路径，以及任何不经过 `session.create` 的流程。
- **工作区识别**：具体规则见上一节。README 不必写工作区识别细节；`workspaceId`、`resolveBySession`、归属查询失败降级等实现细节写在这里，不写进 README。

## 用户可见语义与限制（事实清单）

完整事实如下；README 只从中提炼典型收益，不用逐条列出。

- 按工作区各记一份最近一次新建对话实际使用的预设；新工作区第一次普通新建使用全局默认，成功后记住**实际生效**的预设（`result.agentPreset`）；之后修改全局默认不会回溯已有记忆。要用新的全局默认，在某个可用空白会话上选择一次即可。
- 普通新建未携带 `agentPreset` 时才注入记忆；请求显式携带 `agentPreset` 时按请求运行，本次创建与它内部复用空白会话触发的切换都不写记忆。优先级：请求显式 `agentPreset` > 工作区记忆 > 全局默认。
- 任意一个经本插件记录、仍可改选的空白会话改选预设，都会更新它当前所属工作区的记忆，不限于最近新建的那个；首轮后 DSH 自身会锁定预设。会话被移出所有工作区后，改选不再更新任何工作区记忆。
- 仅带 `cwd` 的独立会话不属于任何工作区，不会自动套用同目录工作区的记忆，也不会改写它；要使用工作区记忆，请从工作区新建会话（Host 会带 `workspaceId`）。
- 不补录插件启用前已打开、且之后没有经过本插件 `session.create` 入口的旧空白会话；旧空白会话之后若在新建流程中被成功复用并归属某个工作区，就开始被追踪。
- 删除工作区不会清理记忆；没有清除记忆的动作、命令、界面或配置入口。
- 存储打开/加载/写入失败只记警告，继续使用内存值；未落盘的更新在 DSH 或插件重载后可能丢失。持久化正常时记忆跨重启、插件重载、禁用再启用保留。
- 停用或卸载后新建会话不再读取本插件记忆，已保存记录不删除，重新启用继续使用；只支持纯 Host 环境：没有 Client 代码、设置页或 Remote 接口，也不增加界面、命令、设置项或配置项。
- 不发起模型请求、不向外部上传数据；仅在本机保存「`workspaceId → presetId`」对应关系。
- 兼容性：目标 `engines.dsh` 为 `^0.4.0-rc.1`，已在 `0.4.0-rc.1` 安装并激活；实现依托 DSH 0.4.x 的 `session.create` 包装、`workspaceRegistry.resolveBySession` 与会话归属、`agent-preset/selected` 事件和存储 KV 接口。DSH 未来若调整这些机制，需要回归验证并可能更新插件。不再声明支持 0.3.x。

## `index.js` 实现要点

- `inject = ['sessionController', 'agentPresets', 'workspaceRegistry', 'storage']`。`apply` 是 `async`，Cordis 4 会等待它完成。
- **关闭副作用边界**：`memory: Map<workspaceId, presetId>`；`revisions: Map<workspaceId, number>` 用于检测创建期间的并发更新；`tracked: Map<sessionId, { preset }>` 仅记录经本入口成功创建/复用、且当时归属某个工作区的会话及其已知预设；`suppress: AsyncLocalStorage` 在显式创建期间屏蔽内部选择事件；`writes: Promise` 是串行写链；`closing` 在卸载开始时置位。
- **工作区归属辅助**：`workspaceForRequest(ctx, request)` 按 `workspaceId → get`、否则 `sessionId → resolveBySession` 的顺序取工作区，明确忽略 `cwd`；`workspaceOfSession(ctx, sessionId)` 只在 `resolveBySession` 可用时调用它。两者都捕获异常、校验非空 `id`，失败返回 `undefined`。
- **启动**：从 `ctx.storage.backend` 找后端，优先 `json`，否则顺序取第一个有合法 `kv.open` 的后端；打开 unit `workspace_preset_memory`（version 1，table `workspace_presets`，`hasGlobal: false`，不设 `layout`），`loadAll()` 后只收非空字符串值。没有后端或打开/加载失败则警告并退化为纯内存；加载失败要关闭已打开的句柄。所有存储初始化完成之后才安装包装，保证首个创建能看到已加载的记忆。
- **包装方式**：取 `ctx.sessionController` 的原型与 `create` 的原始属性描述符，用 `Object.defineProperty` 在原原型上替换为 `wrappedCreate`。`Reflect.apply(originalCreate, this, [next])` 保留 Gateway 的服务调用接收者（Gateway 每次调用都会 `Reflect.get(callReceiver, 'create')`）。注入时创建请求浅拷贝，不修改调用方对象。
- **显式抑制**：原 `create` 调用始终跑在 `suppress.run({ explicit }, ...)` 中。DSH 复用空白会话时会在内部触发 `agent-preset/selected`，ALS 让显式创建的内部切换不更新记忆；正常创建保留该事件更新路径。
- **并发保护**：`wrappedCreate` 在任何 `await` 之前快照 `new Map(revisions)`；原 create 返回后用 `workspaceOfSession(result.sessionId)` 取实际归属；只有在归属存在、未显式请求、且该工作区当前 revision 与快照一致时才按结果写记忆。用户在创建进行中改选了别的已记录空白会话时，新选择保留，旧创建结果不覆盖。`tracked` 仍更新为返回结果的实际预设。
- **持久化**：`remember` 同步更新 `memory`（值相同直接跳过）和 revision，再排队；写链每个任务先检查当前记忆仍是该值（被新值取代就跳过），调用 `unit.putRecord('workspace_presets', workspaceId, presetId)`，失败被链尾 `.catch` 警告吞掉。不要并发调用 `putRecord`。
- **安装**：原型替换和两个 `ctx.on` 监听在 `ctx.effect(() => install(), ...)` 的 execute 中同步安装；返回的 `cleanup` 归 Cordis effect 所有。`install` 中途失败要回滚并关闭存储。
- **卸载顺序**：`closing = true` → 还原原型 → 注销两个监听 → `tracked.clear()` → `await writes` → `await unit.close()`（失败只警告）→ 重复调用幂等。排队中的旧写仍要执行（不要在写任务里用 `closing` 跳过）；新的 `remember` 才被 `closing` 挡住。
- **多包装互操作**：还原前检查当前描述符的 `value` 是否仍是 `wrappedCreate`，是才恢复原描述符；如果别的插件在本插件之后又包装了 `create`，保留对方的包装。已卸载实例的旧 `wrappedCreate` 引用一律直接 `Reflect.apply(originalCreate, ...)` 透传。
- **异步取消路径**：在 `presetIsUsable` 的健康检查和原 `create` 的 `await` 之后都要检查 `closing`；已开始卸载时用原请求透传、不注入、不跟踪、不写记忆。工作区归属查询是同步的，不需要额外的取消分支。不要把这些检查删掉。
- `apply` 不导出额外内容；插件没有 `Config`，不要为了动态记忆引入配置 schema。

## README 写作约定

- README 只写装上这个插件以后能带来什么：简洁、口语化，开头一两句说清收益，再用几条短好处补充；口吻参考 [dsh-peak-valley](https://github.com/dmscode/dsh-peak-valley)，但更短，不展开完整规则、限制、兼容性或生效范围。
- 不写安装/卸载步骤、服务或 API 名称、工作区识别实现、存储格式、工程、测试、发布流程；这些只属于本文件。不要在 README 写 `session.create`、`session.fork`、`agentPreset`、`selectedDefault`、`workspaceId`、`cwd`、`ctx.agents.create`、`workspace_preset_memory` 等实现标识符。
- [tests/package.test.mjs](../tests/package.test.mjs) 会断言 README 保持简短收益介绍、不含安装与实现信息，且完整规则和安装/工程信息留在本文件；改 README 文案或本文件章节时要同步更新该测试。行为变化时先改 `index.js`/测试，再同步本文件与 README。

## 测试与验证

无依赖、无构建步骤，不需要 `npm install`。在仓库根目录：

```bash
npm run check        # node --check index.js
npm test             # node --test，发现 tests/*.test.mjs
npm pack --dry-run   # 核对 files 白名单与实际打包文件
```

- `tests/support.mjs` 用内存 KV fixture 模拟单句柄、`loadAll`、串行记录数与 `close`；`createTestbed` 用每次新建的 `TestSessionController` 原型、假事件总线、可注入失败的 storage、可门控的 preset 解析，以及带 `sessionIds` 归属、`resolveBySession`、`moveSession`/`detachSession` 的假工作区注册表。它不运行真实 Cordis。
- 现有用例覆盖：首次默认与默认记忆、任意已记录空白会话改选、改选按当前工作区归属更新、显式创建/显式复用（含异步内部选择）、普通复用、工作区隔离、仅 `cwd` 不读写工作区记忆、`cwd` 复用工作区空白会话、未知工作区与归属查询抛错、缺失与损坏预设自愈、写失败、写串行与过期值跳过、打开/加载失败降级、后端选择、未跟踪/已释放会话、卸载还原与刷盘、卸载与健康检查/原 create 两个 await 交错、创建被拒绝、并发改选不被旧创建覆盖、多包装互操作、禁用再启用持久化、非法落盘值过滤、请求拷贝与 `this` 保持、监听注册失败回滚。2026-12-29 当前 34 项在本地 Node `22.20.0` 与 DSH 自带 Node `24.22.3` 上均通过。
- 2026-12-29 已用 `ELECTRON_RUN_AS_NODE=1` 运行 `DSH_NODE_EXECUTABLE`（DSH 0.4.0-rc.1 自带 Node `24.22.3`）完成真实 Cordis 4.3 烟测：从安装目录导入 `@deepseek-ai/cordis` 与本地 `index.js`，提供假服务后确认 `await root.plugin(plugin)` 完成、`SessionController.prototype.create` 被包装、普通创建收到注入、改选写入存储、显式创建不改记忆、仅 `cwd` 创建不注入、`await fiber.dispose()` 后原型恢复并关闭存储。这项烟测依赖本机安装路径，未放进 CI。
- 当前限制：2026-12-29 用 `plugin_manager` 确认插件行 `include:workspace-preset-memory` 为 `enabled: true / fiberPhase: active`，但未在真实 Web GUI 中完成端到端创建/改选、胶囊显示、重启后读取或插件管理器渲染验证。报告验证结果时区分单测、Cordis 烟测、实际安装状态与未验证项。

## 安装、重载与发布

### 用户安装与卸载

- GUI 安装：**设置 → 插件 → 添加插件 → 安装第三方插件**，在 **包名或地址** 中填入 npm 包名 `dsh-workspace-preset-memory`、仓库绝对目录（本地开发），或本地 `npm pack` 生成的 `.tgz` 绝对路径；安装后在已安装插件列表确认 **工作区预设记忆** 已启用，无需额外配置。
- 停用或卸载：在已安装插件列表关闭 **工作区预设记忆** 即停用，卸载使用该列表的卸载操作。之后的新建会话不再读取本插件记忆，已经保存的记录不会被删除，重新启用后会继续使用；插件只支持纯 Host 环境，不包含 Client 代码、设置页或 Remote 接口。

### 本地验证与发布

- 本地验证安装：`plugin_manager` `action: install_bundle`、`target` 为仓库绝对目录；不要手改 profile 的 `package.json` 或 `cordis.patch.yml`。在已安装插件列表中，该插件行的 `entryId` 为 `include:workspace-preset-memory`（`patchId: workspace-preset-memory`）。改文件后用 `set_plugin enabled: true` 重组使其重新加载；`install_bundle` 对已安装 spec 返回 `already-installed`，不重载。
- 本仓库此前通过绝对路径 `install_bundle` 以 junction 链接挂进 DSH Desktop profile（`node_modules/dsh-workspace-preset-memory` → 本仓库）。**不要把这种链接安装原地更新成 npm 版本**：2026-12-25 发布 1.0.1 后插件管理器执行 `pnpm add dsh-workspace-preset-memory` 时，pnpm 在替换 junction 时顺着链接删掉了仓库的 `.git` 关键文件和 `.agents/`，随后因 `EPERM ... rename ..._tmp_... -> ...dsh-workspace-preset-memory` 失败回滚，并把插件从 profile 依赖与 bundles 中移除。恢复方式是从 origin 重新克隆、换回完整 `.git` 并取回 `.agents/AGENTS.md`（之后 `git fsck` 通过、工作树干净）。本地开发继续用绝对路径 `install_bundle`，但同一 profile 不要在链接上装同名 npm 版；要验证 npm 发布版，先重启 DSH、只删除该 junction 链接本身（不要递归删目标），再用 npm 包名安装到干净位置或独立 profile。故障后若 profile 仍残留指向本仓库的旧 junction 且依赖/bundles 已不含本插件，不要直接复用该链接。
- 2026-12-29 适配 DSH `0.4.0-rc.1`：版本升到 `1.1.0`；`engines.dsh` 改为 `^0.4.0-rc.1`，`engines.node` 改为 `^24.22.3 || >=26.13.1`；`index.js` 改为用 `workspaceRegistry.resolveBySession` 确认真实归属、忽略 `cwd` 推断，并相应更新测试与文档。当前 Desktop profile 原先装的是 npm `1.0.1` 实体副本，已通过 `remove_bundle` 卸载、再用 `install_bundle` 指向仓库绝对路径重装为 junction（profile 依赖为 `link:D:/HelloWorld/Ai/dsh-workspace-preset-memory`）；`list_plugins` 确认 `include:workspace-preset-memory` 为 `enabled: true / fiberPhase: active`。该 profile 现在是本地链接安装，后续不要按上文历史事故的方式直接安装/升级同名 npm 版本。同日已从 origin（`git@github.com:ByteRK/dsh-workspace-preset-memory.git`）重新克隆恢复完整 `.git` 元数据，`git fsck` 通过；适配改动已提交到 `main`，npm 发布状态见下文发布记录。
- **Checks**：push `main` 或 PR 在 Node 24 上跑 `npm run check`、`npm test`、`npm pack --dry-run`；同 ref 并发取消旧运行。
- **发布**：推 `v*` 标签触发 `release.yml`（与参考项目 `dsh-conversation-cost` 一致）。它在 Node 24、`registry.npmjs.org` 上先校验 `v${package.json.version}` 与标签一致并跑测试，再执行 `npm publish`。使用 npm Trusted Publishing（OIDC，`permissions.id-token: write`），不依赖长期 npm token，也不上传 GitHub Release 资产。
- **首次发布/Trusted Publishing**：包尚不存在时 OIDC 还不能用，需要先在本机登录 npm 后手动执行 `npm publish --access public`。发布成功后在 npmjs.com 的 `dsh-workspace-preset-memory` → **Settings → Trusted publishing** 添加 GitHub Actions：Organization or user `ByteRK`、Repository `dsh-workspace-preset-memory`、Workflow filename `release.yml`、Environment 留空，并勾选 `Allow npm publish`（已同时开启 `npm stage publish`、`npm dist-tag`）。之后改版本、推送 main、创建并推送对应 `v<version>` 标签即可自动发布；实际 CI 是否成功还取决于 GitHub 仓库与 npm 设置。**没有 `npm publish` 权限时，工作流会在 `npm publish` 阶段返回 `403 OIDC permission denied for this action`（provenance 仍会签名）；改权限后直接 `gh run rerun <run-id> --failed` 即可，不用重推标签。**
- 本地 npm 配置的默认 registry 是镜像，发布时显式使用 `--registry=https://registry.npmjs.org` 或确保 npmrc 指向 npmjs。2026-12-25 本机 npm 配置修复后已完成首次发布：npm 上 `dsh-workspace-preset-memory@1.0.0` 已存在，`gitHead` 为 `d0c634ae53e659d3c8bee87ca35f0dcd83f8ef91`，本地 `npm pack` 的 shasum 与 integrity 与已发布 tarball 一致。后续发版请更新版本号，并确认 npm 包的 Trusted Publisher 指向本仓库的 `release.yml` 后再推对应的 `v<version>` 标签。
- 2026-12-25 发布 `1.0.1`（精简 README、项目指引迁入 `.agents/AGENTS.md`）：标签 `v1.0.1` → commit `57642599ba152dc2e788d158e65d539f97b2ab12`。首次 run `51707259406` 在 `npm publish` 收到 `403 OIDC permission denied for this action`；在 npmjs.com 给 Trusted Publisher 勾选 `npm publish`、`npm stage publish`、`npm dist-tag` 后重跑同一 run 成功。npm `latest` 为 `1.0.1`，`gitHead` 与标签一致；shasum `6ae3941b71321c8b1b9d9c59c1900b0f5159dbd7`、integrity `sha512-TLQj1xO+I9tUK3+2q7P7vHtTnalPervYzb94yB0tU20O7DK4T9egGBb7xf7Zko5sd3jYh8xPTfNfCedPpRKrhQ==` 与本地 `npm pack` 一致。npm 返回成功时包可能仍在处理（“Your package is being processed and may take a few minutes”），要等几分钟再用 registry 或 `npm view --prefer-online` 确认版本、`latest` 与 `gitHead`。
- 2026-12-29 发布 `1.1.0`（适配 DSH `0.4.0-rc.1`）：标签 `v1.1.0` → commit `515b01eaa857a09ba35167377efb48fafbd3e370`；push tag 触发 `Publish to npm` run `52470789695` 成功（语法检查、34 项测试、标签/版本校验、`npm publish` 全通过），main 的 Checks run `52470782408` 成功。npm 官方 registry 的 `latest` 为 `1.1.0`，`gitHead` 与发布提交一致；shasum `d62646a1f4c23bcdf3fdb8f1c2aa1c057a7a4db7`、integrity `sha512-DK3NEBq2qKM9ig4lCeldQWHT3hmRPIEW3Gw7sjWgLtwp09U6IBXLpQ8QvUH+t7PXr63Bpv0rEB+9dlvevDtk5A==` 与本地 `npm pack` 一致。发布日志显示 npm 先返回“being processed”，约半分钟后 `npm view --prefer-online` 已可查到该版本。
- 展示资源元数据不设 `meta.detail`，详情页回退到 README；若以后添加详情图，要按 dsh-doc 的 `plugin-details.md` 同步声明 `meta.detail` 并更新 `files` 与测试。
