// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { confirmBottomSmdPads, confirmFootprintFills, confirmFootprintTracks, confirmNonPlatedSlots, confirmPouredCopper, confirmSolidTopPolygons, confirmThroughViaArtwork, confirmViaReferenceArtwork, confirmViaReturnContacts } from './pcb-top-polygon.js'
import { readSavedPcbAnalysis, type FootprintFill, type FootprintTrack } from './pcb-saved-source.js'

function archive(files: Record<string, string>) {
  const local = [], directory = []
  let offset = 0, directorySize = 0
  for (const [name, text] of Object.entries(files)) {
    const label = Buffer.from(name), data = Buffer.from(text), compressed = deflateRawSync(data)
    const entry = Buffer.alloc(30), index = Buffer.alloc(46)
    entry.writeUInt32LE(0x04034b50)
    index.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(8, 8)
    entry.writeUInt32LE(compressed.length, 18)
    entry.writeUInt32LE(data.length, 22)
    entry.writeUInt16LE(label.length, 26)
    index.writeUInt16LE(8, 10)
    index.writeUInt32LE(compressed.length, 20)
    index.writeUInt32LE(data.length, 24)
    index.writeUInt16LE(label.length, 28)
    index.writeUInt32LE(offset, 42)
    local.push(entry, label, compressed)
    directory.push(index, label)
    offset += entry.length + label.length + compressed.length
    directorySize += index.length + label.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(local.length / 3, 8)
  end.writeUInt16LE(local.length / 3, 10)
  end.writeUInt32LE(directorySize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...directory, end])
}

const layer = '%FSLAX45Y45*%\n%MOMM*%\n'
const flash = '%AMPolygonMacro1*4,1,4,0,0,1,0,1,1,0,1,0,0,0*%\n%ADD10PolygonMacro1*%\nG54D10*\nG01X0Y0D03*\n'
const drill = (plating: string, cut: string) => `;TYPE=${plating}\nM48\nMETRIC,LZ,0000.00000\nT01C0.30000\n%\nG05\nG90\nT01\n${cut}M30\n`
const paths = [{ id: 'p', contourNm: [[1e6, 0], [0, 0], [0, 1e6], [1e6, 1e6]] }]
const evidence = (top: string, bottom: string, holes = 'X4.0Y4.0\n') => archive({
  'Gerber_TopLayer.GTL': layer + top + 'M02*\n', 'Gerber_BottomLayer.GBL': layer + bottom + 'M02*\n',
  'Drill_PTH_Through.DRL': drill('PLATED', holes), 'Drill_NPTH_Through.DRL': drill('NON_PLATED', 'X5.0Y5.0\n'),
})

test('solid top polygons require a matching dark flash, no bottom copper and no intersecting drill', () => {
  assert.deepEqual(confirmSolidTopPolygons(evidence(flash, ''), paths).padIds, ['p'])
  assert.deepEqual(confirmSolidTopPolygons(evidence('', ''), paths).padIds, [])
  assert.deepEqual(confirmSolidTopPolygons(evidence(flash, flash), paths).padIds, [])
  assert.deepEqual(confirmSolidTopPolygons(evidence(flash, '', 'X-0.25Y0.5G85X1.25Y0.5\n'), paths).padIds, [])
  assert.throws(() => confirmSolidTopPolygons(evidence(flash + '%LPC*%\n', ''), paths), /超出可核验范围/)
  assert.throws(() => confirmSolidTopPolygons(evidence(flash, '', 'G00X0Y0\n'), paths), /钻孔制造指令/)
  assert.throws(() => confirmSolidTopPolygons(evidence(flash, '').subarray(0, -1), paths), /ZIP/)
})

