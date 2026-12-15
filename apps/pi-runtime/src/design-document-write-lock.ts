export type DesignDocumentKind = 'schematic' | 'pcb'

/** Serialize writes for each EDA document kind, including requests with implicit active-document targets. */
export function designDocumentWriteKey(kind: DesignDocumentKind) {
  return `${kind}:writes`
}

export class DesignDocumentWriteLock {
  private readonly queues = new Map<string, Promise<void>>()

  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => pending)
    this.queues.set(key, tail)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (this.queues.get(key) === tail) this.queues.delete(key)
    }
  }
}
