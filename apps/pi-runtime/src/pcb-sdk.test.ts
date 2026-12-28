// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createPcbSdkTool, runTrustedPcbSdk } from './pcb-sdk.js'
import { checkBottomViaSpacing, checkDrillSpacing, readTrackConstraints, readViaConstraints, runPcbSdkTrial } from './pcb-sdk-trial.js'
import { inspectPcbPublication, movePcbCopyWithoutReplace, publishPcbCopy, registerVerifiedPcbCopy } from './pcb-sdk-publication.js'
import { bottomCopperSpacingRules, bottomPadSpacingRules } from './pcb-spacing.js'

const target = { projectUuid: 'project', pcbUuid: 'board' }
const areaNm: [number, number][] = [[0, 0], [10_000_000, 0], [10_000_000, 10_000_000], [0, 10_000_000]]

test('bottom Via / Via checks candidate-to-existing and candidate-to-candidate copper separately from drills', async () => {
  const via = { id: 'draft-via-1', kind: 'via' as const, net: 'GND', centerNm: [20_447_000, -4_257_040], sizeNm: [762_000, 762_000] }
  const other = { ...via, id: 'reference-via', net: '+3V3', centerNm: [21_564_600, -5_461_000] }
  const nets = [via.net, other.net].map(name => ({ name, type: 'net', 'Safe Spacing': 'default' }))
  const selectors = [other, via].map(({ net }) => ({ name: net, type: 'net' }))
  const pairs = [{ net1: selectors[0], net2: selectors[1], rule: 'via-pair' }]
  const rule = (gap: number, isSetDefault: boolean) => ({ isSetDefault, unit: 'mm', row: ['Track', 'Via'], column: ['Track', 'Via'],
    tables: { '1': { status: 1, content: [[0.1], [0.1, gap]] } } })
  const check = (gap: number, existing = [other], candidates = [via]) => checkBottomViaSpacing(target, {
    objects: { regions: { status: 'observed', value: [] } },
    rules: { status: 'observed', value: { spacingAssignments: { nets, pairs, regions: [] },
      config: { Spacing: { 'Safe Spacing': { default: rule(0.15, true), 'via-pair': rule(gap, false) } } } } },
  } as Parameters<typeof checkBottomViaSpacing>[1], existing, candidates, false)
  assert.deepEqual(await check(0.3999992), [{ rule: 'via-pair', source: 'netPair', selectors, clearanceNm: 400_000 }])
  const violation = { rule: 'via-pair', source: 'netPair', selectors, clearanceNm: 1_200_001,
    viaId: via.id, otherViaId: other.id, nets: [via.net, other.net], gapNm: 880_726 }
  await assert.rejects(check(1.20000014), { spacingViolation: violation })
  await assert.rejects(check(1.20000014, [], [other, via]), { spacingViolation: violation })
  assert.equal(await check(1.20000014, [{ ...other, net: via.net }]), undefined)
})

test('bottom via spacing reads native cells without inheriting track-to-pad precedence', () => {
  const table = (gap: number, isSetDefault = false) => ({ isSetDefault, unit: 'mm', row: ['Track', 'Via'], column: ['Track', 'Via'],
    tables: { '1': { status: 1, content: [[0, gap], [0.2, 0]] } } })
  const rules = { standard: table(0.15, true), classRule: table(1.35), pairRule: table(0.85) }
  const config = { Spacing: { 'Safe Spacing': rules } }
  const ground = { type: 'net', name: 'GND', 'Safe Spacing': 'default' }
  const power = { type: 'net', name: '+3V3', 'Safe Spacing': 'default' }
  const group = { type: 'netClass', name: 'power', 'Safe Spacing': 'classRule', sub: [{ ...power, 'Safe Spacing': 'classRule' }] }
  const selectors = [{ type: 'net', name: '+3V3' }, { type: 'net', name: 'GND' }]
  const pair = { net1: selectors[0], net2: selectors[1], rule: 'pairRule' }
  const trace = { net: 'GND', widthNm: 127_000 }
  const via = { net: '+3V3', centerNm: [1_000_000, 600_000], sizeNm: [762_000, 762_000] }
  const select = (nets: unknown[], pairs: unknown[]) => bottomCopperSpacingRules(config, { nets, pairs, regions: [] }, [], 'Track / Via')(
    trace, [0, 0], [2_000_000, 0], via)
  assert.equal(select([ground, power], []).clearanceNm, 200_000)
  assert.deepEqual(select([ground, power], [pair]), { rule: 'pairRule', source: 'netPair', selectors, clearanceNm: 850_000 })
  assert.equal(select([ground, group], [pair]).clearanceNm, 1_350_000)
  const triangular = { ...rules.standard, tables: { '1': { status: 1, content: [[0], [0.2, 0]] } } }
  assert.equal(bottomCopperSpacingRules({ Spacing: { 'Safe Spacing': { standard: triangular } } },
    { nets: [ground, power], pairs: [], regions: [] }, [], 'Track / Via')(trace, [0, 0], [2_000_000, 0], via).clearanceNm, 200_000)
  const missing = { ...rules.standard, row: ['Track'] }
  assert.throws(() => bottomCopperSpacingRules({ Spacing: { 'Safe Spacing': { standard: missing } } },
    { nets: [ground, power], pairs: [], regions: [] }, [], 'Track / Via'), /Track \/ Via/)
  const padTable = (gap: number, isSetDefault = false) => ({ isSetDefault, unit: 'mm', row: ['Track', 'SMD Pad', 'Via'],
    column: ['Track', 'SMD Pad', 'Via'], tables: { '1': { status: 1, content: [[0], [0.1, 0], [0.2, gap, 0]] } } })
  const padRules = { standard: padTable(0.15, true), pairRule: padTable(0.66) }
  const padConfig = { Spacing: { 'Safe Spacing': padRules } }
  const pad = { net: '+3V3', centerNm: [1_000_000, 600_000], sizeNm: [1_219_200, 609_600] }
  assert.deepEqual(bottomCopperSpacingRules(padConfig, { nets: [ground, power], pairs: [pair], regions: [] }, [], 'Via / SMD Pad')(
    { net: 'GND', widthNm: 762_000 }, [0, 0], [0, 0], pad), { rule: 'pairRule', source: 'netPair', selectors, clearanceNm: 660_000 })
})

