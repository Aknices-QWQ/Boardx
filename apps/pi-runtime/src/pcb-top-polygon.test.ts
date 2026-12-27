// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { confirmSolidTopPolygons } from './pcb-top-polygon.js'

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
