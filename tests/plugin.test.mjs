import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, inject } from '../index.js'
import { createStorageFixture, createTestbed, tick, waitUntil } from './support.mjs'

const UNIT_DESCRIPTOR = {
  name: 'workspace_preset_memory',
  version: 1,
  tables: ['workspace_presets'],
  hasGlobal: false,
}

test('exports the host contract with the required service injections', () => {
  assert.deepEqual(inject, ['sessionController', 'agentPresets', 'workspaceRegistry', 'storage'])
  assert.equal(typeof apply, 'function')
})

test('first ordinary create uses the global default and remembers it for later creates', async () => {
  const tb = createTestbed()
  try {
    await tb.applyPlugin()
    assert.deepEqual(tb.storageFixture.descriptors, [UNIT_DESCRIPTOR])

    const firstRequest = Object.freeze({ workspaceId: 'ws-a' })
    const first = await tb.controller.create(firstRequest)
    assert.deepEqual(first, { sessionId: 'session-1', agentPreset: 'default' })
    assert.equal(tb.controller.calls[0], firstRequest)
    await waitUntil(() => tb.storageFixture.records.get('ws-a') === 'default')
    assert.equal(tb.storageFixture.putCount, 1)

    const secondRequest = { workspaceId: 'ws-a' }
    const second = await tb.controller.create(secondRequest)
    assert.equal(second.agentPreset, 'default')
    assert.deepEqual(tb.controller.calls[1], { workspaceId: 'ws-a', agentPreset: 'default' })
    assert.notEqual(tb.controller.calls[1], secondRequest)
    assert.equal(secondRequest.agentPreset, undefined)
    assert.equal('agentPreset' in secondRequest, false)
    await tick()
    assert.equal(tb.storageFixture.putCount, 1)
  } finally {
    await tb.dispose()
  }
})

test('a preset selection on any tracked blank session updates memory for the next create', async () => {
  const tb = createTestbed()
  try {
    await tb.applyPlugin()
    const first = await tb.controller.create({ workspaceId: 'ws-a' })
    const second = await tb.controller.create({ workspaceId: 'ws-a' })

    tb.selectPreset(first.sessionId, 'planning')
    await waitUntil(() => tb.storageFixture.records.get('ws-a') === 'planning')
    const third = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.deepEqual(tb.controller.calls[2], { workspaceId: 'ws-a', agentPreset: 'planning' })
    assert.equal(third.agentPreset, 'planning')

    tb.selectPreset(second.sessionId, 'writing')
    await waitUntil(() => tb.storageFixture.records.get('ws-a') === 'writing')
    const fourth = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.deepEqual(tb.controller.calls[3], { workspaceId: 'ws-a', agentPreset: 'writing' })
    assert.equal(fourth.agentPreset, 'writing')

    const writesBefore = tb.storageFixture.putCount
    tb.selectPreset(second.sessionId, 'writing')
    tb.selectPreset(first.sessionId, 'writing')
    await tick()
    assert.equal(tb.storageFixture.putCount, writesBefore)
  } finally {
    await tb.dispose()
  }
})

test('explicit preset creation applies the requested preset without changing memory', async () => {
  const tb = createTestbed()
  try {
    await tb.applyPlugin()
    const first = await tb.controller.create({ workspaceId: 'ws-a' })
    await waitUntil(() => tb.storageFixture.records.get('ws-a') === 'default')

    const explicitRequest = { workspaceId: 'ws-a', agentPreset: 'research' }
    const explicit = await tb.controller.create(explicitRequest)
    assert.equal(explicit.agentPreset, 'research')
    assert.equal(tb.controller.calls[1], explicitRequest)
    assert.equal(tb.presetCalls.includes('research'), false)
    await tick()
    assert.equal(tb.storageFixture.records.get('ws-a'), 'default')

    const next = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(next.agentPreset, 'default')

    // An explicit-created blank session is still tracked for later user selections.
    assert.notEqual(explicit.sessionId, first.sessionId)
    tb.selectPreset(explicit.sessionId, 'writing')
    await waitUntil(() => tb.storageFixture.records.get('ws-a') === 'writing')
    const afterSelection = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(afterSelection.agentPreset, 'writing')
  } finally {
    await tb.dispose()
  }
})

