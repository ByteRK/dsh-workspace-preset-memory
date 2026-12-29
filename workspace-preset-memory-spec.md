# 工作区预设记忆（Workspace Preset Memory）开发规格

- 状态：已实现；已适配 DSH `0.4.0-rc.1`（本文件保留 `0.3.0-rc.1` 原始规格；0.4 起的工作区归属、`cwd` 语义变化以及当前接口约定以 `.agents/AGENTS.md`、代码与测试为准）
- 目标 DSH 版本（原始规格）：`0.3.0-rc.1`（源码检出 `E:\dsh`）
- 交付形态：一个纯 Host bundle（无 Client 插件、无界面）
- 本文档同时是需求说明与技术方案，可以直接交给开发者/另一个 AI 实现

## 1. 命名

| 项 | 值 |
| --- | --- |
| 中文名 | 工作区预设记忆 |
| 英文名 | Workspace preset memory |
| npm 包名 | `@local/dsh-workspace-preset-memory` |
| Loader row id | `workspace-preset-memory` |
| Host 插件入口 | `index.js`（导出 `inject`、`apply`） |
| 存储 unit 名 | `workspace_preset_memory` |
| 存储表名 | `workspace_presets` |

## 2. 需求

### 2.1 核心行为

- **REQ-1 按工作区记忆**：为每个 Workspace 记住“最近一次新建对话所使用的 Agent 预设”。
- **REQ-2 新建时注入**：通过 `session.create` 在某个 Workspace 新建对话、且请求没有携带 `agentPreset` 时：
  1. 该 Workspace 有有效记忆 → 使用记忆的预设；
  2. 没有记忆 → 使用 DSH 现有的全局默认（`agentPresets` 的 `selectedDefault ?? default`）。
- **REQ-3 写入记忆的时机**：
  1. **普通新建成功**：`session.create` 请求未携带 `agentPreset` 且创建成功 → 记录返回结果中实际生效的预设（`result.agentPreset`）。工作区第一次创建时记录的是当时的全局默认值。
  2. **用户在空白会话中改选**：会话仍为空白（未开始首轮）时，用户通过预设选择按钮改选预设 → 用新预设更新该会话所属工作区的记忆。
  3. **显式预设创建不更新记忆**：`session.create` 请求显式携带 `agentPreset`（例如 Cordis 入口的特化流程）时，该会话按显式预设运行，但本次创建以及它在创建过程中触发的任何预设切换都**不写入**记忆。
- **REQ-4 优先级**：请求显式 `agentPreset` > 工作区记忆 > 全局默认。
- **REQ-5 工作区识别**：
  - 请求带 `workspaceId` → 以该 Workspace 的 id 为键；
  - 请求只带 `cwd` → 用 `workspaceRegistry.resolveByPath(cwd)` 找到对应 Workspace，以它的 id 为键；
  - 找不到 Workspace 或路径解析失败 → 本次不做记忆读写，交给原始 `session.create`。
- **REQ-6 记忆失效时降级**：记忆的预设不存在、已卸载或激活失败（`broken`）时，不注入该预设，回退到全局默认；会话创建必须成功。成功后按 REQ-3.1 记录实际生效的全局默认，从而自愈。
- **REQ-7 持久化**：记忆跨 DSH 重启、插件重新加载保留；相同工作区后续新建会话可继续使用。存储读写失败不得导致会话创建或预设选择失败，只记录警告并继续用内存值。
- **REQ-8 加载/卸载**：插件卸载或禁用时必须还原被包装的 `sessionController.create`、注销事件监听、刷盘并关闭存储句柄；DSH 原有行为完全恢复。
- **REQ-9 不加界面/操作**：**不增加**清除记忆的动作或命令；不增加配置项、设置页、工作区右键菜单、Client 插件或 Remote 接口。安装后直接生效。

### 2.2 生效范围

覆盖：

- Web GUI 的新建会话（侧栏新建、工作区行新建、快捷键、`uiWorkspace.startSession/connectWorkspace` 等），它们最终都调用 `session.create`；
- 复用空白会话的创建请求；
- 自动化任务等通过 `session.create` 指定 Workspace 的创建流程；
- 任何其他客户端经 `session.create`（带 `workspaceId` 或可匹配的 `cwd`）新建会话。