test('ordinary via artwork requires a unique plated hole and both matching round lands and launches', () => {
  const via = { id: 'via', centerNm: [1_000_000, 2_000_000], holeNm: 300_000, landNm: 600_000 }
  const trace = { id: 'lead', layer: 1, pointsNm: [[0, 2_000_000], via.centerNm] as [number[], number[]], widthNm: 127_000 }
  const land = '%ADD10C,0.6*%\nG54D10*\nG01X100000Y200000D03*\n'
  const stroke = '%ADD11C,0.127*%\nG54D11*\nG01X100000Y200000D02*\nG01X0Y200000D01*\n'
  const hole = 'X1.0Y2.0\n'
  const good = confirmThroughViaArtwork(evidence(land + stroke, land, hole), via, [trace])
  assert.deepEqual(good.platedHit, { centerNm: via.centerNm, diameterNm: via.holeNm })
  assert.deepEqual(good.layers.map(layer => layer.flash.diameterNm), [via.landNm, via.landNm])
  assert.deepEqual(good.layers[0]?.launches, [trace])
  assert.throws(() => confirmThroughViaArtwork(evidence(land + stroke, land, hole + hole), via, [trace]), /镀通圆孔/)
  assert.throws(() => confirmThroughViaArtwork(evidence(land + stroke, land.replace('0.6', '0.5'), hole), via, [trace]), /第 2 层.*闪绘/)
  assert.throws(() => confirmThroughViaArtwork(evidence(land + 'G01X100000Y200000D03*\n' + stroke, land, hole), via, [trace]), /第 1 层.*闪绘/)
  assert.throws(() => confirmThroughViaArtwork(evidence(land, land, hole), via, [trace]), /接入走线/)
})

const planeOutline = [[-13, -6], [13, -6], [13, 6], [-13, 6]]
const boardOutline = [[-14, -7], [14, -7], [14, 7], [-14, 7]]
const planeOpening = [[-.7, -.7], [.7, -.7], [.7, .7], [-.7, .7]]
const copperRegion = (ring: number[][]) => 'G36*\n' + [...ring, ring[0]!].map(([x, y], index) =>
  `G01X${Math.round(x! * 100_000)}Y${Math.round(y! * 100_000)}D0${index ? 1 : 2}*\n`).join('') + 'G37*\n'
const planeArtwork = copperRegion(planeOutline) + '%LPC*%\n' + copperRegion(planeOpening) + '%LPD*%\n'
const gnd = { id: 'island', ownerId: 'gnd-pour', layer: 15, net: 'GND',
  contourNm: planeOutline.map(point => point.map(value => value * 1e6)), holesNm: [planeOpening.map(point => point.map(value => value * 1e6))] }
const innerMembers = [{ layer: 15, name: 'Gerber_Inner1.G1' }, { layer: 16, name: 'Gerber_Inner2.G2' }]
const localWindow: [number, number, number, number] = [-3e6, -2e6, 3e6, 2e6]
const viaLand = '%ADD10C,0.6*%\nG54D10*\nG01X0Y0D03*\n'
const launchArtwork = (end: number) => '%ADD11C,0.3*%\nG54D11*\nG01X0Y0D02*\n' + `G01X${end * 100_000}Y0D01*\n`
const multilayerArtwork = (reference = planeArtwork, inner2 = '', drillHits = 'X0.0Y0.0\n') => archive({
  'Gerber_TopLayer.GTL': layer + viaLand + launchArtwork(-10) + 'M02*\n',
  'Gerber_BottomLayer.GBL': layer + viaLand + launchArtwork(10) + 'M02*\n',
  'Gerber_BoardOutlineLayer.GKO': layer + '%ADD10C,0.1*%\nG54D10*\n' + copperRegion(boardOutline).replace(/G3[67]\*\n/g, '') + 'M02*\n',
  [innerMembers[0]!.name]: layer + reference + 'M02*\n', [innerMembers[1]!.name]: layer + inner2 + 'M02*\n',
  'Drill_PTH_Through.DRL': drill('PLATED', drillHits), 'Drill_NPTH_Through.DRL': drill('NON_PLATED', 'X8.0Y8.0\n'),
})