test('explicit reuse of a blank session suppresses its internal selection event', async () => {
  const tb = createTestbed()
  try {
    await tb.applyPlugin()
    const first = await tb.controller.create({ workspaceId: 'ws-a' })
    await waitUntil(() => tb.storageFixture.records.get('ws-a') === 'default')

    const reused = await tb.controller.create({
      workspaceId: 'ws-a',
      sessionId: first.sessionId,
      agentPreset: 'research',
    })
    assert.equal(reused.sessionId, first.sessionId)
    assert.equal(reused.agentPreset, 'research')
    await tick()
    assert.equal(tb.storageFixture.records.get('ws-a'), 'default')
    assert.equal(tb.storageFixture.putCount, 1)

    const next = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(next.agentPreset, 'default')
    assert.notEqual(next.sessionId, first.sessionId)

    // The reused session's tracked preset is now research, so a real user
    // selection is detected as a change and does update the workspace.
    tb.selectPreset(first.sessionId, 'writing')
    await waitUntil(() => tb.storageFixture.records.get('ws-a') === 'writing')
    const afterSelection = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(afterSelection.agentPreset, 'writing')
  } finally {
    await tb.dispose()
  }
})

test('an explicit create suppresses selection events emitted asynchronously during reuse', async () => {
  let emit
  const handler = async function (request) {
    if (request.agentPreset === 'research') {
      await new Promise(resolve => setImmediate(resolve))
      emit('agent-preset/selected', 'session-explicit', 'research')
      return { sessionId: 'session-explicit', agentPreset: 'research' }
    }
    return { sessionId: 'session-normal', agentPreset: request.agentPreset ?? 'default' }
  }
  const fixture = createStorageFixture({ initial: { 'ws-a': 'default' } })
  const tb = createTestbed({ handler, storageFixture: fixture })
  emit = tb.emit
  try {
    await tb.applyPlugin()
    await tb.controller.create({ workspaceId: 'ws-a', agentPreset: 'research' })
    await tick()
    assert.equal(fixture.records.get('ws-a'), 'default')
    assert.equal(fixture.putCount, 0)

    const next = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(tb.controller.calls[1].agentPreset, 'default')
    assert.equal(next.agentPreset, 'default')
  } finally {
    await tb.dispose()
  }
})

test('ordinary reuse of a blank session injects the remembered preset and follows later selections', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    const first = await tb.controller.create({ workspaceId: 'ws-a', sessionId: 'blank-1' })
    assert.deepEqual(tb.controller.calls[0], {
      workspaceId: 'ws-a',
      sessionId: 'blank-1',
      agentPreset: 'planning',
    })
    assert.equal(first.agentPreset, 'planning')

    tb.selectPreset('blank-1', 'writing')
    await waitUntil(() => fixture.records.get('ws-a') === 'writing')
    const again = await tb.controller.create({ workspaceId: 'ws-a', sessionId: 'blank-1' })
    assert.deepEqual(tb.controller.calls[1], {
      workspaceId: 'ws-a',
      sessionId: 'blank-1',
      agentPreset: 'writing',
    })
    assert.equal(again.agentPreset, 'writing')
  } finally {
    await tb.dispose()
  }
})