test('bottom pad clearance keeps the stricter network or intersecting region rule for each copper pair', () => {
  const table = (gap: number, isSetDefault = false) => ({ isSetDefault, unit: 'mm', row: ['SMD Pad'], column: ['Track'], tables: {
    '1': { status: 1, content: [[0.25]] }, '2': { status: 1, content: [[gap]] },
  } })
  const config = { Spacing: { 'Safe Spacing': { standard: table(0.15, true), named: table(0.4), area: table(0.6) } } }
  const nets = [{ type: 'net', name: 'GND', 'Safe Spacing': 'default' }, { type: 'net', name: '+3V3', 'Safe Spacing': 'named' }]
  const regions = [{ type: 'region', name: 'region-id', constraintName: 'fine', 'Safe Spacing': 'area' }]
  const shape = { PrimitiveId: 'region-id', RegionName: 'fine', Layer: 2, RuleType: [9], path: ['R', 20, 20, 20, 40, 0, 0] }
  const select = bottomPadSpacingRules(config, { nets, regions, pairs: [] }, [shape])
  const trace = { net: 'GND', widthNm: 100_000 }
  const pad = { id: 'p2', ownerId: 'c2', net: '+3V3', sizeNm: [400_000, 200_000], centerNm: [1_600_000, 100_000] }
  assert.deepEqual(select(trace, [600_000, 0], [750_000, 0], pad), { rule: 'area', source: 'region', name: 'fine', regionId: 'region-id', clearanceNm: 600_000 })
  assert.deepEqual(select(trace, [2_000_000, 0], [3_000_000, 0], pad), { rule: 'named', source: 'net', name: '+3V3', clearanceNm: 400_000 })
  assert.throws(() => bottomPadSpacingRules(config, { nets, regions, pairs: [{}] }, [shape]), /网络对间距矩阵/)
  assert.throws(() => bottomPadSpacingRules(config, { nets, regions, pairs: [] }, [{ ...shape, Layer: 1 }]), /图层/)
  assert.throws(() => bottomPadSpacingRules(config, { nets, regions, pairs: [] }, [{ ...shape, path: ['R', 0, 0, 20, 40, 0, 4] }]), /无圆角/)
  const dangling = bottomPadSpacingRules(config, { nets: [{ ...nets[0], 'Safe Spacing': 'missing' }, nets[1]], regions, pairs: [] }, [shape])
  assert.throws(() => dangling(trace, [0, 0], [2_000_000, 0], pad), /missing/)
})

