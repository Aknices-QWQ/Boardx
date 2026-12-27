// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { SheetTarget } from '../../../shared/schematic-history.js'
import { invokeEasyedaCli, withEasyedaSdkProject } from './easyeda-cli.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { executePython, resolveBundledPythonPath } from './python-runtime.js'
import type { QuerySource, SourcePlan } from './schematic-query-source.js'

export type SavedSheetLocation = { projectPath: string; sheet: QuerySource['sheets'][number]; schematicName: string }

async function savedGuard(target: SheetTarget, { sheet, schematicName }: SavedSheetLocation, onCommand?: () => void, mode?: 'write' | 'compare') {
  const allowed = mode === 'write' ? ['clean', 'closed', 'unmarked'] : mode === 'compare' ? ['clean', 'closed', 'unmarked', 'dirty'] : ['clean', 'closed']
  return invokeEasyedaCli<boolean>(`${edaDocumentTabStateScript}
const target = ${JSON.stringify(target)};
const options = {projectId:target.projectUuid};
const state = () => eda.sch_SourceDocument?.getPersistState?.(options);
const usable = result => result?.ok === true && result.value?.isFolder === true && Array.isArray(result.value.pendingDocs) &&
    typeof result.value.pendingManifest === 'boolean' && !result.value.lastError;
const pending = value => value.pendingManifest || value.pendingDocs.includes(target.sheetId);
async function samePage() {
  const {state} = await edaDocumentTabState({projectUuid:target.projectUuid,documentId:target.sheetId});
  if (!${JSON.stringify(allowed)}.includes(state)) return false;
  const page = await eda.dmt_Schematic.getSchematicPageInfo(target.sheetId);
  if (page?.uuid !== target.sheetId || page.name !== ${JSON.stringify(sheet.name)} || page.parentSchematicUuid !== ${JSON.stringify(sheet.parentSchematicUuid)}) return false;
  const schematic = await eda.dmt_Schematic.getSchematicInfo(page.parentSchematicUuid);
  return schematic?.name === ${JSON.stringify(schematicName)};
}
if (!(await samePage())) return false;
let persisted = await state();
if (!usable(persisted)) return false;
if (pending(persisted.value)) {
  const ready = await eda.sch_SourceDocument.waitForPersistReady({...options,docIds:[target.sheetId],timeoutMs:2500});
  if (ready?.ok !== true || ready.value?.notApplicable || !(await samePage())) return false;
  persisted = await state();
}
return usable(persisted) && !pending(persisted.value);`, target, { verifiesProject: true, onCommand })
}

const maxSourceBytes = 16 * 1024 * 1024

export async function readBoundSavedSheet(target: SheetTarget, location: SavedSheetLocation, options: { onCommand?: () => void; write?: boolean; compare?: boolean; signal?: AbortSignal } = {}) {
  const { projectPath, sheet, schematicName } = location
  if ([schematicName, sheet.name].some(name => !name || name === '.' || name === '..' || basename(name) !== name || /[\\/:]/.test(name))) throw new Error('原理图文件路径无法核验。')
  const root = dirname(projectPath)
  const candidate = join(root, 'sch', schematicName, `${sheet.name}.esch2`)
  const path = await realpath(candidate)
  const rel = relative(root, path)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('原理图文件不在目标工程目录内。')
  const info = await stat(path)
  if (!info.isFile() || info.size > maxSourceBytes) throw new Error('原理图文件不可用或超出读取上限。')
  options.signal?.throwIfAborted()
  const bytes = await readFile(path)
  // Observe the EDA state between reads of the same immutable bytes.
  if (bytes.length > maxSourceBytes || !await savedGuard(target, location, options.onCommand, options.write ? 'write' : options.compare ? 'compare' : undefined)
      || await realpath(candidate) !== path || !(await readFile(path)).equals(bytes)) {
    throw new Error('目标图页有草稿、正在落盘或读取期间状态变化，请先核对。')
  }
  const latest = await stat(path)
  if (latest.ino !== info.ino || latest.dev !== info.dev || latest.size !== info.size || latest.mtimeMs !== info.mtimeMs) {
    throw new Error('读取期间目标原理图文件发生替换或重写。')
  }
  options.signal?.throwIfAborted()
  return { path, bytes, revision: createHash('sha256').update(bytes).digest('hex') }
}

export async function readSavedSchematicGeometry(plan: SourcePlan, onCommand: () => void, signal?: AbortSignal): Promise<QuerySource | undefined> {
  if (!plan.savedGeometry || !plan.projectUuid || plan.sheetIds?.length !== 1) return
  const target = { projectUuid: plan.projectUuid, sheetId: plan.sheetIds[0] }
  try {
    return await withEasyedaSdkProject(target, async ({ projectPath, sheet, schematicName, projectName }) => {
      if (plan.schematicUuid && plan.schematicUuid !== sheet.parentSchematicUuid) return
      const { bytes, revision, path } = await readBoundSavedSheet(target, { projectPath, sheet, schematicName }, { onCommand, signal })

      const temp = await mkdtemp(join(tmpdir(), 'boardx-schematic-read-'))
      try {
        const snapshot = join(temp, 'sheet.esch2'), result = join(temp, 'geometry.json')
        await writeFile(snapshot, bytes)
        const python = await executePython(resolveBundledPythonPath(), [
          '-m', 'boardx.schematic_saved_geometry', snapshot, result, target.sheetId, JSON.stringify({
            components: plan.components, pins: plan.pins, designators: plan.designators, pinDesignators: plan.pinDesignators,
            wires: plan.wireGeometry,
          }),
        ], temp, temp, process.env, 15_000, signal)
        signal?.throwIfAborted()
        if (python.exitCode !== 0 || (await stat(result)).size > maxSourceBytes) return
        const geometry = JSON.parse(await readFile(result, 'utf8')) as Pick<QuerySource['sheets'][number], 'components' | 'wires'>
        return { project: { uuid: target.projectUuid, name: projectName }, schematicUuid: sheet.parentSchematicUuid, schematicName,
          sheets: [{ ...sheet, ...geometry }], coverageIssues: [], edaApiCalls: 10,
          source: 'saved_file', sourceRevision: revision, sourcePath: path }
      } finally {
        await rm(temp, { recursive: true, force: true }).catch(() => undefined)
      }
    }, onCommand)
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
}