test('workspaces keep independent memories and selections', async () => {
  const fixture = createStorageFixture()
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    const a = await tb.controller.create({ workspaceId: 'ws-a' })
    await waitUntil(() => fixture.records.get('ws-a') === 'default')
    tb.selectPreset(a.sessionId, 'planning')
    await waitUntil(() => fixture.records.get('ws-a') === 'planning')

    const b = await tb.controller.create({ workspaceId: 'ws-b' })
    assert.equal(b.agentPreset, 'default')
    await waitUntil(() => fixture.records.get('ws-b') === 'default')
    tb.selectPreset(b.sessionId, 'writing')
    await waitUntil(() => fixture.records.get('ws-b') === 'writing')

    const nextA = await tb.controller.create({ workspaceId: 'ws-a' })
    const nextB = await tb.controller.create({ workspaceId: 'ws-b' })
    assert.equal(nextA.agentPreset, 'planning')
    assert.equal(nextB.agentPreset, 'writing')
    assert.equal(fixture.records.get('ws-a'), 'planning')
    assert.equal(fixture.records.get('ws-b'), 'writing')
  } finally {
    await tb.dispose()
  }
})

test('a selection updates the workspace that currently accounts the session', async () => {
  const fixture = createStorageFixture()
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    const created = await tb.controller.create({ workspaceId: 'ws-a' })
    await waitUntil(() => fixture.records.get('ws-a') === 'default')

    tb.moveSession(created.sessionId, 'ws-b')
    tb.selectPreset(created.sessionId, 'planning')
    await waitUntil(() => fixture.records.get('ws-b') === 'planning')
    assert.equal(fixture.records.get('ws-a'), 'default')

    tb.detachSession(created.sessionId)
    tb.selectPreset(created.sessionId, 'writing')
    await tick()
    assert.equal(fixture.records.get('ws-b'), 'planning')
    assert.equal(fixture.records.get('ws-a'), 'default')
  } finally {
    await tb.dispose()
  }
})

test('cwd-only creates are not workspace members and neither read nor write workspace memory', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    const request = { cwd: 'C:/work/a' }
    const first = await tb.controller.create(request)
    assert.equal(first.agentPreset, 'default')
    assert.equal(tb.controller.calls[0], request)
    assert.deepEqual(tb.presetCalls, [])
    assert.deepEqual(tb.cwdLookups, [])
    tb.selectPreset(first.sessionId, 'writing')
    await tick()
    assert.equal(fixture.records.get('ws-a'), 'planning')
    assert.equal(fixture.putCount, 0)

    const outsideRequest = { cwd: 'C:/work/not-registered' }
    const outside = await tb.controller.create(outsideRequest)
    assert.equal(tb.controller.calls[1], outsideRequest)
    assert.equal(outside.agentPreset, 'default')
    await tick()
    assert.equal(fixture.records.get('ws-a'), 'planning')
    assert.equal(fixture.putCount, 0)
  } finally {
    await tb.dispose()
  }
})

test('reusing a workspace-owned blank session through cwd still reads and updates that workspace', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({
    storageFixture: fixture,
    workspaces: [
      { id: 'ws-a', path: 'C:/work/a', sessionIds: ['blank-1'] },
      { id: 'ws-b', path: 'C:/work/b' },
    ],
  })
  try {
    await tb.applyPlugin()
    const first = await tb.controller.create({ cwd: 'C:/work/a', sessionId: 'blank-1' })
    assert.deepEqual(tb.controller.calls[0], {
      cwd: 'C:/work/a',
      sessionId: 'blank-1',
      agentPreset: 'planning',
    })
    assert.equal(first.agentPreset, 'planning')
    assert.deepEqual(tb.cwdLookups, [])
    assert.ok(tb.sessionLookups.includes('blank-1'))

    tb.selectPreset('blank-1', 'writing')
    await waitUntil(() => fixture.records.get('ws-a') === 'writing')
    const again = await tb.controller.create({ cwd: 'C:/work/a', sessionId: 'blank-1' })
    assert.equal(again.agentPreset, 'writing')
    assert.deepEqual(tb.controller.calls[1], {
      cwd: 'C:/work/a',
      sessionId: 'blank-1',
      agentPreset: 'writing',
    })
    assert.equal(fixture.records.get('ws-b'), undefined)
  } finally {
    await tb.dispose()
  }
})

