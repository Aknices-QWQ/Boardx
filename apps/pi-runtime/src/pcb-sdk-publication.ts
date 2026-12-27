// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { execFile } from 'node:child_process'
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { DesignStore, digest } from './design-store.js'
import type { PcbInspectTarget } from './pcb-inspect.js'

const marker = '.boardx-pcb-publication.json'
const sha256 = Type.String({ pattern: '^[a-f0-9]{64}$' })
const targetSchema = Type.Object({ projectUuid: Type.String(), pcbUuid: Type.String() }, { additionalProperties: false })
const entrySchema = Type.Object({ path: Type.String(), sha256: Type.Union([sha256, Type.Null()]) })
const artifactSchema = Type.Object({ kind: Type.Literal('pcb-sdk-verified-copy'), version: Type.Literal(1),
  target: targetSchema, planId: sha256, candidateId: sha256, sourceManifest: Type.String(), trialManifest: Type.String(),
  files: Type.Array(entrySchema, { minItems: 2, maxItems: 1000 }),
})
const publicationSchema = Type.Object({ kind: Type.Literal('pcb-sdk-publication'), version: Type.Literal(1),
  target: targetSchema, planId: sha256, artifactId: sha256, candidateId: sha256, workspace: Type.String(), destination: Type.String(),
})
type Entry = Static<typeof entrySchema>
type Artifact = Static<typeof artifactSchema>
type Publication = Static<typeof publicationSchema>
const sameTarget = (left: PcbInspectTarget, right: PcbInspectTarget) => left.projectUuid === right.projectUuid && left.pcbUuid === right.pcbUuid
const buffer = (data: object) => Buffer.from(JSON.stringify(data), 'utf8')
const exists = (path: string) => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

// null labels a directory, so an added, removed or replaced empty directory is detected too.
async function inventory(root: string, signal?: AbortSignal, copyTo?: string, omitMarker = false) {
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw new Error('PCB 副本目录不可核验。')
  const entries: Entry[] = []
  let bytes = 0
  async function visit(parts: string[]) {
    for (const name of (await readdir(join(root, ...parts))).sort()) {
      signal?.throwIfAborted()
      if (!parts.length && omitMarker && name === marker) continue
      if (entries.length >= 1000) throw new Error('PCB 副本超过文件数量上限。')
      if (name.includes('\\') || name.includes(':') || /[. ]$/u.test(name)) throw new Error('PCB 副本包含不支持的文件名。')
      const child = [...parts, name]
      const path = join(root, ...child)
      const info = await lstat(path)
      if (info.isSymbolicLink() || await realpath(path) !== path) throw new Error('PCB 副本包含重定向路径。')
      const key = child.join('/')
      if (info.isDirectory()) {
        entries.push({ path: key, sha256: null })
        if (copyTo) await mkdir(join(copyTo, ...child))
        await visit(child)
      } else {
        if (!info.isFile() || (bytes += info.size) > 128 * 1024 * 1024) throw new Error('PCB 副本含不支持的文件或超过大小上限。')
        const content = await readFile(path)
        if (content.length !== info.size) throw new Error('读取期间 PCB 副本已变化。')
        if (copyTo) await writeFile(join(copyTo, ...child), content, { flag: 'wx' })
        entries.push({ path: key, sha256: digest(content) })
      }
    }
  }
  await visit([])
  return entries
}

export async function registerVerifiedPcbCopy(workspace: string, evidence: {
  planId: string; candidateId: string; sourceTarget: PcbInspectTarget; trialManifest: string; sourceManifest: string;
  saved: { pcbName: string; manifestRevision: string; boardRevision: string };
}, signal?: AbortSignal) {
  const files = await inventory(dirname(evidence.trialManifest), signal)
  const record: Artifact = { kind: 'pcb-sdk-verified-copy', version: 1, target: evidence.sourceTarget,
    planId: evidence.planId, candidateId: evidence.candidateId, sourceManifest: evidence.sourceManifest, trialManifest: evidence.trialManifest, files }
  const { saved } = evidence
  if (files.some(file => file.path === marker) ||
      files.find(file => file.path === basename(evidence.trialManifest))?.sha256 !== saved.manifestRevision ||
      files.find(file => file.path === `pcb/${saved.pcbName}.epcb2`)?.sha256 !== saved.boardRevision) {
    throw new Error('待发布副本与重开核验版本不同。')
  }
  const artifactId = await new DesignStore(workspace, evidence.sourceTarget.projectUuid).cache(buffer(record))
  return { artifactId, fileCount: files.filter(file => file.sha256 !== null).length }
}

async function loadArtifact(workspace: string, target: PcbInspectTarget, artifactId: string) {
  const record: unknown = JSON.parse((await new DesignStore(workspace, target.projectUuid).resource(artifactId)).toString('utf8'))
  if (!Value.Check(artifactSchema, record) || !sameTarget(record.target, target)) throw new Error('副本凭证不属于当前工程和目标板。')
  return record
}

async function journalDirectory(root: string, project: string, create = false) {
  let path = root
  for (const part of ['.boardx', digest(project), 'pcb-publications']) {
    path = join(path, part)
    if (create) await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('PCB 发布记录目录已重定向。')
  }
  return path
}

export async function movePcbCopyWithoutReplace(staged: string, destination: string) {
  if (process.platform !== 'win32') throw new Error('当前仅在 Windows 上支持 PCB 副本的独立目录发布。')
  const command = "$ErrorActionPreference='Stop'; [IO.Directory]::Move($env:BOARDX_PCB_STAGING, $env:BOARDX_PCB_DESTINATION)"
  const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  await promisify(execFile)(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15_000, env: { ...process.env, BOARDX_PCB_STAGING: staged, BOARDX_PCB_DESTINATION: destination } })
}