test('bottom pad clearance resolves network classes and unordered typed matrix selectors', () => {
  const table = (gap: number, isSetDefault = false) => ({ isSetDefault, unit: 'mm', row: ['SMD Pad'], column: ['Track'],
    tables: { '1': { status: 1, content: [[gap]] } } })
  const config = { Spacing: { 'Safe Spacing': { standard: table(0.15, true), power: table(0.4), pair: table(0.7) } } }
  const net = (name: string) => ({ type: 'net', name, 'Safe Spacing': 'default' })
  const netClass = (name: string, member: string, rule = 'default') => ({ type: 'netClass', name, sub: [net(member)], 'Safe Spacing': rule })
  const ground = netClass('return', 'GND')
  const power = netClass('power', '+3V3', 'power')
  const nets = [ground, power, net('spare'), net('power')]
  const track = { net: 'GND', widthNm: 127_000 }
  const pad = { id: 'p', ownerId: 'c', net: '+3V3', centerNm: [0, 0], sizeNm: [400_000, 200_000] }
  const between = (type: string, name: string) => ({ net1: { type, name }, net2: { type: 'netClass', name: 'return' }, rule: 'pair' })
  const selected = (pairs: unknown[], obstacle = pad) => bottomPadSpacingRules(config, { nets, regions: [], pairs }, [])(track, [0, 0], [1, 0], obstacle)
  assert.deepEqual(selected([]), { rule: 'power', source: 'netClass', name: 'power', clearanceNm: 400_000 })
  for (const pair of [between('netClass', 'power'), between('net', '+3V3')]) {
    const result = { rule: 'pair', source: 'netPair', selectors: [pair.net1, pair.net2], clearanceNm: 700_000 }
    assert.deepEqual(selected([pair]), result)
    assert.equal(selected([pair], { ...pad, net: 'spare' }).rule, 'standard')
    assert.equal(selected([pair], { ...pad, net: '' }).rule, 'standard')
  }
  assert.equal(selected([between('net', 'power')]).rule, 'power')
  assert.equal(selected([{ ...between('netClass', 'power'), rule: null, copperRuleName: 'plane-only' }]).rule, 'power')
  assert.equal(selected([{ ...between('netClass', 'power'), rule: 'standard' }]).rule, 'power')
  assert.throws(() => selected([between('netClass', 'missing')]), /选择器不存在/)
  assert.throws(() => selected([{ ...between('netClass', 'power'), rule: 'missing' }]), /missing/)
  const memberRule = { ...net('+3V3'), 'Safe Spacing': 'pair' }
  const assignments = { regions: [], pairs: [], nets: [ground, { ...power, sub: [memberRule] }] }
  const overridden = bottomPadSpacingRules(config, assignments, [])(track, [0, 0], [1, 0], pad)
  assert.deepEqual(overridden, { rule: 'pair', source: 'net', name: '+3V3', clearanceNm: 700_000 })
  const duplicate = bottomPadSpacingRules(config, { ...assignments, nets: [...assignments.nets, net('+3V3')] }, [])
  assert.throws(() => duplicate(track, [0, 0], [1, 0], pad), /无法唯一/)
})

test('an exact native network pair takes precedence over a synchronized class even with a lower threshold', () => {
  const table = (gap: number, isSetDefault = false) => ({ isSetDefault, unit: 'mm', row: ['SMD Pad'], column: ['Track'],
    tables: { '1': { status: 1, content: [[gap]] } } })
  const config = { Spacing: { 'Safe Spacing': { standard: table(0.15, true), classRule: table(1.35), pairRule: table(0.85) } } }
  const ground = { type: 'net', name: 'GND', 'Safe Spacing': 'default' }
  const power = { type: 'netClass', name: 'power', 'Safe Spacing': 'classRule',
    sub: [{ type: 'net', name: '+3V3', 'Safe Spacing': 'classRule' }] }
  const net1 = { type: 'net', name: '+3V3' }, net2 = { type: 'net', name: 'GND' }
  const pair = { net1, net2, rule: 'pairRule' }
  const track = { net: 'GND', widthNm: 127_000 }
  const pad = { id: 'p', ownerId: 'c', net: '+3V3', centerNm: [0, 0], sizeNm: [400_000, 200_000] }
  const select = (nets: unknown[], pairs: unknown[]) => bottomPadSpacingRules(config, { nets, pairs, regions: [] }, [])(track, [0, 0], [1, 0], pad)
  for (const row of [pair, { ...pair, net1: net2, net2: net1 }]) {
    assert.deepEqual(select([ground, power], [row]), { rule: 'pairRule', source: 'netPair', selectors: [row.net1, row.net2], clearanceNm: 850_000 })
  }
  assert.equal(select([ground, power], []).rule, 'classRule')
  assert.equal(select([ground, power], [{ ...pair, net1: { type: 'netClass', name: 'power' } }]).rule, 'classRule')
  assert.equal(select([ground, { ...power, sub: [{ ...power.sub[0], 'Safe Spacing': 'default' }] }], [pair]).rule, 'classRule')
  const region = { name: 'r', constraintName: 'local', 'Safe Spacing': 'standard' }
  const shape = { PrimitiveId: 'r', RegionName: 'local', Layer: 2, RuleType: [9], path: ['R', -5, 5, 10, 10, 0, 0] }
  const withRegion = bottomPadSpacingRules(config, { nets: [ground, power], pairs: [pair], regions: [region] }, [shape])
  assert.equal(withRegion(track, [0, 0], [1, 0], pad).rule, 'classRule')
})