test('inner artwork audits a matched plane, clear antipad, optional land and locally empty second inner layer', () => {
  const via = { id: 'via', centerNm: [0, 0], holeNm: 300_000, landNm: 600_000 }
  const audit = (artwork: Buffer) => confirmViaReferenceArtwork(artwork, via, gnd, localWindow, innerMembers)
  const result = audit(multilayerArtwork(planeArtwork + viaLand))
  assert.deepEqual(result.layers.map(item => item.status), ['reference', 'empty_in_window'])
  assert.deepEqual(result.layers.find(item => item.status === 'reference')?.innerLand, { centerNm: [0, 0], diameterNm: 600_000 })
  assert.equal(result.reference.minimumClearanceToLandNm, 400_000)
  assert.deepEqual(result.reference.antipadBoundsNm, [-700_000, -700_000, 700_000, 700_000])
  assert.equal(audit(multilayerArtwork()).layers.find(item => item.status === 'reference')?.innerLand, null)
  assert.throws(() => audit(multilayerArtwork(planeArtwork.replace('%LPC*%', '%LPD*%'))), /清除反焊盘/)
  assert.throws(() => audit(multilayerArtwork(planeArtwork.replace('X70000', 'X69500'))), /清除反焊盘/)
  assert.throws(() => audit(multilayerArtwork(planeArtwork + viaLand + 'G01X100000Y0D03*\n')), /其它图形/)
  assert.throws(() => audit(multilayerArtwork(planeArtwork, viaLand)), /额外铜/)
  assert.throws(() => audit(multilayerArtwork(planeArtwork, '', 'X0.0Y0.0\nX2.0Y0.0\n')), /其它钻孔/)
  assert.throws(() => confirmViaReferenceArtwork(multilayerArtwork(), via, gnd, [-5e6, -7e6, 5e6, 7e6], innerMembers), /正交矩形铜面/)
})

test('return via contact respects a concave island, its notch, and the actual copper edge', () => {
  const lShape = [[-3, -2], [3, -2], [3, -1], [-.5, -1], [-.5, 2], [-3, 2]]
  const window: [number, number, number, number] = [-4e6, -3e6, 4e6, 3e6]
  const vias = [
    { id: 'inside', centerNm: [-1.5e6, 0] },
    { id: 'notch', centerNm: [1.5e6, 0] },
    { id: 'edge', centerNm: [-.8e6, .9e6] },
  ].map(via => ({ ...via, net: 'GND', unusedInnerLayerIds: [], holeNm: 300_000, landNm: 600_000 }))
  const drills = 'X-1.5Y0.0\nX1.5Y0.0\nX-0.8Y0.9\n'
  const audit = (ring: number[][], artwork = ring) => {
    const island = { ...gnd, contourNm: ring.map(point => point.map(value => value * 1e6)), holesNm: [] }
    const zip = multilayerArtwork(copperRegion(artwork), '', drills)
    return confirmViaReturnContacts(zip, window, innerMembers, vias, [island], [island]).layers[0]!.contacts
  }
  const contacts = audit(lShape)
  assert.deepEqual(contacts.map(({ viaId, status }) => [viaId, status]), [
    ['inside', 'connected'], ['notch', 'cleared'], ['edge', 'unverified'],
  ])
  const crossing = [[-3, -2], [3, -2], [3, 1], [-2, 1], [-2, -3], [2, -3], [2, 2], [-3, 2]]
  assert.ok(audit(crossing).every(contact => contact.status === 'unverified'))
  const shifted = lShape.map(([x, y]) => [x === -.5 ? -.49 : x!, y!])
  assert.ok(audit(lShape, shifted).every(contact => contact.status === 'unverified'))
})

