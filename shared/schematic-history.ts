export type DrawingMode = 'normal' | 'yolo' | 'sleep'
export type SheetTarget = { projectUuid: string; sheetId: string }
export type SheetMark = {
  kind: 'added' | 'removed' | 'changed'
  label: string
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
}
export type SheetReceipt = {
  id: string
  target: SheetTarget
  sheetName: string
  createdAt: string
  mode: DrawingMode
  restoreOf?: string
  marks: SheetMark[]
  written: 'unknown' | 'none' | 'partial' | 'all'
  verified: boolean
  saved: boolean
  recoveryHash: string
  afterRecoveryHash?: string
  warning?: string
}
export type SheetAction = 'list' | 'before' | 'locate' | 'keep' | 'undo' | 'restore'
