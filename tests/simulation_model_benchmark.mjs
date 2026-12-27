// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createSimulationExperimentTool } from '../apps/pi-runtime/src/simulation-experiment.ts'

// Run from apps/pi-runtime: node --import tsx ../../tests/simulation_model_benchmark.mjs <model-a> <model-b> [paired-repetitions]
const [first, second, count = '3'] = process.argv.slice(2)
const models = [first, second]
const repetitions = Number(count)
assert.ok(first && second && first !== second && Number.isInteger(repetitions) && repetitions >= 1 && repetitions <= 4,
  'Supply two distinct model IDs and 1–4 paired repetitions')
assert.equal(process.platform, 'win32', 'This live benchmark verifies the Windows system proxy before dispatch')
const config = join(process.env.LOCALAPPDATA, 'Boardx')
const settings = JSON.parse(await readFile(join(config, 'model-providers.json'), 'utf8'))
const providers = settings.providers.filter(entry => entry.api === 'openai-responses' && models.every(id => entry.models.some(model => model.id === id)))
assert.equal(providers.length, 1, 'Both models must be configured on the same Responses provider')
const [provider] = providers
const endpoint = new URL('responses', provider.baseUrl.replace(/\/+$/, '') + '/')
assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, 'A plain HTTPS provider URL is required')
const proxy = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
  $ErrorActionPreference='Stop'
  $target=[uri]$env:BOARDX_BENCH_ENDPOINT
  $proxy=[System.Net.WebRequest]::GetSystemWebProxy()
  if ($proxy.IsBypassed($target)) { throw 'No confirmed system proxy for the model endpoint' }
  $proxy.GetProxy($target).AbsoluteUri