test('return via contact uses the actual diagonal copper edge rather than its bounding box', () => {
  const wedge = [[-3, -3], [3, -3], [-3, 3]]
  const window: [number, number, number, number] = [-4e6, -4e6, 4e6, 4e6]
  const vias = [
    { id: 'inside', centerNm: [-1.5e6, -.5e6] },
    { id: 'outside', centerNm: [1.5e6, 1.5e6] },
    { id: 'diagonal-edge', centerNm: [0, 0] },
  ].map(via => ({ ...via, net: 'GND', unusedInnerLayerIds: [], holeNm: 300_001, landNm: 600_001 }))
  const drillHits = 'X-1.5Y-0.5\nX1.5Y1.5\nX0.0Y0.0\n'
  const audit = (ring: number[][]) => {
    const island = { ...gnd, contourNm: ring.map(point => point.map(value => value * 1e6)), holesNm: [] }
    const zip = multilayerArtwork(copperRegion(ring.slice().reverse()), '', drillHits)
    return confirmViaReturnContacts(zip, window, innerMembers, vias, [island], [island]).layers[0]!.contacts
  }
  const contacts = audit(wedge)
  assert.deepEqual(contacts.map(({ status }) => status), ['connected', 'cleared', 'unverified'])
  assert.equal(contacts[2] && 'reason' in contacts[2] && contacts[2].reason, 'land_near_island_edge')

  const crossing = [[-3, -3], [3, 3], [-3, 3], [3, -3]]
  assert.ok(audit(crossing).every(contact => contact.status === 'unverified'))
})

