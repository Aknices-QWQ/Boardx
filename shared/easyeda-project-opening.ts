export type EasyedaOpenDecision = { action: 'save' | 'skip'; snapshot: string }

export type EasyedaOpenResult =
  | { status: 'confirm'; snapshot: string; projects: string[]; unsaved: string[]; replacing?: string }
  | { status: 'opened'; project: { uuid: string; name: string }; windowTitle?: string }
