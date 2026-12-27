// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { compareSavedPcb, matchRepouredContours } from './pcb-saved-source.js'

const line = (type: string, value: unknown, id?: string) => `${JSON.stringify({ type, id })}||${JSON.stringify(value)}`
const observed = <T>(value: T) => ({ status: 'observed', value })

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boardx-pcb-persistence-')))
  t.after(() => rm(root, { force: true, recursive: true }))
  const projectPath = join(root, 'test.eprj3')
  const pcbPath = join(root, 'pcb', 'PCB1.epcb2')
  const target = { projectUuid: createHash('sha256').update(root).digest('hex'), pcbUuid: 'board' }
  const manifest = { format: 'folder', profile: {
    boards: { group: { title: 'Board1', uuid: 'group' } },
    pcbs: { board: { uuid: 'board', title: 'PCB1', board: 'group' } },
  } }
  await writeFile(projectPath, JSON.stringify(manifest))
  await mkdir(join(root, 'pcb'))
  const source = [
    line('DOCHEAD', { docType: 'FOOTPRINT', uuid: 'library' }),
    line('COMPONENT', { x: 900 }, 'c1'),
    line('DOCHEAD', { docType: 'PCB', uuid: 'board' }),
    line('META', { title: 'PCB1', board: 'group' }),
    line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' }),
    line('COMPONENT', { layerId: 1, x: 30, y: -167.6, angle: -90 }, 'c1'),
    line('PAD_NET', { padNet: 'GND' }, JSON.stringify(['PAD_NET', 'c1', '1', 'pin'])),
    line('POLY', { layerId: 11, netName: '', width: 5, path: [0, 0, 'L', 300, 0, 300, 300, 0, 300, 0, 0] }, 'outline'),
    line('LINE', { layerId: 1, netName: 'GND', width: 8, startX: 30, endX: 60, startY: -10, endY: -10 }, 'trace'),
    line('VIA', { viaType: 'NORMAL', ruleName: '', unusedInnerLayers: [], netName: 'GND', centerX: 60, centerY: -10,
      holeDiameter: 15, viaDiameter: 30, locked: false }, 'via'),
  ].join('|\r\n')
  await writeFile(pcbPath, source)
  const pad = { PrimitiveId: 'c1pin', ParentComponentPrimitiveId: 'c1', PadNumber: '1', Net: 'GND' }
  const observation = { target, schemaVersion: 1, source: 'live', units: 'mil', pcbName: 'PCB1', boardName: 'Board1', draftState: 'unmarked', objects: {
    pads: observed([{ ...pad, ParentComponentPrimitiveId: null }]),
    components: observed([{ PrimitiveId: 'c1', Designator: 'C1', Layer: 1, X: 30, Y: -167.59999999999997, Rotation: 270, pads: [pad] }]),
    polylines: observed([{ PrimitiveId: 'outline', Layer: 11, Net: null, LineWidth: 5, path: [0, 0, 'L', 300, 0, 300, 300, 0, 300, 0, 0] }]),
    lines: observed([{ PrimitiveId: 'trace', Layer: 1, Net: 'GND', LineWidth: 8, StartX: 60, StartY: -10, EndX: 30, EndY: -10 }]),
    vias: observed([{ PrimitiveId: 'via', ViaType: 0, DesignRuleBlindViaName: '', Net: 'GND', X: 60, Y: -10,
      HoleDiameter: 15, Diameter: 30, PrimitiveLock: false }]),
  } }
  const compare = (capture = async () => observation) => compareSavedPcb(projectPath, target, capture)
  return { compare, projectPath, pcbPath, source, manifest, observation }
}

