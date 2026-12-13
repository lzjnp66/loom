# 桌面组件存档目录（`widgets-archive`）

本目录用于在仓库中**长期存档已开发或待上架的桌面组件**，与运行时加载目录 [widgets/](../widgets/) 隔离：

- `widgets/`：运行时有效组件目录（`build.cmd` 与发布打包会自动包含其中组件，软件启动时由 `DesktopWidgetStore` 扫描 `widget.json`）。
- `widgets-archive/`：仓库级组件存档位置（不随安装包下发，也不参与运行时扫描）。

## 存档结构约定

每个存档组件建议单独建子目录，保持与运行时相同的结构以便随时启用：

```text
widgets-archive/
  <widget-id>/
    widget.json
    index.html
    ...
```

> 如需将某个已存档组件正式发布或本地联调，将其目录复制到 `widgets/<widget-id>/` 并执行 `build.cmd` 即可。
