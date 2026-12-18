import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_DIR = path.join(ROOT, 'src');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function listCsFiles() {
  return fs
    .readdirSync(SRC_DIR)
    .filter((name) => name.endsWith('.cs'))
    .map((name) => path.join(SRC_DIR, name));
}

test('BUG-001：Dialogs.cs 提供置顶弹窗与 Owner 绑定选择框能力', () => {
  const dialogs = read('src/Dialogs.cs');
  assert.ok(dialogs.includes('MB_TOPMOST'), 'Dialogs.cs must use MB_TOPMOST');
  assert.ok(dialogs.includes('MB_SETFOREGROUND'), 'Dialogs.cs must use MB_SETFOREGROUND');
  assert.ok(dialogs.includes('IWin32Window'), 'Dialogs.cs must implement IWin32Window for WinForms dialogs');
  assert.ok(dialogs.includes('ShowCommonDialog'), 'Dialogs.cs must expose ShowCommonDialog');

  const interop = read('src/Interop.cs');
  assert.ok(interop.includes('MessageBoxW'), 'Interop.cs must declare MessageBoxW');
});

test('BUG-001：所有业务弹窗与文件选择框均经过 Dialogs 包装且无裸调用', () => {
  for (const fullPath of listCsFiles()) {
    const name = path.basename(fullPath);
    if (name === 'Dialogs.cs') continue;
    const text = fs.readFileSync(fullPath, 'utf8');
    assert.equal(
      /MessageBox\.Show\s*\(/.test(text),
      false,
      `${name} should not call raw MessageBox.Show(`
    );
    assert.equal(
      /\.ShowDialog\s*\(\s*\)/.test(text),
      false,
      `${name} should not call ownerless .ShowDialog()`
    );
  }
});

test('BUG-001：托盘告警气泡兜底与面板 .toast 高层级就绪', () => {
  const tray = read('src/TrayIcon.cs');
  assert.ok(tray.includes('ShowBalloonTip'), 'TrayIcon.cs must support balloon notifications');

  const state = read('src/MainWindow.State.cs');
  assert.ok(state.includes('BackgroundNotify'), 'MainWindow.State.cs must forward dormant warn toasts');

  const css = read('ui/style.css');
  assert.equal(/\bin\s+oklch\b/i.test(css), false, 'ui/style.css must not use in oklch');
  const toastMatch = css.match(/\.toast\s*\{[\s\S]*?\}/);
  assert.ok(toastMatch, '.toast block must exist in ui/style.css');
  const zMatch = toastMatch[0].match(/z-index\s*:\s*(\d+)/);
  assert.ok(zMatch && Number(zMatch[1]) >= 1000, '.toast z-index must be >= 1000');
});

test('内嵌环境：Core.cs 优先查找 runtime/ 工具并支持内置 WebView2 目录', () => {
  const core = read('src/Core.cs');
  assert.ok(core.includes('Path.Combine(baseDir, "runtime", exeName)'), 'FindTool must check runtime/<exe>');
  assert.ok(core.includes('FindBundledWebView2'), 'Core.cs must expose FindBundledWebView2');
  const runtimeIdx = core.indexOf('Path.Combine(baseDir, "runtime", exeName)');
  const fixedIdx = core.indexOf('string[] fixedPaths');
  assert.ok(runtimeIdx > 0 && fixedIdx > runtimeIdx, 'runtime/ lookup must precede system fixedPaths');

  const mainWin = read('src/MainWindow.cs');
  assert.ok(
    mainWin.includes('WebWallpaper.Environment()') || mainWin.includes('FindBundledWebView2()'),
    'MainWindow.cs must reuse shared WebWallpaper.Environment() (with FindBundledWebView2())'
  );
  assert.ok(mainWin.includes('FormatWebView2Error'), 'MainWindow.cs must format missing WebView2 runtime error');

  const sources = read('src/Sources.cs');
  assert.ok(sources.includes('FindBundledWebView2()'), 'Sources.cs must pass FindBundledWebView2()');

  const gitignore = read('.gitignore');
  assert.ok(gitignore.includes('/runtime/'), '.gitignore must ignore /runtime/');
});

test('C# 5 语法硬约束：本次修改与新增的 C# 文件不含 C# 6+ 语法', () => {
  const targets = [
    'src/Dialogs.cs',
    'src/Interop.cs',
    'src/Program.cs',
    'src/Engine.cs',
    'src/MainWindow.cs',
    'src/MainWindow.State.cs',
    'src/TrayIcon.cs',
    'src/Core.cs',
    'src/Sources.cs',
  ];
  for (const rel of targets) {
    const text = read(rel);
    assert.equal(/\bnameof\s*\(/.test(text), false, `${rel} must not use nameof()`);
    assert.equal(/\$"/.test(text), false, `${rel} must not use interpolated strings`);
    assert.equal(/\?\./.test(text), false, `${rel} must not use null-conditional ?.`);
    assert.equal(/\?\?=/.test(text), false, `${rel} must not use null-coalescing assignment ??=`);
    assert.equal(/\bout\s+var\b/.test(text), false, `${rel} must not use inline out var`);
  }
});

test('pack.py 支持内嵌 runtime/node.exe 且保持阶段 B 打包边界', () => {
  const packPath = path.resolve(ROOT, '../pack.py');
  if (fs.existsSync(packPath)) {
    const packPy = fs.readFileSync(packPath, 'utf8');
    assert.ok(packPy.includes("'runtime/node.exe'"), 'pack.py must bundle runtime/node.exe by default');
    assert.ok(packPy.includes('--lite'), 'pack.py must support --lite mode');
    assert.ok(packPy.includes('--webview2-dir'), 'pack.py must support --webview2-dir');
  }
});