不影响：

- 已开始或已结束的会话恢复（继续使用其记录的预设）；
- `session.fork`、子代理（子代理继承父的预设版本）；
- 显式指定预设的创建请求（只影响该次会话，不写记忆）；
- 直接调用 `ctx.agents.create` 创建会话的路径（如部分 CLI / headless / SDK），以及任何不经过 `session.create` 的流程；
- 插件启用之前已经存在的会话，其后续改选不会被本插件追踪（见 §2.3）。

### 2.3 已知语义与限制（需在交付说明中写明）

1. **全局默认变化不回溯**：某工作区第一次普通新建成功后，它的记忆就被写入。之后修改全局默认，不会改变已有记忆的工作区；用户想改用新的全局默认，只需在该工作区的新建空白会话上选择一次该预设（选择事件会更新记忆）。
2. **显式创建不改记忆**：特化入口（如 Cordis 入口）显式创建的会话使用其指定预设，但记忆保持原值。
3. **任意空白会话改选都更新**：不只限于“该工作区最近创建的那个会话”，在该工作区任意仍可改选的空白会话上改选预设，都会更新该工作区记忆。
4. **不追踪插件启用前/绕过入口的会话**：只有通过本插件包装的 `session.create` 创建、并被记录的会话，其后续改选才会更新记忆。插件启用前创建的旧空白会话，后续改选不会更新记忆（可接受，不做额外补录）。
5. **删除工作区不清理存储**：留下的条目无害，不做清理动作。
6. **首次没有记忆**：新工作区第一次普通新建使用全局默认，并把该默认值记为记忆。

## 3. 当前 DSH 机制事实（实现依据，版本 `0.3.0-rc.1`）

- 默认预设是全局的：`AgentPresetRegistry.defaultId` = `config.selectedDefault ?? config.default`；`resolve()` 在未指定 id 时使用它。见 `E:\dsh\packages\preset\agent-preset-registry\src\index.ts` L97-L108、L247。
- `session.create` 请求类型为 `SessionCreateRequest { workspaceId?, cwd?, sessionId?, agentPreset? }`，不传 `agentPreset` 时由 Host 解析默认。见 `E:\dsh\packages\api\session-controller\src\types.ts` L211-L220、`commands.ts` L119-L158。
- `SessionController.create(request)` 在 `E:\dsh\packages\api\session-controller\src\index.ts` L238-L241 委托给 `this.commands.create(request)`。
- 新建会话时 `agentPreset` 写入 Session header（`agent.ts` L445-L453）；空白会话改选通过 `agentPresets.select()` 追加 `agent-preset/selected` 事件并重新组合（registry `index.ts` L403-L422）。
- `agentPresets.select()` 在会话开始首轮后被锁定（`agent-preset/locked`）；首轮前可改选。投影 `agentPreset` 初始化自 header，因此新建时已写入 header 的会话不会在首轮再自动追加选择事件。见 `E:\dsh\packages\preset\agent-preset-registry\src\session.ts`。
- Registry 会把日志里的 `agent-preset/selected` 转为 Context 事件：
  `ctx.on('agent-preset/selected', (sessionId, agentPreset) => ...)`，声明在 `E:\dsh\packages\preset\agent-preset-registry\src\types.ts` L86-L97，触发处在 `src/index.ts` L77-L79。
