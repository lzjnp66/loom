/* BUG-007 ~ BUG-010 静态与契约测试：
 * - BUG-007: 灵动岛来消息动效增强（光环扩散 + 呼吸微光 + 弹性图标）
 * - BUG-008: 应用全屏下允许来消息不抢焦点临时置顶弹出（锁屏仍静默）
 * - BUG-009: 展开大岛「常用应用」与「文件中转搁板」各占一半均衡布局
 * - BUG-010: 常用应用支持编辑（增删/排序/拖入/重置与持久化）
 * Run with: node --test --test-timeout=15000 core/test/bugs-007-010.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('C# 5.0 语法与零 Explorer DLL 注入约束（BUG-007~010 改动文件）', () => {
  const csDir = path.join(ROOT, 'src');
  const allCs = fs.readdirSync(csDir)
    .filter((f) => f.endsWith('.cs'))
    .map((f) => read(path.join('src', f)))
    .join('\n');

  assert.ok(!/\b(?:LoadLibrary[AW]?|CreateRemoteThread|PAGE_EXECUTE(?:_READ|_READWRITE|_WRITECOPY)?|WINEVENT_INCONTEXT)\b/.test(allCs),
    'zero Explorer DLL injection symbols across src/*.cs');

  const targets = [
    'src/DynamicIslandStore.cs',
    'src/DynamicIslandWindow.cs',
    'src/DynamicIsland.cs',
    'src/MainWindow.Island.cs',
    'src/MainWindow.Commands.cs',
    'src/Engine.cs',
  ];
  for (const rel of targets) {
    const code = read(rel);
    assert.ok(!/\bvar\s*\(|(?:^|[\s(=,+?:])\$"[^"\r\n]*\{|\?\.[A-Za-z_]|\bnameof\s*\(|\busing\s+var\b|\bout\s+var\b/.test(code),
      rel + ' obeys C# 5 syntax rules');
  }
});

test('BUG-007：来消息 60fps GPU 动效增强（光环扩散、呼吸光晕、图标与横幅弹性）', () => {
  const win = read('src/DynamicIslandWindow.cs');
  assert.ok(win.includes('_compactNotifyRing')
    && win.includes('_compactCoverScale')
    && win.includes('_notifyBannerScale')
    && win.includes('_notifyStoryboard')
    && win.includes('PlayNotificationAlertAnimation('),
    'DynamicIslandWindow defines prominent GPU notification animations');
  assert.ok(win.includes('if (!_motion) return;'),
    'notification alert animation respects _motion toggle');
  assert.ok(!win.includes('WidthProperty') && !win.includes('HeightProperty'),
    'DynamicIslandWindow stays strictly 60fps GPU-only without Width/Height animations');
});

test('BUG-008：应用全屏时允许不抢焦点临时置顶弹出提醒，锁屏保持静默', () => {
  const store = read('src/DynamicIslandStore.cs');
  const island = read('src/DynamicIsland.cs');
  const win = read('src/DynamicIslandWindow.cs');
  const engine = read('src/Engine.cs');
  const cmds = read('src/MainWindow.Commands.cs');
  const coreJs = read('ui/js/core.js');
  const deskJs = read('ui/js/views-desktop-ai.js');

  assert.ok(store.includes('ComputeEffectiveModeWithAlert(')
    && store.includes('bool screenLocked')
    && store.includes('bool allowNotifyInFullscreen'),
    'DynamicIslandPolicy provides ComputeEffectiveModeWithAlert');
  assert.ok(island.includes('NotifyInFullscreen')
    && island.includes('OnScreenLock(')
    && island.includes('SetNotifyInFullscreen('),
    'DynamicIsland manages NotifyInFullscreen and screenLock distinction');
  assert.ok(win.includes('NotifyPeekActive')
    && win.includes('SetAllowNotifyInFullscreen(')
    && win.includes('HWND_TOPMOST')
    && win.includes('SWP_NOACTIVATE'),
    'DynamicIslandWindow pops topmost without stealing focus during fullscreen alert');
  assert.ok(engine.includes('Config.GetBool("dynamic_island_notify_fullscreen", true)')
    && engine.includes('DynamicIsland.OnScreenLock(state == Native.QUNS_NOT_PRESENT)'),
    'Engine wires dynamic_island_notify_fullscreen and QUNS_NOT_PRESENT screen lock');
  assert.ok(cmds.includes('case "dynamicIslandNotifyFullscreen":'),
    'MainWindow.Commands routes dynamicIslandNotifyFullscreen');
  assert.ok(coreJs.includes('notifyInFullscreen: true'),
    'core.js defaults notifyInFullscreen to true');
  assert.ok(deskJs.includes('for="setIslandNotifyFullscreen"')
    && deskJs.includes('switchHtml("setIslandNotifyFullscreen"'),
    'views-desktop-ai.js exposes accessible switch for setIslandNotifyFullscreen');
});

test('BUG-009：灵动岛展开大岛「文件中转」在上、「快捷应用」在下各占一半空间', () => {
  const store = read('src/DynamicIslandStore.cs');
  const win = read('src/DynamicIslandWindow.cs');

  assert.ok(store.includes('ExpandedWidth = 640.0')
    && store.includes('ExpandedHeight = 420.0')
    && store.includes('StageHeight = 460.0'),
    'DynamicIslandPolicy expands stage size for comfortable 50/50 vertical split');
  assert.ok(win.includes('_quickPanelZone')
    && win.includes('_stashDropZone')
    && win.includes('new RowDefinition { Height = new GridLength(1, GridUnitType.Star) }')
    && win.includes('Grid.SetRow(_stashDropZone, 0)')
    && win.includes('Grid.SetRow(_quickPanelZone, 2)')
    && win.includes('ShelfTheme.ApplyGlassScrollStyle(_quickScroll, _accent)'),
    'DynamicIslandWindow splits body into equal 1* top stash and 1* bottom quick apps zones with glass scrollbar');
  assert.ok(!win.includes('"常用"'),
    'DynamicIslandWindow preserves BUG-005 invariant without literal 常用');
  assert.ok(win.includes('_quickItemsPanel.Children.Add(_btnShelfHub);'),
    'Master shelf hub card remains appended at end of quick apps panel');
});

test('BUG-010：常用应用支持面板与大岛直接编辑、拖入、排序与持久化', () => {
  const store = read('src/DynamicIslandStore.cs');
  const island = read('src/DynamicIsland.cs');
  const win = read('src/DynamicIslandWindow.cs');
  const mainIsl = read('src/MainWindow.Island.cs');
  const deskJs = read('ui/js/views-desktop-ai.js');
  const appJs = read('ui/app.js');
  const bugsMd = read('docs/bugs.md');

  assert.ok(store.includes('class IslandStoreState')
    && store.includes('LoadState(')
    && store.includes('SaveState(')
    && store.includes('AddQuickApps(')
    && store.includes('RemoveQuickApp(')
    && store.includes('MoveQuickApp('),
    'DynamicIslandStore provides quickApps state persistence and CRUD helpers');
  assert.ok(island.includes('AddQuickApps(')
    && island.includes('RemoveQuickApp(')
    && island.includes('MoveQuickApp(')
    && island.includes('ResetQuickApps(')
    && island.includes('RequestAddQuickApps'),
    'DynamicIsland exposes quickApps CRUD and RequestAddQuickApps');
  assert.ok(win.includes('QuickAppsDropped')
    && win.includes('AddQuickAppsRequested')
    && win.includes('RemoveQuickAppRequested')
    && win.includes('MoveQuickAppRequested'),
    'DynamicIslandWindow supports direct drag-drop, add, remove, and reorder of quick apps');
  assert.ok(mainIsl.includes('PromptAddQuickApps()')
    && mainIsl.includes('dialog.DereferenceLinks = false')
    && mainIsl.includes('Dialogs.ShowCommonDialog(dialog, this)')
    && mainIsl.includes('case "addQuickApps":')
    && mainIsl.includes('case "removeQuickApp":')
    && mainIsl.includes('case "moveQuickApp":')
    && mainIsl.includes('case "resetQuickApps":'),
    'MainWindow.Island handles quickApps commands and BUG-001 owner-bound file picker');
  assert.ok(deskJs.includes('data-island-action="addQuickApps"')
    && deskJs.includes('data-island-action="resetQuickApps"')
    && deskJs.includes('data-island-quick-up')
    && deskJs.includes('data-island-quick-down')
    && deskJs.includes('data-island-quick-remove'),
    'views-desktop-ai.js renders quickApps editor buttons and list actions');
  assert.ok(appJs.includes('data-island-quick-up')
    && appJs.includes('data-island-quick-down')
    && appJs.includes('data-island-quick-remove'),
    'ui/app.js delegates quickApps edit buttons');
  for (const id of ['BUG-007', 'BUG-008', 'BUG-009', 'BUG-010']) {
    assert.ok(new RegExp(`\\*\\*${id}\\*\\*[^\\n]*(?:已编码待验|已修复)`).test(bugsMd),
      `${id} marked as 已编码待验 or 已修复 in docs/bugs.md`);
  }
});
