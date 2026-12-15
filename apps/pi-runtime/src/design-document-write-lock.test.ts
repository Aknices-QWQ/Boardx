import assert from 'node:assert/strict'
import test from 'node:test'
import { DesignDocumentWriteLock, designDocumentWriteKey } from './design-document-write-lock.js'

test('writes to each EDA document kind are serialized despite implicit or differing target identifiers', async () => {
  const lock = new DesignDocumentWriteLock()
  const schematicKey = designDocumentWriteKey('schematic')
  const order: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

  const first = lock.run(schematicKey, async () => {
    order.push('first-start')
    await firstGate
    order.push('first-end')
    return 'first'
  })
  const second = lock.run(schematicKey, async () => {
    order.push('second')
    return 'second'
  })
  const independentPcb = lock.run(designDocumentWriteKey('pcb'), async () => {
    order.push('pcb')
    return 'pcb'
  })

  await Promise.resolve()
  assert.deepEqual(order, ['first-start', 'pcb'])
  releaseFirst()
  assert.deepEqual(await Promise.all([first, second, independentPcb]), ['first', 'second', 'pcb'])
  assert.deepEqual(order, ['first-start', 'pcb', 'first-end', 'second'])
})
