// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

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