test('multilayer via audit CLI binds the saved stack and native path to exact archive bytes and port positions', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boardx-sipi-via-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'pcb'))
  const manifest = join(root, 'board.eprj3'), board = join(root, 'pcb', 'PCB1.epcb2')
  await writeFile(manifest, JSON.stringify({ format: 'folder', profile: { boards: { group: { title: 'Board', uuid: 'group' } },
    pcbs: { board: { title: 'PCB1', uuid: 'board', board: 'group' } } } }))
  const rec = (type: string, value: object, id?: string) => `${JSON.stringify({ type, id })}||${JSON.stringify(value)}|`
  const stack = [[1, 'TOP'], [361, 'SUBSTRATE'], [15, 'SIGNAL'], [362, 'SUBSTRATE'], [16, 'SIGNAL'], [363, 'SUBSTRATE'], [2, 'BOTTOM']] as const
  const mil = (mm: number) => mm / .0254
  const nativeRing = (ring: number[][]) => {
    const [x, y, ...rest] = [...ring, ring[0]!].flatMap(point => point.map(value => mil(value) / 10))
    return [x, y, 'L', ...rest]
  }
  await writeFile(board, [rec('DOCHEAD', { docType: 'PCB', uuid: 'board' }), rec('META', { title: 'PCB1', board: 'group' }),
    ...stack.flatMap(([layerId, layerType], zIndex) => [rec('LAYER', { layerId, layerType, use: layerType !== 'SUBSTRATE' }, JSON.stringify(['LAYER', layerId])),
      rec('LAYER_PHYS', { thickness: layerType === 'SUBSTRATE' ? mil(layerId === 361 ? .4 : .2) : 1.38, zIndex,
        material: layerType === 'SUBSTRATE' ? 'test laminate' : null, permittivity: layerType === 'SUBSTRATE' ? 4.2 : null }, JSON.stringify(['LAYER_PHYS', layerId]))]),
    rec('POLY', { layerId: 11, netName: '', width: mil(.1), path: nativeRing(boardOutline).map(value => typeof value === 'number' ? value * 10 : value) }, 'outline'),
    rec('VIA', { viaType: 'NORMAL', ruleName: '', unusedInnerLayers: [], centerX: 0, centerY: 0, holeDiameter: mil(.3), viaDiameter: mil(.6),
      netName: 'SIG', locked: false }, 'via'),
    ...[1, 2].map(layerId => rec('LINE', { layerId, netName: 'SIG', startX: 0, startY: 0, endX: mil(layerId === 1 ? -10 : 10), endY: 0,
      width: mil(.3) }, `lead${layerId}`)), '{"type":"LINE","id":"deleted","ticket":10}|||',
    rec('POUR', { layerId: 15, netName: 'GND', pourType: { pourType: 'SOLID' } }, gnd.ownerId),
    rec('POURED', { pourFill: [{ id: gnd.id, fill: true, strokeWidth: 0, path: [nativeRing(planeOutline), nativeRing(planeOpening)] }] },
      JSON.stringify(['POURED', gnd.ownerId])),
  ].join('\n'))
  const source = await readSavedPcbAnalysis(manifest, 'board')
  const zip = join(root, 'gerber.zip'), capture = join(root, 'capture.json')
  const manufacturing = multilayerArtwork()
  await writeFile(zip, manufacturing)
  const record = { revision: source.sourceRevision, archive: zip, exportDigest: createHash('sha256').update(manufacturing).digest('hex'),
    path: [{ kind: 'line', id: 'lead1', layer: 1 }, { kind: 'throughVia', id: 'via' }, { kind: 'line', id: 'lead2', layer: 2 }],
    multilayer: { innerCopperMembers: innerMembers, reference: { layerId: 15, pourId: gnd.id, net: 'GND' },
      windowNm: [-9e6, -4e6, 9e6, 4e6], portOffsetNm: 2e6 } }
  const script = fileURLToPath(new URL('../../../tests/sipi_via_evidence.mjs', import.meta.url))
  const loader = new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href
  const audit = (...extra: string[]) => spawnSync(process.execPath, ['--import', loader, script, manifest, 'board', 'via', zip, capture, ...extra], { encoding: 'utf8' })
  await writeFile(capture, JSON.stringify(record))
  const output = audit()
  assert.equal(output.status, 0, output.stderr)
  const data = JSON.parse(output.stdout)
  assert.equal(data.status, 'reference_artwork_verified')
  assert.equal(data.solverRuns, 0)
  assert.equal(data.source.boardRevision, source.boardRevision)
  assert.deepEqual(data.requestedPorts.measurementCentersNm, [[-2e6, 0], [2e6, 0]])
  assert.equal(data.requestedPorts.referenceLayer, 15)
  const settings = join(root, 'solver.json')
  await writeFile(settings, JSON.stringify({ approximation: 'lossless_pec_no_mask', materialSource: 'synthetic laminate', barrelSource: 'synthetic barrel',
    barrelOuterDiameterM: .0004, er: 4.2, referenceOhm: 50, bandHz: [3e9, 15e9], absoluteSTolerance: .08 }))
  const prepared = audit(settings)
  assert.equal(prepared.status, 0, prepared.stderr)
  const { solverRequest } = JSON.parse(prepared.stdout)
  assert.equal(solverRequest.method, 'openems_through_via')
  assert.equal(solverRequest.model.dielectricHeightEachM, .0004)
  assert.equal(solverRequest.model.boardEvidence.outer.outlineId, 'outline')
  assert.equal(solverRequest.model.boardEvidence.archiveDigest, record.exportDigest)
  assert.deepEqual(solverRequest.model.boardEvidence.verifiedLaunchLengthsM, [.01, .01])
  await writeFile(capture, JSON.stringify({ ...record, exportDigest: 'wrong' }))
  assert.match(audit().stderr, /Evidence digest mismatch/)
  await writeFile(capture, JSON.stringify({ ...record, multilayer: { ...record.multilayer, innerCopperMembers: innerMembers.slice(0, 1) } }))
  assert.match(audit().stderr, /complete inner layer\/member mapping/)
  await writeFile(capture, JSON.stringify({ ...record, multilayer: { ...record.multilayer, portOffsetNm: 500_000 } }))
  assert.match(audit().stderr, /measurement planes.*outside the antipad/)

  await t.test('local return contact mode binds the revision and distinguishes connection from an isolated flash', async () => {
    const clearance = (x: number) => planeOpening.map(([u, v]) => [x + u!, v!])
    const pourIds = ['return-top', 'return-bottom']
    const targets = [{ id: 'R1', x: -1.5 }, { id: 'R2', x: 1.5 }]
    const additionalRecords = [
      ...targets.map(({ id, x }) => rec('VIA', { viaType: 'NORMAL', ruleName: '', unusedInnerLayers: [], centerX: mil(x), centerY: 0,
        holeDiameter: mil(.3), viaDiameter: mil(.6), netName: 'GND', locked: false }, id)),
      ...innerMembers.flatMap(({ layer: layerId }, index) => {
        const owner = `return-owner-${index}`
        return [rec('POUR', { layerId, netName: 'GND', pourType: { pourType: 'SOLID' } }, owner),
          rec('POURED', { pourFill: [{ id: pourIds[index], fill: true, strokeWidth: 0,
            path: [planeOutline, planeOpening, clearance(targets[1 - index]!.x)].map(nativeRing) }] }, JSON.stringify(['POURED', owner]))]
      }),
    ]
    await appendFile(board, '\n' + additionalRecords.join('\n'))
    const revision = (await readSavedPcbAnalysis(manifest, 'board')).sourceRevision
    const positiveLayer = (x: number) => copperRegion(planeOutline) + '%LPC*%\n' + copperRegion(planeOpening) +
      copperRegion(clearance(x)) + '%LPD*%\n' + viaLand.replace('X0Y0D03', `X${x * 100_000}Y0D03`)
    const top = positiveLayer(1.5), bottom = positiveLayer(-1.5)
    const holes = 'X0.0Y0.0\nX-1.5Y0.0\nX1.5Y0.0\n'
    const contactRecord = { ...record, revision, path: [{ kind: 'throughVia', id: 'via' }], multilayer: {
      innerCopperMembers: innerMembers, windowNm: localWindow, returnContacts: {
        viaIds: targets.map(({ id }) => id), islands: innerMembers.map(({ layer }, i) => ({ layer, id: pourIds[i], net: 'GND' })),
      },
    } }
    async function runContact(topCopper: string, captureRevision = revision, drillHits = holes, digest?: string) {
      const bytes = multilayerArtwork(topCopper, bottom, drillHits)
      await writeFile(zip, bytes)
      await writeFile(capture, JSON.stringify({ ...contactRecord, revision: captureRevision,
        exportDigest: digest ?? createHash('sha256').update(bytes).digest('hex') }))
      return audit()
    }
    const result = await runContact(top)
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.status, 'local_return_contacts_audited')
    assert.equal(report.solverRuns, 0)
    assert.equal(report.solverRequest, undefined)
    assert.equal(report.source.sourceRevision, revision)
    assert.equal(report.source.archiveDigest, createHash('sha256').update(await readFile(zip)).digest('hex'))
    assert.deepEqual(report.returnGeometry.layers.map(({ contacts }: { contacts: { viaId: string; status: string }[] }) =>
      contacts.map(({ viaId, status }) => [viaId, status])), [[['R1', 'connected'], ['R2', 'cleared']], [['R1', 'cleared'], ['R2', 'connected']]])
    assert.deepEqual(report.returnGeometry.layers[0].contacts[1].innerLand, { centerNm: [1.5e6, 0], diameterNm: 600_000 })
    assert.deepEqual(report.returnGeometry.layers[0].contacts[1].openingNm, [800_000, -700_000, 2_200_000, 700_000])
    assert.deepEqual(report.returnGeometry.vias.map(({ platedHit }: { platedHit: unknown }) => platedHit), [
      { centerNm: [-1.5e6, 0], diameterNm: 300_000 }, { centerNm: [1.5e6, 0], diameterNm: 300_000 },
    ])

    const isolated = await runContact(viaLand.replace('X0Y0D03', 'X150000Y0D03'))
    assert.equal(isolated.status, 0, isolated.stderr)
    const incomplete = JSON.parse(isolated.stdout)
    assert.equal(incomplete.status, 'local_return_contacts_incomplete')
    assert.equal(incomplete.returnGeometry.layers[0].contacts[1].reason, 'missing_or_ambiguous_island_region')
    const reversed = await runContact(top.replace(copperRegion(planeOutline), '').replace('%LPD*%\n', '%LPD*%\n' + copperRegion(planeOutline)))
    assert.equal(reversed.status, 0, reversed.stderr)
    assert.equal(JSON.parse(reversed.stdout).returnGeometry.layers[0].contacts[1].reason, 'missing_changed_or_out_of_order_clearance')
    const unsupported = await runContact(top.replace('G01X1300000Y-600000D01*', 'G02X1300000Y-600000I1300000J0D01*'))
    assert.equal(unsupported.status, 0, unsupported.stderr)
    const unsupportedReport = JSON.parse(unsupported.stdout)
    assert.equal(unsupportedReport.status, 'local_return_contacts_incomplete')
    assert.ok(unsupportedReport.returnGeometry.layers[0].contacts.every(({ reason }: { reason: string }) => reason === 'unsupported_layer_artwork'))
    assert.equal(unsupportedReport.returnGeometry.layers[1].contacts[1].status, 'connected')
    const wrongRevision = await runContact(top, source.sourceRevision)
    assert.notEqual(wrongRevision.status, 0)
    assert.match(wrongRevision.stderr, /saved revision.*must match/)
    assert.equal(wrongRevision.stdout, '')
    const wrongDigest = await runContact(top, revision, holes, record.exportDigest)
    assert.notEqual(wrongDigest.status, 0)
    assert.match(wrongDigest.stderr, /Evidence digest mismatch/)
    assert.equal(wrongDigest.stdout, '')
    const missingDrill = await runContact(top, revision, 'X0.0Y0.0\nX-1.5Y0.0\n')
    assert.notEqual(missingDrill.status, 0)
    assert.match(missingDrill.stderr, /R2.*镀通圆孔/)
  })
})

