// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createSchematicTool, createSchematicWriteTool } from '../apps/pi-runtime/src/easyeda-schematic.ts'
import { SheetHistory } from '../apps/pi-runtime/src/schematic-history.ts'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'
import { compareSavedSheetToCanvas, savedPageBodyRevision } from '../apps/pi-runtime/src/schematic-source-diff.ts'
import { reconnectConnectivity, reconnectEdit, reconnectMembership } from './fixtures/schematic-reconnect-contract.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const record = (type, id, body) => `${JSON.stringify({ type, id })}||${JSON.stringify(body)}`
const states = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [`getState_${key}`, () => value]))

async function fingerprints(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  assert.ok(!entries.some(entry => entry.isSymbolicLink()), 'The saved fixture must not contain links')
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name)
    return [relative(root, path), hash(await readFile(path))]
  })))
}

function parseRecords(lines) {
  return lines.filter(line => line.trim()).map(raw => {
    const separator = raw.indexOf('||')
    return { ...JSON.parse(raw.slice(0, separator)), body: JSON.parse(raw.slice(separator + 2)), raw }
  })
}

function makeEditor(target, manifest, sheetFile, savedSource, wrongNetlist) {
  const records = parseRecords(savedSource.split('|\n'))
  const pageIndex = records.findIndex(item => item.type === 'DOCHEAD' && item.body.docType === 'SCH_PAGE' && item.body.uuid === target.sheetId)
  assert.ok(pageIndex >= 0)
  assert.ok(!records.slice(pageIndex + 1).some(item => item.type === 'DOCHEAD'), 'The fixture has one trailing sheet after its embedded library')
  const catalog = records.slice(0, pageIndex)
  let canvas = records.slice(pageIndex)
  const source = () => canvas.map(item => item.raw).join('|\n') + '|\n'
  const attribute = (items, parentId, key) => items.find(item => item.type === 'ATTR' && item.body.parentId === parentId && item.body.key === key)?.body.value
  const parts = canvas.filter(item => item.type === 'COMPONENT').flatMap(({ id, body }) => {
    const ref = attribute(canvas, id, 'Designator')
    if (!ref) return []
    const angle = body.rotation * Math.PI / 180
    const pins = catalog.filter(item => item.type === 'PIN' && item.body.partId === body.partId).map(pin => ({
      number: attribute(catalog, pin.id, 'Pin Number'), rotation: (pin.body.rotation + body.rotation) % 360,
      x: body.x + Math.round(pin.body.x * Math.cos(angle) - pin.body.y * Math.sin(angle)),
      y: body.y + Math.round(pin.body.x * Math.sin(angle) + pin.body.y * Math.cos(angle)),
    }))
    assert.equal(pins.length, 2)
    return [{ id, body, ref, pins, uniqueId: attribute(canvas, id, 'Unique ID') }]
  })
  assert.deepEqual(parts.map(part => part.ref).sort(), ['R41', 'R42', 'R44'])
  const wires = () => canvas.filter(item => item.type === 'WIRE').map(({ id }) => ({
    id, net: attribute(canvas, id, 'NET'), segments: canvas.filter(item => item.type === 'LINE' && item.body.lineGroup === id)
      .map(({ body }) => [body.startX, body.startY, body.endX, body.endY]),
  }))
  // This fixture joins two pins per line group, at segment endpoints. Derive the
  // simulated exporter data from the current geometry, never the edit contract.
  function netMembers() {
    return Object.fromEntries(wires().map(wire => {
      const points = new Set(wire.segments.flatMap(([x1, y1, x2, y2]) => [`${x1},${y1}`, `${x2},${y2}`]))
      return [wire.net, parts.flatMap(part => part.pins.filter(pin => points.has(`${pin.x},${pin.y}`))
        .map(pin => `${part.ref}.${pin.number}`)).sort()]
    }))
  }
  assert.deepEqual(netMembers(), reconnectMembership)
  const wireState = wire => states({ PrimitiveId: wire.id, Net: wire.net, Line: wire.segments.flat(), LineWidth: null, Color: null, LineType: null })
  const tabId = `${target.sheetId}@${target.projectUuid}`
  const page = { uuid: target.sheetId, parentSchematicUuid: 'fixture-schematic', name: 'P1' }
  const dispatch = []
  let dirty = false
  const replacementId = 'simulated-replacement'
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: target.projectUuid, name: basename(manifest, '.eprj3') }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: page.uuid, tabId, parentProjectUuid: target.projectUuid }) },
    dmt_Schematic: {
      getSchematicPageInfo: async id => id === page.uuid ? page : undefined,
      getSchematicInfo: async id => id === page.parentSchematicUuid ? { uuid: id, name: 'Schematic1' } : undefined,
    },
    dmt_EditorControl: { getSplitScreenTree: async () => ({ tabs: [{ tabId, isUnSaved: dirty }] }) },
    sys_FileSystem: { getProjectsPaths: async () => [dirname(manifest)] },
    sys_FileManager: { getDocumentSource: async () => source(), setDocumentSource: async () => assert.fail('Unexpected canvas restore') },
    sch_SourceDocument: { getPersistState: async () => ({ ok: true, value: { isFolder: true, pendingDocs: [], pendingManifest: false } }) },
    sch_PrimitiveAttribute: { getAll: async () => [] },
    sch_PrimitiveComponent: {
      getAll: async () => parts.map(({ id, body, ref, uniqueId }) => states({ PrimitiveId: id, Designator: ref,
        UniqueId: uniqueId, ComponentType: 'part', OtherProperty: {}, Name: body.partId,
        X: body.x, Y: body.y, Rotation: body.rotation, Mirror: body.isMirror })),
      getAllPinsByPrimitiveId: async id => parts.find(part => part.id === id).pins.map(pin => states({
        PinNumber: pin.number, PinName: pin.number, X: pin.x, Y: pin.y, Rotation: pin.rotation,
      })),
    },
    sch_Primitive: { getPrimitivesBBox: async ([id]) => {
      const part = parts.find(item => item.id === id)
      if (part) return { minX: part.body.x - 10, maxX: part.body.x + 10, minY: part.body.y - 10, maxY: part.body.y + 10 }
    } },
    sch_PrimitiveWire: {
      getAll: async () => wires().map(wireState),
      delete: async id => {
        assert.equal(wires().find(wire => wire.id === id)?.net, 'SDK_PAIR')
        canvas = canvas.filter(item => item.id !== id && item.body.parentId !== id && item.body.lineGroup !== id)
        dirty = true
        dispatch.push({ action: 'delete', id })
        return true
      },
      create: async (path, net) => {
        assert.equal(net, 'SDK_PAIR')
        assert.deepEqual(wires().map(wire => wire.net), ['SDK_KEEP'])
        const lines = []
        for (let i = 0; i < path.length - 2; i += 2) {
          const [startX, startY, endX, endY] = path.slice(i, i + 4)
          lines.push(record('LINE', `simulated-segment-${i}`, { lineGroup: replacementId, startX, startY, endX, endY, yAxisDirection: 'up' }))
        }
        canvas.push(...parseRecords([record('WIRE', replacementId, {}), ...lines,
          record('ATTR', 'simulated-net-label', { parentId: replacementId, key: 'NET', value: net, yAxisDirection: 'up' })]))
        dispatch.push({ action: 'create', id: replacementId, path })
        return wireState(wires().find(wire => wire.id === replacementId))
      },
    },
    sch_ManufactureData: { getNetlistFile: async (_name, format) => {
      assert.equal(format, 'Protel2')
      const members = netMembers()
      if (wrongNetlist && wires().some(wire => wire.id === replacementId)) members.SDK_PAIR.pop()
      const components = parts.map(part => `[\nDESIGNATOR\n${part.ref}\nUnique ID\n${part.uniqueId}\n]`)
      const nets = Object.entries(members).map(([net, pins]) => `(\n${net}\n${pins.map(pin => `${pin.replace('.', '-')} PIN`).join('\n')}\n)`)
      return { text: async () => ['PROTEL NETLIST 2.0', ...components, ...nets].join('\n') }
    } },
    sch_Netlist: { getNetlist: async () => {
      const membership = Object.entries(netMembers())
      return { projectId: target.projectUuid, components: Object.fromEntries(parts.map(part => [part.id, {
        props: { Designator: part.ref }, pinInfoMap: Object.fromEntries(part.pins.map(pin => [pin.number, {
          net: membership.find(([, pins]) => pins.includes(`${part.ref}.${pin.number}`))?.[0],
        }])),
      }])) }
    } },
    sch_Document: { save: async () => {
      assert.ok(dirty)
      const saved = [...catalog, ...canvas].map(item => item.raw).join('|\n')
      await writeFile(sheetFile, savedSource.endsWith('|\n') ? saved + '|\n' : saved)
      dirty = false
      dispatch.push({ action: 'save' })
      return true
    } },
  }
  return { eda, dispatch, replacementId }
}

