// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export const reconnectMembership = Object.freeze({
  SDK_PAIR: Object.freeze(['R41.2', 'R42.1']),
  SDK_KEEP: Object.freeze(['R41.1', 'R42.2']),
})

export const reconnectConnectivity = { exactNetworks: { scope: 'schematic', networks:
  Object.entries(reconnectMembership).map(([name, members]) => ({ name, pins: members.map(member => {
    const [designator, pinNumber] = member.split('.')
    return { designator, pinNumber }
  }) })),
} }

export function reconnectEdit(target, oldWireId, fromId, toId, [leftX, leftY], [rightX, rightY]) {
  const x1 = leftX + 20, x2 = rightX - 20, y = leftY + 50
  const via = [{ x: x1, y: leftY }, { x: x1, y }, { x: x2, y }, { x: x2, y: rightY }]
  return {
    target, expectedConnectivity: reconnectConnectivity, operations: [
      { type: 'removeObject', objectType: 'wire', objectId: oldWireId },
      { type: 'connect', from: { componentId: fromId, pinNumber: '2' },
        to: { componentId: toId, pinNumber: '1' }, via, netName: 'SDK_PAIR' },
    ],
  }
}
