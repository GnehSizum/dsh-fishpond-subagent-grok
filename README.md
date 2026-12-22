# dsh-fishpond-subagent-grok

<p align="center"><img src="icon.svg" alt="Fishpond Grok subagent logo" width="96" /></p>

<p align="center"><img src="https://img.shields.io/badge/DSH-0.3.0--rc.4-blue?style=flat" alt="DSH" /> <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat" alt="Node.js" /> <img src="https://img.shields.io/badge/Grok%20CLI-1.0.116%2B-6b46c1?style=flat" alt="Grok CLI" /> <img src="https://img.shields.io/badge/license-MIT-green?style=flat" alt="License" /></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

A local one-shot Grok Build subagent for DSH `0.3.0-rc.4`, using the DSH `subagents` and `subprocess` services. It registers provider `fishpond-grok` and tool `subagent_grok` (`maxDepth: provider-managed`).

## Requirements

- Node.js 24+, DSH `0.3.0-rc.4`, local subprocess service, and system Grok Build CLI 1.0.116+ (not bundled).
- Run `grok login` as the same user, then verify with `grok models`. Grok uses its native `~/.grok/auth.json` and `~/.grok/config.toml`; this plugin never reads or copies those credentials.

## Build and install

```sh
npm install --no-package-lock --ignore-scripts
npm run check   # typecheck, tests, build -> lib/index.js
```

Add the built directory with the DSH plugin manager or `dsh plugin --profile <name> add <absolute-plugin-path>`. Tests use a fake ACP server and local Node fixture; no real Grok login or model call is required.

## Configuration

| Field | Default | Notes |
| --- | --- | --- |
| `providerName` | `fishpond-grok` | Provider id; keep the tool's `config.provider` in sync |
| `model` | omitted | Passed as `--model`; availability depends on CLI/account |
| `reasoningEffort` | omitted | `low`, `medium`, `high`, or `xhigh` |
| `sandbox` | `workspace` | `workspace`, `read-only`, or `strict` |
| `webSearch` | `false` | `true` omits `--disable-web-search` |
| `timeoutMs` | `900000` | Positive finite milliseconds up to 2147483647 |
| `env` | `{}` | Explicit overrides after DSH credential cleanup; only trusted values |

Executable lookup order: plugin `env.DSH_FISHPOND_SUBAGENT_GROK_BIN`, host environment with the same name, then `grok` on `PATH`. An explicit but missing/non-executable selection fails closed.

## Behavior and limits

Each call starts a fresh Grok process and ACP session in the requested working directory; it does not inherit chat history and does not support resume. Grok reads project `AGENTS.md` itself.

```text
grok --sandbox workspace --permission-mode bypassPermissions --disable-web-search --no-subagents agent --no-leader stdio --leader-socket <private-temp>/leader.sock
```

- Native OS sandbox supports `workspace` (writes to cwd, tmp, and `~/.grok`), `read-only`, and `strict`. `bypassPermissions` still keeps the native sandbox; no rollback is performed on failure or cancellation.
- `--disable-web-search` disables `web_search`/`web_fetch` but does not block the model API network. `--no-subagents` disables Grok's built-in subagents.
- A private 0700 temp directory is used for the leader socket and removed after completion, failure, cancellation, timeout, or `dispose()`.
- Only the session's `agent_message_chunk` text is returned, with `end_turn` and non-empty output required. Failures return fixed stage/category information, never partial answers or raw stderr. `auth` errors usually mean `grok login` is needed under the same user and HOME.

## License

MIT. See [LICENSE](LICENSE).