test('compares only the target PCB records, allowing full-turn angles, reversed lines and sub-nm tails', async t => {
  const { compare, observation } = await fixture(t)
  const before = await compare()
  assert.equal(before.parity, 'matched')
  assert.deepEqual(before.checked, Object.fromEntries(['components', 'pads', 'lines', 'polylines', 'vias'].map(key => [key, { saved: 1, canvas: 1 }])))
  assert.match(before.sourceRevision, /^[a-f0-9]{64}$/)
  observation.draftState = 'dirty'
  observation.objects.components.value[0]!.X += 1
  observation.objects.lines.value[0]!.LineWidth += 1
  const changed = await compare()
  assert.equal(changed.parity, 'different')
  assert.equal(changed.draftState, 'dirty')
  assert.equal(changed.sourceRevision, before.sourceRevision)
  assert.deepEqual(changed.differences, [
    { category: 'components', id: 'c1', status: 'changed' }, { category: 'lines', id: 'trace', status: 'changed' },
  ])
})

test('does not claim parity when live pad identities cannot be reconciled', async t => {
  const { compare, observation } = await fixture(t)
  observation.objects.pads.value[0]!.Net = 'VDD'
  const result = await compare()
  assert.equal(result.parity, 'unknown')
  assert.deepEqual(result.unobserved, ['pads'])
  assert.equal(result.checked.pads, undefined)
})

test('placement recovery requires a unique pose and matching saved device and footprint identities', async t => {
  const { projectPath, pcbPath, source, observation } = await fixture(t)
  const attrs = [line('ATTR', { parentId: 'c1', key: 'Device', value: 'device' }),
    line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'package' })].join('|\r\n')
  const saved = `${source}|\r\n${attrs}`
  await writeFile(pcbPath, saved)
  const component = Object.assign(observation.objects.components.value[0]!, {
    Component: { uuid: { name: 'resistor', uuid: 'device' }, libraryUuid: 'project-library' }, Footprint: { uuid: 'package' },
  })
  const placement = { deviceUuid: 'device', libraryUuid: 'project-library', x: 30, y: -167.6, layer: 1, rotation: -90 }
  const comparePlacement = (query = placement) => compareSavedPcb(projectPath, observation.target, async () => observation,
    undefined, false, false, query)
  const valid = await comparePlacement()
  assert.equal(valid.parity, 'matched')
  assert.equal(valid.placementIdentity?.id, 'c1')
  assert.equal(valid.placementIdentity?.footprintUuid, 'package')
  await assert.rejects(comparePlacement({ ...placement, libraryUuid: 'other-library' }), /身份无法/)
  await assert.rejects(comparePlacement({ ...placement, rotation: 90 }), /没有唯一/)
  observation.objects.components.value.push({ ...component, PrimitiveId: 'another-at-same-pose', pads: [] })
  await assert.rejects(comparePlacement(), /没有唯一/)
  observation.objects.components.value.pop()
  await writeFile(pcbPath, saved.replace('"value":"device"', '"value":"other-device"'))
  await assert.rejects(comparePlacement(), /身份无法/)
  await writeFile(pcbPath, saved.replace('"value":"package"', '"value":"other-footprint"'))
  await assert.rejects(comparePlacement(), /身份无法/)
})

