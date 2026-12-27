// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { MAX_WAVEFORM_BYTES } from './ngspice-engine.js'

type Signal = { name: string; quantity: string; unit: string }
export type Waveform = { bytes: number; points: number; plot: string; engine: string; complex: boolean; headerBytes: number; signals: Signal[]; axis?: Signal }
export type WaveformQuery = { signal: string; start?: number; end?: number; at?: number; view?: 'real' | 'imag' | 'magnitude' | 'phase'; buckets?: number;
  crossing?: { level: number; direction: 'rising' | 'falling' | 'either' } }

const units: Record<string, string> = { voltage: 'V', current: 'A', time: 's', frequency: 'Hz', temperature: '°C', resistance: 'Ω', power: 'W' }

async function readExactly(file: FileHandle, buffer: Buffer, position: number) {
  let offset = 0
  while (offset < buffer.length) {
    const read = await file.read(buffer, offset, buffer.length - offset, position + offset)
    if (!read.bytesRead) throw new Error('波形文件不完整。')
    offset += read.bytesRead
  }
}

export async function describeWaveform(path: string): Promise<Waveform> {
  const info = await lstat(path)
  if (!info.isFile() || info.size > MAX_WAVEFORM_BYTES) throw new Error('波形文件不可用或超过大小限制。')
  const file = await open(path, 'r')
  try {
    const prefix = Buffer.alloc(Math.min(32_768, info.size))
    await readExactly(file, prefix, 0)
    // Use bytes to locate the exact start of the binary body, including CRLF.
    const text = prefix.toString('latin1')
    const boundary = /(?:^|\n)Binary:\r?\n/.exec(text)
    if (!boundary) throw new Error('缺少 ngspice 二进制波形头。')
    const headerBytes = boundary.index + boundary[0].length
    const lines = text.slice(0, boundary.index).split(/\r?\n/)
    const field = (name: string) => lines.find(line => line.startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? ''
    const points = Number(field('No. Points'))
    const columns = Number(field('No. Variables'))
    const plot = field('Plotname')
    const flags = field('Flags')
    const complex = flags === 'complex'
    const rowBytes = columns * (complex ? 16 : 8)
    if ((!complex && flags !== 'real') || !Number.isSafeInteger(points) || points < 1 ||
      !Number.isSafeInteger(columns) || columns < 1 || columns > 256 || info.size !== headerBytes + points * rowBytes) {
      throw new Error('波形格式不支持或不完整：当前支持单分析、实数或复数的 ngspice 二进制 raw。')
    }
    const start = lines.findIndex(line => line.trim() === 'Variables:')
    if (start < 0 || lines.length !== start + 1 + columns) throw new Error('波形缺少信号目录。')
    const signals = lines.slice(start + 1).map((line, i) => {
      const [index, name, quantity] = line.trim().split(/\s+/)
      if (index !== String(i) || !name || !quantity) throw new Error('波形信号目录不可用。')
      return { name, quantity, unit: units[quantity] ?? '' }
    })
    const axis = /operating point/i.test(plot) ? undefined : signals[0]
    return { points, bytes: info.size, plot, engine: field('Command'), complex, headerBytes, signals, axis }
  } finally { await file.close() }
}

type Point = [number, number]
type Envelope = { low: Point; high: Point; lowRow: number; highRow: number }

export async function waveformDigest(path: string, signal: AbortSignal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

export async function queryWaveform(path: string, request: WaveformQuery, signal?: AbortSignal, expectedDigest?: string) {
  signal?.throwIfAborted()
  const raw = await describeWaveform(path)
  const column = raw.signals.findIndex(signal => signal.name.toLowerCase() === request.signal.toLowerCase())
  if (column < 0) throw new Error('没有该信号，请先查看仿真信号目录。')
  const view = request.view ?? (raw.complex ? 'magnitude' : 'real')
  if (!raw.complex && (view === 'imag' || view === 'phase')) throw new Error('实数分析没有虚部或相位。')
  const buckets = request.buckets ?? 0
  if (!Number.isSafeInteger(buckets) || buckets < 0 || buckets > 128 ||
    (request.start !== undefined && !Number.isFinite(request.start)) || (request.end !== undefined && !Number.isFinite(request.end)) ||
    (request.at !== undefined && (!Number.isFinite(request.at) || request.at < (request.start ?? -Infinity) || request.at > (request.end ?? Infinity))) ||
    (request.start ?? -Infinity) > (request.end ?? Infinity)) throw new Error('波形查询区间或绘图桶数无效。')
  if (request.crossing && (!raw.axis || !Number.isFinite(request.crossing.level) || view === 'phase')) {
    throw new Error('阈值跨越需要非相位的有效扫描轴和有限阈值。')
  }

  const file = await open(path, 'r')
  try {
    const valueBytes = raw.complex ? 16 : 8
    const stride = raw.signals.length * valueBytes
    const rowsPerChunk = Math.max(1, Math.floor(128 * 1024 / stride))
    const buffer = Buffer.allocUnsafe(rowsPerChunk * stride)
    const hash = expectedDigest ? createHash('sha256') : undefined
    if (hash) {
      const header = Buffer.allocUnsafe(raw.headerBytes)
      await readExactly(file, header, 0)
      hash.update(header)
    }
    const envelopes = new Map<number, Envelope>()
    const start = request.start ?? -Infinity
    const end = request.end ?? Infinity
    let count = 0
    let sum = 0
    let sumOfSquares = 0
    let duration = 0, area = 0, areaSquared = 0
    let previous: Point | undefined
    let at: Point | undefined, matches = 0
    let crossingCount = 0
    const crossings: Array<{ position: number; direction: 'rising' | 'falling' }> = []
    let low: Point = [0, Infinity], high: Point = [0, -Infinity]
    let first: Point | undefined, last: Point | undefined
    for (let row = 0; row < raw.points; row += rowsPerChunk) {
      signal?.throwIfAborted()
      const size = Math.min(rowsPerChunk, raw.points - row)
      const data = buffer.subarray(0, size * stride)
      await readExactly(file, data, raw.headerBytes + row * stride)
      hash?.update(data)
      for (let i = 0; i < size; i++) {
        const position = i * stride
        const index = row + i
        const x = raw.axis ? buffer.readDoubleLE(position) : index
        if (!Number.isFinite(x)) throw new Error('波形含非有限轴值。')
        const real = buffer.readDoubleLE(position + column * valueBytes)
        const imag = raw.complex ? buffer.readDoubleLE(position + column * valueBytes + 8) : 0
        const y = view === 'phase' ? Math.atan2(imag, real) * 180 / Math.PI : view === 'magnitude' ? Math.hypot(real, imag) : view === 'imag' ? imag : real
        if (!Number.isFinite(y)) throw new Error('波形含非有限信号值。')
        if (request.at !== undefined) {
          if (x === request.at) { at = [x, y]; matches++ }
          else if (previous && (request.at - previous[0]) * (request.at - x) < 0) {
            at = [request.at, previous[1] + (y - previous[1]) * (request.at - previous[0]) / (x - previous[0])]
            matches++
          }
        }
        if (previous && request.crossing && x !== previous[0]) {
          const { level, direction } = request.crossing
          const sense = previous[1] < level && y >= level ? 'rising' : previous[1] > level && y <= level ? 'falling' : undefined
          if (sense && (direction === 'either' || direction === sense)) {
            const position = previous[0] + (x - previous[0]) * (level - previous[1]) / (y - previous[1])
            if (position >= start && position <= end) {
              crossingCount++
              if (crossings.length < 32) crossings.push({ position, direction: sense })
            }
          }
        }
        if (raw.axis?.quantity === 'time' && previous && x > previous[0]) {
          const from = Math.max(start, previous[0])
          const to = Math.min(end, x)
          if (to > from) {
            const span = to - from
            const slope = (y - previous[1]) / (x - previous[0])
            const a = previous[1] + slope * (from - previous[0])
            const b = previous[1] + slope * (to - previous[0])
            duration += span
            area += span * (a + b) / 2
            areaSquared += span * (a * a + a * b + b * b) / 3
          }
        }
        previous = [x, y]
        if (x < start || x > end) continue
        count++
        sum += y
        sumOfSquares += y * y
        if (y < low[1]) low = [x, y]
        if (y > high[1]) high = [x, y]
        first ??= [x, y]
        last = [x, y]
        if (!buckets) continue
        const bucket = Math.floor(index * buckets / raw.points)
        const envelope = envelopes.get(bucket)
        if (!envelope) envelopes.set(bucket, { low: last, high: last, lowRow: index, highRow: index })
        else {
          if (y < envelope.low[1]) { envelope.low = last; envelope.lowRow = index }
          if (y > envelope.high[1]) { envelope.high = last; envelope.highRow = index }
        }
      }
    }
    if (hash && hash.digest('hex') !== expectedDigest) throw new Error('原始波形已变化，不能将其视为该次仿真的证据。')
    if (request.at !== undefined && matches !== 1) throw new Error('该轴位置没有唯一可插值的结果。')
    if (!count && !at && !duration && !crossingCount) throw new Error('所选区间没有原始采样点。')
    if (![sum, sumOfSquares, area, areaSquared].every(Number.isFinite)) throw new Error('波形统计值超出数值范围。')
    const points = Array.from(envelopes.values()).flatMap(({ low, high, lowRow, highRow }) =>
      lowRow === highRow ? [low] : lowRow < highRow ? [low, high] : [high, low])
    return { signal: raw.signals[column].name, axis: raw.axis ?? { name: 'row', unit: '1' }, unit: view === 'phase' ? 'deg' : raw.signals[column].unit,
      view, samples: count, ...(count && { first, last, min: low, max: high, peakToPeak: high[1] - low[1], sampleMean: sum / count,
        sampleRms: Math.sqrt(sumOfSquares / count) }), ...(at && { interpolated: { method: 'linear', point: at } }),
      ...(duration > 0 && { timeWeighted: { method: 'piecewise_linear', duration, mean: area / duration, rms: Math.sqrt(areaSquared / duration) } }),
      ...(request.crossing && { crossings: { method: 'linear', level: request.crossing.level, unit: raw.axis?.unit, count: crossingCount, events: crossings } }),
      ...(buckets ? { preview: { method: 'row_bucket_minmax', points } } : {}) }
  } finally { await file.close() }
}