- Gateway 每次远程调用都会重新按方法名从服务实例取方法（`Reflect.get(callReceiver, implementation)`），所以替换服务原型上的 `create` 方法会被远程 `session.create` 调用采用。见 `E:\dsh\packages\api\gateway\src\index.ts` L835-L837。
- Workspace 记录只有 id/path/title/createdAt/updatedAt/sessionIds，没有预设字段。`WorkspaceRegistry.get(id)`、`resolveByPath(path)` 可用；`resolveByPath` 要求“已存在的绝对路径”，路径缺失时会抛错（要捕获）。见 `E:\dsh\packages\workspace\workspace\src\index.ts` L649-L662。
- 预设可用性检查：`await ctx.agentPresets.resolve(id)` 返回 `{ id, broken? }`；不存在/损坏会抛 `RemoteError`（`agent-preset/not-found`、`agent-preset/invalid`）。见 registry `src/index.ts` L242-L254。
- 存储：base 组合已挂载 `storage` 服务、`json` 后端（root 为 `dshHomePath('storages')`）和 `storage-domain`。宿主插件可通过 `ctx.storage.backend.get('json')` 拿到后端，用其 `kv` 面 `open(descriptor)` 得到 `KvUnit`（`loadAll()` / `putRecord()` / `close()`）。相同的 unit 同一时间只能有一个打开句柄。见 `E:\dsh\packages\bundle\base\cordis.patch.yml` L189-L204、`E:\dsh\packages\storage\storage\README.md`、`storage/src/backend.ts`（`UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/`）。
- 插件规范参考（开发前务必阅读，按其中要求完成显示资源）：
  `E:\dsh\packages\preset\agent-preset\skills\dsh-doc\references\host-plugin.md`、
  `plugin-development.md`、`dsh-version.md`。运行版本为 `0.3.0-rc.1`。

## 4. 技术方案

### 4.1 Bundle 结构

工作区里新建一个目录作为 bundle（如 `workspace-preset-memory/`），纯 ESM JavaScript，无需构建步骤、无运行时依赖（只用 `node:async_hooks`），结构示例：

```
workspace-preset-memory/
  package.json
  cordis.patch.yml
  index.js
  icon.svg
  locale/zh.json
  locale/en.json
  docs/DETAIL.md        # 或 README.md，按 dsh-doc host-plugin.md 的要求
```

`package.json` 示例：

```json
{
  "name": "@local/dsh-workspace-preset-memory",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "files": ["index.js", "cordis.patch.yml", "locale", "icon.svg", "docs"],
  "engines": { "dsh": "^0.3.0-rc.1" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

`cordis.patch.yml`：

```yaml
- insert:
    - id: workspace-preset-memory
      name: '@local/dsh-workspace-preset-memory'
```

显示资源：按 `dsh-doc` 的 `host-plugin.md` 补齐 `locale/zh.json`、`locale/en.json` 的 `meta.title` / `meta.description`、原创图标，必要时补详情文档；客户端没有界面，但插件管理器仍会显示这些信息。

`index.js` 导出：

```js
export const inject = ['sessionController', 'agentPresets', 'workspaceRegistry', 'storage']
export function apply(ctx, config) { /* 见下 */ }
```

### 4.2 内部状态

- `memory: Map<workspaceId, presetId>`：工作区 → 记忆的预设。写入时同步更新内存，再排队持久化。
- `tracked: Map<sessionId, { workspaceId: string, preset: string }>`：仅记录经本插件包装的 `session.create` 成功创建的会话，`preset` 为该会话当前已知的实际预设（创建结果或后续选择事件）。用于把改选事件归到正确的工作区，并避免无来源事件干扰记忆。
- `suppress: AsyncLocalStorage`（`node:async_hooks`）：在“显式 `agentPreset` 创建”期间置位，使该次创建内部触发的 `agent-preset/selected` 事件不更新记忆。
- `writes: Promise`：串行持久化写链，保证不会并发调用 `putRecord`。

### 4.3 持久化

- 启动时：从 `ctx.storage.backend` 找后端，优先 `json`，否则取第一个提供 `kv` 的后端；没有可用后端则退化为仅内存（记录警告）。
- 打开 unit：

  ```js
  const unit = await backend.kv.open({
    name: 'workspace_preset_memory',
    version: 1,
    tables: ['workspace_presets'],
    hasGlobal: false,
  })
  ```

  不指定 `layout`（默认 single 布局），键为 `workspaceId`，值为预设 id 字符串。
- 启动时 `loadAll()`，把 `tables.workspace_presets` 中值为非空字符串的条目装入 `memory`；格式不符的条目忽略。
- 写入：`unit.putRecord('workspace_presets', workspaceId, presetId)`。通过 `writes` 链串行执行；失败只记 `ctx.logger.warn`，不向上抛。写入前若 `memory` 值没变化则跳过。
- 卸载时：等待 `writes` 链结算，再 `await unit.close()`。如果 unit 打开失败（例如上一个句柄未关闭），记警告，退化为仅内存运行。
- 不要读写 profile 的 `cordis.patch.yml` 或 `package.json`；不要用插件配置保存动态记忆。

### 4.4 包装 `sessionController.create`

采用**原型方法包装**，因为 Cordis 的服务实例是带 Proxy 的 traceable 对象，直接给实例属性赋值的行为不够直观；而 Gateway 每次调用都会动态读取方法，改原型可以被采纳：

```js
const controller = ctx.sessionController
const prototype = Object.getPrototypeOf(controller)
const originalCreate = prototype.create
const originalDescriptor = Object.getOwnPropertyDescriptor(prototype, 'create')

