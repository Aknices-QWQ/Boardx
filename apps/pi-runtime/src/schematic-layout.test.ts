// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { QuerySource } from './schematic-query-source.js'
import {
  compileLayoutPlan,
  createSchematicLayoutTool,
  edaRotationFromSdk,
  normalizeGeometry,
  runLayoutCode,
  sdkRotationFromEda,
  type LayoutPlan,
  type SchematicLayoutWriteRequest,
  type SchematicLayoutWriteResult,
} from './schematic-layout.js'

const target = { projectUuid: 'project-1', sheetId: 'sheet-1' }

function makeSource(overrides?: { r1X?: number; r1Rotation?: number; extraComponent?: Record<string, unknown>; withNewC1?: { x: number; y: number; designator?: string; id?: string } }): QuerySource {
  const r1X = overrides?.r1X ?? 100
  const rotation = overrides?.r1Rotation ?? 0
  const components: Array<Record<string, unknown>> = [
    {
      id: 'comp-r1', designator: 'R1', name: 'Resistor', componentType: 'part',
      x: r1X, y: 50, rotation,
      bounds: rotation % 180 === 0
        ? { minX: r1X - 10, minY: 45, maxX: r1X + 10, maxY: 55 }
        : { minX: r1X - 5, minY: 40, maxX: r1X + 5, maxY: 60 },
      pins: rotation === 90
        ? [{ number: '1', name: '1', x: r1X, y: 62 }, { number: '2', name: '2', x: r1X, y: 38 }]
        : [{ number: '1', name: '1', x: r1X - 12, y: 50 }, { number: '2', name: '2', x: r1X + 12, y: 50 }],
      properties: { Value: '10k' },
      device: { uuid: 'dev-r', libraryUuid: 'lib-1', name: 'Resistor' },
    },
  ]
  if (overrides?.withNewC1) {
    const c = overrides.withNewC1
    components.push({
      id: c.id ?? 'part-9', designator: c.designator ?? 'C10', name: 'Capacitor', componentType: 'part',
      x: c.x, y: c.y, rotation: 0,
      bounds: { minX: c.x - 2, minY: c.y - 5, maxX: c.x + 2, maxY: c.y + 5 },
      pins: [{ number: '1', name: '1', x: c.x - 2, y: c.y }, { number: '2', name: '2', x: c.x + 2, y: c.y }],
      properties: { Value: '100n' },
      device: { uuid: 'dev-c', libraryUuid: 'lib-1', name: 'Capacitor' },
    })
  }
  if (overrides?.extraComponent) components.push(overrides.extraComponent)
  return {
    project: { uuid: target.projectUuid, name: 'Demo' },
    schematicUuid: 'schematic-1',
    schematicName: 'Main',
    sheets: [{ uuid: target.sheetId, name: 'P1', parentSchematicUuid: 'schematic-1', components, wires: [], obstacles: [] }],
    coverageIssues: [],
    capturesNetlist: false,
    edaApiCalls: 1,
  } as unknown as QuerySource
}

async function invoke(tool: ReturnType<typeof createSchematicLayoutTool>, workspace: string, input: Record<string, unknown>) {
  return await tool.execute('test-layout', input as never, undefined, undefined, { cwd: workspace } as never)
}