test('unknown workspace ids and membership lookup failures bypass all memory logic', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const unknown = createTestbed({ storageFixture: fixture })
  try {
    await unknown.applyPlugin()
    const request = { workspaceId: 'ws-unknown' }
    const result = await unknown.controller.create(request)
    assert.equal(result.agentPreset, 'default')
    assert.equal(unknown.controller.calls[0], request)
    assert.deepEqual(unknown.presetCalls, [])
    assert.equal(fixture.records.get('ws-a'), 'planning')
    assert.equal(fixture.putCount, 0)
  } finally {
    await unknown.dispose()
  }

  const throwing = createTestbed({
    storageFixture: fixture,
    resolveBySession() {
      throw new Error('membership lookup failed')
    },
  })
  try {
    await throwing.applyPlugin()
    const request = { cwd: 'C:/work/a', sessionId: 'unowned-session' }
    const result = await throwing.controller.create(request)
    assert.equal(result.agentPreset, 'default')
    assert.equal(throwing.controller.calls[0], request)
    assert.deepEqual(throwing.presetCalls, [])
    assert.equal(fixture.putCount, 0)
    assert.equal(fixture.records.get('ws-a'), 'planning')
  } finally {
    await throwing.dispose()
  }
})

test('missing or broken remembered presets fall back to the default, warn, and self-heal', async () => {
  const fixture = createStorageFixture({
    initial: {
      'ws-a': 'deleted-preset',
      'ws-b': 'broken-preset',
      'ws-c': 'planning',
    },
  })
  const tb = createTestbed({
    presets: { 'broken-preset': { broken: 'activation failed' } },
    storageFixture: fixture,
    workspaces: [
      { id: 'ws-a', path: 'C:/work/a' },
      { id: 'ws-b', path: 'C:/work/b' },
      { id: 'ws-c', path: 'C:/work/c' },
    ],
  })
  try {
    await tb.applyPlugin()
    const a = await tb.controller.create({ workspaceId: 'ws-a' })
    const b = await tb.controller.create({ workspaceId: 'ws-b' })
    const c = await tb.controller.create({ workspaceId: 'ws-c' })
    assert.equal(a.agentPreset, 'default')
    assert.equal(b.agentPreset, 'default')
    assert.equal(c.agentPreset, 'planning')
    assert.equal(tb.controller.calls[0].agentPreset, undefined)
    assert.equal(tb.controller.calls[1].agentPreset, undefined)
    assert.equal(tb.controller.calls[2].agentPreset, 'planning')

    await waitUntil(() => fixture.records.get('ws-a') === 'default'
      && fixture.records.get('ws-b') === 'default')
    assert.equal(fixture.records.get('ws-c'), 'planning')

    const warningText = tb.warnings.join('\n')
    assert.match(warningText, /remembered preset "deleted-preset" for workspace "ws-a" is unavailable; using the default/)
    assert.match(warningText, /remembered preset "broken-preset" for workspace "ws-b" is unavailable; using the default/)

    const healed = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(healed.agentPreset, 'default')
    assert.deepEqual(tb.controller.calls[3], { workspaceId: 'ws-a', agentPreset: 'default' })
  } finally {
    await tb.dispose()
  }
})