const wrappedCreate = async function (request) {
  // this 是 Gateway 传入的调用接收者（绑定当前调用 Context 的 Service 视图）
  let workspace
  try {
    if (request.workspaceId !== undefined) {
      workspace = ctx.workspaceRegistry.get(request.workspaceId)
    } else if (request.cwd !== undefined) {
      workspace = await ctx.workspaceRegistry.resolveByPath(request.cwd)
    }
  } catch {
    workspace = undefined
  }

  const explicit = request.agentPreset !== undefined
  let next = request

  if (workspace !== undefined && !explicit) {
    const remembered = memory.get(workspace.id)
    if (remembered !== undefined) {
      const usable = await isUsable(ctx, remembered)
      if (usable) {
        next = { ...request, agentPreset: remembered }
      } else {
        ctx.logger.warn(
          `workspace-preset-memory: remembered preset "${remembered}" for workspace "${workspace.id}" is unavailable; using the default`,
        )
      }
    }
  }

  const result = await suppress.run({ explicit }, () => Reflect.apply(originalCreate, this, [next]))

  if (workspace !== undefined && result.agentPreset !== undefined) {
    tracked.set(result.sessionId, { workspaceId: workspace.id, preset: result.agentPreset })
    if (!explicit) remember(workspace.id, result.agentPreset)
  }
  return result
}

prototype.create = wrappedCreate
```

说明：

- `Reflect.apply(originalCreate, this, [next])` 保留 `this` 为 Gateway 的调用接收者，原方法内部的 `this.commands` 等正常解析；不要用箭头函数包装。
- 不要修改传入的 `request` 对象，注入时创建浅拷贝。
- `isUsable(ctx, id)`：

  ```js
  async function isUsable(ctx, id) {
    try {
      const preset = await ctx.agentPresets.resolve(id)
      return preset.broken === undefined
    } catch {
      return false
    }
  }
  ```

- 只有 `request.agentPreset === undefined` 时才可能注入和写入记忆；显式请求只做 `tracked` 记录（用于之后用户主动改选），不改 `memory`。
- `remember(workspaceId, preset)` 同步更新 `memory`，再入队持久化。
- **卸载还原**：用保存的属性描述符还原原型方法：

  ```js
  Object.defineProperty(prototype, 'create', originalDescriptor)
  ```

  还原在 `ctx.effect` 的清理函数里完成，并确保只执行一次。

### 4.5 选择事件更新记忆

```js
ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
  if (suppress.getStore()?.explicit === true) return
  const entry = tracked.get(sessionId)
  if (entry === undefined) return
  if (entry.preset === agentPreset) return
  entry.preset = agentPreset
  remember(entry.workspaceId, agentPreset)
})

