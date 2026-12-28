// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { EdaSandboxPool, type EdaLease } from './eda-sandbox-pool.js'
import { WindowsSandboxDriver } from './eda-sandbox-windows.js'

const fixture = resolve(process.argv[2] ?? '')
const count = Number(process.argv[3] ?? 7)
const sandboxCount = Number(process.argv[4] ?? 2)
if (!fixture.endsWith('.eprj3') || !Number.isSafeInteger(count) || count < 1 || count > 7 || ![1, 2].includes(sandboxCount)) {
  throw new Error('Usage: node --import tsx src/eda-sandbox-live.ts <disposable.eprj3> [sessions=7] [sandboxes=2]')
}
const testRoot = join(process.env.LOCALAPPDATA!, 'Temp', 'opencode')
const resume = process.env.BOARDX_TEST_RESUME
const root = resume ? join(testRoot, resume) : await mkdtemp(join(testRoot, 'boardx-eda-live-'))
if (resume && !/^boardx-eda-live-[a-z\d]+$/i.test(resume)) throw new Error('Invalid prior validation directory')
const previous = resume ? JSON.parse(await readFile(join(root, 'report.json'), 'utf8')) as {
  originalDigest: string; boxes: string[]; evidence: { stage: string; id?: string; saved?: boolean }[]
} : undefined
const boxes = previous?.boxes ?? Array.from({ length: sandboxCount }, () => `BoardxEda_${randomUUID().replaceAll('-', '').slice(0, 12)}`)
assert.equal(boxes.length, sandboxCount)
assert.ok(boxes.every(box => /^BoardxEda_[a-f\d]{12}$/.test(box)))
const driver = new WindowsSandboxDriver(root)
const file = join(dirname(fixture), 'sch', 'Schematic1', 'P1.esch2')
const originalDigest = digest(await readFile(file))
if (previous) assert.equal(previous.originalDigest, originalDigest, 'The original fixture changed since this validation started')
const hostBefore = await driver.sample()
const acceptedWrites = (previous?.evidence ?? []).filter(row => row.stage === 'write' && row.saved && row.id)
const acceptedReads = (previous?.evidence ?? []).filter(row => row.stage === 'reopen' && row.id)
const evidence: object[] = [...acceptedWrites, ...acceptedReads]
const progressFile = join(root, 'progress.jsonl')
console.log(JSON.stringify({ root, boxes, hostBefore }))

