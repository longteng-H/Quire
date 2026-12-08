# kernel/ — 文档内核（Vellora 0.1.7 的裁剪副本）

Quire 的 Markdown 解析、文件访问、保存与冲突规则全在这里，界面层一行都没有。上游项目是
[Vellora](https://github.com/mirad-tech/vellora)（MIT，Copyright 2026 mirad-tech），
本目录是它的**裁剪副本**：

- `core/`、`md/` 的上游来源是 **v0.1.7**；
- 但本副本与本仓库一同验证过，**并不等于上游 tag 的原始内容**——本地内核在上游标签
  基础上改过（例如 `md/src/export.rs` 本地 453 行、上游 v0.1.7 为 369 行）。所以不要
  把它当成 `git checkout v0.1.7` 的等价物。
- 只保留了两个被 `src-tauri` 依赖的 crate。上游工作区里的 `bridge/`（Qt 侧的桥接）、
  `qt-app/`、`installer/`、`tests/` 都没有带。
- 去掉了 `[profile.release]`：作为路径依赖时工作区根的 profile 会被 Cargo 忽略，
  保留它只会多一条警告。发布用的编译参数写在 `src-tauri/Cargo.toml` 里。

## 引用方式

`src-tauri/Cargo.toml`：

```toml
vellora-core = { path = "../kernel/core" }
vellora-md   = { path = "../kernel/md" }
```

## 同步上游的注意点

把上游的新版本搬进来时，不要直接覆盖：

1. 先比对 `core/`、`md/` 与本副本的差异，确认那些本地修改是有意保留的，还是要被上游
   取代；
2. 覆盖后必须重跑 `md` 的特有测试（表格单元格里的 `|` 转义、颜色与对齐的往返、分段拼接
   的字节保真），界面层的大量断言都建立在解析结果上；
3. `Cargo.lock` 在 `src-tauri/` 下，本目录故意不带 lock 文件。
