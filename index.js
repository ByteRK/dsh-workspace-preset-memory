/**
 * Host-only bundle that remembers the Agent preset last used for a new
 * conversation in each workspace. It wraps the Session service's
 * session.create so requests without an explicit agentPreset inherit that
 * workspace's memory, and listens for later preset selections on the blank
 * sessions it created.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export const inject = ['sessionController', 'agentPresets', 'workspaceRegistry', 'storage']

const PREFIX = 'workspace-preset-memory'
const UNIT_NAME = 'workspace_preset_memory'
const TABLE_NAME = 'workspace_presets'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Find the storage backend used for this plugin's KV unit. The JSON backend
 * is preferred; otherwise the first backend with a usable KV facet wins.
 * @param storage - The storage hub, if it has a usable backend registry.
 * @returns The selected backend, or undefined when no KV backend is available.
 */
function findStorageBackend(storage) {
  let registry
  try {
    registry = storage?.backend
  } catch {
    return undefined
  }
  if (registry === null || typeof registry !== 'object'
    || typeof registry.names !== 'function'
    || typeof registry.get !== 'function') {
    return undefined
  }

  let names
  try {
    names = registry.names()
  } catch {
    return undefined
  }
  if (!Array.isArray(names)) return undefined

  const ordered = names.includes('json') ? ['json', ...names.filter(name => name !== 'json')] : names
  for (const name of ordered) {
    try {
      const backend = registry.get(name)
      if (backend !== null && typeof backend === 'object'
        && backend.kv !== null && backend.kv !== undefined
        && typeof backend.kv.open === 'function') {
        return backend
      }
    } catch {
      // A broken or concurrently removed backend should not prevent trying the next one.
    }
  }
  return undefined
}

/**
 * Check that a remembered preset still resolves to a healthy registration.
 * @param ctx - Host plugin context providing agentPresets.
 * @param id - Remembered preset identity.
 * @returns Whether the preset can be injected into a create request.
 */
async function presetIsUsable(ctx, id) {
  try {
    const preset = await ctx.agentPresets.resolve(id)
    return preset !== null && preset !== undefined && preset.broken === undefined
  } catch {
    return false
  }
}

/**
 * Install the workspace preset memory service for the lifetime of this plugin.
 * Storage is opened and loaded before session.create is wrapped, so the first
 * created session already sees persisted memories. Storage failures are logged
 * and degrade to in-memory operation without blocking plugin activation.
 * @param ctx - Host plugin context with the injected services.
 */
