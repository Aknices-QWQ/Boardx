// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { EdaSandboxPool, type EdaLease } from './eda-sandbox-pool.js'
import { SandboxCliError, type EdaInstance, type HostPressure, type SandboxDriver } from './eda-sandbox-windows.js'

class Driver implements SandboxDriver {
  readonly active = new Map<string, EdaInstance>()
  readonly names = ['fixture-one', 'fixture-two']
  pressure: HostPressure = { free: 9 * 1024 ** 3, commitFree: 12 * 1024 ** 3, cpu: 5 }
  async list() { return this.names }
  async configure(box: string) { assert.equal(this.active.has(box), false) }
  async processes(box: string) { return this.active.has(box) ? [{ pid: this.active.get(box)!.pid, parent: 0, name: 'lceda-pro', privateBytes: 1024 ** 3 }] : [] }
  async sample() { return this.pressure }
  async start(box: string, manifest: string) {
    assert.equal(this.active.has(box), false)
    const instance = { id: randomUUID(), pid: 100, project: createHash('sha256').update(dirname(manifest)).digest('hex'), manifest }
    this.active.set(box, instance)
    return instance
  }
  async verify(box: string, instance: EdaInstance) { if (this.active.get(box)?.id !== instance.id) throw new SandboxCliError('editor exited') }
  async invoke<T>(box: string, instance: EdaInstance, source: string) {
    await this.verify(box, instance)
    const file = join(dirname(instance.manifest), 'content')
    if (source !== 'read') await writeFile(file, source)
    return await readFile(file, 'utf8') as T
  }
  async clean(box: string, instance: EdaInstance) { await this.verify(box, instance) }
  async stop(box: string, instance: EdaInstance) { await this.verify(box, instance); this.active.delete(box) }
}

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'boardx-eda-pool-test-'))
  const source = join(base, 'source', 'test.eprj3')
  await mkdir(dirname(source))
  await writeFile(source, '{"format":"folder"}')
  await writeFile(join(dirname(source), 'content'), 'original')
  return { base, source, root: join(base, 'pool') }
}

test('serial workspace reuse, checkpoint, reopen, and fencing after Runtime restart', async () => {
  const { base, source, root } = await fixture()
  const driver = new Driver()
  const limits = { maxConcurrent: 1, idleSeconds: 1, waitSeconds: 15 }
  let pool = new EdaSandboxPool(root, driver, limits)
  const order: string[] = []
  let old: EdaLease | undefined
  try {
    const sessions = Array.from({ length: 7 }, (_, index) => `session-${index}`)
    for (const session of sessions) await pool.provision(session, source)
    await Promise.all(sessions.map(session => pool.use(session, async lease => {
      assert.equal(driver.active.size, 1)
      old ??= lease
      order.push(session)
      assert.equal(await lease.invoke('read'), 'original')
      assert.equal(await lease.invoke(session), session)
    })))
    assert.deepEqual(order, sessions)
    await assert.rejects(old!.invoke('stale write'), /过期/)
    await pool.close()
    pool = new EdaSandboxPool(root, driver, limits)
    const status = await pool.status()
    assert.ok(status.workspaces.every(workspace => workspace.checkpoint && workspace.checkedAt))
    await pool.use(sessions[0]!, async lease => assert.equal(await lease.invoke('read'), sessions[0]))
    assert.equal(await readFile(join(dirname(source), 'content'), 'utf8'), 'original')
  } finally { await pool.close(); await rm(base, { recursive: true, force: true }) }
})

test('cancellation, memory backpressure, and editor crash preserve the checkpoint', async () => {
  const { base, source, root } = await fixture()
  const driver = new Driver()
  driver.pressure.free = 1024 ** 3
  const pool = new EdaSandboxPool(root, driver, { maxConcurrent: 2, waitSeconds: 12, idleSeconds: 2 })
  try {
    const initial = await pool.provision('crash-test', source)
    const abort = new AbortController()
    const pending = pool.use('crash-test', async () => assert.fail('pressure allowed allocation'), abort.signal)
    await delay(50)
    assert.equal(driver.active.size, 0)
    abort.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    driver.pressure.free = 9 * 1024 ** 3
    await assert.rejects(pool.use('crash-test', async lease => {
      driver.active.delete(lease.sandbox)
      return lease.invoke('unconfirmed')
    }), /editor exited/)
    const status = await pool.status()
    const box = status.boxes.find(box => box.state === 'QUARANTINED')!
    assert.ok(box)
    assert.equal(pool.workspace('crash-test')!.checkpoint, initial.checkpoint)
    await pool.control(box.id, 'recover')
    await pool.use('crash-test', async lease => assert.equal(await lease.invoke('read'), 'original'))
  } finally { await pool.close(); await rm(base, { recursive: true, force: true }) }
})