function mockCli(t, eda, manifest) {
  const childProcess = createRequire(import.meta.url)('node:child_process')
  const executable = process.env.BOARDX_JLCEDA_CLI
  process.env.BOARDX_JLCEDA_CLI = process.execPath
  const sessionId = 'simulated-reconnect-session'
  const spawn = t.mock.method(childProcess, 'spawn', (path, args) => {
    assert.equal(path, process.execPath)
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    let source = ''
    child.stdin.setEncoding('utf8').on('data', chunk => { source += chunk })
    child.stdin.once('end', async () => {
      try {
        let value
        if (args[0] === 'session') {
          assert.deepEqual(args, ['session', 'list'])
          value = [{ sessionId, status: 'alive', mode: 'OFFLINE', path: manifest }]
        } else {
          assert.deepEqual(args.slice(0, 5), ['invoke', '--session', sessionId, '--code-file', '-'])
          value = await new Function('eda', `return (async () => { ${source} })()`)(eda)
        }
        child.stdout.end(JSON.stringify({ ok: true, value }))
        child.emit('close', 0)
      } catch (error) {
        child.stdout.end(JSON.stringify({ ok: false, error: { message: error.message } }))
        child.emit('close', 1)
      }
    })
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
    if (executable === undefined) delete process.env.BOARDX_JLCEDA_CLI
    else process.env.BOARDX_JLCEDA_CLI = executable
  })
}