export async function apply(ctx) {
  const memory = new Map()
  const revisions = new Map()
  const tracked = new Map()
  const suppress = new AsyncLocalStorage()
  let unit
  let writes = Promise.resolve()
  let closing = false
  let cleanupTask
  let wrappedInstalled = false
  let offSelected
  let offDisposed

  const warn = (message, error) => {
    const detail = error === undefined ? '' : `: ${errorMessage(error)}`
    try {
      ctx.logger?.warn?.(`${PREFIX}: ${message}${detail}`)
    } catch {
      // Logging must never turn a storage problem into a session failure.
    }
  }

  const controller = ctx.sessionController
  const prototype = controller === null || controller === undefined ? null : Object.getPrototypeOf(controller)
  const originalDescriptor = prototype === null ? undefined : Object.getOwnPropertyDescriptor(prototype, 'create')
  if (originalDescriptor === undefined || typeof originalDescriptor.value !== 'function') {
    throw new TypeError(`${PREFIX}: sessionController.create is not available on the service prototype`)
  }
  const originalCreate = originalDescriptor.value

  let backend
  try {
    backend = findStorageBackend(ctx.storage)
  } catch (error) {
    warn('failed to inspect storage backends; using memory only', error)
  }
  if (backend === undefined) {
    warn('no KV storage backend is available; using memory only')
  } else {
    let opened
    try {
      opened = await backend.kv.open({
        name: UNIT_NAME,
        version: 1,
        tables: [TABLE_NAME],
        hasGlobal: false,
      })
      if (opened === null || typeof opened !== 'object'
        || typeof opened.loadAll !== 'function'
        || typeof opened.putRecord !== 'function'
        || typeof opened.close !== 'function') {
        throw new TypeError('the KV backend returned an invalid unit')
      }
    } catch (error) {
      warn('failed to open storage; using memory only', error)
      opened = undefined
    }

    if (opened !== undefined) {
      try {
        const snapshot = await opened.loadAll()
        const records = isRecord(snapshot) && isRecord(snapshot.tables)
          ? snapshot.tables[TABLE_NAME]
          : undefined
        if (isRecord(records)) {
          for (const [workspaceId, presetId] of Object.entries(records)) {
            if (workspaceId.length > 0 && isNonEmptyString(presetId)) {
              memory.set(workspaceId, presetId)
            }
          }
        }
        unit = opened
      } catch (error) {
        warn('failed to load storage; using memory only', error)
        try {
          await opened.close()
        } catch (closeError) {
          warn('failed to close storage after a load failure', closeError)
        }
      }
    }
  }

  /**
   * Update memory first, then queue one serialized durable write. Repeated
   * values are no-ops, and a superseded queued value is not written.
   * @param workspaceId - Workspace whose preset is being updated.
   * @param presetId - Newly effective preset identity.
   */
  function remember(workspaceId, presetId) {
    if (closing || !isNonEmptyString(presetId)) return
    if (memory.get(workspaceId) === presetId) return
    memory.set(workspaceId, presetId)
    revisions.set(workspaceId, (revisions.get(workspaceId) ?? 0) + 1)

    const handle = unit
    if (handle === undefined) return
    writes = writes.then(async () => {
      if (unit !== handle) return
      if (memory.get(workspaceId) !== presetId) return
      await handle.putRecord(TABLE_NAME, workspaceId, presetId)
    }).catch((error) => {
      warn(`failed to save preset "${presetId}" for workspace "${workspaceId}"`, error)
    })
  }

  function onSelected(sessionId, agentPreset) {
    if (suppress.getStore()?.explicit === true) return
    const entry = tracked.get(sessionId)
    if (entry === undefined || entry.preset === agentPreset) return
    if (!isNonEmptyString(agentPreset)) return
    entry.preset = agentPreset
    remember(entry.workspaceId, agentPreset)
  }

  function onDisposed(session) {
    if (session !== null && typeof session === 'object') {
      tracked.delete(session.id)
    }
  }

  /**
   * Wrapped sessionController.create. `this` is deliberately preserved so a
   * Gateway call keeps its invocation-bound service view.
   */
  async function wrappedCreate(request) {
    if (closing) return Reflect.apply(originalCreate, this, [request])

    let workspace
    try {
      if (request?.workspaceId !== undefined) {
        workspace = ctx.workspaceRegistry.get(request.workspaceId)
      } else if (request?.cwd !== undefined) {
        workspace = await ctx.workspaceRegistry.resolveByPath(request.cwd)
      }
    } catch {
      workspace = undefined
    }
    if (!isRecord(workspace) || !isNonEmptyString(workspace.id)) {
      workspace = undefined
    }
    if (closing) return Reflect.apply(originalCreate, this, [request])

    const explicit = request?.agentPreset !== undefined
    let next = request
    let revisionAtDecision = 0
    if (workspace !== undefined && !explicit) {
      revisionAtDecision = revisions.get(workspace.id) ?? 0
      const remembered = memory.get(workspace.id)
      if (remembered !== undefined) {
        if (await presetIsUsable(ctx, remembered)) {
          next = { ...request, agentPreset: remembered }
        } else {
          warn(`remembered preset "${remembered}" for workspace "${workspace.id}" is unavailable; using the default`)
        }
      }
    }

    // A lookup above may have yielded to an unload. Do not inject a remembered
    // preset once this plugin has been disabled.
    if (closing) return Reflect.apply(originalCreate, this, [request])

    const result = await suppress.run({ explicit }, () => Reflect.apply(originalCreate, this, [next]))
    if (closing) return result
    if (workspace !== undefined && isRecord(result) && result.agentPreset !== undefined) {
      tracked.set(result.sessionId, { workspaceId: workspace.id, preset: result.agentPreset })
      // A preset selection can land while create is awaiting the original
      // service. In that case the newer memory wins over this stale decision.
      if (!explicit && (revisions.get(workspace.id) ?? 0) === revisionAtDecision) {
        remember(workspace.id, result.agentPreset)
      }
    }
    return result
  }

  function restoreCreate() {
    if (!wrappedInstalled) return
    wrappedInstalled = false
    const current = Object.getOwnPropertyDescriptor(prototype, 'create')
    if (current !== undefined && current.value === wrappedCreate) {
      Object.defineProperty(prototype, 'create', originalDescriptor)
    }
  }

  function cleanup() {
    if (cleanupTask !== undefined) return cleanupTask
    closing = true
    cleanupTask = (async () => {
      try {
        restoreCreate()
      } catch (error) {
        warn('failed to restore sessionController.create', error)
      }

      for (const off of [offDisposed, offSelected]) {
        if (typeof off !== 'function') continue
        try {
          off()
        } catch (error) {
          warn('failed to remove a session listener', error)
        }
      }
      offSelected = undefined
      offDisposed = undefined
      tracked.clear()

      await writes
      const handle = unit
      unit = undefined
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch (error) {
          warn('failed to close storage', error)
        }
      }
    })()
    return cleanupTask
  }

  function install() {
    Object.defineProperty(prototype, 'create', {
      ...originalDescriptor,
      value: wrappedCreate,
    })
    wrappedInstalled = true
    try {
      offSelected = ctx.on('agent-preset/selected', onSelected)
      offDisposed = ctx.on('session/disposed', onDisposed)
    } catch (error) {
      try {
        restoreCreate()
      } catch {
        // The outer cleanup below makes one more restoration attempt and logs failures.
      }
      throw error
    }
    return cleanup
  }

  try {
    ctx.effect(() => install(), `${PREFIX}: intercept session.create`)
  } catch (error) {
    await cleanup()
    throw error
  }
}
