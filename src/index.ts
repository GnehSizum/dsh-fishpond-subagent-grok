import type { Context } from '@deepseek-ai/cordis'
import { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import { isModel } from './acp.ts'
import { startGrokRun } from './run.ts'

export const name = 'dsh-fishpond-subagent-grok'
export const inject = ['subagents', 'subprocess']

const defaultProvider = 'fishpond-grok'
const defaultTimeout = 900_000
const sandboxes = ['workspace', 'read-only', 'strict'] as const
const efforts = ['xhigh', 'high', 'medium', 'low'] as const

export interface Config {
  providerName?: string
  model?: string
  reasoningEffort?: typeof efforts[number]
  sandbox?: typeof sandboxes[number]
  webSearch?: boolean
  timeoutMs?: number
  env?: Record<string, string>
}

export const Config: z<Config> = z.object({
  providerName: z.string().min(1).default(defaultProvider),
  model: z.string().min(1),
  reasoningEffort: z.union([...efforts]),
  sandbox: z.union([...sandboxes]).default('workspace'),
  webSearch: z.boolean().default(false),
  timeoutMs: z.number().default(defaultTimeout),
  env: z.dict(z.string()).default({}),
})

export type RunConfig = Required<Pick<Config, 'sandbox' | 'webSearch' | 'timeoutMs' | 'env'>>
  & Pick<Config, 'model' | 'reasoningEffort'>

export function apply(ctx: Context, config: Config): void {
  const {
    providerName = defaultProvider, model, reasoningEffort,
    sandbox = 'workspace', webSearch = false, timeoutMs = defaultTimeout, env = {},
  } = config
  if (typeof providerName !== 'string' || !providerName.trim()) throw Error('Invalid providerName')
  if (model !== undefined && !isModel(model)) throw Error('Invalid model')
  if (reasoningEffort !== undefined && !efforts.includes(reasoningEffort)) throw Error('Invalid reasoningEffort')
  if (!sandboxes.includes(sandbox)) throw Error('Invalid sandbox')
  if (typeof webSearch !== 'boolean') throw Error('Invalid webSearch')
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) throw Error('Invalid timeoutMs')
  if (!env || typeof env !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(env)) ||
      Object.entries(env).some(([key, value]) => !key || /[=\0]/.test(key) ||
        key === '__proto__' || typeof value !== 'string' || value.includes('\0'))) throw Error('Invalid env')

  const settings = { model, reasoningEffort, sandbox, webSearch, timeoutMs, env: { ...env } }
  ctx.subagents.registerProvider({
    name: providerName,
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    start: request => startGrokRun(request, settings, ctx.subprocess),
  })
}