test('a single spacing region takes precedence over an exact net pair only when it fully contains both copper objects', () => {
  const table = (gap: number, isSetDefault = false) => ({ isSetDefault, unit: 'mm', row: ['SMD Pad'], column: ['Track'],
    tables: { '1': { status: 1, content: [[gap]] } } })
  const config = { Spacing: { 'Safe Spacing': { standard: table(0.15, true), low: table(0.85), high: table(1.35) } } }
  const nets = ['+3V3', 'GND'].map(name => ({ name, type: 'net', 'Safe Spacing': 'default' }))
  const pair = { net1: { type: 'net', name: '+3V3' }, net2: { type: 'net', name: 'GND' }, rule: 'high' }
  const region = { name: 'r', constraintName: 'local', 'Safe Spacing': 'low' }
  const shape = { PrimitiveId: 'r', RegionName: 'local', Layer: 2, RuleType: [9], path: ['R', 0, 100, 100, 100, 0, 0] }
  const track = { net: 'GND', widthNm: 127_000 }
  const pad = { id: 'p', ownerId: 'c', net: '+3V3', centerNm: [1_700_000, 1_100_000], sizeNm: [1_200_000, 600_000] }
  const a = [700_000, 2_000_000], b = [1_400_000, 2_000_000]
  const choose = bottomPadSpacingRules(config, { nets, pairs: [pair], regions: [region] }, [shape])
  assert.deepEqual(choose(track, a, b, pad), { rule: 'low', source: 'region', name: 'local', regionId: 'r', clearanceNm: 850_000 })
  assert.equal(choose(track, [63_500, a[1]!], b, pad).source, 'netPair')
  assert.equal(choose(track, a, b, { ...pad, centerNm: [2_000_000, 1_100_000] }).source, 'netPair')
  assert.equal(choose(track, a, [2_600_000, b[1]!], pad).source, 'netPair')
  const overlap = bottomPadSpacingRules(config, { nets, pairs: [pair], regions: [region, { ...region, name: 'r2', constraintName: 'overlap' }] },
    [shape, { ...shape, PrimitiveId: 'r2', RegionName: 'overlap' }])
  assert.equal(overlap(track, a, b, pad).source, 'netPair')
})

test('verified PCB copy publication binds file contents and recovers a lost move response without overwriting', { skip: process.platform !== 'win32' }, async t => {
  const { root } = await fixture(t, '')
  const folder = join(root, 'trial')
  const manifest = join(folder, 'sample.eprj3')
  const board = join(folder, 'pcb', 'PCB1.epcb2')
  await mkdir(join(folder, 'pcb'), { recursive: true })
  await writeFile(manifest, 'verified manifest')
  await writeFile(board, 'verified board')
  const hash = (source: string) => createHash('sha256').update(source).digest('hex')
  const planId = hash('plan'), candidateId = hash('candidate')
  const { artifactId } = await registerVerifiedPcbCopy(root, { planId, candidateId, sourceTarget: target, trialManifest: manifest,
    sourceManifest: join(root, 'source', 'sample.eprj3'),
    saved: { pcbName: 'PCB1', manifestRevision: hash('verified manifest'), boardRevision: hash('verified board') } })
  await assert.rejects(publishPcbCopy(root, target, hash('other plan'), artifactId, 'Different plan'), /计划不匹配/)
  const occupied = join(root, 'Occupied')
  await mkdir(occupied)
  await assert.rejects(publishPcbCopy(root, target, planId, artifactId, 'Occupied'), /未覆盖/)
  await writeFile(board, 'changed')
  await assert.rejects(publishPcbCopy(root, target, planId, artifactId, 'Changed trial'), /摘要已变化/)
  await writeFile(board, 'verified board')
  let moves = 0
  const first = await publishPcbCopy(root, target, planId, artifactId, 'Published project', undefined, async (staged, destination) => {
    moves++
    await movePcbCopyWithoutReplace(staged, destination)
    throw new Error('move reply lost')
  })
  assert.equal(first.status, 'published_copy')
  const tool = createPcbSdkTool(root, target.projectUuid, async () => assert.fail('publication must not access EDA'))
  const status = await tool.execute('status', { target, publicationId: first.publicationId }, undefined, undefined, undefined as never)
  assert.deepEqual(status.details, first)
  const byRequest = await tool.execute('status', { target, planId,
    publish: { artifactId, directory: 'Published project', checkOnly: true } }, undefined, undefined, undefined as never)
  assert.deepEqual(byRequest.details, first)
  const retry = await publishPcbCopy(root, target, planId, artifactId, 'Published project', undefined, async () => { moves++ })
  assert.deepEqual(retry, first)
  assert.equal(moves, 1)
  await writeFile(join(root, 'Published project', 'pcb', 'PCB1.epcb2'), 'edited after publication')
  assert.equal((await inspectPcbPublication(root, target, first.publicationId)).status, 'published_files_changed')
  await assert.rejects(movePcbCopyWithoutReplace(folder, occupied))
  assert.equal(await readFile(manifest, 'utf8'), 'verified manifest')
  const unclear = await publishPcbCopy(root, target, planId, artifactId, 'Unknown state', undefined, async () => { throw new Error('uncertain move') })
  assert.equal(unclear.status, 'publication_unconfirmed')
  assert.deepEqual(await publishPcbCopy(root, target, planId, artifactId, 'Unknown state', undefined, async () => { moves++ }), unclear)
  assert.equal(moves, 1)
})