test('resolves a plated pad through the saved footprint and detects hole, land and plating changes', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const footprint = line('PAD', { layerId: 12, num: '1', padType: 'NORMAL', centerX: -100, centerY: 0, padAngle: 0,
    plated: true, hole: { holeType: 'ROUND', width: 43.308, height: 43.308 }, padOffsetX: 0, padOffsetY: 0,
    defaultPad: { padType: 'RECT', width: 62, height: 62.992, radius: 0 }, specialPad: [] }, 'pin')
  const attr = line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'library' })
  const saved = source.replace(line('COMPONENT', { x: 900 }, 'c1'), footprint).replace(
    line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' }), `${attr}|\r\n${line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' })}`)
  await writeFile(pcbPath, saved)
  const [component] = observation.objects.components.value
  const [pad] = component!.pads
  const native = { Layer: 12, Metallization: true, Hole: ['ROUND', 43.308], HoleOffsetX: 0, HoleOffsetY: 0, SpecialPad: [],
    Pad: ['RECT', 62, 63, 0], X: 30, Y: -67.6, Rotation: 270 }
  Object.assign(pad!, native)
  Object.assign(observation.objects.pads.value[0]!, native)
  assert.deepEqual((await compare()).checked.throughPads, { saved: 1, canvas: 1 })
  Object.assign(observation.objects.pads.value[0]!, { Hole: ['ROUND', 41] })
  assert.deepEqual((await compare()).unobserved, ['throughPads'])
  Object.assign(pad!, { Hole: ['ROUND', 41] })
  assert.deepEqual((await compare()).differences, [{ category: 'throughPads', id: 'c1pin', status: 'changed' }])
  Object.assign(pad!, native)
  Object.assign(observation.objects.pads.value[0]!, native)
  await writeFile(pcbPath, saved.replace('62.992', '61.992'))
  assert.deepEqual((await compare()).differences, [{ category: 'throughPads', id: 'c1pin', status: 'changed' }])
  await writeFile(pcbPath, saved.replace('"plated":true', '"plated":false'))
  assert.deepEqual((await compare()).differences, [{ category: 'throughPads', id: 'c1pin', status: 'canvasOnly' }])
})

test('reports changes to a plain through via and leaves unsupported via records unverified', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const [via] = observation.objects.vias.value
  via!.HoleDiameter = 16
  const changed = await compare()
  assert.equal(changed.parity, 'different')
  assert.deepEqual(changed.differences, [{ category: 'vias', id: 'via', status: 'changed' }])
  observation.objects.vias.value = []
  const missing = await compare()
  assert.deepEqual(missing.differences, [{ category: 'vias', id: 'via', status: 'savedOnly' }])
  observation.objects.vias.value = [via!]
  via!.ViaType = 1
  const blind = await compare()
  assert.equal(blind.parity, 'unknown')
  assert.deepEqual(blind.unobserved, ['vias'])
  via!.ViaType = 0
  await writeFile(pcbPath, source.replace('"unusedInnerLayers":[]', '"unusedInnerLayers":[3]'))
  const exemptInnerLayer = await compare()
  assert.equal(exemptInnerLayer.parity, 'unknown')
  assert.deepEqual(exemptInnerLayer.unobserved, ['vias'])
})

test('reconciles a standalone round NPTH independently of electrical pad inventory', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const record = line('PAD', { layerId: 12, padType: 'NORMAL', plated: false, num: 'MH1', netName: '',
    centerX: 130, centerY: -55, hole: { holeType: 'ROUND', width: 30, height: 30 },
    defaultPad: { padType: 'ELLIPSE', width: 60, height: 60 }, padOffsetX: 0, padOffsetY: 0,
    locked: false, unusedInnerLayers: [], specialPad: [] }, 'mount')
  await writeFile(pcbPath, `${source}|\r\n${record}`)
  const live = { PrimitiveId: 'mount', ParentComponentPrimitiveId: null, PadNumber: 'MH1', Net: '',
    Layer: 12, Metallization: false, X: 130, Y: -55, Hole: ['ROUND', 30], Pad: ['ELLIPSE', 60, 60],
    HoleOffsetX: 0, HoleOffsetY: 0, SpecialPad: [], PrimitiveLock: false }
  observation.objects.pads.value.push(live)
  const matched = await compare()
  assert.equal(matched.parity, 'matched')
  assert.deepEqual(matched.checked.pads, { saved: 1, canvas: 1 })
  assert.deepEqual(matched.checked.nonPlatedHoles, { saved: 1, canvas: 1 })
  live.Hole[1] = 31
  assert.deepEqual((await compare()).differences, [{ category: 'nonPlatedHoles', id: 'mount', status: 'changed' }])
  live.Metallization = true
  assert.deepEqual((await compare()).differences, [{ category: 'nonPlatedHoles', id: 'mount', status: 'savedOnly' }])
})

test('reconciles a standalone non-plated slot with the native dimensional and rotation conventions', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const record = line('PAD', { layerId: 12, padType: 'NORMAL', plated: false, num: 'MS1', netName: '',
    centerX: 130, centerY: -55, padAngle: 90, relativeAngle: 0, hole: { holeType: 'SLOT', width: 60, height: 20 },
    defaultPad: { padType: 'ELLIPSE', width: 7, height: 7 }, padOffsetX: 0, padOffsetY: 0,
    locked: false, unusedInnerLayers: [], specialPad: [] }, 'slot')
  await writeFile(pcbPath, `${source}|\r\n${record}`)
  const live = { PrimitiveId: 'slot', ParentComponentPrimitiveId: null, PadNumber: 'MS1', Net: '', Rotation: 90, HoleRotation: 0,
    Layer: 12, Metallization: false, X: 130, Y: -55, Hole: ['SLOT', 20, 60], Pad: ['ELLIPSE', 7, 7],
    HoleOffsetX: 0, HoleOffsetY: 0, SpecialPad: [], PrimitiveLock: false }
  observation.objects.pads.value.push(live)
  const matched = await compare()
  assert.equal(matched.parity, 'matched')
  assert.deepEqual(matched.nonPlatedSlots, [{ id: 'slot', startNm: [3_302_000, -1_905_000], endNm: [3_302_000, -889_000], widthNm: 508_000 }])
  live.HoleRotation = 90
  assert.deepEqual((await compare()).differences, [{ category: 'nonPlatedHoles', id: 'slot', status: 'changed' }])
  live.HoleRotation = 0
  live.Pad = ['ELLIPSE', 30, 30]
  assert.deepEqual((await compare()).differences, [{ category: 'nonPlatedHoles', id: 'slot', status: 'savedOnly' }])
})

test('reconciles a footprint NPTH slot through the saved owner and both canvas pad inventories', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const pad = line('PAD', { layerId: 12, padType: 'NORMAL', plated: false, num: 'MS', netName: '', centerX: -10, centerY: 20,
    padAngle: 0, relativeAngle: 0, hole: { holeType: 'SLOT', width: 60, height: 20 },
    defaultPad: { padType: 'ELLIPSE', width: 7, height: 7 }, padOffsetX: 0, padOffsetY: 0,
    locked: false, unusedInnerLayers: [], specialPad: [] }, 'slot')
  const link = line('PAD_NET', { padNet: '' }, JSON.stringify(['PAD_NET', 'c1', 'MS', 'slot']))
  const saved = [source.replace(line('COMPONENT', { x: 900 }, 'c1'), pad),
    line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'library' }), link].join('|\r\n')
  await writeFile(pcbPath, saved)
  const owned = { PrimitiveId: 'c1slot', ParentComponentPrimitiveId: 'c1', PadNumber: 'MS', Net: '', Rotation: 270, HoleRotation: 0,
    Layer: 12, Metallization: false, X: 50, Y: -157.6, Hole: ['SLOT', 20, 60], Pad: ['ELLIPSE', 7, 7],
    HoleOffsetX: 0, HoleOffsetY: 0, SpecialPad: [], PrimitiveLock: false }
  observation.objects.components.value[0]!.pads.push(owned)
  const global = { ...owned, ParentComponentPrimitiveId: null }
  observation.objects.pads.value.push(global)
  const matched = await compare()
  assert.equal(matched.parity, 'matched')
  assert.deepEqual(matched.nonPlatedSlots, [{ id: 'c1slot', ownerId: 'c1', startNm: [1_270_000, -4_511_040],
    endNm: [1_270_000, -3_495_040], widthNm: 508_000 }])
  const empty = saved.replace(link, link.replace('{"padNet":""}', '|'))
  await writeFile(pcbPath, empty)
  assert.deepEqual(await compare().then(({ parity, nonPlatedSlots }) => ({ parity, nonPlatedSlots })),
    { parity: 'matched', nonPlatedSlots: matched.nonPlatedSlots })
  await writeFile(pcbPath, empty.replace('{"padNet":"GND"}', ''))
  await assert.rejects(compare(), /仅允许已核验封装非镀槽孔/)
  await writeFile(pcbPath, saved)
  Object.assign(global, { ParentComponentPrimitiveId: 'another-part' })
  assert.equal((await compare()).parity, 'different')
  global.ParentComponentPrimitiveId = null
  await writeFile(pcbPath, saved.replace(link, ''))
  assert.ok((await compare()).unobserved.includes('nonPlatedHoles'))

  await writeFile(pcbPath, saved.replace('"layerId":1,"x":30', '"layerId":2,"x":30'))
  observation.objects.components.value[0]!.Layer = 2
  assert.equal((await compare()).parity, 'different') // The old top-side center must not match the flipped footprint.
  Object.assign(owned, { X: 10, HoleRotation: 180 })
  Object.assign(global, { X: 10, HoleRotation: 180 })
  const flipped = await compare()
  assert.equal(flipped.parity, 'matched')
  assert.deepEqual(flipped.nonPlatedSlots, [{ id: 'c1slot', ownerId: 'c1', startNm: [254_000, -4_511_040],
    endNm: [254_000, -3_495_040], widthNm: 508_000 }])
})

test('checks a bottom rectangle against mirrored saved geometry and both pad observations', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const pad = line('PAD', { layerId: 1, padType: 'NORMAL', num: '1', centerX: -10, centerY: 20, padAngle: 0, hole: null,
    defaultPad: { padType: 'RECT', width: 30.02, height: 40.03, radius: 0 }, specialPad: [] }, 'pin')
  const saved = [source.replace(line('COMPONENT', { x: 900 }, 'c1'), pad).replace('"layerId":1,"x":30', '"layerId":2,"x":30'),
    line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'library' })].join('|\r\n')
  await writeFile(pcbPath, saved)
  const comp = observation.objects.components.value[0]!
  comp.Layer = 2
  const geometry = { Layer: 2, X: 10, Y: -157.6, Rotation: 270, Hole: null, Pad: ['RECT', 30, 40, 0], SpecialPad: [] }
  Object.assign(comp.pads[0]!, geometry)
  Object.assign(observation.objects.pads.value[0]!, geometry)
  const matched = await compare()
  assert.equal(matched.parity, 'matched')
  assert.deepEqual(matched.bottomRectPads, [{ id: 'c1pin', ownerId: 'c1', net: 'GND', centerNm: [254_000, -4_003_040],
    sizeNm: [1_016_762, 762_508] }])
  Object.assign(observation.objects.pads.value[0]!, { X: 50 })
  assert.deepEqual((await compare()).differences, [{ category: 'pads', id: 'c1pin', status: 'changed' }])

  await writeFile(pcbPath, saved.replace('"padType":"RECT"', '"padType":"OVAL"'))
  Object.assign(comp.pads[0]!, { Pad: ['OVAL', 30, 40] })
  Object.assign(observation.objects.pads.value[0]!, { X: 10, Pad: ['OVAL', 30, 40] })
  const oval = await compare()
  assert.equal(oval.parity, 'matched')
  assert.deepEqual(oval.bottomOvalPads, [{ ...matched.bottomRectPads![0]!, kind: 'oval' }])
  Object.assign(observation.objects.pads.value[0]!, { Pad: ['RECT', 30, 40, 0] })
  assert.deepEqual((await compare()).differences, [{ category: 'pads', id: 'c1pin', status: 'changed' }])
})

test('compares materialized pour islands, independent of ring order and template outline', async t => {
  const { projectPath, pcbPath, source, observation } = await fixture(t)
  const path = [10, -10, 'L', 20, -10, 20, -20, 10, -20, 10, -10]
  const definition = line('POUR', { layerId: 1, netName: 'GND', pourType: { pourType: 'SOLID', fineness: 8 } }, 'pour')
  const fill = line('POURED', { pourFill: [{ id: 'island', fill: true, strokeWidth: 0, path: [path] }] }, JSON.stringify(['POURED', 'pour']))
  await writeFile(pcbPath, [source, definition, fill].join('|\r\n'))
  const parent = { PrimitiveId: 'pour', Layer: 1, Net: 'GND', PourFillMethod: 'solid' }
  const native = [20, -20, 'L', 20, -10, 10, -10, 10, -20, 20, -20]
  const canvas = { ...observation, objects: { ...observation.objects, pours: observed([parent]),
    poured: observed([{ PourPrimitiveId: 'pour', Layer: 1, Net: 'GND', paths: [{ id: 'island', fill: true, lineWidth: 0, path: native }] }]) } }
  const compare = () => compareSavedPcb(projectPath, observation.target, async () => canvas, undefined, false, true)
  const parity = await compare()
  assert.equal(parity.parity, 'matched')
  assert.deepEqual(parity.checked.poured, { saved: 1, canvas: 1 })
  assert.equal(parity.pouredContours?.[0]?.edgeWidthNm, 203_200)
  assert.deepEqual(parity.pouredContours?.[0]?.contourNm[0], [2_540_000, -5_080_000])
  const regenerated = structuredClone(canvas.objects)
  regenerated.poured.value[0]!.paths[0]!.id = 'regenerated'
  assert.deepEqual([...matchRepouredContours(parity.pouredContours!, regenerated).ids], [['regenerated', 'island']])
  regenerated.poured.value[0]!.paths[0]!.path[3] = 19
  assert.throws(() => matchRepouredContours(parity.pouredContours!, regenerated), /铜岛轮廓或归属/)
  native[3] = 19
  assert.deepEqual((await compare()).differences, [{ category: 'poured', id: 'island', status: 'changed' }])
})

test('compares saved plated slot axes and signed offsets after a quarter-turn', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const footprint = line('PAD', { layerId: 12, num: '1', padType: 'NORMAL', centerX: -100, centerY: 0, padAngle: 0, relativeAngle: 90,
    plated: true, hole: { holeType: 'SLOT', width: 59.055, height: 31.496 }, padOffsetX: -0.006, padOffsetY: -0.003,
    defaultPad: { padType: 'OVAL', width: 47.244, height: 78.74 }, specialPad: [] }, 'pin')
  const attr = line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'library' })
  const saved = source.replace(line('COMPONENT', { x: 900 }, 'c1'), footprint).replace(
    line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' }), `${attr}|\r\n${line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' })}`)
  await writeFile(pcbPath, saved)
  const pad = observation.objects.components.value[0]!.pads[0]!
  const globalPad = observation.objects.pads.value[0]!
  const native = { Layer: 12, Metallization: true, Hole: ['SLOT', 31.496, 59.055], HoleOffsetX: -0.006, HoleOffsetY: -0.003, HoleRotation: 90,
    SpecialPad: [], Pad: ['OVAL', 47.2, 78.7], X: 30, Y: -67.6, Rotation: 270 }
  Object.assign(pad, native)
  Object.assign(globalPad, native)
  const same = await compare()
  assert.equal(same.parity, 'matched')
  assert.deepEqual(same.checked.platedSlots, { saved: 1, canvas: 1 })
  for (const changed of [{ HoleRotation: 0 }, { HoleOffsetX: 0.006 }, { Hole: ['SLOT', 31.496, 56] }, { Pad: ['OVAL', 48, 78.7] }]) {
    Object.assign(pad, native, changed)
    Object.assign(globalPad, native, changed)
    assert.deepEqual((await compare()).differences, [{ category: 'platedSlots', id: 'c1pin', status: 'changed' }])
  }
})