test('a selection made while an ordinary create is in flight is not overwritten by the stale result', async () => {
  let holdPlanning = false
  let markResolveStarted
  let releaseResolve
  const resolveStarted = new Promise(resolve => { markResolveStarted = resolve })
  const resolveGate = new Promise(resolve => { releaseResolve = resolve })
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({
    storageFixture: fixture,
    async resolvePreset(id, definitions) {
      if (id === 'planning' && holdPlanning) {
        holdPlanning = false
        markResolveStarted()
        await resolveGate
      }
      if (!Object.prototype.hasOwnProperty.call(definitions, id)) {
        throw new Error(`Unknown agent preset: ${id}`)
      }
      return { id, ...definitions[id] }
    },
  })
  try {
    await tb.applyPlugin()
    const first = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(first.agentPreset, 'planning')

    holdPlanning = true
    const pending = tb.controller.create({ workspaceId: 'ws-a' })
    await resolveStarted
    tb.selectPreset(first.sessionId, 'writing')
    await waitUntil(() => fixture.records.get('ws-a') === 'writing')

    releaseResolve()
    const stale = await pending
    assert.equal(stale.agentPreset, 'planning')
    await tick()
    assert.equal(fixture.records.get('ws-a'), 'writing')
    assert.equal(fixture.putCount, 1)

    const next = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.deepEqual(tb.controller.calls[2], { workspaceId: 'ws-a', agentPreset: 'writing' })
    assert.equal(next.agentPreset, 'writing')
  } finally {
    releaseResolve()
    await tb.dispose()
  }
})

test('a rejected create neither tracks its session nor changes memory', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({
    storageFixture: fixture,
    async handler(request) {
      if (request.sessionId === 'failing-session') throw new Error('create failed')
      return { sessionId: request.sessionId ?? 'session-next', agentPreset: request.agentPreset ?? 'default' }
    },
  })
  try {
    await tb.applyPlugin()
    await assert.rejects(
      tb.controller.create({ workspaceId: 'ws-a', sessionId: 'failing-session' }),
      /create failed/,
    )
    tb.selectPreset('failing-session', 'writing')
    await tick()
    assert.equal(fixture.putCount, 0)
    assert.equal(fixture.records.get('ws-a'), 'planning')

    const next = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.deepEqual(tb.controller.calls[1], { workspaceId: 'ws-a', agentPreset: 'planning' })
    assert.equal(next.agentPreset, 'planning')
  } finally {
    await tb.dispose()
  }
})

test('a storage write failure warns but leaves memory effective and persistence usable', async () => {
  const fixture = createStorageFixture()
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    let failFirst = true
    fixture.setPutHandler(async () => {
      if (failFirst) {
        failFirst = false
        throw new Error('disk full')
      }
    })

    const first = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(first.agentPreset, 'default')
    await waitUntil(() => tb.warnings.some(line => line.includes('disk full')))
    assert.equal(fixture.records.has('ws-a'), false)
    assert.match(tb.warnings.join('\n'), /failed to save preset "default" for workspace "ws-a".*disk full/)

    // The failed disk write did not discard the in-memory memory.
    const second = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(tb.controller.calls[1].agentPreset, 'default')
    assert.equal(second.agentPreset, 'default')

    tb.selectPreset(first.sessionId, 'planning')
    await waitUntil(() => fixture.records.get('ws-a') === 'planning')
    const third = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(third.agentPreset, 'planning')
  } finally {
    await tb.dispose()
  }
})

test('writes are serialized and superseded values are skipped', async () => {
  const fixture = createStorageFixture()
  const tb = createTestbed({ storageFixture: fixture })
  try {
    fixture.setPutHandler(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
    })
    await tb.applyPlugin()
    const first = await tb.controller.create({ workspaceId: 'ws-a' })
    await waitUntil(() => fixture.putCount >= 1)

    tb.selectPreset(first.sessionId, 'planning')
    tb.selectPreset(first.sessionId, 'writing')
    tb.selectPreset(first.sessionId, 'research')
    await waitUntil(() => fixture.records.get('ws-a') === 'research')
    assert.equal(fixture.maxConcurrentPuts, 1)
    assert.equal(fixture.putCount, 2)

    const writesBefore = fixture.putCount
    const next = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.deepEqual(tb.controller.calls[1], { workspaceId: 'ws-a', agentPreset: 'research' })
    assert.equal(next.agentPreset, 'research')
    await tick()
    assert.equal(fixture.putCount, writesBefore)
  } finally {
    await tb.dispose()
  }
})

