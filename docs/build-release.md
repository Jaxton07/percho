# 构建、打包与验包

本页用于本地构建、打包和验包。公开发行、核验与发布恢复见[发版流程](release.md)；远端运行环境、安装与故障恢复见 [SSH 远端开发](ssh-remote.md)。脚本和平台配置以 `package.json`、`packages/desktop/electron-builder.yml` 和 `.github/workflows/` 为准。

## 常规检查

根目录：`npm run typecheck`、`npm run test`、`npm run lint`、`npm run build`。测试遵循仓库的[数据隔离规则](local-agent-storage.md#自定义路径与隔离测试)，以命令真实退出码判定结果。

## PR CI 路径与内测包

PR 根据完整差异选择 docs、standard 或 full；运行摘要给出受测提交、原因和计划。docs 不生成安装包；standard 保留源码、下载服务及 macOS/Windows 原生存储检查，必要时另做桌面生产构建，但不生成安装包；full 执行完整运行包、桌面打包及 Beta 整包验收。

合并看 `ci-summary`：它按选中的路径核对每个应通过的作业，必要作业被跳过或取消也不算通过。`check` 仍显示源码检查的结果。切换 GitHub `main` 分支保护时，先合入新工作流并确认它产生一次成功的 `ci-summary`，再把 GitHub Actions 的 `ci-summary` 添加为必过检查；确认 PR 正常识别它后，再移除旧的单项 `check` 要求，不改审查与分支同步要求。

需要当前 PR 提交的安装包时，维护者添加 `ci:full` 标签，无需空提交；若仓库尚无此标签，须先由维护者在仓库创建。标签保留时后续提交也走 full。添加 `ci:full`、新提交和修改 base 共用 PR 并发组并重新分类，新的有效运行取消旧运行；无关标签和标题等编辑不取消有效运行，也不产生名为 `check` 或 `ci-summary` 的检查。移除标签不会触发新运行。分类或验包失败时不要把部分下载产物当作通过；只有摘要显示完整 Beta 整包 verified，才能认为本次同提交验包完成。main 仍全量，正式 Release 与手动内测入口不变。

文档快路径只列出核对过不进入产品的仓库文档和 README 社区图片；桌面包的 Pi 文档来自依赖而非仓库 `docs/`。根 `LICENSE` 被 SSH 运行包复制，必须走 full。运行包入口及共享协议、原生持久化均可能不含风险关键词，因此 backend/shared 生产源码保守走 full；standard 仅放行核对过的桌面 UI（含 LAN 网页及其桌面侧聊天展示逻辑）和独立 usage-worker 源码/测试（不需桌面构建），未知路径一律 full。同一 PR 若也改 LAN 后端、共享协议、锁文件或打包配置，仍走 full。新增范围前应核对真实构建与运行输入，而非按文件名猜测。

CI full 的两架构 Linux 运行包通过默认 Node 的离线验收后，桌面打包与 Node Current 兼容验收可以并行。两边都使用同一次 CI 运行的产物，必须全部通过才进入 Beta 整包验收。Docker 缓存仅保留按架构和 Node 版本区分的构建环境层，不复用以前的运行包或安装包。

上线后连续记录 10 个可比的 standard PR：每个取最新受测提交，从 CI 创建到整个工作流结束（含排队），只用首次成功且未重跑样本计算中位数；记录失败、取消、重跑，成功样本不足则继续取样。与历史 18:48 比较，目标 ≤10:00；docs 和 full 单独报告。同期回看 main 全量失败，若 standard 漏掉本可在 PR 发现的发行风险，记录提交、补路由用例并调整边界。

## Windows 同包复验（维护者诊断）

1. 从同一 PR 的 `CI` full 运行打开 `desktop / windows-build`，在摘要找到 **Frozen Windows candidate (unverified)**。记下来源 PR 编号、run ID（运行 URL 中 `/actions/runs/` 后的数字）、这次上传所在的 attempt，以及 artifact ID、包 SHA-256 和实际构建 SHA。中间包 `windows-candidate-<run_id>-<run_attempt>` 保留 14 天；后续验包失败不影响已上传的中间包，但它不是验证过的安装器。
2. 在 PR 的 **Commits** 选择修正外部验包脚本或夹具的提交，复制完整 40 位 commit SHA。到 **Actions → Windows same-package replay (diagnostic) → Run workflow**，从仓库默认分支发起，填入 `pr`、`run_id`、`run_attempt`、`script_sha`。首次上线须先让 workflow 文件进入默认分支；不能用 PR 分支绕过，也不要把制品下载 URL 填成输入。只复验 PR CI 已冻结的精确制品，不从 Release、其他 PR 或别的 attempt 补包。
3. 查看摘要，核对两轮的包 SHA-256 相同，构建 SHA 与选定的脚本 SHA 分别记录；打开时间线查看静态验包和打包 SDK 启动/关闭的诊断。复验仅在 Windows x64 执行，安装外部校验所需的依赖，不重建桌面或远端归档，也不跑 Mac/Linux 矩阵。它不使用发布密钥或仓库自定义 secrets，只有读取来源所需的内置只读令牌，不生成发布清单、不发布、不满足任何常规合并检查。
4. 若制品缺失、过期或已损坏，拿不到实际构建提交，来源身份不符，或合并后的差异涉及应用、锁文件、打包配置、SDK、远端输入或其他未批准文件，不要换用另一轮的包碰运气：让当前 PR 提交经 `ci:full` 重新构建和验收。即使复验通过，最终候选提交的代码与脚本仍须一起跑完整 CI：三平台桌面、Linux 两架构运行包、常规检查和整包汇总。

**来源门禁的边界：** 复验先从 [GitHub Actions 的步骤日志](https://docs.github.com/en/rest/actions/workflow-jobs#download-step-logs-for-a-workflow-run-job) 核对同一 attempt 的首个 checkout 和制品上传：以实际 checkout 的 PR 合并提交及其父提交为准，不信包内自报的 build/base SHA。CI、桌面打包、远端构建和预检的工作流文件必须与发起复验的默认分支版本一致；上传日志中的不可变 artifact ID 和 SHA-256 必须与 GitHub 制品记录一致；下载校验同一 SHA-256，再验包内归档。缺日志、缺提交、工作流升级或任何核对不通过均拒绝复用。这里信任 GitHub 的运行记录、托管 runner 和工作流引用的 Actions；不证明 PR 的构建代码没有改写工作区、生成其他字节或虚报验收结果。运行时间线和媒体报告属于 PR 自述，和 GitHub 来源核对分开，不是构建签证、发布凭据或合并判据。复验与接受候选包运行同样的打包 SDK 和媒体验收，只有正式接受模式会生成发行产物。

对比原 full run 和同包 replay 时，分别记录 run/attempt、实际作业与结果、排队/依赖等待（从创建到启动，注明口径）、执行时间（启动到结束）、首次有用失败（从启动到日志中首个可定位的失败时间戳，不用报告上传时间替代）。若成功或缺证据，明确记为「无失败」或「未知」。记录一个完整矩阵和一次复验即可核对实际省掉哪些作业，不把单次 Actions 排队波动视为性能承诺。本地合成测试只证明来源、摘要和差异门禁逻辑，不能替代托管 Windows 验收。

## 本地 macOS 内测包

先取[同版本、不公开的 Actions 构建](release.md#只要内测包时)中两种架构的 `remote-runtime-*` 产物，解到 `.local/runtime-release/`；本地须检出同一提交。示例版本换成产物对应的版本，不改源码中的开发基线。在仓库根目录执行（默认使用本机架构）：

```bash
npm run package:beta -- --version 0.6.8-beta.1
```

通用入口是 `npm run package:release`，`dist:beta` 和 `dist` 分别是两者的别名。用 `--runtime-dir` 指定其他运行包目录；默认产物目录为 `packages/desktop/dist/releases/<版本>/<平台>/artifacts/`。打包输出根必须尚不存在，重试可用 `--output` 指定新目录。

命令重建并核验实际包内容、macOS 签名和 DMG，使用隔离 agent 与 userData 进行原生启动检查，输出摘要和验收报告，不发布、不安装。macOS 的 `--arch all` 包含 arm64/x64，但启动只验本机架构；Windows/Linux 桌面仅 x64。`--dir` 仅生成解包应用，报告不能用于发布；macOS 完整打包成功后会清除 `build.noindex/`，手动查包时用 `--dir` 保留。

应用身份以 `packages/desktop/build/app-channels.json` 为准。Beta、Dev 与正式版隔离，不连接正式更新源；数据归属见[用户级数据隔离](local-agent-storage.md)。更新 `packages/desktop/build/icon.svg` 后，运行 `npm run icons -w packages/desktop` 同步图标；生成器需要可启动 Electron 的桌面环境，CI 打包使用仓库中的生成结果。

## 软件包目录的离线种子

`package:release`（含 Beta）会准备软件包目录的离线种子，并在验包时核对各架构产物内的 `package-catalog/catalog-v1.json`（位于 `process.resourcesPath` 下，不在 asar 内）的 SHA-256。构建以 `packages/desktop/build/package-catalog-pin.json` 为准：复用摘要匹配的暂存文件，否则下载固定提交上的原始文件；不在构建时抓取目录，也不把可变的 `main` 分支打进包。下载或摘要校验失败会停止打包。

开发态需要离线种子，或固定提交尚未发布时，可先从本地副本准备：

```bash
node scripts/prepare-package-catalog.mjs ../pi-package-catalog/catalog-v1.json
```

显式传入的文件优先，摘要必须匹配；不传路径时同样优先复用已验证的暂存文件。生成文件位于 `packages/desktop/resources/package-catalog/catalog-v1.json`，不提交到 Percho。CI 的桌面打包工作流在 Linux 下载并校验一次，各平台从同一次运行的 artifact 取文件并重新校验后暂存，不各自请求 GitHub Raw。更新 pin 前，维护者须将固定提交推送到独立的 `Jaxton07/pi-package-catalog` 仓库并使其公开可读；本地暂存不能替代这一步。

## 验包看实际产物

一般由打包入口自动验包。需要手动检查时先用 `--dir` 保留解包应用，再在仓库根目录用一个新的任务子目录提取 asar：

```bash
npx asar extract "packages/desktop/dist/releases/0.6.8-beta.1/darwin/build.noindex/mac-arm64/Percho Beta.app/Contents/Resources/app.asar" .local/tmp/package-review/app
```

然后检查其 `out/main/`、`out/preload/`、`out/renderer/assets/` 中本次改动的实际代码。不能只凭构建时间或 main 新字符串证明 renderer 已更新。

不要在仓库根使用 `asar extract-file`，它会把文件按 basename 解到当前目录；不使用 `/tmp`。同一验包目录不要混入上次产物。

## 必须保留的构建边界

- preload 输出 CJS `index.cjs`；sandbox 下不能随意改成 ESM。
- Windows 托盘位图必须显式作为 `desktop-icons` 运行时资源随包携带；安装包从 `process.resourcesPath` 读取，不能把生成安装器图标的 `build/` 当作已包含的应用资源。开发态和安装态路径分别回归。
- main 的 workspace backend/shared 需按现有 Vite 配置打入 bundle，避免被 externalize 当普通外部包；SDK 保持既有 external 边界。
- electron-builder 从 desktop 依赖树收包，需要的生产依赖不能只放根 devDependencies；只在渲染进程使用、由 Vite 打包的库放在 devDependencies。Electron 使用精确版本。
- 视频 Skill 由 `packages/backend/skills/` 维护，桌面资源在 ASAR 外，SSH 运行包携带自己的副本。变更文件清单时同步 `scripts/builtin-skills.mjs` 和 electron-builder 的额外资源过滤规则。两端的安装包会话验收需要 PATH 上的 Node.js、ffmpeg（含 libx264、AAC）和 ffprobe，这些媒体依赖不随产品分发。
- Percho 手册源为 `packages/backend/agent-docs/`。新增主题时同步总览、`scripts/agent-docs.mjs` 发布清单和适用的按需入口；桌面安装包放在 ASAR 外，SSH 运行包使用自己的副本。不要把文档正文加入常驻提示或用项目目录解析相对路径。
- `PI_PACKAGE_DIR` 指向随包 `pi-package`，相关 docs/examples、主题和导出资源需一起带入；不要只复制文档漏掉运行时资源。
- 桌宠等 UI 插件的 esbuild 在打包时按目标架构从 npm 锁文件准备，放在 ASAR 外的 `ui-plugin-compiler/`；不要拷构建机的 `@esbuild`。验包逐个核对编译器，macOS 同时核对 Mach-O 架构；原生启动检查还会用安装包重编译一个内置桌宠。
- 项目要求 Node >=22.19；Electron 二进制缺失时先核对安装脚本授权与依赖安装日志，不要改应用代码绕过。
- Release 构建出现 V8 heap OOM 时检查 workflow 的 Node 堆上限；这是构建峰值，不是应用运行时内存。别把 Rollup annotation warning 当根因。
- `patches/` 由 patch-package 在 postinstall 应用。修改依赖后更新补丁，升级依赖时重核官方实现与补丁必要性。
- Pi 升级须同时更新远端生产依赖清单、构建选择的补丁名和仓库外验包预期。离线检查读取实际解析包的版本，不能使用受 `PI_PACKAGE_DIR` 影响的 SDK `VERSION` 代替。

## 平台验收边界

- macOS 验收保留 [工作流](../.github/workflows/desktop-package.yml)显式启用的 ad-hoc 签名，否则修改 Electron 包内容后会留下失效签名。该签名不等于公证。
- 原生通知须实际验证横幅和点击，签名通过或启动报告不能替代。临时签名的系统 API 行为可能不同，见 [Electron 签名说明](https://www.electronjs.org/docs/latest/tutorial/code-signing)。用隔离测试实例，不改正式应用的通知权限。
- NSIS 改动须在 Windows CI 用真实安装器及隔离验证工具检查，macOS 编译不等同于 Windows 行为证据。更新诊断和旧卸载器边界见 [WINDOWS-UPDATES.md](WINDOWS-UPDATES.md)。

## SSH 运行包

在目标 glibc Linux 架构的构建容器内执行 `node scripts/build-remote-runtime.mjs --out <隔离产物目录>`。构建使用固定 Node 基线，Node 不打入该运行包；依赖从提交的锁文件中选出、独立安装并应用 SDK 补丁，不复制桌面 `node_modules`。新增运行包依赖时同步核对 `runtimeBuildLock` 和 `runtimeBuildAliases`，桌面能解析不代表隔离构建能解析。保留包内 SDK 资源、fd/rg 和维护 CLI；运行包入口固定自己的 SDK 资源根，不继承其他 Pi CLI 的 `PI_PACKAGE_DIR`。

按 [远端构建工作流](../.github/workflows/remote-runtime.yml) 单独验收两条链路：

- `scripts/remote-runtime/check-artifact.sh`：在不挂载源码、关闭外网的容器里验真实归档，临时 `/runtime` 必须可执行。
- `node scripts/verify-remote-runtime-install.mjs`：在隔离目标挂载真实归档及桌面 bootstrap，使用可执行的私有暂存目录；验证安装与失败保护，不替代前一项运行验收。

工作流在固定基线与配置的较新 Node 上复验同一归档；最低运行要求不等于所有未来版本都有实测证据。CPU 仿真须标明，不替代物理目标性能或桌面平台验收。

打包入口从两个架构的已验产物生成桌面清单；版本、提交、大小或摘要不符即停止，生成文件不入库。普通桌面构建不需要该清单，需调试开发态 SSH 时可单独生成：

```bash
node scripts/prepare-remote-runtime-manifest.mjs --input .local/runtime-release \
  --output packages/desktop/resources/remote-runtime/manifest.json --version 0.6.8-beta.1
```

### 按需准备的专用 Node

桌面另行内置 `packages/desktop/src/main/managed-node-pin.json`，固定 Node.js 24.24.0 的官方 Linux x64/arm64 归档及其中唯一 `bin/node` 摘要；不改变运行包清单格式，也不查询 latest。`package:release` 在构建前从固定的 nodejs.org 版本 URL 获取上游校验清单和两份归档。校验清单必须与预先验签的清单摘要一致，归档摘要必须出现在该清单中，并复核大小、归档 SHA256 和实际 `bin/node` SHA256；任一失败即中止。需要 `curl` 和 `tar`，构建机需能访问 nodejs.org。

当前归档的摘要来自 [Node.js v24.24.0 SHASUMS256](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)，已使用 [Node 官方发行密钥环](https://github.com/nodejs/release-keys) 对其 [签名](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt.sig) 做独立验证：签名密钥 `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356`（Antoine du Hamel）。可执行文件摘要是从校验通过的归档中提取对应 `bin/node` 后计算，并非上游单独发布的摘要。更新版本时须先按 [Node 官方验签说明](https://github.com/nodejs/node/blob/v24.24.0/README.md#verifying-binaries) 独立验证发行签名和两份归档，再计算签名所覆盖的清单摘要、归档大小及单文件摘要、更新 pin 和独立测试期望，并实际验收两种目标架构；不能只照抄未验签的下载元数据。

`--require-published` 只额外检查清单中的发行 URL，不是构建前提；本地清单不是已公开的证据，公开核验走[发版流程](release.md#4-核对公开结果)。