ctx.on('session/disposed', (session) => {
  tracked.delete(session.id)
})
```

- 事件签名来自 `agent-preset-registry` 的 Context Events 声明，见 §3。
- 只有被 `tracked` 的会话才更新记忆；插件启用前的旧会话、绕过 `session.create` 的会话忽略。
- 显式创建内部（复用空白会话时 Host 会调用 `agentPresets.select`）触发的事件由 `suppress` 屏蔽，避免违反 REQ-3.3。
- 用户通过界面预设选择按钮改选时，`agentPresets.select` 追加事件 → 命中 `tracked` 的条目 → 更新工作区记忆。空白会话的改选不限于“最近创建的那个”，符合 §2.3 第 3 条。

### 4.6 资源生命周期与清理

全部安装动作放在 `apply` 内并通过 `ctx.effect` 拥有：

1. 注册 unit 打开/加载逻辑（可 await，失败降级）；
2. 安装原型包装；
3. 注册 `agent-preset/selected`、`session/disposed` 监听；
4. 清理函数（按逆序或安全顺序）：还原原型方法 → 取消监听（`ctx.on` 返回的 disposer 或 context effect 自动处理）→ 刷写并关闭 unit。

建议 `apply` 用 `async function apply`，先打开/加载存储，成功或降级后再安装包装，确保包装生效前 `memory` 已加载。若 `apply` 不能是异步（需验证 Cordis 行为），用同步安装 + 内部 async 初始化并在包装函数里 `await ready`，但要保证首轮创建前完成加载。

## 5. 验收测试清单

安装：在工作区建立 bundle 后，用 `plugin_manager` `action: install_bundle`、`target` 为 bundle 绝对目录；不要手改 profile。验证：

1. **首次默认**：工作区 A 无记忆，普通新建会话 → 使用全局默认，且记忆被写入。
2. **默认记住**：A 中再次新建 → 仍为同一预设。
3. **用户改选**：在 A 的空白会话上通过预设选择（如界面上的预设胶囊）改为 P → 下一次新建会话 → P。
4. **显式不改记忆**：通过 `session.create`（或 Cordis 入口）显式传 `agentPreset: Q` 创建 → 该会话使用 Q，A 的记忆仍为 P；下一次普通新建仍为 P。
5. **显式复用空白**：显式指定 Q 复用 A 的空白会话 → 该会话变为 Q，记忆仍为 P。
6. **普通复用空白**：不指定预设复用 A 的空白会话 → 按记忆 P。
7. **工作区隔离**：工作区 B 的创建不影响 A 的记忆，反之亦然。
8. **cwd 创建**：用 `cwd` 指向已注册工作区路径、不传 `workspaceId` 创建 → 能正确读写同一工作区的记忆；未注册目录不做记忆逻辑。
9. **持久化**：重启/重载 DSH 或禁用再启用插件后，记忆仍在，新建仍生效。
10. **失效自愈**：把记忆改成不存在或损坏的预设（或卸载该预设所属 bundle）→ 新建会话不会失败，回退全局默认，并把实际预设写回记忆。
11. **范围不变**：已有会话恢复、`session.fork`、子代理继承父预设均不受影响。
12. **卸载还原**：禁用插件后新建会话不再注入记忆；`sessionController.create` 还原；插件重新启用后恢复功能。
13. **无清除入口**：插件没有新增菜单项、命令或配置项。
14. **界面显示**：新建空白会话后，预设胶囊/标签显示实际注入的预设（非全局默认）。

验证手段：安装后用 `cordis_inspect`/远程调用检查 Session 的 `agentPreset` 投影或创建返回的 `agentPreset`；在 Web GUI 中实际新建两次验证；检查 storage 下的 `workspace_preset_memory` 文件与插件日志。未实际验证的项目要在交付说明中明确列出。

## 6. 交付要求与约束

- 只交付一个插件 bundle；**不修改 DSH 核心**，不手写 profile 的 `package.json`/`cordis.patch.yml`，安装通过 `plugin_manager` 完成。
- 无 Client 代码、无 UI、无配置 schema、无清除动作/命令。
- 实现前先加载 `dsh-doc` 技能，并遵循 `host-plugin.md`、`plugin-development.md`、`dsh-version.md` 的显示资源与版本声明要求（`engines.dsh` 使用运行版本 `^0.3.0-rc.1`）。
- 代码保持纯 ESM、无第三方依赖、带必要注释；JSON/YAML manifest 必须可被插件管理器识别。
- 完成安装后按第 5 节逐项验证，报告：bundle 目录、安装/激活结果、每项验证结果、未验证项与已知限制（尤其 §2.3）。
- 本方案依赖包装 `sessionController` 服务原型上的 `create`（Gateway 当前每次调用动态取方法）；若未来 DSH 升级改变这一机制，需要回归并按需调整实现或向上游申请 hook。测试代码中应至少覆盖“卸载后还原”和“显式创建不写记忆”。