function digest(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex') }

async function record(row: object) {
  evidence.push(row)
  const line = JSON.stringify(row)
  await appendFile(progressFile, line + '\n')
  console.log(line)
}

if (!resume) for (const box of boxes) await driver.configure(box, null)
const limits = { maxConcurrent: sandboxCount, maxBoxes: sandboxCount, reserveGiB: Number(process.env.BOARDX_TEST_RESERVE_GIB ?? 3), idleSeconds: 4, waitSeconds: 1200 }
let pool = new EdaSandboxPool(root, driver, limits, boxes)
const ids = Array.from({ length: count }, (_, index) => `validation-${index + 1}`)
const tag = (id: string) => `Boardx_EDA_${id}`
let expired: EdaLease | undefined

async function collect() {
  await writeFile(join(root, 'report.json'), JSON.stringify({ root, boxes, originalDigest, hostBefore, evidence, status: await pool.status() }, null, 2))
}

const openPage = `const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (pages.length !== 1) throw Error('Test needs one schematic page.');
const tab = await eda.dmt_EditorControl.openDocument(pages[0].uuid);
if (!tab || !await eda.dmt_EditorControl.waitForDocumentReady(tab, 12000) || !await eda.dmt_EditorControl.activateDocument(tab)) throw Error('Test page not ready.');
if ((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid !== pages[0].uuid) throw Error('Wrong page');`

try {
  const reused = new Set<string>()
  for (const id of ids) {
    const workspace = pool.workspace(id)
    if (!workspace?.manifest) { await pool.provision(id, fixture); continue }
    assert.equal(workspace.source, fixture, 'The registered workspace is not from the original fixture')
    assert.ok(workspace.checkpoint)
    const { manifest } = pool.project(id)!
    const saved = await readFile(join(dirname(manifest), 'sch', 'Schematic1', 'P1.esch2'), 'utf8')
    if (acceptedWrites.some(row => row.id === id)) {
      assert.ok(saved.includes(tag(id)) && !ids.some(other => other !== id && saved.includes(tag(other))), 'Prior save does not match its own workspace')
      reused.add(id)
    } else assert.equal(ids.some(other => saved.includes(tag(other))), false, 'A previous write has unknown outcome; do not replay')
  }
  await collect()
  const initialPressure = await driver.sample()
  await pool.settings({ reserveGiB: Math.min(128, Math.ceil(initialPressure.free / 1024 ** 3) + 2) })
  const request = new AbortController()
  const throttled = pool.use(ids[0]!, async () => assert.fail('native memory reading did not gate startup'), request.signal)
  const cancelled = assert.rejects(throttled, { name: 'AbortError' })
  await delay(1500)
  assert.ok((await pool.status()).boxes.every(box => !box.lease))
  request.abort()
  await cancelled
  await pool.settings({ reserveGiB: limits.reserveGiB })
  await record({ stage: 'resource_gate', startDeferred: true, measured: initialPressure })
  const writeAll = await Promise.allSettled(ids.filter(id => !reused.has(id)).map(async id => {
    const queued = Date.now()
    await pool.use(id, async lease => {
      const acquired = Date.now()
      expired ??= lease
      const marker = tag(id)
      const result = await lease.invoke<{ saved: boolean; primitiveId: string }>(`${openPage}
const marker = ${JSON.stringify(marker)};
const text = await eda.sch_PrimitiveText.create(4000, 3000, marker);
if (!text || text.getState_Content() !== marker) throw Error('Text not verified.');
return { saved: await eda.sch_Document.save(), primitiveId: text.getState_PrimitiveId() };`, 30_000)
      assert.equal(result.saved, true)
      const savedFile = join(dirname(lease.instance.manifest), 'sch', 'Schematic1', 'P1.esch2')
      const savedData = await readFile(savedFile, 'utf8')
      assert.ok(savedData.includes(marker), 'save must write through to the host-owned working directory')
      assert.equal(ids.filter(other => other !== id).some(other => savedData.includes(tag(other))), false)
      const row = { stage: 'write', id, box: lease.sandbox, pid: lease.instance.pid, generation: lease.generation,
        waitedMs: acquired - queued, operationMs: Date.now() - acquired, host: await driver.sample(), ...result }
      await record(row)
    })
  }))
  for (const result of writeAll) if (result.status === 'rejected') evidence.push({ stage: 'write_error', error: String(result.reason) })
  await collect()
  assert.ok(writeAll.every(result => result.status === 'fulfilled'), 'not all test writes completed')
  if (expired) {
    await assert.rejects(expired.invoke('throw Error("late operation reached EDA")'), /过期/)
    evidence.push({ stage: 'fence', passed: true })
  }

  // Safe idle reaping and a completely new Runtime against the same SQLite and workspaces.
  const deadline = Date.now() + 300_000
  while ((await pool.status()).boxes.some(box => ['RUNNING', 'SAVING', 'RELEASING'].includes(box.state))) {
    assert.ok(Date.now() < deadline, 'idle release timeout')
    await delay(1000)
  }
  assert.ok((await pool.status()).boxes.every(box => box.state === 'AVAILABLE'))
  await collect()
  await pool.close()
  pool = new EdaSandboxPool(root, driver, limits, boxes)
  const readAll = await Promise.allSettled([...ids].reverse().filter(id => !acceptedReads.some(row => row.id === id)).map(async id => {
    await pool.use(id, async lease => {
      expired ??= lease
      const contents = await lease.invoke<string[]>(`${openPage}
return (await eda.sch_PrimitiveText.getAll()).map(item => item.getState_Content()).filter(text => text.startsWith('Boardx_EDA_validation-'));`)
      assert.deepEqual(contents, [tag(id)])
      const row = { stage: 'reopen', id, box: lease.sandbox, generation: lease.generation, contents }
      await record(row)
    })
  }))
  assert.ok(readAll.every(result => result.status === 'fulfilled'), 'not all projects reopened and matched')
  if (expired) await assert.rejects(expired.invoke('throw Error("late operation reached EDA")'), /过期/)
  if (boxes.length === 2 && expired) {
    const session = ids[0]!
    for (const box of (await pool.status()).boxes) if (box.state === 'RUNNING') await pool.control(box.id, 'release')
    await pool.control(expired.sandbox, 'quarantine')
    await pool.use(session, async lease => {
      assert.notEqual(lease.sandbox, expired!.sandbox)
      const contents = await lease.invoke<string[]>(`${openPage}
return (await eda.sch_PrimitiveText.getAll()).map(item => item.getState_Content()).filter(text => text.startsWith('Boardx_EDA_validation-'));`)
      assert.deepEqual(contents, [tag(session)])
      evidence.push({ stage: 'migration', id: session, from: expired!.sandbox, to: lease.sandbox, passed: true })
    })
    await pool.control(expired.sandbox, 'recover')
  }
  if (process.env.BOARDX_TEST_EDA_CRASH === '1') {
    const session = ids[0]!
    let crashedBox = ''
    await assert.rejects(pool.use(session, async lease => {
      crashedBox = lease.sandbox
      const processes = await driver.processes(crashedBox)
      assert.ok(processes.some(row => row.pid === lease.instance.pid && row.name === 'lceda-pro'))
      execFileSync('taskkill.exe', ['/PID', String(lease.instance.pid), '/T', '/F'], { windowsHide: true })
      await lease.invoke('throw Error("a stale instance executed after crash")')
    }), /已退出|不一致/)
    assert.equal((await pool.status()).boxes.find(box => box.id === crashedBox)?.state, 'QUARANTINED')
    await pool.control(crashedBox, 'recover')
    await pool.use(session, async lease => {
      const contents = await lease.invoke<string[]>(`${openPage}
return (await eda.sch_PrimitiveText.getAll()).map(item => item.getState_Content()).filter(text => text.startsWith('Boardx_EDA_validation-'));`)
      assert.deepEqual(contents, [tag(session)])
    })
    evidence.push({ stage: 'editor_crash_recovery', passed: true, box: crashedBox })
  }
  assert.equal(digest(await readFile(file)), originalDigest)
  evidence.push({ stage: 'source_integrity', passed: true })
} catch (error) {
  evidence.push({ stage: 'failed', error: String(error) })
  throw error
} finally {
  await collect()
  const beforeClose = await pool.status()
  await pool.close()
  const hostAfter = await driver.sample()
  const sandboxProcesses = await Promise.all(boxes.map(async box => ({ box, processes: await driver.processes(box) })))
  const sourceUnchanged = digest(await readFile(file)) === originalDigest
  await writeFile(join(root, 'shutdown.json'), JSON.stringify({ hostAfter, sandboxProcesses, sourceUnchanged, beforeClose }, null, 2))
}