test('storage open and load failures degrade to memory-only with a warning', async () => {
  const openFixture = createStorageFixture({ openError: new Error('unit is busy') })
  const openTb = createTestbed({ storageFixture: openFixture })
  try {
    await openTb.applyPlugin()
    assert.match(openTb.warnings.join('\n'), /failed to open storage; using memory only.*unit is busy/)
    const first = await openTb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(first.agentPreset, 'default')
    openTb.selectPreset(first.sessionId, 'planning')
    await tick()
    const second = await openTb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(second.agentPreset, 'planning')
    assert.equal(openFixture.records.size, 0)
  } finally {
    await openTb.dispose()
  }

  const loadFixture = createStorageFixture({ loadError: new Error('corrupt unit') })
  const loadTb = createTestbed({ storageFixture: loadFixture })
  try {
    await loadTb.applyPlugin()
    assert.match(loadTb.warnings.join('\n'), /failed to load storage; using memory only.*corrupt unit/)
    assert.equal(loadFixture.closedCount, 1)
    assert.equal(loadFixture.isOpen, false)
    const created = await loadTb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(created.agentPreset, 'default')
  } finally {
    await loadTb.dispose()
  }
  assert.equal(loadFixture.closedCount, 1)

  const noBackendTb = createTestbed({
    storage: {
      backend: {
        names: () => [],
        get() {
          throw new Error('no backend')
        },
      },
    },
  })
  try {
    await noBackendTb.applyPlugin()
    assert.match(noBackendTb.warnings.join('\n'), /no KV storage backend is available; using memory only/)
    const created = await noBackendTb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(created.agentPreset, 'default')
  } finally {
    await noBackendTb.dispose()
  }
})

test('storage backend selection prefers json, then falls back to the first backend with kv', async () => {
  const preferFixture = createStorageFixture()
  const alphaCalls = []
  const alpha = {
    kv: {
      async open() {
        alphaCalls.push('open')
        throw new Error('alpha must not be selected')
      },
    },
    async close() {},
  }
  const prefer = createTestbed({
    storageFixture: preferFixture,
    storage: {
      backend: {
        names: () => ['alpha', 'json'],
        get(name) {
          if (name === 'json') return preferFixture.backend
          if (name === 'alpha') return alpha
          throw new Error(`unexpected backend ${name}`)
        },
      },
    },
  })
  try {
    await prefer.applyPlugin()
    assert.equal(preferFixture.descriptors.length, 1)
    assert.deepEqual(alphaCalls, [])
  } finally {
    await prefer.dispose()
  }

  const fallbackFixture = createStorageFixture()
  const fallback = createTestbed({
    storageFixture: fallbackFixture,
    storage: {
      backend: {
        names: () => ['plain', 'custom'],
        get(name) {
          if (name === 'plain') return { async close() {} }
          if (name === 'custom') return fallbackFixture.backend
          throw new Error(`unexpected backend ${name}`)
        },
      },
    },
  })
  try {
    await fallback.applyPlugin()
    assert.equal(fallbackFixture.descriptors.length, 1)
  } finally {
    await fallback.dispose()
  }
})

test('selection events for untracked or disposed sessions are ignored', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    tb.selectPreset('foreign-session', 'writing')
    await tick()
    assert.equal(fixture.putCount, 0)

    const created = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(tb.controller.calls[0].agentPreset, 'planning')
    tb.disposeSession(created.sessionId)
    tb.selectPreset(created.sessionId, 'writing')
    await tick()
    assert.equal(fixture.putCount, 0)
    assert.equal(fixture.records.get('ws-a'), 'planning')
    const next = await tb.controller.create({ workspaceId: 'ws-a' })
    assert.equal(next.agentPreset, 'planning')
  } finally {
    await tb.dispose()
  }
})