test('verifies a round drilled polygon by its rotated contour and rejects a changed edge', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const footprint = line('PAD', { layerId: 12, num: '1', padType: 'NORMAL', centerX: -100, centerY: 0, padAngle: 0,
    plated: true, hole: { holeType: 'ROUND', width: 14, height: 14 }, padOffsetX: 0, padOffsetY: 0,
    defaultPad: { padType: 'POLYGON', path: [-120, -10, 'L', -80, -10, -80, 10, -120, 10, -120, -10] }, specialPad: [] }, 'pin')
  const attr = line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'library' })
  const saved = source.replace(line('COMPONENT', { x: 900 }, 'c1'), footprint).replace(
    line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' }), `${attr}|\r\n${line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' })}`)
  await writeFile(pcbPath, saved)
  const land = [20, -87.6, 'L', 20, -47.6, 40, -47.6, 40, -87.6, 20, -87.6]
  const live = { Layer: 12, Metallization: true, Hole: ['ROUND', 14], HoleOffsetX: 0, HoleOffsetY: 0, SpecialPad: [],
    Pad: ['POLYGON', land], X: 30, Y: -67.6, Rotation: 270 }
  Object.assign(observation.objects.components.value[0]!.pads[0]!, live)
  Object.assign(observation.objects.pads.value[0]!, live)
  assert.equal((await compare()).parity, 'matched')
  assert.deepEqual((await compare()).checked.throughPads, { saved: 1, canvas: 1 })
  land[3] = 21
  assert.deepEqual((await compare()).differences, [{ category: 'throughPads', id: 'c1pin', status: 'changed' }])
})

test('solid top polygon contours require zero saved drill and matching canvas polygon copies', async t => {
  const { projectPath, pcbPath, source, observation } = await fixture(t)
  const footprint = line('PAD', { layerId: 1, num: '1', padType: 'NORMAL', padAngle: 0,
    hole: { holeType: 'ROUND', width: 0, height: 0 }, specialPad: [],
    defaultPad: { padType: 'POLYGON', path: [-120, -10, 'L', -80, -10, -80, 10, -120, 10, -120, -10] } }, 'pin')
  const attr = line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'library' })
  const saved = source.replace(line('COMPONENT', { x: 900 }, 'c1'), footprint).replace(
    line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' }), `${attr}|\r\n${line('ATTR', { parentId: 'c1', key: 'Designator', value: 'C1' })}`)
  await writeFile(pcbPath, saved)
  const native = { Layer: 1, Hole: ['ROUND', 14.17], SpecialPad: [],
    Pad: ['POLYGON', [20, -87.6, 'L', 20, -47.6, 40, -47.6, 40, -87.6, 20, -87.6]] }
  Object.assign(observation.objects.components.value[0]!.pads[0]!, native)
  const global = observation.objects.pads.value[0]!
  Object.assign(global, native)
  const inspect = () => compareSavedPcb(projectPath, observation.target, async () => observation, undefined, true)
  assert.deepEqual((await inspect()).topPolygonContours?.map(pad => pad.id), ['c1pin'])
  await writeFile(pcbPath, saved.replace('"width":0,"height":0', '"width":14,"height":14'))
  assert.deepEqual((await inspect()).topPolygonContours, [])
  await writeFile(pcbPath, saved)
  Object.assign(global, { Layer: 2 })
  assert.deepEqual((await inspect()).topPolygonContours, [])
})

test('checks a flipped footprint track against the instance footprint, layer, network and endpoints', async t => {
  const { compare, pcbPath, source, observation } = await fixture(t)
  const local = line('LINE', { layerId: 1, netName: 'GND', width: 15, startX: 27.5, startY: -55, endX: 27.5, endY: -15 }, 'edge')
  const link = line('ATTR', { parentId: 'c1', key: 'Footprint', value: 'library' })
  const saved = source.replace(line('COMPONENT', { x: 900 }, 'c1'), local).replace(
    line('COMPONENT', { layerId: 1, x: 30, y: -167.6, angle: -90 }, 'c1'),
    `${link}|\r\n${line('COMPONENT', { layerId: 2, x: 870, y: -140, angle: 90 }, 'c1')}`)
  await writeFile(pcbPath, saved)
  const owner = observation.objects.components.value[0]!
  Object.assign(owner, { Layer: 2, X: 870, Y: -140, Rotation: 90, Footprint: { uuid: 'library' } })
  const edge = { PrimitiveId: 'c1edge', Layer: 2, Net: 'GND', LineWidth: 15, StartX: 855, StartY: -112.5, EndX: 815, EndY: -112.5 }
  observation.objects.lines.value.push(edge)
  const proof = await compare()
  assert.equal(proof.parity, 'matched')
  assert.deepEqual(proof.embeddedTracks, [{ id: 'c1edge', ownerId: 'c1', footprintUuid: 'library', localId: 'edge', layer: 2,
    net: 'GND', widthNm: 381_000, pointsNm: [[20_701_000, -2_857_500], [21_717_000, -2_857_500]] }])
  edge.Net = '+3V3'
  assert.deepEqual((await compare()).differences, [{ category: 'lines', id: edge.PrimitiveId, status: 'changed' }])
  edge.Net = 'GND'
  Object.assign(owner, { Footprint: { uuid: 'elsewhere' } })
  assert.deepEqual((await compare()).differences, [{ category: 'components', id: 'c1', status: 'changed' }])
  Object.assign(owner, { Footprint: { uuid: 'library' } })
  await writeFile(pcbPath, saved.replace(local, `${local}|\r\n${line('FILL', { layerId: 1 }, 'fill')}`))
  assert.equal((await compare()).unsupportedFootprintCopper, true)
  const fill = { layerId: 1, netName: 'GND', fillStyle: 'SOLID', width: 0.2, isBridgingCopper: false, networkList: [], refs: [null],
    path: [[20, -55, 'L', 35, -55, 35, -15, 20, -15, 20, -55]] }
  await writeFile(pcbPath, saved.replace(local, `${local}|\r\n${line('FILL', fill, 'fill')}`))
  const fixed = await compare()
  assert.equal(fixed.parity, 'matched')
  assert.equal(fixed.unsupportedFootprintCopper, undefined)
  assert.deepEqual(fixed.footprintFills, [{ id: 'c1fill', ownerId: 'c1', footprintUuid: 'library', layer: 2, net: 'GND', edgeWidthNm: 5080,
    contourNm: [[20_701_000, -3_048_000], [20_701_000, -2_667_000], [21_717_000, -2_667_000], [21_717_000, -3_048_000]] }])
  await writeFile(pcbPath, saved.replace(local, `${local}|\r\n${line('FILL', { ...fill, isBridgingCopper: true }, 'fill')}`))
  assert.equal((await compare()).unsupportedFootprintCopper, true)
})

test('rejects concurrent board or manifest changes and a file with the wrong PCB identity', async t => {
  const { compare, projectPath, pcbPath, source, manifest, observation } = await fixture(t)
  await assert.rejects(compare(async () => {
    await writeFile(pcbPath, `${source}|\n`)
    return observation
  }), /在采集期间变化/)
  await assert.rejects(compare(async () => {
    await writeFile(projectPath, `${JSON.stringify(manifest)}\n`)
    return observation
  }), /在采集期间变化/)
  await writeFile(pcbPath, source.replace('"docType":"PCB","uuid":"board"', '"docType":"PCB","uuid":"elsewhere"'))
  await assert.rejects(compare(async () => assert.fail('must verify file identity before capturing')), /缺少目标 PCB/)
})