test('independent Gerber pour proof requires both a dark region and the matching round stroke', () => {
  const ring = 'G01X0Y0D02*\nG01X100000Y0D01*\nG01X100000Y100000D01*\nG01X0Y100000D01*\nG01X0Y0D01*\n'
  const pour = (stroke: string) => '%ADD10C,0.2032*%\nG04 Copper Start*\nG36*\n' + ring + 'G37*\n' + stroke + 'G04 Copper End*\n'
  const expected = [{ ...paths[0]!, layer: 1, edgeWidthNm: 203_200 }]
  assert.deepEqual(confirmPouredCopper(evidence(pour('G54D10*\n' + ring), ''), expected).islands, [{ id: 'p', edgeWidthNm: 203_200 }])
  assert.deepEqual(confirmPouredCopper(evidence(pour(''), ''), expected).islands, [])
  assert.deepEqual(confirmPouredCopper(evidence(pour('G54D10*\n' + ring).replace('0.2032', '0.1524'), ''), expected).islands, [])
  assert.throws(() => confirmPouredCopper(evidence(pour('G54D10*\n' + ring).replace('G36*', '%LPC*%\nG36*'), ''), expected), /覆铜输出格式/)
})

test('non-plated slot proof requires one matching routed cut and no overlapping plated drill', () => {
  const slot = { id: 'slot', startNm: [1_000_000, 2_000_000], endNm: [2_000_000, 2_000_000], widthNm: 300_000 }
  const cut = 'X2.0Y2.0G85X1.0Y2.0\n'
  const proof = (nonPlated: string, plated = 'X4.0Y4.0\n') => archive({
    'Gerber_TopLayer.GTL': layer + 'M02*\n', 'Gerber_BottomLayer.GBL': layer + 'M02*\n',
    'Drill_PTH_Through.DRL': drill('PLATED', plated), 'Drill_NPTH_Through.DRL': drill('NON_PLATED', nonPlated),
  })
  assert.deepEqual(confirmNonPlatedSlots(proof(cut), [slot]).slots, [slot])
  assert.throws(() => confirmNonPlatedSlots(proof('X2.0Y2.0G85X2.0Y1.0\n'), [slot]), /槽孔/)
  assert.throws(() => confirmNonPlatedSlots(proof(cut + cut), [slot]), /槽孔/)
  assert.throws(() => confirmNonPlatedSlots(proof(cut, 'X1.5Y2.0\n'), [slot]), /槽孔/)
  assert.throws(() => confirmNonPlatedSlots(proof(cut), [{ ...slot, widthNm: 400_000 }]), /槽孔/)
})