test('unload restores the method, removes listeners, drains writes, closes storage, and is idempotent', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({ storageFixture: fixture })
  let release
  let markStarted
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { markStarted = resolve })
  fixture.setPutHandler(async () => {
    markStarted()
    await gate
  })

  await tb.applyPlugin()
  const created = await tb.controller.create({ workspaceId: 'ws-a' })
  assert.equal(created.agentPreset, 'planning')
  tb.selectPreset(created.sessionId, 'writing')
  await started

  const savedWrappedCreate = tb.controller.create
  const disposing = tb.dispose()
  // Restoration and listener removal happen before cleanup waits for disk I/O.
  assert.equal(Object.getOwnPropertyDescriptor(tb.prototype, 'create').value, tb.originalCreate)
  assert.equal(tb.listenerCount(), 0)
  assert.equal(fixture.closedCount, 0)
  assert.equal(fixture.events.includes('close'), false)

  release()
  await disposing
  assert.equal(fixture.closedCount, 1)
  assert.equal(fixture.records.get('ws-a'), 'writing')
  assert.ok(fixture.events.indexOf('put-done:ws-a=writing') < fixture.events.indexOf('close'))

  const eventCount = fixture.events.length
  tb.selectPreset(created.sessionId, 'research')
  await tick()
  assert.equal(fixture.events.length, eventCount)
  assert.equal(fixture.records.get('ws-a'), 'writing')

  // Even a previously captured wrapper reference delegates directly after unload.
  const directRequest = { workspaceId: 'ws-a' }
  const direct = await savedWrappedCreate.call(tb.controller, directRequest)
  assert.equal(direct.agentPreset, 'default')
  assert.equal(tb.controller.calls.at(-1), directRequest)

  await tb.dispose()
  assert.equal(fixture.closedCount, 1)
})

