import assert from 'node:assert/strict'

export function tick() {
  return new Promise(resolve => setImmediate(resolve))
}

export async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for condition')
}

/**
 * In-memory stand-in for a single JSON KV unit. It mirrors the parts of the
 * backend contract the plugin relies on: one live handle, snapshot loads,
 * serialized record upserts and durable close.
 * @param {object} [options] - Failure injection and initial stored records.
 * @returns {object} Storage fixture with both the backend and observable state.
 */
export function createStorageFixture(options = {}) {
  const records = new Map(Object.entries(options.initial ?? {}))
  const events = []
  const descriptors = []
  const handles = []
  let open = false
  let closedCount = 0
  let putCount = 0
  let activePuts = 0
  let maxConcurrentPuts = 0
  let putHandler = options.putRecord

  const backend = {
    async close() {
      events.push('backend-close')
    },
    kv: {
      async open(descriptor) {
        descriptors.push(descriptor)
        events.push('open')
        if (options.openError !== undefined) throw options.openError
        if (open) throw new Error(`unit '${descriptor.name}' is already open`)
        open = true
        const state = { closed: false }
        const unit = {
          async loadAll() {
            events.push('load')
            if (state.closed) throw new Error('unit is closed')
            if (options.loadError !== undefined) throw options.loadError
            return {
              tables: { workspace_presets: Object.fromEntries(records) },
              global: null,
            }
          },
          async putRecord(table, key, value) {
            if (state.closed) throw new Error('unit is closed')
            assert.equal(table, 'workspace_presets')
            putCount += 1
            activePuts += 1
            maxConcurrentPuts = Math.max(maxConcurrentPuts, activePuts)
            events.push(`put-start:${key}=${value}`)
            try {
              if (putHandler !== undefined) {
                await putHandler({ table, key, value, count: putCount, unit })
              }
              records.set(key, value)
              events.push(`put-done:${key}=${value}`)
            } catch (error) {
              events.push(`put-fail:${key}=${value}`)
              throw error
            } finally {
              activePuts -= 1
            }
          },
          async close() {
            if (state.closed) return
            state.closed = true
            open = false
            closedCount += 1
            events.push('close')
            if (options.closeError !== undefined) throw options.closeError
          },
        }
        handles.push(unit)
        return unit
      },
    },
  }

  const storage = {
    backend: {
      names: () => ['json'],
      get(name) {
        if (name !== 'json') throw new Error(`storage backend '${name}' is not registered`)
        return backend
      },
    },
  }

  return {
    storage,
    backend,
    records,
    events,
    descriptors,
    handles,
    get closedCount() { return closedCount },
    get putCount() { return putCount },
    get maxConcurrentPuts() { return maxConcurrentPuts },
    get isOpen() { return open },
    setPutHandler(handler) { putHandler = handler },
  }
}

/**
 * Build a small fake DSH Host around one fresh SessionController prototype.
 * The default create implementation behaves like the real Session service for
 * the two pieces this plugin cares about: an omitted preset uses the global
 * default, and reusing a blank session selects a different requested preset
 * through an `agent-preset/selected` event before returning.
 * @param {object} [options] - Presets, workspaces, storage and handler overrides.
 * @returns {object} Testbed helpers.
 */
