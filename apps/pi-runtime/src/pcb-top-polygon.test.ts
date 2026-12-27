// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { confirmBottomSmdPads, confirmFootprintFills, confirmFootprintTracks, confirmNonPlatedSlots, confirmPouredCopper, confirmSolidTopPolygons } from './pcb-top-polygon.js'
import type { FootprintFill, FootprintTrack } from './pcb-saved-source.js'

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
