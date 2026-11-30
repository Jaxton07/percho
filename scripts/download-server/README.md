# 官网下载镜像

官网继续部署在 Cloudflare Pages。GitHub Release 是发行源，官网安装包按钮使用
`https://download.percho.org/latest/<固定产物名>`；App 自动更新与 Release 说明链接仍使用 GitHub。

正式版 Release 完整发布后，`release.yml` 的 `download-mirror` job 通过专用 SSH 密钥触发同步，并等待结果。
服务器的 `percho-download-sync.timer` 每天检查一次 GitHub latest 作为兜底；服务器使用 UTC，通常在北京时间 08:00 执行，关机错过时开机补查。
仅镜像官网使用的 5 种安装包，文件集合以 `sync_releases.py` 的 `FILES` 为准，不下载自动更新文件、运行包或 Beta/RC。
不需要 GitHub token，也不向 GitHub 写入任何数据。

## SSH 触发权限

Actions 使用仓库 secret `DOWNLOAD_SYNC_SSH_KEY` 中的独立密钥，不使用管理员的连接密钥。
公钥在服务器 `authorized_keys` 中使用 `restrict` 和强制命令：只接受 `sync`，仅启动镜像服务，
拒绝其他命令、交互终端、端口转发与 agent 转发。服务器主机公钥固定在 `known_hosts`，连接时严格核验，不能关闭主机身份检查。

SSH 等待 `systemctl start` 完成；运行期间的重复触发由 systemd 合并，完成后再次触发也不会重新下载已同步版本的安装包。
镜像 job 不阻止已公开的 GitHub Release；失败会显示警告，并由每天的定时任务补查。Beta/RC 和仅构建不触发。

## 发布和保留

- 先下载到 `/srv/percho-downloads/.staging`，逐文件验证 GitHub 提供的 SHA256 与大小；Caddy 明确禁止访问这个临时目录。
- 全部成功后，将完整目录移动到 `/srv/percho-downloads/releases/<tag>`，原子切换 `latest` 符号链接。
- 保留当前版本及按发布时间最近的另外 4 个已同步版本，只删除这个镜像中的旧版本目录。
- 初次只同步当前正式版，以后逐步积累到 5 版；不会补下载全部历史发行。
- 为新版本预留安装包总大小加 1GiB 空间，空间不足则报错，保留原有下载；失败不清理旧版、不切换 latest。
- `/latest/*` 禁止缓存；版本目录有固定地址。目录列表默认关闭。
- 文件发布后按不可变处理；修复安装包应发新版本，不覆盖已有版本。

## 安装与检查

前提：Ubuntu 上已安装官方 Caddy，域名解析和 HTTPS 已配置。

```bash
scp -r scripts/download-server percho-download:/root/percho-download-setup
ssh percho-download 'bash /root/percho-download-setup/install.sh'
# 等待首次同步成功，再启用定时检查
ssh percho-download 'systemctl status percho-download-sync.service --no-pager'
ssh percho-download 'systemctl enable --now percho-download-sync.timer'
curl -f https://download.percho.org/latest/release.json
```

设置发版触发（在主仓库根目录执行，已有服务无需重复安装）：

```bash
mkdir -p .local/tmp/download-ssh-trigger
chmod 700 .local/tmp/download-ssh-trigger
# 只在首次配置或更换密钥时生成，已有密钥不要覆盖
ssh-keygen -t ed25519 -N '' -C percho-download-actions -f .local/tmp/download-ssh-trigger/id_ed25519
scp .local/tmp/download-ssh-trigger/id_ed25519.pub percho-download:/root/percho-download-setup/actions.pub
ssh percho-download 'bash /root/percho-download-setup/install-trigger.sh /root/percho-download-setup/actions.pub'
gh secret set DOWNLOAD_SYNC_SSH_KEY --repo Jaxton07/percho < .local/tmp/download-ssh-trigger/id_ed25519
bash scripts/download-server/trigger-sync.sh .local/tmp/download-ssh-trigger/id_ed25519
```

密钥只存于忽略的本地目录和 GitHub secret，不提交私钥。更换服务器或 SSH 主机密钥时，通过已验证的管理连接重新核对 `known_hosts`，不要盲目重新扫描并信任。

排查和手动同步：

```bash
ssh percho-download 'journalctl -u percho-download-sync.service -n 40 --no-pager'
ssh percho-download 'systemctl start percho-download-sync.service'
ssh percho-download 'du -sh /srv/percho-downloads/releases/*; df -h /'
```

镜像故障不会阻止 GitHub 发版。修复后重启同步即可；不要重跑 Release 来修复镜像。
停止自动同步用 `systemctl disable --now percho-download-sync.timer`，已发布文件和 Caddy 不受影响。

本地验证（隔离临时目录，不访问正式数据）：

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/download-server -p 'test_*.py'
```
