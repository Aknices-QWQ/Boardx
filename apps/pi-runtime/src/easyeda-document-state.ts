// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

// The split tree includes inactive tabs. EDA 4.1 builds project tab IDs as
// <document UUID>@<project UUID>; also match the active tab by its reported ID.
// On the tested 4.1.140 build a fresh tab omits isUnSaved, then sets it on
// edit. Baseline-checked writes can use that state; saved geometry cannot.
export const edaDocumentTabStateScript = `
async function readEdaTabs() {
  const tree = await eda.dmt_EditorControl.getSplitScreenTree();
  const tabs = [];
  let usableTree = Boolean(tree);
  function walk(node) {
    if (!node || (!Array.isArray(node.tabs) && !Array.isArray(node.children))) {
      usableTree = false;
      return;
    }
    for (const tab of node.tabs ?? []) {
      if (typeof tab?.tabId !== 'string') { usableTree = false; continue; }
      tabs.push(tab);
    }
    for (const child of node.children ?? []) walk(child);
  }
  if (tree) walk(tree);
  return usableTree ? tabs : null;
}
async function edaHasDraftsOrUnknownTabs() {
  const tabs = await readEdaTabs();
  const allowsUnmarked = eda.sys_Environment?.getEditorCurrentVersion?.(true) === '4.1.140';
  return !tabs || tabs.some(tab => tab.isUnSaved !== false && !(tab.isUnSaved === undefined && allowsUnmarked));
}
async function assertEdaMaySwitchTabs() {
  if (await edaHasDraftsOrUnknownTabs()) throw Error('EDA 有未保存草稿或标签状态不明，未切换图页。');
}
async function edaDocumentTabState(target) {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  if (project?.uuid !== target.projectUuid) throw Error('当前会话与目标工程不一致。');
  const active = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const tabs = await readEdaTabs();
  const matched = tabs?.filter(tab => tab.tabId === target.documentId || tab.tabId === target.documentId + '@' + target.projectUuid ||
        (active?.uuid === target.documentId && tab.tabId === active.tabId));
  const state = !matched || matched.length > 1 ? 'unknown'
    : matched.length ? matched[0].isUnSaved === true ? 'dirty' : matched[0].isUnSaved === false ? 'clean'
      : matched[0].isUnSaved === undefined && eda.sys_Environment?.getEditorCurrentVersion?.(true) === '4.1.140' ? 'unmarked' : 'unknown'
    : active?.uuid === target.documentId ? 'unknown' : 'closed';
  return { state, active: active?.uuid === target.documentId };
}`