test('bottom SMD copper requires an exact unique rectangular flash on the correct layer', () => {
  const pad = { id: 'p', ownerId: 'c', net: 'GND', centerNm: [1_000_000, 2_000_000], sizeNm: [900_000, 800_000] }
  const flash = '%ADD11R,0.9X0.8*%\nG54D11*\nG01X100000Y200000D03*\n'
  assert.deepEqual(confirmBottomSmdPads(evidence('', flash), [pad]).pads, [pad])
  assert.throws(() => confirmBottomSmdPads(evidence(flash, ''), [pad]), /矩形焊盘/)
  assert.throws(() => confirmBottomSmdPads(evidence('', flash.replace('0.9X0.8', '0.8X0.9')), [pad]), /矩形焊盘/)
  assert.throws(() => confirmBottomSmdPads(evidence('', `${flash}G01X100000Y200000D03*\n`), [pad]), /矩形焊盘/)
  assert.throws(() => confirmBottomSmdPads(evidence('', flash, 'X1.0Y2.0\n'), [pad]), /矩形焊盘/)
  const oval = { ...pad, kind: 'oval' as const }
  assert.deepEqual(confirmBottomSmdPads(evidence('', flash.replace('11R', '11O')), [oval]).pads, [oval])
  assert.throws(() => confirmBottomSmdPads(evidence('', flash), [oval]), /椭圆焊盘/)
})