const widthRegion = { type: 'region', name: 'width-region', constraintName: 'narrow-area', Track: 'wide',
  'Safe Spacing': null, 'Copper Safe Spacing': null, 'Plane Safe Spacing': null, 'Other Spacing': null,
  'Differential Pair': null, 'Via Size': null, 'Plane Zone': null, 'Copper Zone': null, 'Creepage Distance': null, Height: null }
const widthRegionShape = { getState_PrimitiveId: () => widthRegion.name, getState_RegionName: () => widthRegion.constraintName,
  getState_Layer: () => 2, getState_RuleType: () => [9], getState_ComplexPolygon: () => ({ getSource: () => ['R', 20, 40, 40, 60, 0, 0] }) }

test('trial checks network, layer and intersecting regional width bounds', async () => {
  const state = { regions: [] as Record<string, unknown>[], rule: 'default' }
  const named = (minValue: number, isSetDefault: boolean) => ({ isSetDefault, unit: 'mm', form: { data: { '1': { minValue, maxValue: 2.54 } } } })
  const regional = named(0.2032, false)
  const eda = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: target.pcbUuid, parentProjectUuid: target.projectUuid }) },
    pcb_PrimitiveRegion: { getAll: async () => [widthRegionShape] },
    pcb_Drc: {
      getCurrentRuleConfiguration: async () => ({ config: { Physics: { Track: { defaultWidth: named(0.127, true),
        wide: { ...regional, form: { ...regional.form, status: 1 } } } } } }),
      getNetRules: async () => [{ type: 'net', name: 'GND', Track: state.rule }],
      getRegionRules: async () => state.regions,
    },
  }
  const read = (widthNm: number, layer: 'Top' | 'Bottom' = 'Top', pointsNm: [number, number][] = [[0, 0], [10_000_000, 0]]) => readTrackConstraints(target, [
    { type: 'drawTrace', id: 'preview', net: 'GND', layer, widthNm, pointsNm },
  ], async code => new Function('eda', `return (async()=>{${code}})()`)(eda))
  assert.deepEqual(await read(127_000), [{ net: 'GND', layer: 'Top', rule: 'defaultWidth', widthNm: 127_000, minNm: 127_000, maxNm: 2_540_000 }])
  assert.equal((await read(127_000, 'Bottom'))[0]?.minNm, 127_000)
  await assert.rejects(read(25_400), /超出原生规则/)
  state.rule = 'wide'
  await assert.rejects(read(127_000), /超出原生规则 wide/)
  state.rule = 'default'
  state.regions = [widthRegion]
  await assert.rejects(read(127_000, 'Bottom'), { widthViolation: { net: 'GND', layer: 'Bottom', rule: 'wide', widthNm: 127_000,
    minNm: 203_200, maxNm: 2_540_000, trackId: 'preview', regionId: widthRegion.name, name: widthRegion.constraintName, segmentIndices: [0] } })
  assert.deepEqual((await read(254_000, 'Bottom')).map(row => row.rule), ['defaultWidth', 'wide'])
  assert.deepEqual((await read(127_000, 'Bottom', [[0, 2_000_000], [10_000_000, 2_000_000]])).map(row => row.rule), ['defaultWidth'])
  assert.deepEqual((await read(127_000)).map(row => row.rule), ['defaultWidth'])
  state.regions = [{ ...widthRegion, 'Other Spacing': 'unknown-override' }]
  await assert.rejects(read(254_000), /区域覆盖规则/)
})