test('layout rotation conversion and geometry preserve exact EDA pin world positions', async () => {
  assert.equal(sdkRotationFromEda(90), 270)
  assert.equal(edaRotationFromSdk(270), 90)
  assert.equal(sdkRotationFromEda(270), 90)
  assert.equal(edaRotationFromSdk(90), 270)

  const geometry = normalizeGeometry(makeSource({ r1Rotation: 90 }), target)
  const component = geometry.components[0]
  assert.equal(component.rotation, 270)
  assert.equal(component.edaRotation, 90)
  const pin = component.pins.find(item => item.number === '1')
  assert.ok(pin)
  assert.equal(pin.side, 'left')
  assert.ok(Math.abs(pin.length - 7) < 1e-6, `pin length ${pin.length}`)
  assert.ok(Math.abs(pin.localX + 12) < 1e-6, `localX ${pin.localX}`)
  assert.ok(Math.abs(pin.localY) < 1e-6, `localY ${pin.localY}`)

  const run = await runLayoutCode({
    geometry,
    code: ['layout = make_layout("Pin check")', 'r1 = add_existing(layout, "R1")', 'layout.place(r1, (r1.x, r1.y), rotation=r1.rotation)'].join('\n'),
  })
  assert.equal(run.ok, true, JSON.stringify(run))
  assert.equal(run.ok && run.components.length, 1)
  if (!run.ok) return
  const sdkPin = run.components[0].pins.find(item => item.number === '1')
  assert.ok(sdkPin)
  assert.equal(sdkPin.x, 100)
  assert.equal(sdkPin.y, 62)
  assert.equal(run.check.ok, true, JSON.stringify(run.check))
})

test('restricted layout harness exposes SDK/geometry and blocks filesystem or arbitrary imports', async () => {
  const geometry = normalizeGeometry(makeSource(), target)
  const ok = await runLayoutCode({
    geometry,
    code: [
      'layout = make_layout("Restricted")',
      'r1 = add_existing(layout, "R1")',
      'c1 = add_part(layout, "C1", C, deviceUuid="dev-c", libraryUuid="lib-1", x=160, y=50, value="100n")',
      'layout.wire(r1.pin("2"), c1.pin("1"), "HV")',
      'log("components", len(layout.components))',
    ].join('\n'),
  })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  if (!ok.ok) return
  assert.equal(ok.check.ok, true, JSON.stringify(ok.check))
  assert.equal(ok.wires.length, 1)
  assert.equal(ok.wires[0].anchors[0].kind, 'pin')
  assert.equal(ok.wires[0].anchors[0].designator, 'R1')
  assert.equal(ok.wires[0].anchors[0].pinNumber, '2')
  assert.deepEqual(ok.logs, ['components 2'])
  assert.match(ok.svg ?? '', /<svg /)

  const importBlocked = await runLayoutCode({ geometry, code: 'import os\nlayout = make_layout()' })
  assert.equal(importBlocked.ok, false)
  if (!importBlocked.ok) assert.match(importBlocked.error.message, /不支持导入|No module|ImportError/i)
  const fsBlocked = await runLayoutCode({ geometry, code: 'import pathlib\nlayout = make_layout()' })
  assert.equal(fsBlocked.ok, false)
  const openBlocked = await runLayoutCode({ geometry, code: 'f = open("escape.txt", "w")\nlayout = make_layout()' })
  assert.equal(openBlocked.ok, false)
  if (!openBlocked.ok) assert.match(`${openBlocked.error.type} ${openBlocked.error.message}`, /NameError|open/)
})

test('layout helpers also work as Layout methods for add_existing and add_part', async () => {
  const geometry = normalizeGeometry(makeSource(), target)
  const run = await runLayoutCode({
    geometry,
    code: [
      'layout = make_layout("Method calls")',
      'r1 = layout.add_existing("R1")',
      'c1 = layout.add_part("C1", C, deviceUuid="dev-c", libraryUuid="lib-1", x=160, y=50, value="100n")',
      'layout.place(r1, (r1.x, r1.y), rotation=r1.rotation)',
      'layout.wire(r1.pin("2"), c1.pin("1"), "HV")',
    ].join('\n'),
  })
  assert.equal(run.ok, true, JSON.stringify(run))
  if (!run.ok) return
  assert.equal(run.components.length, 2)
  assert.equal(run.components[0].meta.kind, 'existing')
  assert.equal(run.components[1].meta.kind, 'new')
  assert.equal(run.wires.length, 1)
  assert.equal(run.check.ok, true, JSON.stringify(run.check))
})