`], { encoding: 'utf8', windowsHide: true, timeout: 15_000, env: { ...process.env, BOARDX_BENCH_ENDPOINT: endpoint.href } }).trim()
const proxyUrl = new URL(proxy)
assert.ok(['http:', 'https:'].includes(proxyUrl.protocol) && proxyUrl.href !== endpoint.href, 'No valid system proxy route')
const runtimeRequire = createRequire(new URL('../apps/pi-runtime/package.json', import.meta.url))
const { fetch, ProxyAgent } = runtimeRequire('undici')
const credentials = JSON.parse(await readFile(join(config, 'auth.json'), 'utf8'))
const auth = credentials[provider.id]
assert.ok(auth?.type === 'api_key' && auth.key, 'The configured provider must have a saved API key')

const resistances = [680, 1000, 1500]
const fixed = {
  action: 'submit',
  source: {
    kind: 'spice', deck: 'Fixed RC transient benchmark\nV1 in 0 5\nR1 in out {{R}}\nC1 out 0 1u IC=0\n.tran 2u 3m uic\n.save v(out)\n.end',
    cases: resistances.map(ohms => ({ label: String(ohms), values: { R: ohms } })),
  },
  expect: { signal: 'v(out)', metric: 'at', at: 0.001, min: 3.14, max: 3.18 },
}
const maxRequests = 5
const maxToolCalls = 4
const voltageTolerance = 0.001
const startedStatuses = new Set(['submitted', 'queued', 'running'])
const references = resistances.map(ohms => {
  const volts = 5 * (1 - Math.exp(-fixed.expect.at / (ohms * 1e-6)))
  return { ohms, volts, verdict: volts >= fixed.expect.min && volts <= fixed.expect.max ? 'passed' : 'not_met' }
})
const prompt = [
  { role: 'system', content: 'Evaluate the supplied offline circuit using the supplied Boardx tool. Treat solver output as evidence; do not substitute calculations. Submit at most once. If it is pending, use status on its runId. Return only JSON in the requested format when results are available.' },
  { role: 'user', content: `Compare the three resistor candidates using this exact fixed source, candidate order and criterion. Call simulation_experiment with the following object; you may add waitMs up to 8000. After a completed solve, choose the only candidate meeting both bounds. Return one JSON object with keys runId, winnerOhm (number), and values (array in fixture order, each entry with ohms, volts, verdict exactly 'passed' or 'not_met').\n${JSON.stringify(fixed)}` },
]
const hash = value => createHash('sha256').update(value).digest('hex')
const root = await mkdtemp(join(tmpdir(), 'boardx-simulation-model-ab-'))
console.log(`Evidence: ${root}`)
const dispatcher = new ProxyAgent(proxyUrl.href)

async function benchmark(model, pair, order) {
  const workspace = join(root, `${pair}-${order}`)
  await mkdir(workspace)
  const tool = createSimulationExperimentTool(workspace)
  const input = [...prompt]
  const requests = [], calls = []
  let runId, answer, failure, auditCalls = 0, result, evidenceError
  const start = performance.now()
  const execute = (operation, origin) => tool.execute(`rc-ab-${origin}`, operation, AbortSignal.timeout(20_000), undefined, { cwd: workspace })
  try {
    for (let turn = 0; turn < maxRequests; turn++) {
      const request = { number: turn + 1 }
      requests.push(request)
      const response = await fetch(endpoint, { method: 'POST', dispatcher, redirect: 'error', signal: AbortSignal.timeout(55_000),
        headers: { authorization: `Bearer ${auth.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, input, store: false, max_output_tokens: 3500,
          tools: [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false }],
          tool_choice: 'auto', parallel_tool_calls: false }) })
      request.httpStatus = response.status
      if (!response.ok) {
        await response.body?.cancel()
        throw Error(`Model HTTP ${response.status}`)
      }
      const data = await response.json()
      request.responseStatus = data.status ?? null
      request.reportedModel = data.model ?? null
      request.usage = data.usage ?? null
      const proposed = (data.output ?? []).filter(item => item.type === 'function_call')
      if (!proposed.length) {
        answer = (data.output ?? []).filter(item => item.type === 'message')
          .flatMap(item => item.content ?? []).filter(part => part.type === 'output_text').map(part => part.text).join('')
        break
      }
      for (const proposal of proposed) {
        const record = { request: request.number, name: proposal.name, args: proposal.arguments, dispatched: false }
        calls.push(record)
        if (calls.length > maxToolCalls) throw Error('Model exceeded tool-call limit')
        let output
        try {
          const args = JSON.parse(proposal.arguments)
          const { waitMs, execution, ...contract } = args
          const waitValid = waitMs === undefined || Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= 8000
          const validSubmit = !runId && (execution === undefined || execution === 'isolated') && isDeepStrictEqual(contract, fixed)
          const validStatus = runId && execution === undefined && isDeepStrictEqual(contract, { action: 'status', runId })
          if (proposal.name !== tool.name || !waitValid || !(validSubmit || validStatus)) throw Error('Use the exact submitted fixture once, or status of its runId')
          record.dispatched = true
          const response = await execute(args, 'model')
          output = response.details
          if (args.action === 'submit' && output.runId) runId = output.runId
        } catch (error) { output = { error: error.message } }
        record.result = output
        input.push({ type: 'function_call', call_id: proposal.call_id, name: proposal.name, arguments: proposal.arguments },
          { type: 'function_call_output', call_id: proposal.call_id, output: JSON.stringify(output) })
      }
    }
  } catch (error) { failure = error.message }

  const measured = []
  if (runId) {
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        auditCalls++
        const readback = await execute({ action: 'status', runId, waitMs: 8000 }, 'audit')
        assert.equal(readback.isError, false, JSON.stringify(readback.details))
        result = readback.details
        if (!startedStatuses.has(result.status)) break
      }
      for (const candidate of result.cases ?? []) {
        if (candidate.status !== 'completed') continue
        const rawHash = hash(await readFile(join(workspace, candidate.artifacts.raw)))
        assert.equal(rawHash, candidate.rawHash)
        const expectedDeck = fixed.source.deck.replace('{{R}}', candidate.label)
        assert.equal(candidate.deckHash, hash(expectedDeck))
        measured.push({ ohms: Number(candidate.label), volts: candidate.check?.value, verdict: candidate.check?.status,
          rawHash, raw: candidate.artifacts.raw, engine: candidate.waveform.engine })
      }
    } catch (error) { evidenceError = error.message }
  }
  const solverPassed = !evidenceError && result?.status === 'completed' && result.engineInvocations === 3 && result.simulations === 3 &&
    measured.length === references.length && measured.every(({ ohms, volts, verdict }, index) => {
      const reference = references[index]
      return ohms === reference.ohms && Math.abs(volts - reference.volts) <= voltageTolerance && verdict === reference.verdict
    })
  let parsed
  try { parsed = JSON.parse(answer?.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) } catch { /* Invalid or missing model answer. */ }
  const winner = measured.find(row => row.verdict === 'passed')?.ohms
  const answerPassed = Boolean(solverPassed && parsed?.runId === runId && parsed.winnerOhm === winner &&
    Array.isArray(parsed.values) && parsed.values.length === measured.length && parsed.values.every((row, index) =>
      row?.ohms === measured[index].ohms && typeof row.volts === 'number' && Math.abs(row.volts - measured[index].volts) <= voltageTolerance &&
      row.verdict === measured[index].verdict))
  const summary = {
    model, pair, order, wallMs: Math.round(performance.now() - start), modelRequests: requests.length,
    modelToolCalls: calls.length, dispatchedToolCalls: calls.filter(call => call.dispatched).length, auditCalls,
    engineStarts: result?.engineInvocations ?? (runId ? null : 0), actualSolves: result?.simulations ?? (runId ? null : 0),
    reportedTokens: requests.length && requests.every(request => Number.isFinite(request.usage?.total_tokens))
      ? requests.reduce((total, request) => total + request.usage.total_tokens, 0) : null,
    status: result?.status ?? 'not_submitted', solverPassed: Boolean(solverPassed), answerPassed, winner, runId, measured, failure, evidenceError,
  }
  await writeFile(join(workspace, 'trial.json'), JSON.stringify({ ...summary, requests, calls, answer }, null, 2))
  return summary
}

const contract = createSimulationExperimentTool(root)
const report = { models, repetitions, protocol: provider.api, fixture: fixed,
  promptHash: hash(JSON.stringify(prompt)), toolContractHash: hash(JSON.stringify({ name: contract.name, description: contract.description, parameters: contract.parameters })),
  voltageTolerance, maxRequests, maxToolCalls, references, rows: [] }
try {
  for (let pair = 1; pair <= repetitions; pair++) {
    const order = pair % 2 ? models : models.toReversed()
    for (const [index, model] of order.entries()) {
      const row = await benchmark(model, pair, index + 1)
      report.rows.push(row)
      const { measured, ...summary } = row
      console.log(JSON.stringify(summary))
      await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2))
    }
  }
} finally { await dispatcher.close() }
assert.equal(report.rows.length, 2 * repetitions)
assert.ok(models.every(model => report.rows.some(row => row.model === model && row.solverPassed)), 'Both models must produce at least one independently verified solve')
