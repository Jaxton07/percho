# 官网下载镜像

官网继续部署在 Cloudflare Pages。GitHub Release 是发行源，官网安装包按钮使用
`https://download.percho.org/latest/<固定产物名>`；App 自动更新与 Release 说明仍使用 GitHub。
下载域名绑定 Cloudflare R2 桶 `percho-downloads`，不经过 VPS。

## 发版同步与每天兜底

正式版完整发布后，`release.yml` 调用 `download-mirror.yml`，由 GitHub Actions 直接上传 R2。
后者也可手动运行，并在每天北京时间08:00检查一次。所有同步共用一个并发组，依次执行。
Beta/RC 和仅构建不触发发版同步。镜像失败不撤销已公开的 GitHub Release，日常兜底失败会显示为失败任务。

仓库 Actions Secrets 只需要两个凭据：

| Secret | 内容 |
|---|---|
| `R2_ACCESS_KEY_ID` | R2 S3 访问密钥 ID |
| `R2_SECRET_ACCESS_KEY` | R2 S3 访问密钥 |

凭据仅授权 `percho-downloads` 桶内对象读写，不授予存储桶管理或账户管理权限。
不把本机 Wrangler 登录令牌或 R2 密钥复制到旧 VPS，不提交任何密钥。
S3 endpoint 和桶名在 `download-mirror.yml` 中配置。

## 发布与保留

- 只镜像官网使用的5种安装包，文件集合以 `sync_releases.py` 的 `FILES` 为准。
- 获取 GitHub 最近两个正式版，按发布时间选择；不下载自动更新文件、运行包或 Beta/RC。
- 完整版本放在 `releases/<tag>/`，包含5个安装包和 `release.json`。
- 下载先校验 GitHub 提供的大小和 SHA256；上传后检查 R2 对象长度及 SHA256 元数据。
- R2 中已有完整版本时，后续检查复用它，并核对对象元数据，不重复下载、上传安装包。
- 所有版本文件上传完成后，将当前版本复制到 `latest/`，最后更新最新清单。
- R2 的单个对象替换是原子的；5个最新下载链接依次更新，更新期间可能分别指向前后两个版本，文件本身始终完整。复制失败由下一次同步重试修复，完成前不清理旧版。
- 最新入口发布成功后，只保留最近两个正式版目录；不删除版本目录以外的其他对象。
- `latest/` 是一份当前版本的实体副本，以保持官网链接直接下载且无需额外 Worker。按目前每版约1.1GB计算，两版目录加最新副本约3.4GB；上传下一版过程中还需要临时空间。
- 最新入口使用 `Cache-Control: no-store`；版本文件长期缓存且不可覆盖。修复安装包应发新版本。

## 验证与运行

在隔离 Python 环境安装依赖后：

```bash
python3 -m pip install -r scripts/download-server/requirements.txt
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/download-server -p 'test_*.py'
# 配置好凭据并合并工作流后，手动触发一次完整同步
gh workflow run download-mirror.yml --repo Jaxton07/percho
curl -f https://download.percho.org/latest/release.json
```

单独运行脚本时，通过环境变量提供 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY`、`R2_ENDPOINT`、`R2_BUCKET`，
使用隔离下载目录：`python3 scripts/download-server/sync_r2.py --root .local/tmp/r2-sync`。

## 旧服务器

同目录的 Caddy、systemd 和 SSH 脚本保留为旧镜像的应急恢复工具；旧本地镜像仍采用原有的5版保留策略，
不控制 R2 的两版策略。切换 R2 并确认发版流程生效后，停止旧服务器定时任务：

```bash
ssh percho-download 'systemctl disable --now percho-download-sync.timer'
```

可先保留旧服务器文件和 Caddy 供应急使用，不必继续自动同步。