function destinationPath(root: string, name: string, sourceManifest: string) {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,79}$/u.test(name) || name.trimEnd() !== name || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)) {
    throw new Error('请提供工作区下的新目录名（仅字母、数字、空格、下划线或连字符）。')
  }
  const destination = join(root, name)
  const fromSource = relative(dirname(sourceManifest), destination)
  if (!fromSource || (fromSource !== '..' && !fromSource.startsWith(`..${sep}`) && !isAbsolute(fromSource))) {
    throw new Error('不能在源 EDA 工程目录内发布副本；请选择独立的 Boardx 工作区。')
  }
  return destination
}

async function verifyPublication(root: string, record: Publication, artifact: Artifact, signal?: AbortSignal) {
  const publicationId = digest(buffer(record))
  const destination = destinationPath(root, record.destination, artifact.sourceManifest)
  const common = { publicationId, ...record, readyForWrite: false, edaWriteAttempted: false }
  const destinationInfo = await lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!destinationInfo) return { ...common, status: 'publication_unconfirmed' }
  if (!destinationInfo.isDirectory() || await realpath(destination) !== destination) return { ...common, status: 'destination_conflict' }
  const markerPath = join(destination, marker)
  const expected = buffer(record)
  if (!await exists(markerPath) || await realpath(markerPath) !== markerPath) return { ...common, status: 'destination_conflict' }
  const markerInfo = await lstat(markerPath)
  if (!markerInfo.isFile() || markerInfo.size !== expected.length || !(await readFile(markerPath)).equals(expected)) {
    return { ...common, status: 'destination_conflict' }
  }
  const files = await inventory(destination, signal, undefined, true)
  if (JSON.stringify(files) !== JSON.stringify(artifact.files)) return { ...common, status: 'published_files_changed' }
  return { ...common, status: 'published_copy', manifest: join(destination, basename(artifact.trialManifest)), filesDigest: digest(buffer(artifact.files)) }
}

/** Record intent before the only move. An uncertain intent is never sent again. */
export async function publishPcbCopy(workspace: string, target: PcbInspectTarget, planId: string, artifactId: string, directory: string,
  signal?: AbortSignal, move = movePcbCopyWithoutReplace, checkOnly = false) {
  signal?.throwIfAborted()
  const root = await realpath(workspace)
  const artifact = await loadArtifact(root, target, artifactId)
  if (artifact.planId !== planId) throw new Error('副本凭证与计划不匹配。')
  const destination = destinationPath(root, directory, artifact.sourceManifest)
  const record: Publication = { kind: 'pcb-sdk-publication', version: 1, target: { projectUuid: target.projectUuid, pcbUuid: target.pcbUuid }, planId, artifactId,
    candidateId: artifact.candidateId, workspace: root, destination: directory }
  const serialized = buffer(record)
  const publicationId = digest(serialized)
  if (checkOnly) return inspectPcbPublication(root, target, publicationId, signal)
  const journal = await journalDirectory(root, target.projectUuid, true)
  const intent = join(journal, `${publicationId}.json`)
  if (await exists(intent)) return inspectPcbPublication(root, target, publicationId, signal)
  if (await exists(destination)) {
    if (await exists(intent)) return inspectPcbPublication(root, target, publicationId, signal)
    throw new Error('PCB 发布目的地已存在，未覆盖。')
  }
  if (process.platform !== 'win32' && move === movePcbCopyWithoutReplace) throw new Error('当前仅在 Windows 上支持 PCB 副本的独立目录发布。')
  const staging = await mkdtemp(join(journal, 'stage-'))
  const draft = join(journal, `${basename(staging)}.intent`)
  try {
    const files = await inventory(dirname(artifact.trialManifest), signal, staging)
    if (JSON.stringify(files) !== JSON.stringify(artifact.files)) throw new Error('试验副本文件摘要已变化，请重新试验。')
    await writeFile(join(staging, marker), serialized, { flag: 'wx' })
    const handle = await open(draft, 'wx')
    try { await handle.writeFile(serialized); await handle.sync() } finally { await handle.close() }
    signal?.throwIfAborted()
    try { await link(draft, intent) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return inspectPcbPublication(root, target, publicationId, signal)
    }
    try { await move(staging, destination) } catch { /* The move may have completed before the response was lost. */ }
    return await inspectPcbPublication(root, target, publicationId, signal)
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    await rm(draft, { force: true }).catch(() => undefined)
  }
}

export async function inspectPcbPublication(workspace: string, target: PcbInspectTarget, publicationId: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!Value.Check(sha256, publicationId)) throw new Error('PCB 发布 ID 无效。')
  const root = await realpath(workspace)
  const folder = await journalDirectory(root, target.projectUuid).catch(error => {
    if (error.code === 'ENOENT') throw new Error('未找到该 PCB 发布记录。')
    throw error
  })
  const path = join(folder, `${publicationId}.json`)
  if (!await exists(path)) throw new Error('未找到该 PCB 发布记录。')
  if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw new Error('PCB 发布记录不可核验。')
  const data = await readFile(path)
  const record: unknown = JSON.parse(data.toString('utf8'))
  if (digest(data) !== publicationId || !Value.Check(publicationSchema, record) || record.workspace !== root || !sameTarget(record.target, target)) {
    throw new Error('PCB 发布记录与工程或摘要不匹配。')
  }
  const artifact = await loadArtifact(root, target, record.artifactId)
  if (artifact.planId !== record.planId || artifact.candidateId !== record.candidateId) throw new Error('PCB 发布记录与候选不匹配。')
  return verifyPublication(root, record, artifact, signal)
}
