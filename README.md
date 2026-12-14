# CoCell

**以项目为核心的 AI 研发工作台：用工作流减少重复操作，管理 Sandbox 资源、项目归档、日报周报、复盘与费用。**

一个项目的工作往往分散在多次 Agent 会话中：需求分析、代码开发、问题排查、验证和交付。CoCell 把这些工作放回同一个项目，复用环境和知识，记录产物与消耗，并处理项目闲置、结束和重新启用时的管理工作。

> 以下介绍目标产品的主要能力，不代表当前版本已全部实现。具体进展单独记录在[产品完善进展](docs/product-progress.md)，当前运行方式见[快速开始](#快速开始)。

## 以项目组织工作

项目是 CoCell 管理工作、资源和费用的基本单位。打开一个项目，应当能找到：

- **目标与任务**：要做什么、进展如何、有哪些阻塞和待确认事项。
- **会话与工作流**：每次讨论和执行的记录，以及可以重复使用的工作步骤。
- **Sandbox 与工作区**：项目代码、文件、工具和运行环境，以及当前资源占用。
- **产物与知识**：代码变更、验证结果、业务说明、历史决策和操作经验。
- **报告与账目**：日报周报、项目复盘、累计费用和用量明细。

关闭一次会话后，项目记录继续保留；暂停 Sandbox 后，仍可查看进展；项目归档后，报告、复盘和账目仍可查询。后续多人协作也围绕项目展开，支持成员分工、交接、审阅和按权限访问资源。

## 核心能力

### 1. 复用工作流，减少重复操作

将经常重复的研发步骤保存为工作流，复用项目背景、工具配置和工作约定。每次执行时提供本次需求，按步骤推进，在需要判断的节点交由人确认。

| 工作流 | 典型步骤 |
| --- | --- |
| 需求分析 | 读取需求与项目知识 → 查阅相关代码 → 输出方案与待确认问题 |
| 开发交付 | 执行开发任务 → 运行检查 → 整理变更与验证结果 → 按授权创建 MR |
| 日报周报 | 收集项目记录 → 汇总成果、阻塞与费用 → 生成报告 |
| 项目收尾 | 汇总交付 → 生成复盘 → 提取经验与改进项 → 确认后归档 |

工作流支持手动或定时执行，保留每一步的进度、产物和失败原因。中断后能选择合适的步骤继续，避免重复已经完成的工作。日报周报和项目收尾可以使用内置模板，再按项目需要调整。

### 2. 按需运行 Sandbox，节省资源

同一项目中的会话复用项目环境，减少重复安装依赖和准备代码的工作。多个项目交错推进时，根据使用情况管理环境：

| 场景 | 处理方式 | 收益 |
| --- | --- | --- |
| 项目正在工作 | 按需启动，持续运行任务 | 保留开发、测试和预览环境 |
| 暂时闲置 | 保存必要状态后暂停，需要时恢复 | 释放闲置环境的运行内存 |
| 项目结束或长期不用 | 备份后归档，回收原环境 | 减少长期保留环境的磁盘占用 |

按项目查看 CPU、内存和磁盘占用，配置闲置回收策略，了解哪些环境仍在运行、实际释放了多少资源。正在执行任务的环境不应按闲置回收。

### 3. 项目归档后，仍可恢复工作

项目告一段落后，保存工作区与必要上下文，再回收原 Sandbox。项目记录、产物、报告和费用随项目保留，查阅历史资料无需先恢复执行环境。

需要继续开发或修复问题时，从备份恢复工作环境，接续已有代码和上下文。恢复结果应说明哪些内容已恢复、哪些准备需要重做。

备份和暂停状态文件仍占存储空间。项目应展示保留版本、存储占用和回收结果，方便用户决定保留多久。

### 4. 自动汇总项目日报、周报

按项目和时间范围，从任务、会话结论、代码变更和验证记录中汇总：

- 已完成的工作与对应产物。
- 进行中的事项、阻塞和需要决定的问题。
- 下一步计划与本周期费用。

支持定时生成、手动生成和人工补充，跨项目周报按项目分别汇总。报告关联原始记录，区分已完成、进行中与待验证事项，减少翻会话、查提交和拼进展的工作。

### 5. 项目复盘，把问题和经验留下来

项目完成或阶段结束时，汇总目标达成情况、关键决策、返工、阻塞和时间费用投入，生成可核对的复盘草稿。

确认后的业务知识和操作经验进入知识库；需要改进的事项可以转为后续任务，继续跟进处理结果。下一次处理类似需求或问题时，复用已有经验，减少重复调查与踩坑。

### 6. 按项目计费，看清投入

将各任务和会话的模型用量，以及 Sandbox 运行和归档存储的消耗归到项目，展示累计费用、周期费用和明细。

用户可以查看“这个项目花了多少、主要花在哪里”，进一步按任务、会话和费用类型核对计费依据。项目归档后保留历史账目，恢复后的新增费用继续归到原项目。

估算费用与实际账单分别标注。具体计费规则、共享资源分摊及是否提供收费结算，在后续产品设计中明确。

## CoCell、Cellbox 与 Agent 的分工

CoCell 是 **Agent 编排与管理平台**，Cellbox 是 **通用 Agent 部署平台**，Codex 和 Claude Code 是 Cellbox 内置的两类原生 Agent 驱动。

| 层 | 主要职责 |
| --- | --- |
| Cellbox | Sandbox、卷、不可变运行时包、`agent.yaml` 部署契约、原生配置物化，以及 Codex / Claude Code 的部署和进程启动 |
| CoCell | Agentfile 与 Profile、Agent 构建和 Release、模型与来源配置、项目与 Session、任务编排、父子委派、历史和 UI |
| 扩展内容 | Skill、Plugin、AGENTS.md、业务 Hook 和 Marketplace 配置，由 CoCell 在构建阶段注入，不进入 Cellbox 驱动层 |

Cellbox 不管理业务任务、对话、Skill 或项目语义；CoCell 不重新实现 Codex / Claude 的原生多 Agent 工具。新增业务 Skill 或 Plugin 应当只增加构建声明，不需要修改 Cellbox 驱动。

例如，Agent 可以根据指令生成一份周报；CoCell 负责收集项目记录、按周期发起生成、关联成果与费用，并保存每一期报告。项目结束后，CoCell 继续管理归档、备份和账目，直到需要重新启用。

统一 Agent 构建、多 Binding 和热替换能力仍在持续演进；当前交付状态以实际实现和测试记录为准。

### 已绑定 Box 的可选启动方式

专用 Linux 镜像可在 `agent.yaml` 的 `spec.cmd` 指向自备入口，由入口执行 `exec /path/to/cocell up --cellbox`。使用与 Host 相同的 CLI 包，直接指定包内脚本或安装后的绝对路径，避免命中旧的同名工具。默认模板仍使用 `co-cell serve`。

- 保留控制端的受管安装流程和只读挂载。激活前需要完成 Agent 安装、共享 `runtime/config.json`、Box 绑定标记和 Guest 保护槽 `@connector` 的分发。无需 `register`，不要传入 Host 配对码、操作员令牌或 `--server`。
- 使用独立的非 root 用户环境，设置 `HOME=/home/agent`，工作区为 `$HOME/workspace`。准备 Node.js 22.18+，将原生 `codex`、`claude` 和 `claude-agent-acp` 放入可信 PATH。新 HOME 使用 APM 时，安装前先执行 `mkdir -p "$HOME/workspace/.cocell/codex" && ln -sT "$HOME/workspace/.cocell/codex" "$HOME/.codex"`。APM 可能已创建空目录，此时仅在确认属于本次安装后用 `rmdir "$HOME/.codex"` 移除空目录再创建链接。保留已有用户配置。
- CLI 先等 Gateway 认证心跳，再启动仅监听 Box 内回环的 Codex 与 ACP 服务。引擎就绪后才接收通道并写入 Guest 指定的 ready 文件。保留 Box 项目身份和已有生命周期，缺少绑定时直接退出。
- 该入口不安装工具、登录环境或凭据。需要 Codex 受管提供商密钥、原有工具初始化、未绑定的预热 Box 时，请继续使用 `co-cell serve`。遇到不支持的 Codex 凭据配置会拒绝启动，不会自动切换入口。

## 一个项目如何使用 CoCell

1. **创建项目**：填写目标或关联需求，准备项目知识与工具配置。
2. **选择工作流**：复用需求分析、开发交付等步骤，补充本次任务要求。
3. **执行与检查**：Agent 在项目 Sandbox 中工作，用户查看进度、处理确认并检查产物。
4. **日常跟进**：自动汇总日报周报，查看费用；暂时闲置的环境暂停以释放资源。
5. **复盘与归档**：汇总成果、问题和投入，确认经验与改进项，备份后回收环境。
6. **重新启用**：查阅历史记录，按需恢复环境，新任务与费用继续归到原项目。

## 当前版本与进展

当前版本面向可信用户自托管、单用户使用。已有项目与会话、项目 Sandbox、备份归档、共享知识与改进建议等基础能力，当前用法见各模块文档。

可复用工作流、自动日报周报、项目复盘和完整项目计费属于目标范围，覆盖度与验收状态在[产品完善进展](docs/product-progress.md)单独跟进。现有会话 Token 与费用估算不等于完整项目账单，多人协作为后续方向。

## 安装和更新 CoCell CLI

在 Linux、WSL 或 macOS 上准备 Node.js 22.18+、curl 和 tar。每次安装或更新选择同一模式。下面的 `--cli-only` 只安装 CLI，去掉它可同时安装 Claude Code Skill，换成 `--apm` 可通过已安装的 APM 为 Claude Code 和 Codex 部署 Skill。

```sh
(
  set -e
  d=$(mktemp -d)
  trap 'rm -rf "$d"' EXIT
  curl -fsSL https://github.com/jingyugao/co-cell/releases/latest/download/co-cell-skill.tar.gz -o "$d/pkg.tgz"
  tar -xzf "$d/pkg.tgz" -C "$d"
  sh "$d/skill/install.sh" --cli-only
)
export PATH="$HOME/.local/bin:$PATH"
cocell --version
cocell doctor
```

`doctor` 离线检查本机配置和可执行文件，未配置的角色可以忽略。联网验证按机器角色分别进行。

- **控制端**　设置 `COCELL_SERVER_URL` 为面板的 HTTPS 地址，通过密钥管理工具注入 `COCELL_ACCESS_TOKEN`，执行 `cocell connect` 和 `cocell project list --json`。见 [跨机任务与命令示例](skill/SKILL.md)。
- **执行端 Host**　准备 `codex` 或同时准备 `claude` 和 `claude-agent-acp`，使用本机用户的引擎配置。设置同一服务地址，首次登记时通过安全渠道注入一次性 `COCELL_PAIRING_CODE`。只登记可信目录，执行 `cocell register /absolute/workspace`，随后 `unset COCELL_PAIRING_CODE` 并保持 `cocell up` 运行。无需操作员令牌。升级后在无在途任务时重启 Connector。

默认模式使用 `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/co-cell`。安装器按本机安装记录核对文件。若已有手动安装、修改过的文件或无安装记录的旧版本，先核对并备份移出 `~/.local/bin/cocell` 和对应 Skill。旧版手动 APM 包应先用原安装路径执行 `apm uninstall -g 原路径`，避免卸载新版时恢复旧包。

`--apm` 从固定路径升级。安装中断后使用同一发行包和参数重试。执行 `apm uninstall -g "$HOME/.local/share/cocell/apm/co-cell"` 可移除两个 Skill，保留 CLI 和配对信息。移除 CLI 时先停止 Connector，再删除 `~/.local/bin/cocell`。

### 用 APM 安装含 CLI 的 Host 包

工作站或已有原生引擎的 Box 都可用同一个 `co-cell-host-apm.tar.gz` 接入。Host 表示通过 `cocell up` 连接面板。无需启动 `co-cell serve`。需 Node.js 22.18+、Microsoft APM（已验证 0.40.1）和上述引擎环境，Claude Code 还需 `claude-agent-acp`。包内只有 APM 清单、Skill 和可执行 CLI，不附带登录信息，也不会自动注册或启动。原 `co-cell-apm.tar.gz` 仍只含 Skill 和清单。

与上面的安装方式择一。先从 [Releases](https://github.com/jingyugao/co-cell/releases) 下载 Host 包，核对发布方 SHA-256。`--no-trust-bin` 不限制 Skill 里的脚本。首次安装前，按原来源卸载同名 APM 包，备份并移出手工安装的同名 Skill。不要使用 `--force`。在下载目录执行：

```sh
(
  set -e
  for dir in "$HOME/.agents" "${CODEX_HOME:-$HOME/.codex}" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; do
    path="$dir/skills/co-cell"
    if [ -e "$path" ] || [ -L "$path" ]; then echo "已存在 $path" >&2; exit 1; fi
  done
  mkdir -p "$HOME/.local/share"
  root="$HOME/.local/share/cocell-host"
  mkdir "$root"
  tar --no-same-owner -xzf co-cell-host-apm.tar.gz -C "$root"
  apm install -g --target claude,codex "$root/co-cell-host"
  for dir in "$HOME/.agents" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; do
    cmp "$root/co-cell-host/skills/co-cell/scripts/cocell" "$dir/skills/co-cell/scripts/cocell"
  done
  export PATH="$HOME/.agents/skills/co-cell/scripts:$PATH"
  test "$(command -v cocell)" = "$HOME/.agents/skills/co-cell/scripts/cocell"
  cocell --version
  cocell doctor
)
```

上面的 PATH 仅在安装检查时生效。确认版本与所选发行标签一致后，在启动 Connector 的 shell 执行 `export PATH="$HOME/.agents/skills/co-cell/scripts:$PATH"`，再按上文登记 Host。为服务进程保留相同的 PATH 顺序，避免旧 CLI 优先。也可直接执行 `"$HOME/.agents/skills/co-cell/scripts/cocell" up`。

升级时等任务结束，停止 Connector，确认源目录只含上次解包的原始文件。将已验证的新包解到同一 `~/.local/share/cocell-host`，再执行 `apm install -g --target claude,codex "$HOME/.local/share/cocell-host/co-cell-host"`，复核路径和版本后重启。卸载用 `apm uninstall -g "$HOME/.local/share/cocell-host/co-cell-host"`，两端 Skill 及内含 CLI 一起移除，解包源、配对信息和其他位置的 CLI 保留。

## 快速开始

开发环境需要 Node.js 22.18+、pnpm 10、Docker，以及可用的模型认证和 API 入口。执行 Agent 任务还需准备包含 Node.js 和 Codex CLI 的 CellBox 镜像；使用 gVisor 时还需配置 runsc、CNI 和 helper。

在仓库根目录执行：

```sh
pnpm install --frozen-lockfile
test -f .env || cp .env.example .env
mkdir -p data/docs
touch data/AGENTS.md
```

按照[开发运行与数据维护](docs/development-and-operations.md)填写必需的 `MYSQL_URL`、模型认证、Sandbox 镜像与运行环境配置，然后启动 Web 开发服务。项目与会话元数据仅使用 MySQL：

```sh
PORT=3001 pnpm dev
```

打开 <http://localhost:3001>。Web 服务启动后，执行任务仍依赖 Sandbox 环境配置完整。配置变量、镜像准备、gVisor helper、Compose 使用条件和备份目录统一见运行文档。

## 文档与参与开发

- [产品定位与目标体验](docs/product-vision.md)
- [产品完善进展](docs/product-progress.md)
- [开发运行与数据维护](docs/development-and-operations.md)
- [项目](docs/projects.md) · [Cellbox 设计](docs/cellbox-design.md) · [归档](docs/archive-module.md)
- [长期记忆](docs/long-term-memory.md) · [RBAC](docs/rbac.md)
- [贡献指南](AGENTS.md)

项目基于 TypeScript、Hono、React 和 Vite 构建，`packages/agentcore` 连接 Codex App Server，`packages/sandbox` 管理 Sandbox 生命周期。接口契约位于 `protocol/`，共享计算位于 `util/`。

```sh
pnpm typecheck
pnpm build
```

项目名称统一为 **CoCell**；部分服务、镜像和环境变量仍保留历史名称 `swarm-hive`。
