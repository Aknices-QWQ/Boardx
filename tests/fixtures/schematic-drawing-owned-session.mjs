// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawn as nativeSpawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

// The live scorer owns this renderer; all actual EDA commands still run in the
// official CLI. Only the Runtime's session inventory is restricted to the copy.
const runtimeCli = process.env.BOARDX_DRAWING_OWNED_CLI_MODULE || new URL('../../apps/pi-runtime/src/easyeda-cli.ts', import.meta.url).href
const scopeFile = process.env.BOARDX_DRAWING_OWNED_SESSION_FILE
assert.ok(scopeFile)
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:child_process' && context.parentURL === runtimeCli) {
      return { url: import.meta.url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

export function spawn(executable, args, options) {
  const session = JSON.parse(readFileSync(scopeFile, 'utf8'))
  if (args[0] === 'session' && args[1] === 'list' && args.length === 2) {
    const inventory = JSON.stringify({ ok: true, value: [session] })
    return nativeSpawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', inventory], options)
  }
  assert.equal(args[0], 'invoke', 'The drawing Runtime may only invoke its owned offline session')
  const position = args.indexOf('--session')
  assert.ok(position > 0)
  assert.equal(args[position + 1], session.sessionId)
  return nativeSpawn(executable, args, options)
}
