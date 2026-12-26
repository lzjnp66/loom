/* Loom（织境）控制面板模块：desktop_ai */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var host = PW.host, mock = PW.mock, S = PW.S, ui = PW.ui, motionMql = PW.motionMql, send = PW.send, log = PW.log, $ = PW.$, esc = PW.esc, switchHtml = PW.switchHtml, toast = PW.toast;

  function desktopSectionHtml() {
    var s = S.settings;
    var snaps = Array.isArray(s.iconSnapshots) ? s.iconSnapshots : [];
    if (snaps.length && (!ui.iconSnapSelected || !snaps.some(function (one) { return one.id === ui.iconSnapSelected; }))) {
      ui.iconSnapSelected = snaps[0].id;
    }
    if (!snaps.length) ui.iconSnapSelected = "";
    var hotkeyVal = ui.desktopHotkeyDraft !== null ? ui.desktopHotkeyDraft : (s.desktopIconsHotkey || "off");
    var optSel = function (cur, val, label) {
      return '<option value="' + val + '"' + (cur === val ? " selected" : "") + ">" + label + "</option>";
    };

    return '<div class="section">' +
      '<div class="section-head"><h3>桌面与任务栏</h3></div>' +
      '<div class="row"><div class="info"><label for="setTaskbarDynamic"><b>最大化/开始菜单自动回退</b><span>前台最大化窗口或打开开始菜单时切换回退样式</span></label></div>' +
      '<div class="ctl">' + switchHtml("setTaskbarDynamic", s.taskbarDynamic !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setTaskbarMaxMode"><b>遮挡回退样式</b><span>窗口最大化或开始菜单打开时使用的样式</span></label></div>' +
      '<div class="ctl"><select id="setTaskbarMaxMode">' +
        optSel(s.taskbarMaxMode || "acrylic", "acrylic", "亚克力磨砂") +
        optSel(s.taskbarMaxMode || "acrylic", "default", "还原系统默认") +
        optSel(s.taskbarMaxMode || "acrylic", "keep", "保持当前透明") +
      "</select></div></div>" +
      '<div class="row"><div class="info"><label for="setTaskbarTint"><b>随色微染</b><span>按歌曲情绪色或壁纸主色轻微染色（需开启非默认任务栏样式）</span></label></div>' +
      '<div class="ctl"><select id="setTaskbarTint">' +
        optSel(s.taskbarTint || "off", "off", "不染色") +
        optSel(s.taskbarTint || "off", "mood", "跟随歌曲情绪") +
        optSel(s.taskbarTint || "off", "wallpaper", "跟随壁纸主色") +
      "</select></div></div>" +
      '<div class="row"><div class="info"><b>桌面图标</b><span>' +
        (s.desktopIconsAvailable === false
          ? "当前隔离会话未挂 Explorer 桌面图标"
          : (s.desktopIconsVisible === false ? "当前已隐藏，双击桌面空白或点右侧恢复" : "当前正在显示，可一键隐藏图标")) +
      "</span></div>" +
      '<div class="ctl"><button class="btn" id="btnDesktopIconsToggle" data-cmd="desktopIconsToggle">' +
        (s.desktopIconsVisible === false ? "显示桌面图标" : "隐藏桌面图标") + "</button></div></div>" +
      '<div class="row"><div class="info"><label for="setDesktopDblClick"><b>双击桌面空白显隐图标</b><span>双击无图标区域快速切换显隐，不注入 Explorer 进程</span></label></div>' +
      '<div class="ctl">' + switchHtml("setDesktopDblClick", !!s.desktopDblClick, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setDesktopIconsHotkey"><b>全局图标显隐快捷键</b><span>例：Ctrl+Alt+H；留空或 off 表示关闭</span></label></div>' +
      '<div class="ctl"><span class="llm-field" style="width:148px"><input type="text" id="setDesktopIconsHotkey" value="' +
        esc(hotkeyVal) + '" placeholder="off 或 Ctrl+Alt+H" autocomplete="off"></span></div></div>' +
      '<div class="row"><div class="info"><label for="setIconAutoRestore"><b>屏幕变化自动恢复布局</b><span>分辨率或显示器拓扑变化时按最后匹配的快照归位</span></label></div>' +
      '<div class="ctl">' + switchHtml("setIconAutoRestore", !!s.iconLayoutAutoRestore, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="iconSnapshotName"><b>保存图标布局快照</b><span>记录当前各屏幕图标坐标，存进 data\\icon-layouts.json</span></label></div>' +
      '<div class="ctl"><span class="llm-field" style="width:136px"><input type="text" id="iconSnapshotName" value="' +
        esc(ui.iconSnapName) + '" placeholder="快照名称（可空）" autocomplete="off"></span>' +
        '<button class="btn" id="btnIconSnapSave" data-cmd="iconSnapshotSave">保存当前快照</button></div></div>' +
      '<div class="row"><div class="info"><label for="iconSnapshotSelect"><b>已存布局快照</b><span>恢复前需在桌面右键「查看」取消勾选「自动排列图标」</span></label>' +
        '<div class="llm-provider"><select id="iconSnapshotSelect" class="llm-select"' + (snaps.length ? "" : " disabled") + ">" +
          (snaps.length
            ? snaps.map(function (snap) {
                var label = (snap.name || snap.id) + " (" + snap.count + " 个" + (snap.matchesCurrent ? " · 当前拓扑" : "") + ")";
                return '<option value="' + esc(snap.id) + '"' + (snap.id === ui.iconSnapSelected ? " selected" : "") + ">" + esc(label) + "</option>";
              }).join("")
            : '<option value="">（还没有快照）</option>') +
        "</select></div></div>" +
      '<div class="ctl"><button class="btn" id="btnIconSnapRestore" data-cmd="iconSnapshotRestore"' + (snaps.length ? "" : " disabled") +
        '>恢复选中快照</button><button class="btn danger" id="btnIconSnapDelete" data-cmd="iconSnapshotDelete"' + (snaps.length ? "" : " disabled") +
        ">删除选中快照</button></div></div>" +
      "</div>";
  }

  var SHELF_ANIM_LABELS = [["card", "就地玻璃面板"], ["center", "居中玻璃展台"], ["strip", "条状抽屉拉伸"], ["radial", "径向扇形弹出"]];

  function shelfSectionHtml() {
    var s = S.settings || {};
    var shelf = s.desktopShelf || {};
    var groups = Array.isArray(shelf.groups) ? shelf.groups : [];
    var opacity = Number(shelf.opacity);
    if (!isFinite(opacity)) opacity = 72;
    var iconsVisible = s.desktopIconsVisible !== false;
    var showHideHint = groups.length > 0 && s.desktopIconsAvailable !== false && iconsVisible;

    var html = '<div class="section">' +
      '<div class="section-head"><h3>桌面玻璃分类收纳</h3>' +
        '<span class="section-sub">纯路径引用保存于 data\\desktop-shelf.json，绝不移动或删除桌面原文件</span>' +
      "</div>" +
      '<div class="row"><div class="info"><label for="setShelfEnabled"><b>启用玻璃分类收纳</b><span>在桌面生成可拖动总入口图标，点击按屏幕位置灵动扇形展开二级分类；关闭即零窗口零开销</span></label></div>' +
      '<div class="ctl">' + switchHtml("setShelfEnabled", !!shelf.enabled, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setShelfLocked"><b>锁定入口位置</b><span>开启后禁止拖动桌面玻璃入口，防止误触位移</span></label></div>' +
      '<div class="ctl">' + switchHtml("setShelfLocked", !!shelf.locked, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setShelfMoodAccent"><b>玻璃边框跟随情绪色</b><span>同步当前歌曲情绪色或壁纸主色微光</span></label></div>' +
      '<div class="ctl">' + switchHtml("setShelfMoodAccent", shelf.moodAccent !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setShelfOpacity"><b>玻璃不透明度</b><span>调节桌面小入口与展开面板底板浓淡</span></label></div>' +
      '<div class="ctl shd">' +
        '<input type="range" id="setShelfOpacity" min="25" max="95" step="5" value="' + opacity + '">' +
        '<span class="shd-v" id="setShelfOpacityValue">' + opacity + '%</span>' +
      "</div></div>" +
      '<div class="shelf-ops">' +
        '<button type="button" class="btn primary" id="btnShelfScan" data-shelf-action="scan">一键扫描桌面自动分组</button>' +
        '<span class="llm-field shelf-new-wrap"><label class="sr-only" for="shelfNewGroupName">新分组名称</label>' +
          '<input type="text" id="shelfNewGroupName" value="' + esc(ui.shelfNewName || "") + '" placeholder="新分组名称（可空）" autocomplete="off"></span>' +
        '<button type="button" class="btn" id="btnShelfCreate" data-shelf-action="createGroup">新建空分组</button>' +
        '<button type="button" class="btn" id="btnShelfLinkFolder" data-shelf-action="linkFolder">直连本机文件夹…</button>' +
        '<button type="button" class="btn ghost" id="btnShelfArrange" data-shelf-action="arrange"' + (groups.length ? "" : " disabled") + ">整齐排列入口</button>" +
      "</div>";

    if (showHideHint) {
      html += '<div class="shelf-banner">' +
        '<span>已完成桌面归纳：可一键隐藏原生桌面图标，关闭玻璃收纳或退出程序时自动恢复。</span>' +
        '<button type="button" class="btn tiny" id="btnShelfHideIcons" data-shelf-action="hideDesktopIcons">一键隐藏原生桌面图标</button>' +
      "</div>";
    } else if (shelf.hidIcons && !iconsVisible) {
      html += '<div class="shelf-banner">' +
        '<span>原生桌面图标当前已随收纳隐藏（关闭收纳会自动恢复）。</span>' +
        '<button type="button" class="btn tiny ghost" id="btnShelfShowIcons" data-shelf-action="showDesktopIcons">立即恢复显示</button>' +
      "</div>";
    }

    if (!groups.length) {
      html += '<div class="empty-state"><b>还没有玻璃收纳分组</b>点击上方「一键扫描桌面自动分组」按应用/文档/媒体/文件夹生成入口，或新建分组并拖入桌面文件。</div>';
    } else {
      html += '<div class="shelf-list">' + groups.map(function (g) {
        var isFolder = g.kind === "folder";
        var renaming = ui.shelfRenamingId === g.id;
        var animId = "shelfAnim-" + g.id.replace(/[^a-zA-Z0-9_-]/g, "_");
        var samples = Array.isArray(g.sampleNames) && g.sampleNames.length
          ? g.sampleNames.join("、") + (g.count > g.sampleNames.length ? " 等" : "")
          : (isFolder ? (g.folderPath || "空目录") : "暂无条目（可把桌面文件拖到入口卡片）");
        return '<div class="shelf-card' + (g.pinned ? " pinned" : "") + '">' +
          '<div class="shelf-card-head">' +
            '<div class="shelf-card-title">' +
              (renaming
                ? '<span class="llm-field shelf-rename-wrap"><input type="text" id="shelfRenameInput" value="' + esc(ui.shelfRenamingText || "") + '" autocomplete="off"></span>' +
                  '<button type="button" class="btn tiny primary" data-shelf-rename-ok="' + esc(g.id) + '">保存</button>' +
                  '<button type="button" class="btn tiny ghost" data-shelf-rename-cancel="1">取消</button>'
                : '<b>' + esc(g.name) + '</b>' +
                  '<span class="shelf-badge">' + (isFolder ? "文件夹直连" : (g.autoGroup ? "桌面扫描" : "自定义")) + "</span>" +
                  '<span class="shelf-badge">' + (g.count || 0) + " 项</span>" +
                  (g.pinned ? '<span class="shelf-badge pin">图钉常开</span>' : "")) +
            "</div>" +
            '<div class="shelf-card-actions">' +
              '<label class="shelf-anim-label" for="' + esc(animId) + '"><span>展开动画</span>' +
                '<select id="' + esc(animId) + '" data-shelf-anim="' + esc(g.id) + '">' +
                  SHELF_ANIM_LABELS.map(function (a) {
                    return '<option value="' + a[0] + '"' + (g.animation === a[0] ? " selected" : "") + ">" + a[1] + "</option>";
                  }).join("") +
                "</select></label>" +
              '<button type="button" class="btn tiny" data-shelf-preview="' + esc(g.id) + '">预览展开</button>' +
              '<button type="button" class="btn tiny ' + (g.pinned ? "primary" : "ghost") + '" data-shelf-pin="' + esc(g.id) + '" data-pinned="' + (g.pinned ? "1" : "0") + '">' +
                (g.pinned ? "取消常开" : "图钉常开") + "</button>" +
              (!isFolder ? '<button type="button" class="btn tiny ghost" data-shelf-add-files="' + esc(g.id) + '">添加文件…</button>' : "") +
              (!renaming ? '<button type="button" class="btn tiny ghost" data-shelf-rename="' + esc(g.id) + '" data-name="' + esc(g.name) + '">改名</button>' : "") +
              '<button type="button" class="btn tiny danger" data-shelf-delete="' + esc(g.id) + '" title="仅移除收纳配置引用，不删除磁盘原文件">移除</button>' +
            "</div>" +
          "</div>" +
          '<div class="shelf-card-meta">' + esc(samples) + "</div>" +
        "</div>";
      }).join("") + "</div>";
    }
    html += "</div>";
    return html;
  }

  var ISLAND_MODE_LABELS = { hidden: "已隐身 / 未开启", sliver: "贴顶微光胶囊（防挡标签页）", compact: "常态灵动胶囊", expanded: "展开大岛" };

  function islandSectionHtml() {
    var s = S.settings || {};
    var isl = s.dynamicIsland || {};
    var stash = Array.isArray(isl.stash) ? isl.stash : [];
    var quickApps = Array.isArray(isl.quickApps) ? isl.quickApps : [];
    var opacity = Number(isl.opacity);
    if (!isFinite(opacity)) opacity = 78;
    var modeLabel = ISLAND_MODE_LABELS[isl.mode || "hidden"] || "常态灵动胶囊";

    var html = '<div class="section">' +
      '<div class="section-head"><h3>顶部玻璃灵动岛与文件中转搁板</h3>' +
        '<span class="section-sub">纯引用暂存保存于 data\\island-stash.json，绝不移动或删除磁盘原文件</span>' +
      "</div>" +
      '<div class="island-status-bar">' +
        '<span class="shelf-badge ' + (isl.enabled ? "pin" : "") + '">' + (isl.enabled ? "运行中" : "已关闭（零开销）") + "</span>" +
        '<span class="shelf-badge">形态：' + esc(modeLabel) + "</span>" +
        '<span class="shelf-badge ' + (isl.notifyEnabled ? "pin" : "") + '">消息监听：' + (isl.notifyEnabled ? "已开启" : "未开启") + "</span>" +
        '<span class="shelf-badge">常用应用：' + quickApps.length + (isl.quickAppsCustomized ? " 项（自定义）" : " 项（自动同步）") + "</span>" +
        '<span class="shelf-badge">中转搁板：' + stash.length + " 项</span>" +
      "</div>" +
      '<div class="row"><div class="info"><label for="setIslandEnabled"><b>启用顶部玻璃灵动岛</b><span>主屏顶部悬浮显示时钟、迷你律动条、音乐控制与文件中转搁板；关闭即零窗口零钩子</span></label></div><div class="ctl">' + switchHtml("setIslandEnabled", !!isl.enabled, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setIslandAutoSliver"><b>最大化窗口防遮挡微光胶囊</b><span>主屏存在最大化窗口时自动缩成 10px 贴顶细条，避免挡住浏览器标签页</span></label></div><div class="ctl">' + switchHtml("setIslandAutoSliver", isl.autoSliver !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setIslandHoverExpand"><b>悬停自动弹性展开</b><span>鼠标停留在顶部胶囊或拖入文件时自动展开大岛</span></label></div><div class="ctl">' + switchHtml("setIslandHoverExpand", isl.hoverExpand !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setIslandNotifyEnabled"><b>微信 / 聊天消息提醒</b><span>监听微信 3.x/4.x（窗口闪烁/提示音/Windows 通知）、QQ、飞书等新消息并在灵动岛弹出提醒，点击可直达对应窗口；关闭即零监听零开销</span></label></div><div class="ctl">' + switchHtml("setIslandNotifyEnabled", !!isl.notifyEnabled, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setIslandNotifyFullscreen"><b>应用全屏时弹出消息提醒</b><span>全屏看视频、游戏或全屏应用导致灵动岛隐身时，来新消息仍临时置顶弹出（不抢焦点）；系统锁屏下保持静默</span></label></div><div class="ctl">' + switchHtml("setIslandNotifyFullscreen", isl.notifyInFullscreen !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setIslandNotifyPrivacy"><b>隐私保护（隐藏消息正文）</b><span>开启后仅显示应用名称与未读数，不在桌面露出发送者与消息内容</span></label></div><div class="ctl">' + switchHtml("setIslandNotifyPrivacy", isl.notifyPrivacy !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setIslandNotifyScope"><b>消息监听范围</b><span>选择仅监听聊天软件还是包含全部系统通知</span></label></div>' +
      '<div class="ctl"><select id="setIslandNotifyScope">' +
        '<option value="chat"' + ((isl.notifyScope || "chat") === "chat" ? " selected" : "") + ">仅微信 / QQ / 飞书等聊天应用</option>" +
        '<option value="all"' + (isl.notifyScope === "all" ? " selected" : "") + ">全部 Windows 通知</option>" +
      "</select></div></div>" +
      '<div class="row"><div class="info"><label for="setIslandMoodAccent"><b>玻璃边框跟随情绪色</b><span>同步当前歌曲情绪色或壁纸主色微光</span></label></div><div class="ctl">' + switchHtml("setIslandMoodAccent", isl.moodAccent !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setIslandOpacity"><b>玻璃不透明度</b><span>调节灵动岛胶囊与展开面板底板浓淡</span></label></div>' +
      '<div class="ctl shd">' +
        '<input type="range" id="setIslandOpacity" min="25" max="95" step="5" value="' + opacity + '">' +
        '<span class="shd-v" id="setIslandOpacityValue">' + opacity + "%</span>" +
      "</div></div>" +
      '<div class="shelf-ops">' +
        '<button type="button" class="btn primary" id="btnIslandExpand" data-island-action="expand">预览展开大岛</button>' +
        '<button type="button" class="btn" id="btnIslandTestNotify" data-island-action="testNotify">模拟测试微信提醒</button>' +
        '<button type="button" class="btn" id="btnIslandAddQuick" data-island-action="addQuickApps">添加常用应用…</button>' +
        '<button type="button" class="btn ghost" id="btnIslandResetQuick" data-island-action="resetQuickApps"' + (isl.quickAppsCustomized ? "" : " disabled") + ">恢复自动同步</button>" +
        '<button type="button" class="btn" id="btnIslandAddFiles" data-island-action="addFiles">添加文件到中转搁板…</button>' +
        '<button type="button" class="btn danger ghost" id="btnIslandClear" data-island-action="clearStash"' + (stash.length ? "" : " disabled") + ">清空中转搁板</button>" +
      "</div>";

    html += '<div class="section-head" style="margin-top:12px;"><h3>常用应用编辑（展开大岛左半区）</h3>' +
      '<span class="section-sub">' + (isl.quickAppsCustomized ? "当前为自定义列表（可直接拖入大岛左区或在此调整顺序）" : "当前自动同步桌面玻璃收纳列表；新增、移出或调序后自动转为自定义") + "</span>" +
      "</div>";
    if (!quickApps.length) {
      html += '<div class="empty-state"><b>暂无常用应用</b>点击上方「添加常用应用…」，或直接把程序/快捷方式拖进展开大岛左侧区域即可加入。</div>';
    } else {
      html += '<div class="island-stash-list">' + quickApps.map(function (q, qi) {
        var qMissing = q.exists === false;
        return '<div class="island-stash-item">' +
          '<div class="island-stash-info">' +
            '<b>' + esc(q.name || q.path) + (q.isDir ? '<span class="shelf-badge">文件夹</span>' : "") +
              (qMissing ? '<span class="shelf-badge">目标缺失</span>' : "") + "</b>" +
            '<span>' + esc(q.path) + "</span>" +
          "</div>" +
          '<div class="island-stash-ops">' +
            '<button type="button" class="btn tiny ghost" data-island-quick-up="' + esc(q.path) + '"' + (qi === 0 ? " disabled" : "") + ">↑</button>" +
            '<button type="button" class="btn tiny ghost" data-island-quick-down="' + esc(q.path) + '"' + (qi === quickApps.length - 1 ? " disabled" : "") + ">↓</button>" +
            '<button type="button" class="btn tiny ghost" data-island-open="' + esc(q.path) + '"' + (qMissing ? " disabled" : "") + ">打开</button>" +
            '<button type="button" class="btn tiny danger" data-island-quick-remove="' + esc(q.path) + '" title="仅从常用应用移出，不删原文件">移出</button>' +
          "</div>" +
        "</div>";
      }).join("") + "</div>";
    }

    html += '<div class="section-head" style="margin-top:12px;"><h3>文件中转搁板（展开大岛右半区）</h3>' +
      '<span class="section-sub">纯引用暂存，支持直接从大岛右区拖出到微信/浏览器</span></div>';

    if (!stash.length) {
      html += '<div class="empty-state"><b>文件中转搁板暂无暂存项</b>把任意文件或文件夹直接拖到屏幕顶部灵动岛，或点击上方「添加文件到中转搁板…」，即可在各软件间随时拖出使用。</div>';
    } else {
      html += '<div class="island-stash-list">' + stash.map(function (item) {
        var missing = item.exists === false;
        return '<div class="island-stash-item">' +
          '<div class="island-stash-info">' +
            '<b>' + esc(item.name || item.path) + (item.isDir ? '<span class="shelf-badge">文件夹</span>' : "") +
              (missing ? '<span class="shelf-badge">原文件缺失</span>' : "") + "</b>" +
            '<span>' + esc(item.path) + "</span>" +
          "</div>" +
          '<div class="island-stash-ops">' +
            '<button type="button" class="btn tiny ghost" data-island-open="' + esc(item.path) + '"' + (missing ? " disabled" : "") + ">打开</button>" +
            '<button type="button" class="btn tiny ghost" data-island-reveal="' + esc(item.path) + '"' + (missing ? " disabled" : "") + ">定位</button>" +
            '<button type="button" class="btn tiny danger" data-island-remove="' + esc(item.path) + '" title="仅移出引用，不删原文件">移出</button>' +
          "</div>" +
        "</div>";
      }).join("") + "</div>";
    }
    html += "</div>";
    return html;
  }

  var WIDGET_SCALE_OPTIONS = [75, 90, 100, 115, 125, 150];
  var PET_SCALE_OPTIONS = [75, 90, 100, 115, 125, 150, 175, 200];
  var WIDGET_KIND_LABELS = {
    widget: "桌面小组件",
    engine: "交互引擎",
    pet: "桌面伴侣",
    tool: "交互工作台"
  };
  var WIDGET_CAP_LABELS = {
    music: "音乐联动",
    musiccontrol: "播控",
    mood: "情绪色",
    motion: "动效开关",
    audio: "频谱律动",
    clock: "时钟",
    reader: "阅读微读",
    readercontrol: "阅读播控",
    rhythm: "音游引擎",
    lyric: "逐字歌词",
    lyricedit: "逐字校对",
    pet: "桌宠伴侣",
    aichat: "AI 对话",
    voiceslot: "语音槽位"
  };

  function rhythmEngineControlsHtml(rhythm) {
    var r = rhythm || {};
    var offset = Number(r.offsetMs);
    if (!isFinite(offset)) offset = 0;
    var diff = r.difficulty || "normal";
    var stageMode = r.stageMode || "desktop";
    var keys4k = r.keys4k || "D,F,J,K";
    var hotkey = r.hotkey || "Alt+R";
    var musicPlaying = !!(S.music && S.music.playing);
    return '<div class="rhythm-engine-controls">' +
      '<div class="rhythm-ctrl-bar">' +
        '<button type="button" class="btn tiny primary" data-rhythm-action="' + (r.enabled ? "togglePlay" : "enableAndEnter") + '">' +
          (r.active ? "退出音游游玩" : (r.enabled ? "进入音游游玩" : "一键开启并进入游玩")) +
        "</button>" +
        '<button type="button" class="btn tiny" data-rhythm-action="importChart">导入谱面…</button>' +
        '<button type="button" class="btn tiny ghost" data-rhythm-action="exportChart">导出谱面…</button>' +
        '<span class="shelf-badge ' + (r.capable ? "pin" : "") + '">' +
          (r.capable ? "当前壁纸支持音游" : "请先应用支持音游的壁纸") +
        "</span>" +
        (musicPlaying ? "" : '<span class="shelf-badge">需使用 Loom 内置音乐播放</span><button type="button" class="btn tiny ghost" data-view="music">去内置音乐播歌 ›</button>') +
      "</div>" +
      '<div class="rhythm-inline-grid">' +
        '<label class="rhythm-inline-field"><span>延迟偏移 (<b id="setRhythmOffsetValue">' + offset + ' ms</b>)</span>' +
          '<input type="range" id="setRhythmOffset" min="-200" max="200" step="5" value="' + offset + '"></label>' +
        '<label class="rhythm-inline-field"><span>自动生谱难度</span>' +
          '<select id="setRhythmDifficulty">' +
            '<option value="easy"' + (diff === "easy" ? " selected" : "") + '>简单 (Easy)</option>' +
            '<option value="normal"' + (diff === "normal" ? " selected" : "") + '>普通 (Normal)</option>' +
            '<option value="hard"' + (diff === "hard" ? " selected" : "") + '>困难 (Hard)</option>' +
          "</select></label>" +
        '<label class="rhythm-inline-field"><span>游玩舞台模式</span>' +
          '<select id="setRhythmStageMode">' +
            '<option value="desktop"' + (stageMode === "desktop" ? " selected" : "") + '>桌面层抬升</option>' +
            '<option value="fullscreen"' + (stageMode === "fullscreen" ? " selected" : "") + '>独立全屏舞台窗</option>' +
          "</select></label>" +
        '<label class="rhythm-inline-field"><span>4K 绑定键位</span>' +
          '<input type="text" id="setRhythmKeys4k" class="input" value="' + esc(keys4k) + '" placeholder="D,F,J,K"></label>' +
        '<label class="rhythm-inline-field"><span>全局游玩热键</span>' +
          '<input type="text" id="setRhythmHotkey" class="input" value="' + esc(hotkey) + '" placeholder="Alt+R 或 off"></label>' +
      "</div>" +
    "</div>";
  }

  function petHostControlsHtml(pet) {
    var p = pet || {};
    var skins = Array.isArray(p.skins) && p.skins.length ? p.skins : [{ id: "default-penguin", name: "企鹅小蓝（默认）" }];
    var curSkin = p.skin || "default-penguin";
    var curScale = Number(p.scale) || 100;
    var curVoice = p.voiceMode || "off";
    var hotkey = p.hotkey || "off";
    var affection = Number(p.affection) || 0;
    var chatTurns = Number(p.chatTurns) || 0;
    return '<div class="rhythm-engine-controls">' +
      '<div class="rhythm-ctrl-bar">' +
        '<button type="button" class="btn tiny primary" data-pet-action="pat">摸摸头</button>' +
        '<button type="button" class="btn tiny" data-pet-action="feed">喂小鱼干</button>' +
        '<button type="button" class="btn tiny ghost" data-pet-action="resetPosition">归位任务栏</button>' +
        '<button type="button" class="btn tiny ghost" data-pet-action="importSkin" title="支持 Live2D (.model3.json)、OpenRig (rig.json)、压缩包 (.zip)、动态图 (.gif/.webp) 与 skin.json">导入皮肤…</button>' +
        '<button type="button" class="btn tiny ghost" data-pet-action="rescanSkins">扫描皮肤</button>' +
        '<button type="button" class="btn tiny ghost" data-pet-action="openSkinsFolder">皮肤目录</button>' +
        '<button type="button" class="btn tiny ghost" data-pet-action="testVoice">试听语音</button>' +
        '<span class="shelf-badge pin">好感度 ' + affection + "</span>" +
        (chatTurns > 0 ? '<span class="shelf-badge">对话 ' + chatTurns + " 轮</span>" : "") +
        (p.rhythmWatching ? '<span class="shelf-badge pin">音游应援中</span>' : "") +
      "</div>" +
      (p.aiChatEnabled !== false ? (
        '<div class="rhythm-ctrl-bar">' +
          '<input type="text" id="petQuickChatInput" class="input" maxlength="120" style="flex:1;min-width:160px;" placeholder="给小企鹅发一句话（复用 AI 工作台模型，60 字内短回复）">' +
          '<button type="button" class="btn tiny primary" data-pet-action="sendChat"' + (p.chatBusy ? " disabled" : "") + '>' + (p.chatBusy ? "思考中…" : "发送") + "</button>" +
          '<button type="button" class="btn tiny ghost" data-pet-action="clearChat"' + (chatTurns > 0 ? "" : " disabled") + ">清空记忆</button>" +
        "</div>"
      ) : "") +
      '<div class="rhythm-inline-grid">' +
        '<label class="rhythm-inline-field"><span>桌宠皮肤</span>' +
          '<select id="setPetSkin">' + skins.map(function (sk) {
            var rTag = sk.renderer === "live2d" ? " [Live2D]" : (sk.renderer === "openrig" ? " [OpenRig]" : (sk.renderer === "animated" ? " [动图]" : ""));
            return '<option value="' + esc(sk.id) + '"' + (sk.id === curSkin ? " selected" : "") + ">" + esc((sk.name || sk.id) + rTag) + "</option>";
          }).join("") + "</select></label>" +
        '<label class="rhythm-inline-field"><span>缩放比例</span>' +
          '<select id="setPetScale">' + PET_SCALE_OPTIONS.map(function (sc) {
            return '<option value="' + sc + '"' + (curScale === sc ? " selected" : "") + ">" + sc + "%</option>";
          }).join("") + "</select></label>" +
        '<label class="rhythm-inline-field"><span>语音槽位</span>' +
          '<select id="setPetVoiceMode">' +
            '<option value="off"' + (curVoice === "off" ? " selected" : "") + '>关闭 (off)</option>' +
            '<option value="sfx"' + (curVoice === "sfx" ? " selected" : "") + '>本地音效 (sfx)</option>' +
            '<option value="tts"' + (curVoice === "tts" ? " selected" : "") + '>阅读语音 (tts)</option>' +
          "</select></label>" +
        '<label class="rhythm-inline-field"><span>穿透/召唤热键</span>' +
          '<input type="text" id="setPetHotkey" class="input" value="' + esc(hotkey) + '" placeholder="off 或 Alt+P"></label>' +
        '<label class="rhythm-inline-field"><span>锁定鼠标穿透</span>' +
          switchHtml("setPetClickThrough", !!p.clickThrough, true) + "</label>" +
        '<label class="rhythm-inline-field"><span>允许 AI 气泡对话</span>' +
          switchHtml("setPetAiChat", p.aiChatEnabled !== false, true) + "</label>" +
        '<label class="rhythm-inline-field"><span>鼠标视线追踪</span>' +
          switchHtml("setPetGaze", p.gazeTracking !== false, true) + "</label>" +
        '<label class="rhythm-inline-field"><span>口型同步</span>' +
          switchHtml("setPetLipSync", p.lipSync !== false, true) + "</label>" +
      "</div>" +
    "</div>";
  }

  function widgetsSectionHtml() {
    var s = S.settings || {};
    var dw = s.desktopWidgets || {};
    var widgets = Array.isArray(dw.widgets) ? dw.widgets : [];
    var opacity = Number(dw.opacity);
    if (!isFinite(opacity)) opacity = 78;
    var activeCount = Number(dw.activeCount) || 0;
    var totalCount = typeof dw.totalCount === "number" ? dw.totalCount : widgets.length;

    var html = '<div class="section">' +
      '<div class="section-head"><h3>桌面组件插件宿主（widgets\\）</h3>' +
        '<span class="section-sub">以透明 WebView2 按需宿住 widgets\\&lt;name&gt;\\ 组件；全部关闭即零进程零开销</span>' +
      "</div>" +
      '<div class="island-status-bar">' +
        '<span class="shelf-badge ' + (dw.enabled ? "pin" : "") + '">' + (dw.enabled ? "宿主已开启" : "已关闭（零开销）") + "</span>" +
        '<span class="shelf-badge">已发现：' + totalCount + " 个</span>" +
        '<span class="shelf-badge">运行中：' + activeCount + " 个</span>" +
      "</div>" +
      '<div class="row"><div class="info"><label for="setWidgetsEnabled"><b>启用桌面组件宿主</b><span>在桌面层按需加载已开启的 HTML/CSS/JS 小组件；关闭即销毁全部组件窗口</span></label></div><div class="ctl">' + switchHtml("setWidgetsEnabled", !!dw.enabled, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setWidgetsLocked"><b>锁定全部组件位置</b><span>开启后禁止拖拽移动桌面上的小组件，防止误触位移</span></label></div><div class="ctl">' + switchHtml("setWidgetsLocked", !!dw.locked, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setWidgetsMoodAccent"><b>组件光晕跟随情绪色</b><span>实时向支持 mood 能力的组件推送当前歌曲情绪色或壁纸主色</span></label></div><div class="ctl">' + switchHtml("setWidgetsMoodAccent", dw.moodAccent !== false, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setWidgetsOpacity"><b>组件玻璃不透明度</b><span>统一调节支持主题变量组件的玻璃底板浓淡</span></label></div>' +
      '<div class="ctl shd">' +
        '<input type="range" id="setWidgetsOpacity" min="25" max="95" step="5" value="' + opacity + '">' +
        '<span class="shd-v" id="setWidgetsOpacityValue">' + opacity + "%</span>" +
      "</div></div>" +
      '<div class="shelf-ops">' +
        '<button type="button" class="btn primary" id="btnWidgetsRescan" data-widget-action="rescan">重新扫描组件目录</button>' +
        '<button type="button" class="btn" id="btnWidgetsOpenFolder" data-widget-action="openFolder">打开 widgets 目录</button>' +
      "</div>";

    if (!widgets.length) {
      html += '<div class="empty-state"><b>还没有发现桌面组件</b>在程序目录 widgets\\&lt;组件名&gt;\\ 下放入含 widget.json 的网页组件后，点击上方「重新扫描组件目录」。</div>';
    } else {
      html += '<div class="shelf-list">' + widgets.map(function (w) {
        var caps = Array.isArray(w.capabilities) ? w.capabilities : [];
        var kind = String(w.kind || "widget").toLowerCase();
        var kindLabel = WIDGET_KIND_LABELS[kind] || "桌面小组件";
        var isEngine = kind === "engine";
        var isPet = kind === "pet";
        var isTool = kind === "tool";
        var rhythm = s.rhythm || {};
        var pet = s.pet || {};
        var scaleVal = Number(w.scale) || 100;
        var scaleId = "widgetScale-" + String(w.id || "").replace(/[^a-zA-Z0-9_-]/g, "_");
        var stateLabel = isEngine
          ? (w.running ? "游玩中" : (w.enabled ? "已启用" : "已停用（零开销）"))
          : (isPet
            ? (w.running ? (pet.clickThrough ? "运行中 · 穿透锁定" : "运行中") : (w.enabled ? "已启用" : "已停用（零开销）"))
            : (isTool
              ? (w.running ? "运行中" : "按需打开（零开销）")
              : (w.running ? "运行中" : (w.enabled ? "已启用（宿主未开）" : "已停用"))));
        var actionsHtml = (isTool && w.id === "lyric-tapper")
          ? '<button type="button" class="btn tiny ' + (w.running ? "ghost" : "primary") + '" data-lyric-tapper="' + (w.running ? "close" : "open") + '">' +
              (w.running ? "关闭打歌台" : "打开打歌台") + "</button>"
          : ((isEngine || isPet)
          ? ((isEngine && w.id === "rhythm-engine" && !w.enabled
              ? '<button type="button" class="btn tiny primary" data-rhythm-action="enableAndEnter">一键开启并进入游玩</button>'
              : "") +
             '<button type="button" class="btn tiny ' + (w.enabled ? "ghost" : "primary") + '" data-widget-toggle="' + esc(w.id) + '" data-enabled="' + (w.enabled ? "1" : "0") + '">' +
              (w.enabled ? "停用" : "启用") + "</button>")
          : '<label class="shelf-anim-label" for="' + esc(scaleId) + '"><span>缩放</span>' +
              '<select id="' + esc(scaleId) + '" data-widget-scale="' + esc(w.id) + '">' +
                WIDGET_SCALE_OPTIONS.map(function (sc) {
                  return '<option value="' + sc + '"' + (scaleVal === sc ? " selected" : "") + ">" + sc + "%</option>";
                }).join("") +
              "</select></label>" +
            '<button type="button" class="btn tiny ' + (w.enabled ? "ghost" : "primary") + '" data-widget-toggle="' + esc(w.id) + '" data-enabled="' + (w.enabled ? "1" : "0") + '">' +
              (w.enabled ? "停用" : "启用") + "</button>" +
            '<button type="button" class="btn tiny ' + (w.pinned ? "primary" : "ghost") + '" data-widget-pin="' + esc(w.id) + '" data-pinned="' + (w.pinned ? "1" : "0") + '">' +
              (w.pinned ? "取消置顶" : "置顶显示") + "</button>" +
            '<button type="button" class="btn tiny ghost" data-widget-reload="' + esc(w.id) + '">重载</button>' +
            '<button type="button" class="btn tiny ghost" data-widget-reset="' + esc(w.id) + '">重置位置</button>');

        return '<div class="shelf-card' + (w.running ? " pinned" : "") + '">' +
          '<div class="shelf-card-head">' +
            '<div class="shelf-card-title">' +
              '<b>' + esc(w.name || w.id) + "</b>" +
              '<span class="shelf-badge">' + esc(kindLabel) + "</span>" +
              '<span class="shelf-badge">v' + esc(w.version || "1.0.0") + "</span>" +
              '<span class="shelf-badge ' + (w.running || (isEngine && w.enabled) ? "pin" : "") + '">' + stateLabel + "</span>" +
              (!isEngine ? ('<span class="shelf-badge">' + (w.width || 0) + "×" + (w.height || 0) + "</span>") : "") +
            "</div>" +
            '<div class="shelf-card-actions">' + actionsHtml + "</div>" +
          "</div>" +
          (w.description ? '<div class="shelf-card-meta">' + esc(w.description) + "</div>" : "") +
          '<div class="widget-caps">' +
            '<span class="shelf-badge">widgets\\' + esc(w.id) + "</span>" +
            caps.map(function (c) {
              var key = String(c || "").toLowerCase();
              return '<span class="shelf-badge">' + esc(WIDGET_CAP_LABELS[key] || c) + "</span>";
            }).join("") +
          "</div>" +
          (isEngine && w.enabled && w.id === "rhythm-engine" ? rhythmEngineControlsHtml(rhythm) : "") +
          (isPet && w.enabled && w.id === "penguin-pet" ? petHostControlsHtml(pet) : "") +
        "</div>";
      }).join("") + "</div>";
    }
    html += "</div>";
    return html;
  }

  function bindDesktopControls() {
    var bindCheck = function (id, key) {
      var el = $(id);
      if (el) el.onchange = function () { send({ cmd: "setting", key: key, value: el.checked }); };
    };
    var bindVal = function (id, key) {
      var el = $(id);
      if (el) el.onchange = function () { send({ cmd: "setting", key: key, value: el.value }); };
    };
    var bindPctRange = function (id, valId, key) {
      var el = $(id);
      if (!el) return;
      el.oninput = function () { var v = $(valId); if (v) v.textContent = el.value + "%"; };
      el.onchange = function () { send({ cmd: "setting", key: key, value: parseInt(el.value, 10) }); };
    };
    bindCheck("setTaskbarDynamic", "taskbarDynamic");
    bindVal("setTaskbarMaxMode", "taskbarMaxMode");
    bindVal("setTaskbarTint", "taskbarTint");
    bindCheck("setDesktopDblClick", "desktopDblClick");
    bindCheck("setIconAutoRestore", "iconLayoutAutoRestore");
    bindCheck("setShelfEnabled", "desktopShelfEnabled");
    bindCheck("setShelfLocked", "desktopShelfLocked");
    bindCheck("setShelfMoodAccent", "desktopShelfMoodAccent");
    bindPctRange("setShelfOpacity", "setShelfOpacityValue", "desktopShelfOpacity");
    bindCheck("setIslandEnabled", "dynamicIslandEnabled");
    bindCheck("setIslandAutoSliver", "dynamicIslandAutoSliver");
    bindCheck("setIslandHoverExpand", "dynamicIslandHoverExpand");
    bindCheck("setIslandNotifyEnabled", "dynamicIslandNotifyEnabled");
    bindCheck("setIslandNotifyFullscreen", "dynamicIslandNotifyFullscreen");
    bindCheck("setIslandNotifyPrivacy", "dynamicIslandNotifyPrivacy");
    bindVal("setIslandNotifyScope", "dynamicIslandNotifyScope");
    bindCheck("setIslandMoodAccent", "dynamicIslandMoodAccent");
    bindPctRange("setIslandOpacity", "setIslandOpacityValue", "dynamicIslandOpacity");
    bindCheck("setWidgetsEnabled", "desktopWidgetsEnabled");
    bindCheck("setWidgetsLocked", "desktopWidgetsLocked");
    bindCheck("setWidgetsMoodAccent", "desktopWidgetsMoodAccent");
    bindPctRange("setWidgetsOpacity", "setWidgetsOpacityValue", "desktopWidgetsOpacity");

    var hkInput = $("setDesktopIconsHotkey");
    if (hkInput) {
      hkInput.oninput = function () { ui.desktopHotkeyDraft = hkInput.value; };
      hkInput.onchange = function () { ui.desktopHotkeyDraft = null; send({ cmd: "setting", key: "desktopIconsHotkey", value: hkInput.value }); };
    }
    var snapNameInput = $("iconSnapshotName");
    if (snapNameInput) snapNameInput.oninput = function () { ui.iconSnapName = snapNameInput.value; };
    var snapSelect = $("iconSnapshotSelect");
    if (snapSelect) snapSelect.onchange = function () { ui.iconSnapSelected = snapSelect.value; };
    var shelfNewInput = $("shelfNewGroupName");
    if (shelfNewInput) shelfNewInput.oninput = function () { ui.shelfNewName = shelfNewInput.value; };
    var shelfRenameInput = $("shelfRenameInput");
    if (shelfRenameInput) shelfRenameInput.oninput = function () { ui.shelfRenamingText = shelfRenameInput.value; };
    var animSelects = document.querySelectorAll("[data-shelf-anim]");
    for (var i = 0; i < animSelects.length; i++) {
      animSelects[i].onchange = function (ev) { send({ cmd: "shelf", action: "setAnimation", id: ev.target.dataset.shelfAnim, animation: ev.target.value }); };
    }
    var widgetScales = document.querySelectorAll("[data-widget-scale]");
    for (var wi = 0; wi < widgetScales.length; wi++) {
      widgetScales[wi].onchange = function (ev) {
        send({ cmd: "widgets", action: "setScale", id: ev.target.dataset.widgetScale, scale: parseInt(ev.target.value, 10) });
      };
    }

    var rOffset = $("setRhythmOffset");
    if (rOffset) {
      rOffset.oninput = function () {
        var lbl = $("setRhythmOffsetValue");
        if (lbl) lbl.textContent = rOffset.value + " ms";
      };
      rOffset.onchange = function () {
        send({ cmd: "setting", key: "rhythmOffsetMs", value: parseInt(rOffset.value, 10) });
      };
    }
    bindVal("setRhythmDifficulty", "rhythmDifficulty");
    bindVal("setRhythmStageMode", "rhythmStageMode");
    bindVal("setRhythmKeys4k", "rhythmKeys4k");
    bindVal("setRhythmHotkey", "rhythmHotkey");
    bindVal("setPetSkin", "petSkin");
    var pScale = $("setPetScale");
    if (pScale) pScale.onchange = function () { send({ cmd: "setting", key: "petScale", value: parseInt(pScale.value, 10) }); };
    bindVal("setPetVoiceMode", "petVoiceMode");
    bindVal("setPetHotkey", "petHotkey");
    bindCheck("setPetClickThrough", "petClickThrough");
    bindCheck("setPetAiChat", "petAiChatEnabled");
    bindCheck("setPetGaze", "petGazeTracking");
    bindCheck("setPetLipSync", "petLipSync");
    var pChat = $("petQuickChatInput");
    if (pChat) {
      pChat.onkeydown = function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          var txt = pChat.value.trim();
          if (!txt) { toast("先输入要对小企鹅说的话", "warn"); return; }
          pChat.value = "";
          send({ cmd: "pet", action: "chat", text: txt });
        }
      };
    }
  }

  function renderDesktop() {
    var s = S.settings || {};
    var focused = document.activeElement;
    var focusId = focused && (focused.id === "setDesktopIconsHotkey" || focused.id === "iconSnapshotName" || focused.id === "lxUrlInput" || focused.id === "shelfNewGroupName" || focused.id === "shelfRenameInput" || focused.id === "setRhythmKeys4k" || focused.id === "setRhythmHotkey" || focused.id === "setPetHotkey" || focused.id === "petQuickChatInput")
      ? focused.id : null;
    var caret = 0;
    if (focusId) { try { caret = focused.selectionStart || 0; } catch (error) { caret = 0; } }

    var activeTab = ui.desktopSubTab === "shelf" ? "shelf" : (ui.desktopSubTab === "island" ? "island" : (ui.desktopSubTab === "widgets" ? "widgets" : "taskbar"));
    var curMode = s.taskbarMode || "off";
    var modes = [
      ["off", "系统默认", "不改动 Windows 任务栏外观"],
      ["clear", "全透明", "轻量通透，完整露出壁纸细节"],
      ["blur", "毛玻璃", "柔和实时虚化，兼顾底部对比度"],
      ["acrylic", "亚克力", "细腻噪点磨砂，层次感更强"]
    ];

    var html = '<div class="desk-hero">' +
      '<div class="desk-hero-main">' +
        '<b>' + (S.status.attached ? "已贴合到桌面图标层下" : "桌面图层未挂载") + "</b>" +
        '<span>' + (S.status.attached
          ? ((S.status.surfaces || 0) + " 块屏幕渲染中 · 当前：" + esc(S.status.title || "内置渐变"))
          : esc(S.status.error || "请点右侧「重试挂载」重新贴合桌面")) + "</span>" +
      "</div>" +
      '<div class="desk-hero-ops">' +
        '<button class="btn" data-cmd="retryAttach">重试挂载</button>' +
        '<button class="btn ghost" data-view="library">去挑壁纸 ›</button>' +
      "</div>" +
    "</div>";

    html += '<div class="sub-tabs desk-subtabs" role="tablist" focusgroup="tablist nomemory" aria-label="桌面功能分区">' +
      '<button type="button" role="tab" id="deskTabTaskbar" class="sub-tab' + (activeTab === "taskbar" ? " active" : "") + '"' +
        ' data-desk-tab="taskbar" aria-selected="' + (activeTab === "taskbar" ? "true" : "false") + '"' +
        (activeTab === "taskbar" ? " focusgroupstart" : "") + ">任务栏与桌面图标</button>" +
      '<button type="button" role="tab" id="deskTabShelf" class="sub-tab' + (activeTab === "shelf" ? " active" : "") + '"' +
        ' data-desk-tab="shelf" aria-selected="' + (activeTab === "shelf" ? "true" : "false") + '"' +
        (activeTab === "shelf" ? " focusgroupstart" : "") + ">玻璃分类收纳</button>" +
      '<button type="button" role="tab" id="deskTabIsland" class="sub-tab' + (activeTab === "island" ? " active" : "") + '"' +
        ' data-desk-tab="island" aria-selected="' + (activeTab === "island" ? "true" : "false") + '"' +
        (activeTab === "island" ? " focusgroupstart" : "") + ">顶部灵动岛</button>" +
      '<button type="button" role="tab" id="deskTabWidgets" class="sub-tab' + (activeTab === "widgets" ? " active" : "") + '"' +
        ' data-desk-tab="widgets" aria-selected="' + (activeTab === "widgets" ? "true" : "false") + '"' +
        (activeTab === "widgets" ? " focusgroupstart" : "") + ">桌面组件</button>" +
    "</div>";

    if (activeTab === "shelf") {
      html += '<div role="tabpanel" aria-labelledby="deskTabShelf" tabindex="0">' + shelfSectionHtml() + "</div>";
    } else if (activeTab === "island") {
      html += '<div role="tabpanel" aria-labelledby="deskTabIsland" tabindex="0">' + islandSectionHtml() + "</div>";
    } else if (activeTab === "widgets") {
      html += '<div role="tabpanel" aria-labelledby="deskTabWidgets" tabindex="0">' + widgetsSectionHtml() + "</div>";
    } else {
      html += '<div role="tabpanel" aria-labelledby="deskTabTaskbar">' +
        '<div class="desk-mode-grid" role="radiogroup" aria-label="任务栏样式">' +
          modes.map(function (m) {
            var active = curMode === m[0];
            return '<button class="desk-mode-card' + (active ? " active" : "") + '" role="radio" aria-checked="' + (active ? "true" : "false") + '" data-desk-mode="' + m[0] + '">' +
              "<b>" + m[1] + "</b><span>" + m[2] + "</span></button>";
          }).join("") +
        "</div>" +
        desktopSectionHtml() +
      "</div>";
    }

    $("content").innerHTML = html;
    bindDesktopControls();

    if (focusId) {
      var againById = $(focusId);
      if (againById && document.activeElement !== againById) {
        againById.focus();
        try { againById.setSelectionRange(caret, caret); } catch (error) { }
      }
    }
  }

  function handleShelfClick(target) {
    if (target.dataset.deskTab) {
      var tab = target.dataset.deskTab;
      ui.desktopSubTab = (tab === "shelf" || tab === "island" || tab === "widgets") ? tab : "taskbar";
      renderDesktop();
      var activeTabEl = document.querySelector('[data-desk-tab="' + ui.desktopSubTab + '"]');
      if (activeTabEl && activeTabEl.scrollIntoView) activeTabEl.scrollIntoView({ block: "nearest", inline: "nearest" });
      return true;
    }
    if (target.dataset.widgetAction) {
      send({ cmd: "widgets", action: target.dataset.widgetAction });
      log("ui: widgets " + target.dataset.widgetAction);
      return true;
    }
    if (target.dataset.widgetToggle) {
      send({ cmd: "widgets", action: "toggleWidget", id: target.dataset.widgetToggle, enabled: target.dataset.enabled !== "1" });
      return true;
    }
    if (target.dataset.widgetPin) {
      send({ cmd: "widgets", action: "togglePin", id: target.dataset.widgetPin, pinned: target.dataset.pinned !== "1" });
      return true;
    }
    if (target.dataset.widgetReload) { send({ cmd: "widgets", action: "reload", id: target.dataset.widgetReload }); return true; }
    if (target.dataset.widgetReset) { send({ cmd: "widgets", action: "resetPosition", id: target.dataset.widgetReset }); return true; }
    if (target.dataset.rhythmAction) {
      var rAct = target.dataset.rhythmAction;
      if (rAct === "togglePlay" || rAct === "enableAndEnter" || rAct === "importChart" || rAct === "exportChart") {
        send({ cmd: "rhythm", action: rAct });
      } else if (rAct === "applyAndEnter") {
        send({ cmd: "rhythm", action: "applyAndEnter", id: target.dataset.rhythmId || "" });
      } else if (rAct === "openConfig") {
        ui.view = "desktop";
        ui.desktopSubTab = "widgets";
        PW.renderAll();
      }
      return true;
    }
    if (target.dataset.petAction) {
      var pAct = target.dataset.petAction;
      if (pAct === "sendChat") {
        var inp = $("petQuickChatInput");
        var txt = inp ? inp.value.trim() : "";
        if (!txt) { toast("先输入要对小企鹅说的话", "warn"); return true; }
        if (inp) inp.value = "";
        send({ cmd: "pet", action: "chat", text: txt });
      } else {
        send({ cmd: "pet", action: pAct });
      }
      return true;
    }
    if (target.dataset.islandAction) {
      send({ cmd: "island", action: target.dataset.islandAction });
      log("ui: island " + target.dataset.islandAction);
      return true;
    }
    if (target.dataset.islandOpen) { send({ cmd: "island", action: "openFile", path: target.dataset.islandOpen }); return true; }
    if (target.dataset.islandReveal) { send({ cmd: "island", action: "revealFile", path: target.dataset.islandReveal }); return true; }
    if (target.dataset.islandRemove) { send({ cmd: "island", action: "removeFile", path: target.dataset.islandRemove }); return true; }
    if (target.dataset.islandQuickUp) { send({ cmd: "island", action: "moveQuickApp", path: target.dataset.islandQuickUp, delta: -1 }); return true; }
    if (target.dataset.islandQuickDown) { send({ cmd: "island", action: "moveQuickApp", path: target.dataset.islandQuickDown, delta: 1 }); return true; }
    if (target.dataset.islandQuickRemove) { send({ cmd: "island", action: "removeQuickApp", path: target.dataset.islandQuickRemove }); return true; }
    if (target.dataset.shelfAction) {
      var shelfAct = target.dataset.shelfAction;
      if (shelfAct === "createGroup") {
        var gName = ($("shelfNewGroupName") && $("shelfNewGroupName").value) || ui.shelfNewName || "";
        ui.shelfNewName = "";
        send({ cmd: "shelf", action: "createGroup", name: gName.trim() });
      } else {
        send({ cmd: "shelf", action: shelfAct });
      }
      log("ui: shelf " + shelfAct);
      return true;
    }
    if (target.dataset.shelfPreview) { send({ cmd: "shelf", action: "preview", id: target.dataset.shelfPreview }); return true; }
    if (target.dataset.shelfPin) { send({ cmd: "shelf", action: "togglePin", id: target.dataset.shelfPin, pinned: target.dataset.pinned !== "1" }); return true; }
    if (target.dataset.shelfAddFiles) { send({ cmd: "shelf", action: "addFiles", id: target.dataset.shelfAddFiles }); return true; }
    if (target.dataset.shelfRename) {
      ui.shelfRenamingId = target.dataset.shelfRename;
      ui.shelfRenamingText = target.dataset.name || "";
      renderDesktop();
      return true;
    }
    if (target.dataset.shelfRenameOk) {
      var newShelfName = (($("shelfRenameInput") && $("shelfRenameInput").value) || ui.shelfRenamingText || "").trim();
      if (!newShelfName) { toast("分组名称不能是空的", "warn"); return true; }
      ui.shelfRenamingId = null;
      ui.shelfRenamingText = "";
      send({ cmd: "shelf", action: "rename", id: target.dataset.shelfRenameOk, name: newShelfName });
      return true;
    }
    if (target.dataset.shelfRenameCancel) {
      ui.shelfRenamingId = null;
      ui.shelfRenamingText = "";
      renderDesktop();
      return true;
    }
    if (target.dataset.shelfDelete) { send({ cmd: "shelf", action: "delete", id: target.dataset.shelfDelete }); return true; }
    if (target.dataset.deskMode) {
      var mode = target.dataset.deskMode;
      S.settings.taskbarMode = mode;
      send({ cmd: "setting", key: "taskbarMode", value: mode });
      document.querySelectorAll(".desk-mode-card[data-desk-mode]").forEach(function (card) {
        var on = card.dataset.deskMode === mode;
        card.classList.toggle("active", on);
        card.setAttribute("aria-checked", on ? "true" : "false");
      });
      return true;
    }
    return false;
  }

  function handleDeskTabKeydown(event) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false;
    var tabEl = event.target && event.target.closest ? event.target.closest("[data-desk-tab]") : null;
    if (!tabEl) return false;
    var order = ["taskbar", "shelf", "island", "widgets"];
    var curIdx = order.indexOf(ui.desktopSubTab);
    if (curIdx < 0) curIdx = 0;
    var delta = event.key === "ArrowRight" ? 1 : -1;
    var nextTab = order[(curIdx + delta + order.length) % order.length];
    ui.desktopSubTab = nextTab;
    renderDesktop();
    var nextBtn = document.querySelector('[data-desk-tab="' + nextTab + '"]');
    if (nextBtn) nextBtn.focus();
    event.preventDefault();
    return true;
  }

  PW.bindDesktopControls = bindDesktopControls;
  PW.desktopSectionHtml = desktopSectionHtml;
  PW.handleDeskTabKeydown = handleDeskTabKeydown;
  PW.handleShelfClick = handleShelfClick;
  PW.renderDesktop = renderDesktop;
})();