test('native through-via trial resolves network and regional size and hole spacing', async () => {
  const state = { regions: [] as Record<string, unknown>[], member: 'default', group: 'default', layers: [1, 2], deviceSpacing: 4 }
  const eda = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: target.pcbUuid, parentProjectUuid: target.projectUuid }) },
    pcb_Layer: { getStackup: async () => ({ layers: state.layers.map(layerId => ({ layerId, kind: 'copper' })) }) },
    pcb_PrimitiveRegion: { getAll: async () => [widthRegionShape] },
    pcb_Drc: {
      getCurrentRuleConfiguration: async () => ({ config: {
        Physics: { 'Via Size': { standard: { isSetDefault: true, unit: 'mm', form: {
          viaInnerdiameterMin: 0.2999994, viaInnerdiameterMax: 1, viaOuterdiameterMin: 0.499999, viaOuterdiameterMax: 2,
        } }, custom: { unit: 'mm', form: {
          viaInnerdiameterMin: 0.4572, viaInnerdiameterMax: 1, viaOuterdiameterMin: 0.8128, viaOuterdiameterMax: 2,
        } } } },
        Spacing: { 'Other Spacing': { standard: { isSetDefault: true, unit: 'mil', form: { hole2Hole: 10, device2device: 4, thru2Smd: 0 } },
          holes: { isSetDefault: false, unit: 'mil', form: { hole2Hole: 20, device2device: state.deviceSpacing, thru2Smd: 0 } } } },
      } }),
      getNetRules: async () => [{ 'Via Size': state.group, sub: [{ name: 'GND', 'Via Size': state.member }] }],
      getRegionRules: async () => state.regions,
    },
  }
  const read = (drillNm: number, diameterNm = 600_000, atNm: [number, number] = [0, 0]) =>
    readViaConstraints(target, [{ type: 'placeThroughVia', id: 'via', net: 'GND', atNm, drillNm, diameterNm }],
      async code => new Function('eda', `return (async()=>{${code}})()`)(eda))
  assert.deepEqual(await read(300_000), { holeSpacingNm: 254_000, sizes: [{ id: 'via', rule: 'standard',
    drillNm: [300_000, 1_000_000], diameterNm: [499_999, 2_000_000] }] })
  await assert.rejects(read(127_000), /超出原生尺寸规则/)
  state.member = 'standard'
  await assert.rejects(read(300_000), /分组尺寸规则不一致/)
  state.group = 'standard'
  state.regions = [widthRegion]
  assert.equal((await read(300_000)).sizes[0]?.rule, 'standard')
  state.regions = [{ ...widthRegion, Track: null, 'Via Size': 'custom' }]
  assert.equal((await read(300_000)).sizes.length, 1)
  await assert.rejects(read(300_000, 600_000, [1_000_000, 0]), { viaSizeViolation: { id: 'via', rule: 'custom',
    drillNm: [457_200, 1_000_000], diameterNm: [812_800, 2_000_000], regionId: widthRegion.name, name: widthRegion.constraintName,
    actualDrillNm: 300_000, actualDiameterNm: 600_000 } })
  await assert.rejects(read(508_000, 762_000, [1_000_000, 0]), /超出原生尺寸规则 custom/)
  await assert.rejects(read(381_000, 914_400, [51_000, 0]), /超出原生尺寸规则 custom/)
  const accepted = await read(508_000, 914_400, [1_000_000, 0])
  assert.deepEqual(accepted.sizes.map(row => row.rule), ['standard', 'custom'])
  state.regions = [{ ...widthRegion, 'Via Size': 'custom' }]
  await assert.rejects(read(300_000), /区域覆盖规则/)
  state.regions = [{ ...widthRegion, Track: null, 'Other Spacing': 'holes' }]
  const constraints = await read(300_000)
  assert.deepEqual(constraints.holeSpacingRegions?.map(row => [row.rule, row.clearanceNm]), [['holes', 508_000]])
  assert.deepEqual(constraints.sizes.map(row => row.rule), ['standard'])
  const check = (viaX: number, otherX: number) => checkDrillSpacing({ objects: {
    pads: { status: 'observed', value: [] },
    vias: { status: 'observed', value: [{ PrimitiveId: 'other', X: otherX / 25_400, Y: 0, HoleDiameter: 300_000 / 25_400 }] },
  } } as Parameters<typeof checkDrillSpacing>[0], [{ type: 'placeThroughVia', id: 'via', net: 'GND', atNm: [viaX, 0],
    drillNm: 300_000, diameterNm: 600_000 }], constraints, new Set(), [])
  assert.throws(() => check(1_000_000, 1_650_000), { holeSpacingViolation: { rule: 'holes', regionId: widthRegion.name,
    name: widthRegion.constraintName, clearanceNm: 508_000, viaId: 'via', otherId: 'other', lowerBoundGapNm: 349_999 } })
  assert.doesNotThrow(() => check(1_000_000, 1_900_000))
  assert.doesNotThrow(() => check(2_000_000, 2_650_000))
  state.deviceSpacing = 5
  await assert.rejects(read(300_000), /不只修改孔距/)
  state.regions = []
  state.layers = [1, 3, 2]
  await assert.rejects(read(300_000), /两层板/)
})

async function fixture(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'boardx-pcb-sdk-test-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const scriptPath = 'scripts/pcb/design.py'
  const snapshotFile = join(root, 'board.json')
  await mkdir(join(root, 'scripts', 'pcb'), { recursive: true })
  await writeFile(join(root, scriptPath), source)
  const snapshot = {
    schemaVersion: 1, source: 'detached', target, layers: ['Top', 'Bottom'],
    outline: { outer: { vertices: areaNm.map(([x, y]) => ({ x, y })) }, holes: [] },
    parts: [], keepouts: [],
    tracks: [{ id: 'existing', net: 'VDD', layer: 'Top', width: 200_000, points: [{ x: 2_000_000, y: 2_000_000 }, { x: 3_000_000, y: 2_000_000 }] }],
    rules: { source: 'fixture', min_width: 150_000, copper_clearance: 100_000, edge_clearance: 100_000 },
    coverage: { outline: true, layers: true, parts: true, copper: true, areas: true, connectivity: true },
  }
  await writeFile(snapshotFile, JSON.stringify(snapshot))
  const input = { target, scriptPath, snapshot: { detachedPath: 'board.json' },
    scope: { id: 'fixture', areaNm, movableParts: [], nets: ['VDD'], layers: ['Top'] } }
  return { root, input, snapshotFile }
}