test('footprint copper requires a unique round stroke on the correct layer without a drill', () => {
  const track: FootprintTrack = { id: 'c1edge', ownerId: 'c1', footprintUuid: 'library', localId: 'edge', net: 'GND', layer: 2,
    widthNm: 381_000, pointsNm: [[1_000_000, 2_000_000], [2_000_000, 2_000_000]] }
  const draw = 'G01X200000Y200000D02*\nG01X100000Y200000D01*\n'
  const stroke = '%ADD17C,0.381*%\nG54D17*\n' + draw
  assert.deepEqual(confirmFootprintTracks(evidence('', stroke), [track]).tracks, [track])
  assert.throws(() => confirmFootprintTracks(evidence(stroke, ''), [track]), /封装铜线/)
  assert.throws(() => confirmFootprintTracks(evidence('', stroke.replace('17C,0.381', '17R,0.381X0.381')), [track]), /封装铜线/)
  assert.throws(() => confirmFootprintTracks(evidence('', stroke + draw), [track]), /封装铜线/)
  assert.throws(() => confirmFootprintTracks(evidence('', stroke, 'X1.5Y2.0\n'), [track]), /封装铜线/)
})

test('footprint fill proof requires a unique closed dark rectangle and excludes intersecting drills', () => {
  const fill: FootprintFill = { ...paths[0]!, ownerId: 'c1', footprintUuid: 'library', layer: 2, net: 'GND', edgeWidthNm: 5080 }
  const region = 'G36*\nG01X0Y0D02*\nG01X100000Y0D01*\nG01X100000Y100000D01*\nG01X0Y100000D01*\nG01X0Y0D01*\nG37*\n'
  assert.deepEqual(confirmFootprintFills(evidence('', region), [fill]).fills, [fill])
  for (const archive of [evidence(region, ''), evidence('', region + region), evidence('', region, 'X0.5Y0.5\n'),
    evidence('', region.replace('G01X0Y0D01*', 'G01X0Y5D01*')), evidence('', '%LPC*%\n' + region)]) {
    assert.throws(() => confirmFootprintFills(archive, [fill]))
  }
})
