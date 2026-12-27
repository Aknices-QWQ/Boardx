// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { createHash } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { relative } from 'node:path'
import { readSavedPcbAnalysis } from '../apps/pi-runtime/src/pcb-saved-source.ts'
import { confirmThroughViaArtwork, confirmViaReferenceArtwork } from '../apps/pi-runtime/src/pcb-top-polygon.ts'

const [, , manifest, pcbUuid, viaId, archivePath, capturePath, ...extra] = process.argv
if (!capturePath || extra.length) {
  throw new Error('Usage: sipi_via_evidence.mjs <manifest.eprj3> <pcbUuid> <viaId> <manufacturing.zip> <reopen-capture.json>')
}

async function boundedRead(path, limit) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > limit) throw new Error(`Not a bounded evidence file: ${path}`)
    const data = Buffer.alloc(info.size + 1)
    let length = 0
    while (length < data.length) {
      const { bytesRead } = await file.read(data, length, data.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== info.size) throw new Error(`Evidence file changed during read: ${path}`)
    return data.subarray(0, length)
  } finally {
    await file.close()
  }
}

const nm = mils => Math.round(mils * 25400)
const saved = await readSavedPcbAnalysis(manifest, pcbUuid, undefined, undefined, true)
const { target, pcbName, stackup, objects, referencePours } = saved.observation
const captureBytes = await boundedRead(capturePath, 4 * 1024 ** 2)
const capture = JSON.parse(captureBytes.toString('utf8'))
if (capture.revision !== saved.sourceRevision || typeof capture.archive !== 'string' ||
    await realpath(capture.archive) !== await realpath(archivePath) ||
    !Array.isArray(capture.path) || !capture.path.some(entry => entry?.kind === 'throughVia' && entry.id === viaId)) {
  throw new Error('The saved revision, selected via and manufacturing ZIP must match the independent reopen capture.')
}

const via = objects.vias.value?.find(via => via.PrimitiveId === viaId)
if (!via || !via.Net || stackup.status !== 'observed' || stackup.value.unit !== 'mil') {
  throw new Error('The saved revision lacks a supported ordinary through-via or a physical stack in native mils.')
}
const layers = stackup.value.layers.filter(row => row.kind === 'copper' || row.kind === 'dielectric')
  .sort((a, b) => a.zIndex - b.zIndex)
const copper = layers.filter(row => row.kind === 'copper').map(row => row.layerId)
const enabled = stackup.value.enabledCopperLayerIds
if (copper[0] !== 1 || copper.at(-1) !== 2 || enabled.length !== copper.length || enabled.some(id => !copper.includes(id)) ||
    layers[0]?.layerId !== 1 || layers.at(-1)?.layerId !== 2 ||
    layers.some((row, index) => !(row.thickness > 0) || !Number.isSafeInteger(row.zIndex) ||
      row.kind === 'copper' && layers[index - 1]?.kind === 'copper') ||
    new Set(layers.map(row => row.zIndex)).size !== layers.length) {
  throw new Error('The active copper layers and the ordered saved physical stack do not agree.')
}

const centerNm = [nm(via.X), nm(via.Y)]
const launches = objects.lines.value.filter(line => [1, 2].includes(line.Layer) && line.Net === via.Net)
  .map(line => ({ id: line.PrimitiveId, layer: line.Layer, pointsNm: [[nm(line.StartX), nm(line.StartY)], [nm(line.EndX), nm(line.EndY)]],
    widthNm: nm(line.LineWidth) }))
  .filter(line => line.pointsNm.some(point => String(point) === String(centerNm)))
if ([1, 2].some(layer => launches.filter(line => line.layer === layer).length !== 1) ||
    launches.some(line => !capture.path.some(entry => entry?.kind === 'line' && entry.layer === line.layer && entry.id === line.id))) {
  throw new Error('The independent reopen path must identify exactly one saved straight via launch on each outer layer.')
}

const archive = await boundedRead(archivePath, 2 * 1024 ** 2)
const viaShape = { id: viaId, centerNm, holeNm: nm(via.HoleDiameter), landNm: nm(via.Diameter) }
const artwork = confirmThroughViaArtwork(archive, viaShape, launches)
if ((capture.exportDigest && capture.exportDigest !== artwork.exportDigest) ||
    !(await boundedRead(archivePath, 2 * 1024 ** 2)).equals(archive) ||
    !(await boundedRead(capturePath, 4 * 1024 ** 2)).equals(captureBytes) ||
    (await readSavedPcbAnalysis(manifest, pcbUuid)).sourceRevision !== saved.sourceRevision) {
  throw new Error('Evidence digest mismatch or input change during audit.')
}