export function createTestbed(options = {}) {
  const presetDefinitions = {
    default: {},
    planning: {},
    writing: {},
    research: {},
    ...(options.presets ?? {}),
  }
  const presetCalls = []
  const warnings = []
  const listeners = new Map()
  const effects = []
  const workspaceLookups = []
  const cwdLookups = []
  const sessionLookups = []
  const workspaces = (options.workspaces ?? [
    { id: 'ws-a', path: 'C:/work/a' },
    { id: 'ws-b', path: 'C:/work/b' },
  ]).map(workspace => ({
    ...workspace,
    sessionIds: new Set(workspace.sessionIds ?? []),
  }))
  const workspaceById = new Map(workspaces.map(workspace => [workspace.id, workspace]))
  const workspaceByPath = new Map(workspaces.map(workspace => [workspace.path, workspace.id]))
  const storageFixture = options.storageFixture ?? createStorageFixture()
  const storage = options.storage ?? storageFixture.storage

  function emit(event, ...args) {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      listener(...args)
    }
  }

  let currentDefault = options.defaultPreset ?? 'default'
  let sessionSequence = 0
  const blankPresets = new Map()

  async function defaultHandler(request) {
    const preset = request?.agentPreset ?? currentDefault
    let sessionId = request?.sessionId
    if (sessionId === undefined) {
      sessionId = `session-${++sessionSequence}`
      blankPresets.set(sessionId, preset)
    } else if (!blankPresets.has(sessionId)) {
      blankPresets.set(sessionId, preset)
    } else {
      if (blankPresets.get(sessionId) !== preset) {
        emit('agent-preset/selected', sessionId, preset)
      }
      blankPresets.set(sessionId, preset)
    }
    if (request?.workspaceId !== undefined) {
      const workspace = workspaceById.get(request.workspaceId)
      if (workspace !== undefined) workspace.sessionIds.add(sessionId)
    }
    return { sessionId, agentPreset: preset }
  }

  const handler = options.handler ?? defaultHandler

  class TestSessionController {
    constructor() {
      this.calls = []
      this.handler = handler
    }

    async create(request) {
      this.calls.push(request)
      return this.handler.call(this, request)
    }
  }

  const controller = new TestSessionController()
  const prototype = Object.getPrototypeOf(controller)
  const originalCreate = prototype.create

  let disposeTask
  const ctx = {
    sessionController: controller,
    agentPresets: {
      async resolve(id) {
        presetCalls.push(id)
        if (options.resolvePreset !== undefined) {
          return options.resolvePreset(id, presetDefinitions)
        }
        if (!Object.prototype.hasOwnProperty.call(presetDefinitions, id)) {
          const error = new Error(`Unknown agent preset: ${id}`)
          error.code = 'agent-preset/not-found'
          throw error
        }
        return { id, ...presetDefinitions[id] }
      },
    },
    workspaceRegistry: {
      get(id) {
        workspaceLookups.push(id)
        return workspaceById.get(id)
      },
      async resolveByPath(path) {
        cwdLookups.push(path)
        if (options.resolveByPath !== undefined) {
          return options.resolveByPath(path, workspaceById)
        }
        const id = workspaceByPath.get(path)
        return id === undefined ? undefined : workspaceById.get(id)
      },
      resolveBySession(sessionId) {
        sessionLookups.push(sessionId)
        if (options.resolveBySession !== undefined) {
          return options.resolveBySession(sessionId, workspaceById)
        }
        for (const workspace of workspaceById.values()) {
          if (workspace.sessionIds.has(sessionId)) return workspace
        }
        return undefined
      },
    },
    storage,
    logger: {
      warn(...args) {
        warnings.push(args.map(arg => arg instanceof Error ? arg.message : String(arg)).join(' '))
      },
    },
    effect(execute) {
      const cleanup = execute()
      let spent = false
      effects.push(async () => {
        if (spent) return
        spent = true
        if (typeof cleanup === 'function') await cleanup()
      })
      return cleanup
    },
    on(event, listener) {
      let set = listeners.get(event)
      if (set === undefined) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => set.delete(listener)
    },
  }

  async function dispose() {
    if (disposeTask !== undefined) return disposeTask
    disposeTask = (async () => {
      for (const cleanup of [...effects].reverse()) await cleanup()
    })()
    return disposeTask
  }

  return {
    ctx,
    controller,
    prototype,
    originalCreate,
    storageFixture,
    presetCalls,
    warnings,
    workspaceLookups,
    cwdLookups,
    sessionLookups,
    emit,
    dispose,
    applyPlugin() {
      return import('../index.js').then(({ apply }) => apply(ctx))
    },
    selectPreset(sessionId, preset) {
      emit('agent-preset/selected', sessionId, preset)
    },
    disposeSession(sessionId) {
      emit('session/disposed', { id: sessionId })
    },
    moveSession(sessionId, workspaceId) {
      for (const workspace of workspaceById.values()) workspace.sessionIds.delete(sessionId)
      const workspace = workspaceById.get(workspaceId)
      if (workspace === undefined) throw new Error(`unknown workspace: ${workspaceId}`)
      workspace.sessionIds.add(sessionId)
    },
    detachSession(sessionId) {
      for (const workspace of workspaceById.values()) workspace.sessionIds.delete(sessionId)
    },
    setDefaultPreset(preset) {
      currentDefault = preset
    },
    listenerCount() {
      let count = 0
      for (const set of listeners.values()) count += set.size
      return count
    },
  }
}
