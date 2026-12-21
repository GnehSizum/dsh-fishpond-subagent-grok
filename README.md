# dsh-fleet-subagent-grok

通过 DeepSeek Harness（DSH）的 `subagents` 和 `subprocess` 服务，把一次文本任务交给本机 Grok Build。默认工具为 **`subagent_grok`**，provider 为 **`fleet-grok`**。每次启动独立进程和 ACP 会话，使用委派请求的工作目录，不继承父会话历史，不支持续跑。项目中的 `AGENTS.md` 等指令由 Grok 自行读取。

## 使用前

- 需要 Node.js 24+、DSH 0.3.0-rc.4、本地 subprocess 服务和系统 Grok Build CLI 1.0.116+。包内不含 Grok CLI。
- 用运行 DSH 的同一用户执行 `grok login`，再用 `grok models` 检查登录和模型可用性。Grok 自行使用原生 `~/.grok/auth.json` 与 `~/.grok/config.toml`。插件不读取或复制认证缓存，不需要粘贴 token。
- DSH 加载包内的 `cordis.patch.yml` 时，注册 provider 和 `@deepseek-ai/dsh-tool-subagent` 工具，工具的 `maxDepth` 为 `provider-managed`。更改 provider 名时，同时修改工具的 `config.provider`。

## 默认行为与边界

默认启动命令如下，实际通过 argv 调用，不经过 shell。

```text
grok --sandbox workspace --permission-mode bypassPermissions --disable-web-search --no-subagents agent --no-leader stdio --leader-socket <private-temp>/leader.sock
```

- 使用 Grok 原生 OS 沙箱，不使用 bubblewrap 或临时 HOME。默认 `workspace` 允许写当前工作目录、临时目录和 `~/.grok`，与 Fleet 的工作区子智能体用途一致。它保留用户的原生配置和登录状态，并非空环境。一次性会话不意味着回滚文件改动或清除 Grok 自身的记录。
- `bypassPermissions` 关闭交互审批，原生沙箱仍然生效。只委派适合在该范围内自动执行的任务。若 ACP 仍请求权限，插件回复取消并终止任务。`--no-subagents` 禁用 Grok 内建子智能体。
- `--disable-web-search` 关闭 `web_search`、`web_fetch`。它不阻断 Grok 的模型 API 网络，也不提供通用断网保证。
- 每次为 leader socket 创建独立的 0700 临时目录，不使用全局 leader socket。完成、失败、取消、超时或调用 `dispose()` 时，通过 DSH 终止并等待受管进程组退出，清理临时目录。

## 配置

在插件行的 `config` 下设置。模型和推理强度仅在明确指定时添加到 `agent` 前的全局参数。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `providerName` | `fleet-grok` | 非空注册名 |
| `model` | 省略 | 原生默认当前为 `grok-4.7`。也可指定 `grok-4.7-build-fast`、`grok-4.6`、`grok-4.5` 等，实际可用性取决于 CLI 和账号。传为 `--model` |
| `reasoningEffort` | 省略 | `xhigh`、`high`、`medium` 或 `low`，传为 `--reasoning-effort` |
| `sandbox` | `workspace` | `read-only` 禁止写工作区，`strict` 限制读取范围为工作目录和系统路径 |
| `webSearch` | `false` | 设为 `true` 时省略 `--disable-web-search` |
| `timeoutMs` | `900000` | 从查找程序到完成回合，正有限毫秒数，最大 2147483647。退出清理另行等待 |
| `env` | `{}` | 字符串键值对，显式覆盖 DSH 清理凭据后的父环境。仅设置可信的必要项 |

可执行文件按插件 `env.DSH_FLEET_SUBAGENT_GROK_BIN`、宿主同名环境变量、PATH 中的 `grok` 依次选择。可指定绝对路径或程序名。选择器由插件消费，不转发给子进程。显式选择的程序缺失或不可执行时直接失败。其余 `env` 覆盖同时用于解析和启动，显式传入的敏感变量也会生效，请勿将凭据写入配置。

## ACP 与故障排查

使用 UTF-8、按行分隔的 JSON-RPC 2.0。客户端依次发送 `initialize`（版本 1、空客户端能力）、`session/new`（请求的 cwd、空 mcpServers）和 `session/prompt`（非空文本块以换行拼接）。只验证新会话的 `models.currentModelId` 为合法的 `grok-*`，指定模型时要求完全一致，不自动切换。单条发送帧和单次运行的累计标准输出均限制为 2,000,000 字节。

只拼接本会话的 `agent_message_chunk` 文本，要求 `end_turn` 且答复非空。忽略 `_x.ai/*` 通知、已知工具、规划、思考和元数据事件。未知方法、未知更新、异常编码或截断帧均失败。启动失败会在清理后拒绝启动，运行中的产品错误返回 `error` 和固定阶段、类别，取消返回 `aborted`。失败时不返回部分答复、原始错误或 stderr。

- `auth` 表示认证异常。ACP 握手和新建会话成功不能证明模型已授权。若 `grok models` 提示未认证，在相同用户和 HOME 下重新执行 `grok login` 并复查。
- `launch / process` 时检查 CLI 路径、执行权限和临时目录。出现 `model` 时核对模型名和账号权限。出现 `protocol` 时核对 CLI 版本、ACP 更新类型及输出大小。

## 离线开发检查

安装或复用本仓库的依赖后运行 `npm run check`，依次执行 `npm run typecheck`、`npm test`、`npm run build`。测试使用模拟 ACP 和本地 Node 测试程序，不启动 Grok，不验证真实登录、模型响应或沙箱执行效果。

MIT
