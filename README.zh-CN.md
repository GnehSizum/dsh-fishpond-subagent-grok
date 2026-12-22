# dsh-fishpond-subagent-grok

<p align="center"><img src="icon.svg" alt="Fishpond Grok subagent logo" width="96" /></p>

<p align="center"><img src="https://img.shields.io/badge/DSH-0.3.0--rc.4-blue?style=flat" alt="DSH" /> <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat" alt="Node.js" /> <img src="https://img.shields.io/badge/Grok%20CLI-1.0.116%2B-6b46c1?style=flat" alt="Grok CLI" /> <img src="https://img.shields.io/badge/license-MIT-green?style=flat" alt="License" /></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

一个用于 DSH `0.3.0-rc.4` 的本地一次性 Grok Build 子智能体，通过 DSH 的 `subagents` 和 `subprocess` 服务启动。注册 provider `fishpond-grok` 和工具 `subagent_grok`（`maxDepth: provider-managed`）。

## 前置条件

- Node.js 24+、DSH `0.3.0-rc.4`、本机 subprocess 服务，以及系统 Grok Build CLI 1.0.116+（包内不包含 CLI）。
- 用运行 DSH 的同一用户执行 `grok login`，再用 `grok models` 检查。Grok 使用原生 `~/.grok/auth.json` 和 `~/.grok/config.toml`；本插件不读取或复制认证缓存。

## 构建与安装

```sh
npm install --no-package-lock --ignore-scripts
npm run check   # typecheck、测试、构建 -> lib/index.js
```

通过 DSH 插件管理器添加构建目录，或执行 `dsh plugin --profile <名称> add <插件目录绝对路径>`。测试使用模拟 ACP 服务和本地 Node 夹具，不需要真实 Grok 登录或模型调用。

## 配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `providerName` | `fishpond-grok` | provider 名；需与工具 `config.provider` 保持同步 |
| `model` | 省略 | 作为 `--model` 传入，可用性取决于 CLI 和账号 |
| `reasoningEffort` | 省略 | `low`、`medium`、`high` 或 `xhigh` |
| `sandbox` | `workspace` | `workspace`、`read-only` 或 `strict` |
| `webSearch` | `false` | `true` 时省略 `--disable-web-search` |
| `timeoutMs` | `900000` | 正有限毫秒数，最大 2147483647 |
| `env` | `{}` | 在 DSH 清理凭据后的显式覆盖；仅设置可信项 |

可执行文件查找顺序：插件 `env.DSH_FISHPOND_SUBAGENT_GROK_BIN`、宿主同名环境变量、`PATH` 中的 `grok`。显式选择缺失或不可执行时直接失败。

## 行为与限制

每次调用在请求的工作目录启动新的 Grok 进程和 ACP 会话，不继承父会话历史，不支持续跑；项目中的 `AGENTS.md` 由 Grok 自行读取。

```text
grok --sandbox workspace --permission-mode bypassPermissions --disable-web-search --no-subagents agent --no-leader stdio --leader-socket <private-temp>/leader.sock
```

- 原生 OS 沙箱支持 `workspace`（可写当前目录、临时目录和 `~/.grok`）、`read-only` 和 `strict`。`bypassPermissions` 只关闭交互审批，原生沙箱仍生效；失败或取消不会回滚改动。
- `--disable-web-search` 关闭 `web_search`/`web_fetch`，但不阻断模型 API 网络；`--no-subagents` 禁用 Grok 内建子智能体。
- 每次为 leader socket 创建独立的 0700 临时目录，并在完成、失败、取消、超时或 `dispose()` 后清理。
- 只返回本会话 `agent_message_chunk` 文本，要求 `end_turn` 且非空；失败只返回固定阶段/类别，不返回部分答复或原始 stderr。出现 `auth` 错误通常表示需要在同一用户和 HOME 下执行 `grok login`。

## 许可证

MIT，见 [LICENSE](LICENSE)。