const planScript = `from pcb import Candidate, Report, mm, point

def run(project, pcb):
    def candidate(width):
        draft = pcb.fork(str(width))
        draft.trace(net='VDD', layer='Top', width=width, points=[point(mm(5), mm(5)), point(mm(7), mm(5))])
        return Candidate(str(width), draft.change_set(), Report((), -42), 1)
    return [candidate(200_000), candidate(50_000)]
`

test('trusted planner replays exact candidates in a separate process and ignores script reports', async t => {
  const { root, input, snapshotFile } = await fixture(t, planScript)
  const before = await readFile(snapshotFile, 'utf8')
  const result = await runTrustedPcbSdk(root, input)
  const [{ traceLengthNm, changeSet }] = result.candidates as { traceLengthNm: number; changeSet: { operations: { widthNm: number }[] } }[]
  assert.equal(traceLengthNm, 2_000_000)
  assert.equal(changeSet.operations[0]?.widthNm, 200_000)
  assert.equal((result.candidates as unknown[]).length, 1)
  assert.match(JSON.stringify(result.rejected), /TRACE_WIDTH/)
  assert.equal(result.edaWriteAttempted, false)
  assert.equal(await readFile(snapshotFile, 'utf8'), before)
})

test('a change set cannot replay under a different scope revision', async t => {
  const source = planScript.replace('from pcb import', 'from dataclasses import replace\nfrom pcb import')
    .replace('draft.change_set(),', 'replace(draft.change_set(), scope_revision="stale"),')
  const { root, input } = await fixture(t, source)
  await assert.rejects(runTrustedPcbSdk(root, input), /STALE_SNAPSHOT/)
})

