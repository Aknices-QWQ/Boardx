// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { createHash } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { relative } from 'node:path'
import { readSavedPcbAnalysis } from '../apps/pi-runtime/src/pcb-saved-source.ts'
import { confirmThroughViaArtwork, confirmViaOuterWindow, confirmViaReferenceArtwork, confirmViaReturnContacts } from '../apps/pi-runtime/src/pcb-top-polygon.ts'

const [, , manifest, pcbUuid, viaId, archivePath, capturePath, settingsPath, ...extra] = process.argv
if (!capturePath || extra.length) {
  throw new Error('Usage: sipi_via_evidence.mjs <manifest.eprj3> <pcbUuid> <viaId> <manufacturing.zip> <reopen-capture.json> [solver-settings.json]')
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
const meters = valueNm => valueNm * 1e-9
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const saved = await readSavedPcbAnalysis(manifest, pcbUuid, undefined, undefined, true)
const { target, pcbName, stackup, objects, referencePours, viaPadstacks } = saved.observation
const captureBytes = await boundedRead(capturePath, 4 * 1024 ** 2)
const capture = JSON.parse(captureBytes.toString('utf8'))
if (capture.revision !== saved.sourceRevision || typeof capture.archive !== 'string' ||
    await realpath(capture.archive) !== await realpath(archivePath) ||
    !Array.isArray(capture.path) || !capture.path.some(entry => entry?.kind === 'throughVia' && entry.id === viaId)) {
  throw new Error('The saved revision, selected via and manufacturing ZIP must match the independent reopen capture.')
}

const via = viaPadstacks?.find(via => via.id === viaId)
if (!via || !via.net || stackup.status !== 'observed' || stackup.value.unit !== 'mil') {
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

const { centerNm } = via
const setup = capture.multilayer
// Contact-only capture: { windowNm, innerCopperMembers, returnContacts: { viaIds, islands: [{ layer, id, net }] } }.
const contactSetup = setup?.returnContacts
const contactAudit = contactSetup !== undefined
const launches = contactAudit ? [] : objects.lines.value.filter(line => [1, 2].includes(line.Layer) && line.Net === via.net)
  .map(line => ({ id: line.PrimitiveId, layer: line.Layer, pointsNm: [[nm(line.StartX), nm(line.StartY)], [nm(line.EndX), nm(line.EndY)]],
    widthNm: nm(line.LineWidth) }))
  .filter(line => line.pointsNm.some(point => String(point) === String(centerNm)))
if (!contactAudit && ([1, 2].some(layer => launches.filter(line => line.layer === layer).length !== 1) ||
    launches.some(line => !capture.path.some(entry => entry?.kind === 'line' && entry.layer === line.layer && entry.id === line.id)))) {
  throw new Error('The independent reopen path must identify exactly one saved straight via launch on each outer layer.')
}

const archiveLimit = 8 * 1024 ** 2
const archive = await boundedRead(archivePath, archiveLimit)
const archiveDigest = sha256(archive)
if ((contactAudit || capture.exportDigest) && capture.exportDigest !== archiveDigest) {
  throw new Error('Evidence digest mismatch or input change during audit.')
}
const artwork = contactAudit ? undefined : confirmThroughViaArtwork(archive, via, launches)

let status = 'blocked_missing_reference_plane'
let antipad = { status: 'not_applicable_no_inner_copper_layer' }
let returnGeometry = { status: 'no_shared_internal_reference', reason: 'Two outer copper layers and no internal reference copper.' }
let requestedPorts = { model: 'openems_through_via', status: 'inapplicable',
  reason: 'Opposite-face microstrip ports require a common internal reference conductor and its local antipad.' }
let solverRequest
const inner = copper.slice(1, -1)
if (settingsPath && !inner.length) throw new Error('Cannot prepare a solver request without an audited shared inner reference.')
const completeLayerMapping = Array.isArray(setup?.innerCopperMembers) && setup.innerCopperMembers.length === inner.length &&
  setup.innerCopperMembers.every(row => row && Number.isSafeInteger(row.layer) && typeof row.name === 'string') &&
  inner.every(layer => setup.innerCopperMembers.some(row => row.layer === layer))
if (contactAudit) {
  const window = setup.windowNm
  if (settingsPath || !inner.length || !completeLayerMapping || !Array.isArray(window) || window.length !== 4 ||
      !window.every(Number.isSafeInteger) || window[0] >= window[2] || window[1] >= window[3]) {
    throw new Error('Local return contact audit requires a complete inner layer/member mapping and local window, without solver settings.')
  }
  const { viaIds, islands } = contactSetup ?? {}
  if (!Array.isArray(viaIds) || !viaIds.length || viaIds.length > 16 || !viaIds.every(id => typeof id === 'string' && id && id !== viaId) ||
      new Set(viaIds).size !== viaIds.length || !Array.isArray(islands) || !islands.length || islands.length > 24 ||
      !islands.every(row => row && inner.includes(row.layer) && typeof row.id === 'string' && row.id && typeof row.net === 'string' && row.net) ||
      new Set(islands.map(({ layer, id }) => JSON.stringify([layer, id]))).size !== islands.length) {
    throw new Error('Local return contact audit requires unique return via IDs and saved island selections.')
  }
  const candidates = viaIds.map(id => viaPadstacks.find(row => row.id === id))
  if (candidates.some(row => !row?.net || row.net === via.net)) {
    throw new Error('Each return via must identify a saved ordinary through-via on a net distinct from the signal.')
  }
  const evidence = confirmViaReturnContacts(archive, window, setup.innerCopperMembers, candidates, islands, referencePours)
  status = evidence.layers.some(layer => layer.contacts.some(contact => contact.status === 'unverified'))
    ? 'local_return_contacts_incomplete' : 'local_return_contacts_audited'
  returnGeometry = { status, ...evidence }
  antipad = { status: 'signal_antipad_not_audited_in_contact_mode' }
  requestedPorts = { model: 'openems_through_via', status: 'not_audited', reason: 'Local return contact evidence alone does not establish a solver model.' }
} else if (inner.length) {
  if (capture.exportDigest !== archiveDigest || !completeLayerMapping ||
      !Array.isArray(setup.windowNm) || !Number.isSafeInteger(setup.portOffsetNm) || setup.portOffsetNm <= 0 || !setup.reference) {
    throw new Error('Multilayer audit requires an exact archive digest, complete inner layer/member mapping, a saved reference pour, window and explicit port offset.')
  }
  const plane = referencePours?.find(row => row.id === setup.reference.pourId && row.layer === setup.reference.layerId && row.net === setup.reference.net)
  if (!plane || plane.net === via.net || !inner.includes(plane.layer)) {
    throw new Error('The selected reference must match a supported materialized inner pour and be on a different net from the via.')
  }
  const evidence = confirmViaReferenceArtwork(archive, via, plane, setup.windowNm, setup.innerCopperMembers)
  if (via.unusedInnerLayerIds.includes(plane.layer) && evidence.layers.some(row => row.status === 'reference' && row.innerLand !== null)) {
    throw new Error('Manufacturing artwork contains an inner land that the saved via marks unused.')
  }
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

  if (settingsPath) {
    const settingsBytes = await boundedRead(settingsPath, 32 * 1024)
    const settings = JSON.parse(settingsBytes.toString('utf8'))
    const positive = value => Number.isFinite(value) && value > 0
    if (settings.approximation !== 'lossless_pec_no_mask' || ![settings.materialSource, settings.barrelSource].every(value =>
      typeof value === 'string' && value.trim() && value.length <= 256) ||
      ![settings.barrelOuterDiameterM, settings.er, settings.referenceOhm, settings.absoluteSTolerance].every(positive) ||
      !Array.isArray(settings.bandHz) || settings.bandHz.length !== 2 || !settings.bandHz.every(positive) || settings.bandHz[0] >= settings.bandHz[1]) {
      throw new Error('Solver preparation requires explicit material/barrel sources, dimensions, band, reference, tolerance and lossless PEC/no-mask acknowledgment.')
    }
    const referenceIndex = layers.findIndex(row => row.layerId === plane.layer)
    const dielectricHeight = rows => rows.filter(row => row.kind === 'dielectric').reduce((total, row) => total + nm(row.thickness), 0)
    const h = dielectricHeight(layers.slice(0, referenceIndex))
    const otherH = dielectricHeight(layers.slice(referenceIndex + 1))
    const media = layers.filter(row => row.kind === 'dielectric')
    if (!h || h !== otherH || media.some(row => !row.material || row.material !== media[0].material ||
      !positive(row.permittivity) || row.permittivity !== media[0].permittivity)) {
      throw new Error('The solver requires symmetric nominal dielectric heights with one homogeneous saved material.')
    }
    const aperture = centerNm[0] - hole[0]
    if (top.widthNm !== bottom.widthNm || [centerNm[1] - hole[1], hole[2] - centerNm[0], hole[3] - centerNm[1]].some(edge => edge !== aperture) ||
      evidence.layers.some(row => row.status === 'reference' && row.innerLand !== null)) {
      throw new Error('The solver requires equal-width launches and a centered square antipad without an inner signal land.')
    }
    const boardOutline = objects.polylines.value
    const outline = boardOutline?.length === 1 ? boardOutline[0] : null
    const points = outline ? [outline.path[0], outline.path[1], ...outline.path.slice(3)].map(nm) : []
    if (!outline || points.length !== 10 || points[0] !== points[8] || points[1] !== points[9]) {
      throw new Error('The solver requires one saved rectangular board outline and no cutouts.')
    }
    const contourNm = Array.from({ length: 4 }, (_, i) => points.slice(i * 2, i * 2 + 2))
    const outer = confirmViaOuterWindow(archive, via, launches, { id: outline.PrimitiveId, contourNm }, window)
    const auditHalf = i => Math.min(centerNm[i] - window[i], window[i + 2] - centerNm[i])
    const xAxisBoard = [0, 0]
    xAxisBoard[axis] = -Math.sign(a[axis])
    solverRequest = { method: 'openems_through_via', model: {
      source: 'Saved PCB and same-revision manufacturing artwork; lossless PEC approximation with explicit materials and barrel input',
      dielectricHeightEachM: meters(h), traceWidthM: meters(top.widthNm), landDiameterM: meters(via.landNm),
      barrelOuterDiameterM: settings.barrelOuterDiameterM, antipadSideM: meters(2 * aperture), referencePlaneOffsetM: meters(offset),
      er: settings.er, referenceOhm: settings.referenceOhm, bandHz: settings.bandHz, absoluteSTolerance: settings.absoluteSTolerance,
      boardEvidence: { target, viaId, boardRevision: saved.boardRevision, manifestRevision: saved.manifestRevision, sourceRevision: saved.sourceRevision,
        archiveDigest: artwork.exportDigest, captureDigest: sha256(captureBytes), settingsDigest: sha256(settingsBytes),
        outer, reference: evidence.reference, layerArtwork: [...artwork.layers.map(({ layer, artworkDigest }) => ({ layer, artworkDigest })), ...evidence.layers],
        drillArtworkDigest: artwork.platedDrillDigest, nominalDrillDiameterM: meters(via.holeNm), launchIds: [top.id, bottom.id],
        viaCenterNm: centerNm, measurementCentersNm, xAxisBoard, windowNm: window,
        materialAssumptions: { approximation: settings.approximation, materialSource: settings.materialSource, barrelSource: settings.barrelSource },
        verifiedWindowHalfExtentsM: [meters(auditHalf(axis)), meters(auditHalf(1 - axis))],
        verifiedLaunchLengthsM: [meters(Math.abs(a[axis])), meters(Math.abs(b[axis]))],
      },
    } }
    requestedPorts = { ...requestedPorts, status: 'request_prepared', reason: 'Solver still must validate the full domain and run all phases.' }
  }
}

if (!(await boundedRead(archivePath, archiveLimit)).equals(archive) ||
    !(await boundedRead(capturePath, 4 * 1024 ** 2)).equals(captureBytes) ||
    (await readSavedPcbAnalysis(manifest, pcbUuid)).sourceRevision !== saved.sourceRevision) {
  throw new Error('Evidence digest mismatch or input change during audit.')
}
console.log(JSON.stringify({
  method: 'saved_through_via_evidence', status, solverRuns: 0,
  source: { target, pcbName, manifestRevision: saved.manifestRevision, boardRevision: saved.boardRevision,
    sourceRevision: saved.sourceRevision, captureDigest: sha256(captureBytes),
    archivePath: relative(process.cwd(), archivePath), archiveDigest,
    archiveLink: capture.exportDigest ? 'historical_digest_and_path' : 'historical_path_current_digest' },
  via: { id: viaId, net: via.net, centerNm, unusedInnerLayerIds: via.unusedInnerLayerIds }, artwork,
  physicalStack: layers.map(row => ({ layerId: row.layerId, type: row.layerType, zIndex: row.zIndex,
    thicknessNm: nm(row.thickness), material: row.material, nominalEr: row.permittivity })),
  antipad, returnGeometry, requestedPorts, solverRequest,
  limits: ['Drawings and drill programming, not a measured finished hole or plating thickness.',
    'Gerber has no electrical net identity. Net attribution comes from saved geometry after cross-check.',
    'This audit does not claim that every outer-layer conductor is part of an RF return path.'],
}, null, 2))