let status = 'blocked_missing_reference_plane'
let antipad = { status: 'not_applicable_no_inner_copper_layer' }
let returnGeometry = { status: 'no_shared_internal_reference', reason: 'Two outer copper layers and no internal reference copper.' }
let requestedPorts = { model: 'openems_through_via', status: 'inapplicable',
  reason: 'Opposite-face microstrip ports require a common internal reference conductor and its local antipad.' }
const inner = copper.slice(1, -1)
if (inner.length) {
  const setup = capture.multilayer
  if (capture.exportDigest !== artwork.exportDigest || !setup || !Array.isArray(setup.innerCopperMembers) ||
      !setup.innerCopperMembers.every(row => row && Number.isSafeInteger(row.layer) && typeof row.name === 'string') ||
      setup.innerCopperMembers.length !== inner.length || inner.some(layer => !setup.innerCopperMembers.some(row => row.layer === layer)) ||
      !Array.isArray(setup.windowNm) || !Number.isSafeInteger(setup.portOffsetNm) || setup.portOffsetNm <= 0 || !setup.reference) {
    throw new Error('Multilayer audit requires an exact archive digest, complete inner layer/member mapping, a saved reference pour, window and explicit port offset.')
  }
  const plane = referencePours?.find(row => row.id === setup.reference.pourId && row.layer === setup.reference.layerId && row.net === setup.reference.net)
  if (!plane || plane.net === via.Net || !inner.includes(plane.layer)) {
    throw new Error('The selected reference must match a supported materialized inner pour and be on a different net from the via.')
  }
  const evidence = confirmViaReferenceArtwork(archive, viaShape, plane, setup.windowNm, setup.innerCopperMembers)
  const [top, bottom] = [1, 2].map(layer => launches.find(line => line.layer === layer))
  const direction = ({ pointsNm }) => pointsNm.find(point => String(point) !== String(centerNm)).map((value, i) => value - centerNm[i])
  const a = direction(top), b = direction(bottom)
  const axis = a.findIndex(value => value !== 0)
  const halfWidth = Math.max(top.widthNm, bottom.widthNm) / 2
  const offset = setup.portOffsetNm
  const hole = evidence.reference.antipadBoundsNm
  const window = evidence.windowNm
  if (axis < 0 || a[1 - axis] !== 0 || b[1 - axis] !== 0 || a[axis] * b[axis] >= 0 ||
      offset + halfWidth >= Math.min(Math.abs(a[axis]), Math.abs(b[axis])) ||
      offset - halfWidth <= Math.max(centerNm[axis] - hole[axis], hole[axis + 2] - centerNm[axis])) {
    throw new Error('The two measurement planes must face the via along opposed straight launches outside the antipad.')
  }
  const measurementCentersNm = [a, b].map(lead => centerNm.map((value, i) => value + (i === axis ? Math.sign(lead[i]) * offset : 0)))
  if (measurementCentersNm.some(point => point.some((value, i) => value - halfWidth <= window[i] || value + halfWidth >= window[i + 2]))) {
    throw new Error('The declared return window does not strictly cover both port cross sections.')
  }
  status = 'reference_artwork_verified'
  antipad = { status: 'saved_and_gerber_match', boundsNm: evidence.reference.antipadBoundsNm }
  returnGeometry = { status: 'common_inner_copper_in_declared_window', ...evidence }
  requestedPorts = { model: 'openems_through_via', status: 'geometry_checked_model_pending',
    measurementCentersNm, referenceLayer: plane.layer, referenceNet: plane.net,
    reason: 'The audit does not construct or launch a full-wave model. Establish local model and material applicability first.' }
}

console.log(JSON.stringify({
  method: 'saved_through_via_evidence', status, solverRuns: 0,
  source: { target, pcbName, manifestRevision: saved.manifestRevision, boardRevision: saved.boardRevision,
    sourceRevision: saved.sourceRevision, captureDigest: createHash('sha256').update(captureBytes).digest('hex'),
    archivePath: relative(process.cwd(), archivePath), archiveLink: capture.exportDigest ? 'historical_digest_and_path' : 'historical_path_current_digest' },
  via: { id: viaId, net: via.Net, centerNm }, artwork,
  physicalStack: layers.map(row => ({ layerId: row.layerId, type: row.layerType, zIndex: row.zIndex,
    thicknessNm: nm(row.thickness), material: row.material, nominalEr: row.permittivity })),
  antipad, returnGeometry, requestedPorts,
  limits: ['Drawings and drill programming, not a measured finished hole or plating thickness.',
    'Gerber has no electrical net identity. Launch nets are taken from the saved model after geometric cross-check.',
    'This audit does not claim that every outer-layer conductor is part of an RF return path.'],
}, null, 2))
