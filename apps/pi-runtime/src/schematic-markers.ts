// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export const markerColors = {
  removed: { r: 238, g: 57, b: 57 },
  added: { r: 19, g: 184, b: 94 },
  changed: { r: 245, g: 193, b: 10 },
}

// Pro 4.1 includes temporary indicators in rectangle queries and PNG exports,
// but only real graphics have an ID in the native page source.
export const readMarkersScript = `async (nativeSource) => {
  const colors = ${JSON.stringify(Object.values(markerColors))};
  const markers = [];
  if (!eda.sch_PrimitiveRectangle?.getAll || !eda.sys_FileManager?.getDocumentSource) return markers;
  const rectangles = await eda.sch_PrimitiveRectangle.getAll();
  for (const rect of rectangles || []) {
    const hex = rect.getState_Color?.()?.toUpperCase();
    const color = colors.find(c => '#' + [c.r,c.g,c.b].map(v=>v.toString(16).padStart(2,'0')).join('').toUpperCase() === hex);
    if (!color || rect.getState_LineWidth() !== 2) continue;
    nativeSource ??= await eda.sys_FileManager.getDocumentSource();
    const id = rect.getState_PrimitiveId();
    if (!nativeSource || nativeSource.includes(id)) continue;
    const left = rect.getState_TopLeftX(), top = rect.getState_TopLeftY();
    markers.push({id,color,shape:{type:'rectangle',left,top,right:left+rect.getState_Width(),bottom:top+rect.getState_Height()}});
  }
  return markers;
}`