test('historical observations run offline and cannot qualify an incompletely observed candidate', async t => {
  const { root, input } = await fixture(t, planScript)
  const observed = (value: unknown) => ({ status: 'observed', value })
  const objects = Object.fromEntries(['components', 'pads', 'lines', 'polylines', 'arcs', 'vias', 'regions', 'fills', 'pours', 'poured']
    .map(kind => [kind, observed([])])) as Record<string, ReturnType<typeof observed>>
  objects.lines = observed([{ PrimitiveId: 'native-line', Layer: 1, Net: 'VDD', LineWidth: 10, StartX: 80, StartY: 80, EndX: 120, EndY: 80 }])
  objects.polylines = observed([{ Layer: 11, path: [0, 0, 'L', 400, 0, 400, 400, 0, 400, 0, 0] }])
  const source = JSON.stringify({ schemaVersion: 1, source: 'live', units: 'mil', target, objects,
    stackup: observed({ layers: [{ kind: 'copper', layerId: 1 }, { kind: 'copper', layerId: 2 }] }),
    netlist: observed({ components: {} }), rules: observed({ config: {} }) })
  const dir = join(root, '.boardx', 'pcb', 'snapshots')
  const snapshotId = createHash('sha256').update(source).digest('hex')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${snapshotId}.json`), source)
  const result = await runTrustedPcbSdk(root, { ...input, snapshot: { snapshotId } })
  assert.equal(result.observationId, snapshotId)
  assert.notEqual(result.boardSnapshotId, snapshotId)
  assert.deepEqual(result.candidates, [])
  assert.equal((result.rejected as unknown[]).length, 2)
  assert.match(JSON.stringify(result.rejected), /INCOMPLETE_COVERAGE/)
  assert.equal(result.rulesAvailable, false)
  await assert.rejects(runTrustedPcbSdk(root, { ...input, target: { ...target, pcbUuid: 'other' }, snapshot: { snapshotId } }), /目标 PCB/)

  const tool = createPcbSdkTool(root, target.projectUuid)
  const execute = (source: string) => tool.execute('test', { target, snapshotId, scope: input.scope, source }, undefined, undefined, undefined as never)
  const analyzed = await execute('def run(project, pcb):\n    return {"layers": pcb.layers.copper, "project": project.project_uuid}\n')
  assert.equal(analyzed.isError, false)
  assert.deepEqual((analyzed.details as { analysis: unknown }).analysis, { layers: ['Top', 'Bottom'], project: target.projectUuid })
  const rejected = await execute(`from pcb import mm, point
def run(project, pcb):
    draft = pcb.fork("top")
    draft.trace(net="VDD", layer=pcb.layers.top, width=mm("0.2"), points=[point(mm(5), mm(5)), point(mm(7), mm(5))])
    return propose(draft, "top", 1)
`)
  assert.equal(rejected.isError, false)
  assert.deepEqual((rejected.details as { candidates: unknown }).candidates, [])
  assert.match(JSON.stringify(rejected.details), /INCOMPLETE_COVERAGE/)
  const [recorded] = (rejected.details as { rejected: { planId: string; changeSet: unknown; readyForWrite: boolean }[] }).rejected
  assert.match(recorded!.planId, /^[a-f0-9]{64}$/)
  assert.equal(recorded!.readyForWrite, false)
  const replay = await tool.execute('test', { target, planId: recorded!.planId }, undefined, undefined, undefined as never)
  assert.equal(replay.isError, false)
  const replayDetails = replay.details as { snapshotId: string; readyForWrite: boolean; rejected: { changeSet: unknown }[] }
  assert.equal(replayDetails.snapshotId, snapshotId)
  assert.equal(replayDetails.readyForWrite, false)
  assert.deepEqual(replayDetails.rejected[0]!.changeSet, recorded!.changeSet)
  const wrongPcb = await tool.execute('test', { target: { ...target, pcbUuid: 'other' }, planId: recorded!.planId }, undefined, undefined, undefined as never)
  assert.equal(wrongPcb.isError, true)
  assert.match(JSON.stringify(wrongPcb.details), /不属于/)
  let trialSource = ''
  let trialTarget: unknown
  const trialTool = createPcbSdkTool(root, target.projectUuid, async (requested, run) => {
    assert.deepEqual(requested, target)
    return run(join(root, 'board.eprj3'))
  }, async (workspace, manifest, requested, planId) => {
    trialSource = manifest
    trialTarget = requested
    assert.equal(workspace, await import('node:fs/promises').then(fs => fs.realpath(root)))
    assert.equal(planId, recorded!.planId)
    return { status: 'verified_on_copy', readyForWrite: false }
  })
  const trial = await trialTool.execute('trial', { target, planId: recorded!.planId, trial: true }, undefined, undefined, undefined as never)
  assert.equal(trial.isError, false)
  assert.equal(trialSource, join(root, 'board.eprj3'))
  assert.deepEqual(trialTarget, target)
  assert.equal((trial.details as { readyForWrite: boolean }).readyForWrite, false)
  const unsupported = await execute('def run(project, pcb):\n    return open("unused")\n')
  assert.equal(unsupported.isError, true)
  assert.match(JSON.stringify(unsupported.details), /function open is unavailable/)
  const outside = await execute(`from pcb import mm, point
def run(project, pcb):
    draft = pcb.fork("outside")
    draft.trace(net="VDD", layer=pcb.layers.top, width=mm("0.2"), points=[point(mm(5), mm(5)), point(mm(30), mm(5))])
    return propose(draft, "outside", 1)
`)
  assert.equal(outside.isError, false)
  const [hardFailure] = (outside.details as { rejected: { planId: string }[] }).rejected
  assert.match(JSON.stringify(outside.details), /COPPER_OUTSIDE_BOARD/)
  await assert.rejects(runPcbSdkTrial(root, join(root, 'must-not-open.eprj3'), target, hardFailure!.planId), /硬违规/)
  const via = await tool.execute('test', { target, snapshotId, scope: { ...input.scope, layers: ['Top', 'Bottom'] },
    source: `from pcb import mm, point

def run(project, pcb):
    draft = pcb.fork("layer-change")
    draft.through_via(net="VDD", at=point(mm(5), mm(5)), drill=mm(".3"), diameter=mm(".6"))
    return propose(draft, "layer-change", 1)
`,
  }, undefined, undefined, undefined as never)
  assert.equal(via.isError, false)
  const [unqualified] = (via.details as { rejected: { planId: string; issues: { code: string }[]; changeSet: { operations: unknown[] } }[] }).rejected
  assert.deepEqual(unqualified!.changeSet.operations, [{ type: 'placeThroughVia', id: 'draft-via-1', net: 'VDD',
    atNm: [5_000_000, 5_000_000], drillNm: 300_000, diameterNm: 600_000 }])
  assert(unqualified!.issues.some(issue => issue.code === 'VIA_RULES_UNAVAILABLE'))
  const reuse = await tool.execute('verify', { target, planId: unqualified!.planId }, undefined, undefined, undefined as never)
  assert.equal(reuse.isError, false)
  assert.match(JSON.stringify(reuse.details), /VIA_RULES_UNAVAILABLE/)
  await assert.rejects(runPcbSdkTrial(root, join(root, 'must-not-open.eprj3'), target, unqualified!.planId), /指定走线与连通端点/)
})

test('analysis returns JSON without treating script text or an alternate target as a runnable request', async t => {
  const { root, input } = await fixture(t, 'def run(project, pcb):\n    return {"layers": pcb.layers.copper, "notes": "核对"}\n')
  const result = await runTrustedPcbSdk(root, input)
  assert.deepEqual(result.analysis, { layers: ['Top', 'Bottom'], notes: '核对' })
  assert.deepEqual(result.candidates, [])
  await assert.rejects(runTrustedPcbSdk(root, { ...input, scriptPath: '../design.py' }), /相对/)
  await assert.rejects(runTrustedPcbSdk(root, { ...input, source: 'print(1)' }), /请求无效/)
  await assert.rejects(runTrustedPcbSdk(root, { ...input, target: { ...target, pcbUuid: 'other' } }), /another project or board/)
})
