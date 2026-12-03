import assert from 'node:assert/strict'
import test from 'node:test'
import { buildHardwareDesignGraph } from './hardware-design-graph.js'

test('hardware design graph executes each specialist in order and returns stage artifacts', async () => {
  const prompts: string[] = []
  const graph = buildHardwareDesignGraph(async (prompt) => {
    prompts.push(prompt)
    return `artifact-${prompts.length}`
  })

  const result = await graph.invoke({ task: '5V to 3.3V, 1A power supply' })

  assert.equal(prompts.length, 6)
  assert.equal(result.requirements, 'artifact-1')
  assert.equal(result.components, 'artifact-2')
  assert.equal(result.schematic, 'artifact-3')
  assert.equal(result.simulation, 'artifact-4')
  assert.equal(result.pcb, 'artifact-5')
  assert.equal(result.review, 'artifact-6')
  assert.match(prompts[1], /artifact-1/)
  assert.match(prompts[5], /artifact-5/)
})