test('product reconnect on a copy of the saved two-net fixture (simulated EDA)', async t => {
  assert.ok(process.argv[2], 'Pass the saved dual-net BoardxSDKCases .eprj3 manifest as the first argument')
  const manifest = await realpath(process.argv[2])
  const fixture = dirname(manifest)
  const manifestName = basename(manifest)
  const name = basename(manifest, '.eprj3')
  assert.match(name, /^BoardxSDKCases-[a-f0-9]{8}$/)
  assert.equal(basename(fixture), name)
  const info = JSON.parse(await readFile(manifest, 'utf8'))
  assert.equal(info.name, name)
  assert.equal(info.content, 'Isolated Schematic SDK cases')
  const original = await fingerprints(fixture)
  t.after(async () => assert.deepEqual(await fingerprints(fixture), original, 'The input fixture must remain byte-identical'))
  const storage = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : tmpdir()
  const lab = await mkdtemp(join(storage, 'boardx-reconnect-sim-'))
  const sheetPath = join('sch', 'Schematic1', 'P1.esch2')
  for (const mode of ['verified', 'incorrect netlist']) {
    await t.test(mode, async check => {
      const workspace = join(lab, mode === 'verified' ? 'verified' : 'wrong-netlist')
      await mkdir(workspace)
      await cp(fixture, join(workspace, name), { recursive: true, errorOnExist: true, force: false })
      const root = await realpath(join(workspace, name))
      assert.deepEqual(await fingerprints(root), original)
      const sheet = join(root, sheetPath)
      const initialBytes = await readFile(sheet)
      const initialSource = initialBytes.toString('utf8')
      const sheets = parseRecords(initialSource.split('|\n')).filter(item => item.type === 'DOCHEAD' && item.body.docType === 'SCH_PAGE')
      assert.equal(sheets.length, 1)
      const target = { projectUuid: hash(root), sheetId: sheets[0].body.uuid }
      const simulated = makeEditor(target, join(root, manifestName), sheet, initialSource, mode !== 'verified')
      mockCli(check, simulated.eda, join(root, manifestName))
      const tool = createSchematicTool()
      const read = async action => {
        const result = await tool.execute(action, { action, target })
        assert.ok(!result.isError, JSON.stringify(result.details))
        return result.details
      }
      const before = await read('get_context')
      const beforeRevision = await read('compare_saved')
      assert.equal(beforeRevision.changedRecords, 0)
      const pair = before.wires.find(wire => wire.net === 'SDK_PAIR')
      const keep = before.wires.find(wire => wire.net === 'SDK_KEEP')
      assert.deepEqual(pair.line, [420, 400, 540, 400])
      assert.ok(keep?.id && keep.id !== pair.id)
      const from = before.components.find(part => part.designator === 'R41')
      const to = before.components.find(part => part.designator === 'R42')
      const left = from.pins.find(pin => pin.number === '2'), right = to.pins.find(pin => pin.number === '1')
      const edit = reconnectEdit(target, pair.id, from.id, to.id, [left.x, left.y], [right.x, right.y])
      const result = await createSchematicWriteTool(workspace).execute('local-reconnect', edit)
      const review = result.details
      const after = await read('get_context')
      const comparison = await read('compare_saved')
      const finalFiles = await fingerprints(root)
      const changedFiles = Object.keys({ ...original, ...finalFiles }).filter(path => original[path] !== finalFiles[path])
      const [receipt] = (await new SheetHistory(workspace, target.projectUuid).entries()).map(entry => entry.receipt)
      assert.equal(receipt.id, review.receipt?.id)
      assert.deepEqual(review.result.cliBatches.map(batch => [batch.operationCount, batch.completed, batch.status]), [[1, 1, 'applied'], [1, 1, 'applied']])
      const route = [420, 400, 440, 400, 440, 450, 520, 450, 520, 400, 540, 400]
      const segments = [[420, 400, 440, 400], [440, 400, 440, 450], [440, 450, 520, 450], [520, 450, 520, 400], [520, 400, 540, 400]]
      const replacement = after.wires.find(wire => wire.id === simulated.replacementId)
      assert.equal(after.wires.length, 2)
      assert.ok(!after.wires.some(wire => wire.id === pair.id))
      assert.deepEqual(after.wires.find(wire => wire.id === keep.id), keep)
      assert.deepEqual(replacement?.paths, segments)
      assert.deepEqual(after.components, before.components)
      const index = parseProtel2(after.netlist)
      const independent = compareJlcSchematicMembership(index, await simulated.eda.sch_Netlist.getNetlist(), target.projectUuid)
      const exact = verifyExactSchematicNetworks(index, reconnectConnectivity.exactNetworks.networks, true)
      const writes = [{ action: 'delete', id: pair.id }, { action: 'create', id: simulated.replacementId, path: route }]
      if (mode === 'verified') {
        assert.equal(result.isError, false, JSON.stringify(review))
        assert.equal(review.status, 'applied')
        assert.deepEqual([receipt.written, receipt.verified, receipt.saved], ['all', true, true])
        assert.deepEqual(review.result.operationVerification.map(operation => operation.verified), [true, true])
        assert.equal(review.result.connectivity.exactNetworks.status, 'passed')
        assert.equal(exact.status, 'passed')
        assert.ok(independent.matched)
        assert.deepEqual(changedFiles, [sheetPath])
        assert.notEqual(comparison.savedRevision, beforeRevision.savedRevision)
        const disk = await readFile(sheet)
        assert.notEqual(savedPageBodyRevision(disk, target.sheetId), savedPageBodyRevision(initialBytes, target.sheetId))
        assert.deepEqual(compareSavedSheetToCanvas(disk, await simulated.eda.sys_FileManager.getDocumentSource(), target.sheetId), [])
        assert.equal(comparison.changedRecords, 0)
        assert.deepEqual(simulated.dispatch, [...writes, { action: 'save' }])
      } else {
        assert.equal(result.isError, true)
        assert.equal(review.status, 'needsReconcile')
        assert.deepEqual([receipt.written, receipt.verified, receipt.saved], ['all', false, false])
        assert.equal(review.result.connectivity.exactNetworks.status, 'failed')
        assert.equal(exact.status, 'failed')
        assert.equal(independent.matched, false)
        assert.equal(comparison.savedRevision, beforeRevision.savedRevision)
        assert.ok(comparison.changedRecords > 0)
        assert.deepEqual(changedFiles, [])
        assert.deepEqual(simulated.dispatch, writes)
      }
      const evidence = { environment: 'simulated_eda', mode, status: review.status, saved: receipt.saved, dispatch: simulated.dispatch,
        removed: pair.id, preserved: keep.id, routes: replacement.paths, exactNetworks: exact.status, independent: independent.matched,
        diskCanvasDifferences: comparison.changedRecords, beforeRevision: beforeRevision.savedRevision, savedRevision: comparison.savedRevision, changedFiles }
      const evidenceFile = join(workspace, 'evidence.json')
      await writeFile(evidenceFile, JSON.stringify(evidence, null, 2) + '\n')
      check.diagnostic(JSON.stringify({ ...evidence, evidenceFile }))
    })
  }
})