test('a session registers and checkpoints its copy while another lease is busy', async () => {
  const { base, source, root } = await fixture()
  const driver = new Driver()
  const pool = new EdaSandboxPool(root, driver, { maxConcurrent: 1, waitSeconds: 12 })
  try {
    await pool.provision('current', source)
    await pool.use('current', async lease => {
      assert.equal(await lease.invoke('current saved edit'), 'current saved edit')
      const peer = await pool.provision('next', source)
      assert.ok(peer.staged && peer.checkpoint)
      const pending = join(root, 'isolated', 'pending-workspaces', peer.staged)
      assert.equal(await readFile(join(pending, 'project', 'content'), 'utf8'), 'original')
      assert.equal(await readFile(join(pending, 'revisions', peer.checkpoint, 'content'), 'utf8'), 'original')
      await assert.rejects(stat(dirname(pool.project('next')!.manifest)), { code: 'ENOENT' })
      assert.equal(driver.active.size, 1)
      assert.equal(driver.active.get(lease.sandbox)?.id, lease.instance.id)
      assert.equal(await lease.invoke('read'), 'current saved edit')
      await assert.rejects(pool.provision('next', source), /已有独立工作区/)
    })
    const checkpoint = pool.workspace('next')!.checkpoint
    await pool.use('next', async lease => {
      assert.equal(await lease.invoke('read'), 'original')
      assert.equal(pool.workspace('next')!.staged, undefined)
      assert.equal(pool.workspace('next')!.checkpoint, checkpoint)
    })
    await pool.use('current', async lease => assert.equal(await lease.invoke('read'), 'current saved edit'))
    assert.equal(await readFile(join(dirname(source), 'content'), 'utf8'), 'original')
  } finally { await pool.close(); await rm(base, { recursive: true, force: true }) }
})

test('a quarantined lease blocks publication only while its sandbox may have readers', async () => {
  const { base, source, root } = await fixture()
  const driver = new Driver()
  const pool = new EdaSandboxPool(root, driver, { maxConcurrent: 1, waitSeconds: 12 })
  try {
    await pool.provision('current', source)
    const box = await pool.use('current', async lease => lease.sandbox)
    await pool.control(box, 'quarantine')
    assert.ok((await pool.provision('next', source)).staged)
    assert.equal(driver.active.has(box), true)
    driver.active.delete(box) // Simulate process exit without clearing the quarantined lease.
    await pool.use('next', async lease => {
      assert.notEqual(lease.sandbox, box)
      assert.equal(await lease.invoke('read'), 'original')
    })
    const quarantined = (await pool.status()).boxes.find(entry => entry.id === box)
    assert.equal(quarantined?.state, 'QUARANTINED')
    assert.equal(quarantined?.lease?.session, 'current')
  } finally { await pool.close(); await rm(base, { recursive: true, force: true }) }
})

test('seven requests share two boxes, and a saved session can move to a different box', async () => {
  const { base, source, root } = await fixture()
  const driver = new Driver()
  const pool = new EdaSandboxPool(root, driver, { maxConcurrent: 2, waitSeconds: 25, idleSeconds: 30 })
  const sessions = Array.from({ length: 7 }, (_, i) => `worker-${i}`)
  const first = sessions[0]!
  let peak = 0
  let firstBox = ''
  try {
    for (const session of sessions) await pool.provision(session, source)
    await Promise.all(sessions.map(session => pool.use(session, async lease => {
      peak = Math.max(peak, driver.active.size)
      assert.equal(await lease.invoke('read'), 'original')
      assert.equal(await lease.invoke(session), session)
      if (session === first) { firstBox = lease.sandbox; await delay(9500) }
    })))
    assert.equal(peak, 2)
    for (const box of (await pool.status()).boxes) if (box.state === 'RUNNING') await pool.control(box.id, 'release')
    await pool.control(firstBox, 'quarantine')
    await pool.use(first, async lease => {
      assert.notEqual(lease.sandbox, firstBox)
      assert.equal(await lease.invoke('read'), first)
    })
  } finally { await pool.close(); await rm(base, { recursive: true, force: true }) }
})