test('unload while checking a remembered preset passes the original request through', async () => {
  let markStarted
  let release
  const started = new Promise(resolve => { markStarted = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({
    storageFixture: fixture,
    async resolvePreset(id, definitions) {
      markStarted()
      await gate
      return { id, ...definitions[id] }
    },
  })
  try {
    await tb.applyPlugin()
    const pending = tb.controller.create({ workspaceId: 'ws-a' })
    await started
    const disposing = tb.dispose()
    release()
    await disposing

    const result = await pending
    assert.equal(result.agentPreset, 'default')
    assert.equal(tb.controller.calls[0].agentPreset, undefined)
    assert.deepEqual(tb.presetCalls, ['planning'])
    assert.equal(fixture.closedCount, 1)
    await tick()
    assert.equal(fixture.putCount, 0)
    assert.equal(fixture.records.get('ws-a'), 'planning')
  } finally {
    release()
    await tb.dispose()
  }
})

test('unload while the original create is pending neither tracks nor remembers its late result', async () => {
  let markStarted
  let release
  const started = new Promise(resolve => { markStarted = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const fixture = createStorageFixture()
  const tb = createTestbed({
    storageFixture: fixture,
    async handler(request) {
      markStarted()
      await gate
      return { sessionId: 'late-session', agentPreset: request.agentPreset ?? 'default' }
    },
  })
  try {
    await tb.applyPlugin()
    const pending = tb.controller.create({ workspaceId: 'ws-a' })
    await started
    const disposing = tb.dispose()
    release()
    await disposing

    const result = await pending
    assert.equal(result.agentPreset, 'default')
    assert.equal(tb.controller.calls[0].agentPreset, undefined)
    await tick()
    assert.equal(fixture.putCount, 0)
    assert.equal(fixture.records.size, 0)
    tb.selectPreset('late-session', 'planning')
    await tick()
    assert.equal(fixture.putCount, 0)
  } finally {
    release()
    await tb.dispose()
  }
})

test('unload preserves a wrapper that another plugin installed afterwards', async () => {
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    const ourWrapped = tb.controller.create
    const outerCalls = []
    const outerCreate = async function (request) {
      outerCalls.push(request)
      return Reflect.apply(ourWrapped, this, [request])
    }
    const descriptor = Object.getOwnPropertyDescriptor(tb.prototype, 'create')
    Object.defineProperty(tb.prototype, 'create', { ...descriptor, value: outerCreate })

    await tb.dispose()
    assert.equal(Object.getOwnPropertyDescriptor(tb.prototype, 'create').value, outerCreate)
    assert.equal(fixture.closedCount, 1)

    const request = { workspaceId: 'ws-a' }
    const result = await tb.controller.create(request)
    assert.equal(outerCalls.length, 1)
    assert.equal(tb.controller.calls.at(-1), request)
    assert.equal(result.agentPreset, 'default')
  } finally {
    await tb.dispose()
  }
})

test('memory persists across disable and re-enable and is loaded before the first create', async () => {
  const fixture = createStorageFixture()
  const first = createTestbed({ storageFixture: fixture })
  try {
    await first.applyPlugin()
    const created = await first.controller.create({ workspaceId: 'ws-a' })
    assert.equal(created.agentPreset, 'default')
    first.selectPreset(created.sessionId, 'planning')
    await waitUntil(() => fixture.records.get('ws-a') === 'planning')
  } finally {
    await first.dispose()
  }
  assert.equal(fixture.closedCount, 1)

  const second = createTestbed({ storageFixture: fixture })
  try {
    await second.applyPlugin()
    assert.equal(second.controller.calls.length, 0)
    const again = await second.controller.create({ workspaceId: 'ws-a' })
    assert.deepEqual(second.controller.calls[0], { workspaceId: 'ws-a', agentPreset: 'planning' })
    assert.equal(again.agentPreset, 'planning')
    assert.equal(fixture.putCount, 2)
  } finally {
    await second.dispose()
  }
  assert.equal(fixture.closedCount, 2)
})

test('stored entries with non-string or empty values are ignored on load', async () => {
  const fixture = createStorageFixture({
    initial: {
      'ws-a': 'planning',
      'ws-b': 'research',
      'ws-empty': '',
      'ws-number': 42,
      'ws-null': null,
      'ws-array': ['writing'],
    },
  })
  const tb = createTestbed({ storageFixture: fixture })
  try {
    await tb.applyPlugin()
    const a = await tb.controller.create({ workspaceId: 'ws-a' })
    const b = await tb.controller.create({ workspaceId: 'ws-b' })
    assert.equal(a.agentPreset, 'planning')
    assert.equal(b.agentPreset, 'research')
    assert.deepEqual(tb.presetCalls, ['planning', 'research'])
    assert.equal(fixture.putCount, 0)
  } finally {
    await tb.dispose()
  }
})

test('injected requests are copies and the original receiver is preserved for Gateway-style calls', async () => {
  let observedReceiver
  const handler = async function (request) {
    observedReceiver = this
    return { sessionId: 'receiver-session', agentPreset: request.agentPreset ?? 'default' }
  }
  const fixture = createStorageFixture({ initial: { 'ws-a': 'planning' } })
  const tb = createTestbed({ handler, storageFixture: fixture })
  try {
    await tb.applyPlugin()
    const request = Object.freeze({ workspaceId: 'ws-a' })
    const receiver = Object.create(tb.prototype)
    receiver.calls = []
    receiver.handler = tb.controller.handler

    const result = await receiver.create(request)
    assert.equal(observedReceiver, receiver)
    assert.deepEqual(receiver.calls, [{ workspaceId: 'ws-a', agentPreset: 'planning' }])
    assert.equal(result.agentPreset, 'planning')
    assert.equal(request.agentPreset, undefined)
  } finally {
    await tb.dispose()
  }
})

test('a listener registration failure rolls back the wrapper and closes storage', async () => {
  const fixture = createStorageFixture()
  const tb = createTestbed({ storageFixture: fixture })
  tb.ctx.on = () => {
    throw new Error('listener registration failed')
  }
  await assert.rejects(() => tb.applyPlugin(), /listener registration failed/)
  assert.equal(Object.getOwnPropertyDescriptor(tb.prototype, 'create').value, tb.originalCreate)
  assert.equal(fixture.closedCount, 1)
  assert.equal(fixture.isOpen, false)
})