test('layout tool executes, renders, validates and persists revisions', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-layout-ws-'))
  try {
    const tool = createSchematicLayoutTool(workspace, { readSource: async () => makeSource() })
    const geometryResult = await invoke(tool, workspace, { action: 'get_geometry', target })
    assert.equal(geometryResult.isError, false, JSON.stringify(geometryResult.details))
    const geometryDetails = geometryResult.details as { geometry: { geometryHash: string; components: Array<{ designator: string }> } }
    assert.match(geometryDetails.geometry.geometryHash, /^[a-f0-9]{64}$/)
    assert.equal(geometryDetails.geometry.components[0].designator, 'R1')

    const code = [
      'layout = make_layout("Demo layout")',
      'r1 = add_existing(layout, "R1")',
      'c1 = add_part(layout, "C1", C, deviceUuid="dev-c", libraryUuid="lib-1", x=160, y=50, value="100n")',
      'layout.wire(r1.pin("2"), c1.pin("1"), "HV")',
    ].join('\n')
    const executed = await invoke(tool, workspace, { action: 'execute', target, code })
    assert.equal(executed.isError, false, JSON.stringify(executed.details))
    const details = executed.details as { revisionId: string; validation: { ok: boolean }; svgPath: string }
    assert.equal(details.validation.ok, true)
    assert.equal(details.revisionId.startsWith('rev-0001-'), true)

    const validated = await invoke(tool, workspace, { action: 'validate', target })
    assert.equal(validated.isError, false, JSON.stringify(validated.details))
    assert.equal((validated.details as { ok: boolean }).ok, true)

    const rendered = await invoke(tool, workspace, { action: 'render', target })
    assert.equal(rendered.isError, false, JSON.stringify(rendered.details))
    const renderDetails = rendered.details as { svg: string; svgPath: string }
    assert.match(renderDetails.svg, /<svg /)
    assert.match(renderDetails.svg, /Demo layout/)
    assert.match(await readFile(renderDetails.svgPath, 'utf8'), /<svg /)

    const inspected = await invoke(tool, workspace, { action: 'inspect', target })
    assert.equal(inspected.isError, false)
    assert.equal((inspected.details as { revision: { revisionId: string } }).revision.revisionId, details.revisionId)

    const listed = await invoke(tool, workspace, { action: 'list', target })
    assert.equal(listed.isError, false)
    assert.equal((listed.details as { revisions: unknown[] }).revisions.length, 1)

    const invalid = await invoke(tool, workspace, {
      action: 'execute',
      target,
      code: ['layout = make_layout()', 'r1 = add_existing(layout, "R1")', 'c1 = add_part(layout, "C1", C, deviceUuid="dev-c", libraryUuid="lib-1", x=100, y=50)'].join('\n'),
    })
    assert.equal(invalid.isError, true)
    assert.equal((invalid.details as { validation: { ok: boolean } }).validation.ok, false)
    assert.match(JSON.stringify(invalid.details), /重叠|overlap/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('compileLayoutPlan rejects free anchors, offset pin anchors, missing part UUIDs and flips', () => {
  const geometry = normalizeGeometry(makeSource(), target)
  const check = { ok: true, issues: [], counts: {} }
  const plan: LayoutPlan = {
    title: 'Invalid',
    grid: 10,
    components: [
      {
        id: 'R1', x: 100, y: 50, rotation: 0, width: 20, height: 10, value: '', flipH: true, flipV: false,
        pins: [{ name: '1', number: '1', side: 'left', offset: 0, length: 2, x: 88, y: 50 }],
        meta: { kind: 'existing', existingId: 'comp-r1' },
      },
      {
        id: 'C1', x: 160, y: 50, rotation: 0, width: 4, height: 10, value: '', flipH: false, flipV: false,
        pins: [{ name: '1', number: '1', side: 'left', offset: 0, length: 0, x: 158, y: 50 }],
        meta: { kind: 'new' },
      },
    ],
    wires: [
      { mode: 'HV', points: [{ x: 88, y: 50 }, { x: 158, y: 50 }], anchors: [{ kind: 'center', designator: 'R1' }, { kind: 'pin', designator: 'C1', pinNumber: '1' }], width: 1.2 },
      { mode: 'HV', points: [{ x: 88, y: 50 }, { x: 158, y: 50 }], anchors: [{ kind: 'pin', designator: 'R1', pinNumber: '1', dx: 5, dy: 0 }, { kind: 'pin', designator: 'C1', pinNumber: '1' }], width: 1.2 },
    ],
    labels: [], annotations: [], groups: [], logs: [], check,
  }
  const compilation = compileLayoutPlan(plan, geometry)
  assert.equal(compilation.ok, false)
  const codes = new Set(compilation.issues.map(issue => issue.code))
  assert.ok(codes.has('flipped_component'))
  assert.ok(codes.has('missing_device_uuid'))
  assert.ok(codes.has('missing_library_uuid'))
  assert.ok(codes.has('wire_endpoint_not_pin'))
  assert.ok(codes.has('wire_anchor_offset'))
})

test('apply stages moves, placements and actual-pin wiring through schematic_write and rejects stale geometry', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-layout-apply-'))
  try {
    let source = makeSource()
    const writerCalls: SchematicLayoutWriteRequest[] = []
    const writeSchematic = async (request: SchematicLayoutWriteRequest): Promise<SchematicLayoutWriteResult> => {
      writerCalls.push(request)
      const temporaryIds: Record<string, string> = {}
      const applied: Array<Record<string, unknown>> = []
      for (const operation of request.operations) {
        const type = operation.type
        const sheet = source.sheets[0] as unknown as { components: Array<Record<string, any>> }
        if (type === 'modifyObject') {
          const component = sheet.components.find(item => item.id === operation.objectId)
          assert.ok(component)
          const patch = operation.patch as Record<string, number>
          if (typeof patch.x === 'number') component.x = patch.x
          if (typeof patch.y === 'number') component.y = patch.y
          if (typeof patch.rotation === 'number') component.rotation = patch.rotation
          applied.push({ id: operation.objectId, modified: true })
        } else if (type === 'placeComponent') {
          const tempId = String(operation.tempId)
          const actualId = 'part-9'
          temporaryIds[tempId] = actualId
          const x = Number(operation.x)
          const y = Number(operation.y)
          const edaRotation = edaRotationFromSdk(Number(operation.rotation ?? 0))
          sheet.components.push({
            id: actualId, designator: 'C10', name: 'Capacitor', componentType: 'part', x, y, rotation: edaRotation,
            bounds: { minX: x - 2, minY: y - 5, maxX: x + 2, maxY: y + 5 },
            pins: [{ number: '1', name: '1', x: x - 2, y }, { number: '2', name: '2', x: x + 2, y }],
            properties: { Value: '100n' },
            device: { uuid: 'dev-c', libraryUuid: 'lib-1', name: 'Capacitor' },
          })
          applied.push({ id: actualId, tempId, designator: 'C10' })
        } else if (type === 'connect') {
          applied.push({ id: `wire-${writerCalls.length}`, net: '' })
        } else {
          throw new Error(`unexpected operation ${String(type)}`)
        }
      }
      return {
        isError: false,
        details: {
          reviewId: `review-${writerCalls.length}`,
          status: 'applied',
          result: { saved: true, temporaryIds, applied, failures: [] },
          receipt: { verified: true, saved: true },
        },
      }
    }
    const tool = createSchematicLayoutTool(workspace, { readSource: async () => source, writeSchematic })
    const code = [
      'layout = make_layout("Apply layout")',
      'r1 = add_existing(layout, "R1")',
      'layout.place(r1, (110, 50))',
      'c1 = add_part(layout, "C1", C, deviceUuid="dev-c", libraryUuid="lib-1", x=170, y=50, value="100n")',
      'layout.wire(r1.pin("2"), c1.pin("1"), "HV")',
    ].join('\n')
    const executed = await invoke(tool, workspace, { action: 'execute', target, code })
    assert.equal(executed.isError, false, JSON.stringify(executed.details))
    const revisionId = (executed.details as { revisionId: string }).revisionId

    const applied = await invoke(tool, workspace, { action: 'apply', target, revisionId })
    assert.equal(applied.isError, false, JSON.stringify(applied.details))
    const applyDetails = applied.details as { status: string; stages: Array<{ stage: string; verified: boolean; saved: boolean }>; summary: { moves: number; placements: number; connects: number; wires: Array<{ to: { designator: string; pinNumber: string } }> } }
    assert.equal(applyDetails.status, 'applied')
    assert.deepEqual(applyDetails.stages.map(stage => stage.stage), ['moves', 'placements', 'connects'])
    assert.ok(applyDetails.stages.every(stage => stage.verified && stage.saved))
    assert.equal(writerCalls.length, 3)
    assert.equal(writerCalls[0].operations[0].type, 'modifyObject')
    assert.equal(writerCalls[1].operations[0].type, 'placeComponent')
    const connectOp = writerCalls[2].operations[0] as { type: string; from: Record<string, unknown>; to: Record<string, unknown> }
    assert.equal(connectOp.type, 'connect')
    assert.equal(connectOp.from.componentId, 'comp-r1')
    assert.equal(connectOp.from.pinNumber, '2')
    assert.equal(connectOp.to.componentId, 'part-9')
    assert.equal(connectOp.to.designator, 'C10')
    assert.equal(connectOp.to.pinNumber, '1')
    assert.equal(applyDetails.summary.wires[0].to.designator, 'C10')

    // A new plan based on the updated source is rejected if the source changes before apply.
    const second = await invoke(tool, workspace, {
      action: 'execute',
      target,
      code: ['layout = make_layout("Stale")', 'r1 = add_existing(layout, "R1")', 'layout.place(r1, (120, 50))'].join('\n'),
    })
    assert.equal(second.isError, false, JSON.stringify(second.details))
    const secondRevision = (second.details as { revisionId: string }).revisionId
    source = makeSource({ r1X: 101, withNewC1: { x: 170, y: 50, id: 'part-9', designator: 'C10' } })
    const beforeStale = writerCalls.length
    const stale = await invoke(tool, workspace, { action: 'apply', target, revisionId: secondRevision })
    assert.equal(stale.isError, true)
    assert.match(JSON.stringify(stale.details), /几何.*变化/)
    assert.equal(writerCalls.length, beforeStale)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('undo restores a previous layout revision without touching EDA', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-layout-undo-'))
  try {
    let writes = 0
    const tool = createSchematicLayoutTool(workspace, {
      readSource: async () => makeSource(),
      writeSchematic: async () => { writes += 1; throw new Error('should not write') },
    })
    const first = await invoke(tool, workspace, { action: 'execute', target, code: ['layout = make_layout("First")', 'add_existing(layout, "R1")'].join('\n') })
    assert.equal(first.isError, false, JSON.stringify(first.details))
    const firstId = (first.details as { revisionId: string }).revisionId
    const noEarlier = await invoke(tool, workspace, { action: 'undo', target })
    assert.equal(noEarlier.isError, true)
    const second = await invoke(tool, workspace, { action: 'execute', target, code: ['layout = make_layout("Second")', 'add_existing(layout, "R1")'].join('\n') })
    assert.equal(second.isError, false, JSON.stringify(second.details))
    const undo = await invoke(tool, workspace, { action: 'undo', target })
    assert.equal(undo.isError, false, JSON.stringify(undo.details))
    const undoDetails = undo.details as { restoredRevisionId: string; edaTouched: boolean }
    assert.equal(undoDetails.restoredRevisionId, firstId)
    assert.equal(undoDetails.edaTouched, false)
    assert.equal(writes, 0)
    const listed = await invoke(tool, workspace, { action: 'list', target })
    assert.equal((listed.details as { currentRevisionId: string }).currentRevisionId, firstId)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
