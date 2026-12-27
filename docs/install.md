# Zimo 安装与更新

以下命令需要主分支已包含安装脚本，且 GitHub Releases 已发布对应平台的构建产物。源码启动见 [README](../README.md)。

```powershell
# Windows (PowerShell 5.1 / 7+)
irm https://raw.githubusercontent.com/zimondeng/zimo/main/scripts/install.ps1 | iex
```

```sh
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/zimondeng/zimo/main/scripts/install.sh | sh
```

## 托管安装的更新命令

```bash
zimo --version                  # 查看当前运行版本
zimo update --status            # 查看托管槽位、自动更新与最近检查状态
zimo update --check             # 仅检查是否有新版本
zimo update                     # 立即下载、校验 SHA-256、冒烟验证并原子切换
zimo update --to 0.2.0          # 示例，需该版本已发布
zimo update --rollback          # 离线原子回滚到上一版本
zimo update --auto off          # 关闭后台静默自动更新（on 重新开启）
```

## 环境变量

- `ZIMO_INSTALL_DIR`：自定义安装根目录（默认 `~/.zimo`）
- `ZIMO_GITHUB_REPO`：自定义 GitHub 仓库（默认 `zimondeng/zimo`）
- `ZIMO_GITHUB_TOKEN` / `GITHUB_TOKEN`：私有仓库安装或更新时使用的 Token
- `ZIMO_UPDATE_MANIFEST_URL` / `ZIMO_RELEASE_BASE_URL`：镜像或内网 Release 清单地址覆盖
- `ZIMO_DISABLE_AUTO_UPDATE=1` / `ZIMO_NO_UPDATE_CHECK=1`：禁用后台静默自动更新
- `ZIMO_AUTO_UPDATE_INTERVAL_MS`：后台检查间隔（默认 4 小时）
- `ZIMO_NO_MODIFY_PATH=1`：安装脚本不自动修改 `PATH`

## 维护者发版示例

```bash
pnpm run version:bump 0.2.0
git commit -am "chore(release): v0.2.0"
git tag v0.2.0
git push origin main --tags
```

推送 `v*` tag 后，`.github/workflows/release.yml` 会在四个平台（`win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`）上运行 `clippy`、`cargo test --locked`、TS 校验与全量离线测试，并构建内置纯 Rust Host（无 TS 回退）的自包含产物，发布包含 `latest.json` 与 `SHA256SUMS.txt` 的 GitHub Release。

自 `v0.2.0` 起，Zimo 仅包含原生 Rust Host（`packages/host-rust`），`ZIMO_RUST_HOST=ts` 已被移除；安装器校验 `manifest.json` 中 `runtime/zimo-host(.exe)` 的大小与 SHA-256，校验失败时直接拒绝启动。
