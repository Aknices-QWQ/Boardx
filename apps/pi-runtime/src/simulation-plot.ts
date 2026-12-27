// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createCanvas } from '@napi-rs/canvas'
import type { queryWaveform } from './simulation-waveform.js'

export function plotSimulationWaveform(result: Awaited<ReturnType<typeof queryWaveform>>) {
  const points = result.preview?.points ?? []
  if (!points.length) throw new Error('所选区间没有可绘制的采样点。')
  const logarithmic = result.axis.unit === 'Hz' && points.every(([x]) => x > 0)
  const axisX = (x: number) => logarithmic ? Math.log10(x) : x
  const x = points.map(([value]) => axisX(value))
  const y = points.map(([, value]) => value)
  const lowX = Math.min(...x), highX = Math.max(...x)
  const lowY = Math.min(...y), highY = Math.max(...y)
  const canvas = createCanvas(800, 380)
  const ctx = canvas.getContext('2d')
  const frame = { left: 90, right: 762, top: 65, bottom: 305 }
  const plotX = (value: number) => frame.left + (highX === lowX ? .5 : (value - lowX) / (highX - lowX)) * (frame.right - frame.left)
  const plotY = (value: number) => frame.bottom - (highY === lowY ? .5 : (value - lowY) / (highY - lowY)) * (frame.bottom - frame.top)
  const label = (value: number) => Number(value.toPrecision(5)).toString()

  ctx.fillStyle = '#fafbfc'
  ctx.fillRect(0, 0, 800, 380)
  ctx.fillStyle = '#172936'
  ctx.font = '18px sans-serif'
  ctx.fillText(`${result.signal} · ${result.view}${result.unit ? ` [${result.unit}]` : ''}`, frame.left, 35, frame.right - frame.left)
  ctx.font = '12px sans-serif'
  ctx.strokeStyle = '#cbd6de'
  ctx.strokeRect(frame.left, frame.top, frame.right - frame.left, frame.bottom - frame.top)
  ctx.textAlign = 'right'
  ctx.fillText(label(highY), frame.left - 10, plotY(highY) + 4)
  if (highY !== lowY) ctx.fillText(label(lowY), frame.left - 10, plotY(lowY) + 4)
  ctx.textAlign = 'center'
  ctx.fillText(label(logarithmic ? 10 ** lowX : lowX), plotX(lowX), frame.bottom + 22)
  if (highX !== lowX) ctx.fillText(label(logarithmic ? 10 ** highX : highX), plotX(highX), frame.bottom + 22)
  ctx.fillText(`${result.axis.name} [${result.axis.unit || 'unspecified'}]${logarithmic ? ' · log scale' : ''} · sampled envelope`, (frame.left + frame.right) / 2, 355)

  ctx.strokeStyle = '#146480'
  ctx.fillStyle = '#146480'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(plotX(x[0]), plotY(y[0]))
  for (let i = 1; i < x.length; i++) ctx.lineTo(plotX(x[i]), plotY(y[i]))
  ctx.stroke()
  if (points.length === 1) {
    ctx.beginPath()
    ctx.arc(plotX(x[0]), plotY(y[0]), 3, 0, Math.PI * 2)
    ctx.fill()
  }
  return canvas.toBuffer('image/png').toString('base64')
}
