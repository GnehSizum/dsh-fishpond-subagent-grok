import { getEventListeners } from 'node:events'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import {
  NO_START_CAPABILITIES, type ResolvedSubagentStartRequest, type SubagentProvider,
} from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apply, Config, inject, name } from '../src/index.ts'

const override = 'DSH_FISHPOND_SUBAGENT_GROK_BIN'
const initialization = { protocolVersion: 1, agentCapabilities: {}, _meta: { modelState: { currentModelId: 'grok-4.7' } } }
const session = { sessionId: 's', models: { currentModelId: 'grok-4.7' } }
const final = { id: 3, result: { stopReason: 'end_turn' } }
const line = (frame: object) => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'
const update = (sessionUpdate: string, content?: unknown, sessionId = 's') => ({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, content } },
})
const message = (text: string) => update('agent_message_chunk', { type: 'text', text })
const extension = (key: string) => ({ method: '_x.ai/' + key, params: { detail: 'private' } })

class FakeGrok implements SubprocessHandle {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  collected = {}
  control = undefined
  exit = Promise.withResolvers<SubprocessOutcome>()
  done = this.exit.promise
  terminate = vi.fn(() => {
    this.stdout.end()
    this.stderr.end()
    this.exit.resolve({ exitCode: null, signal: 'SIGTERM' })
  })
  waitForExit = vi.fn(async () => true)
  frames: { method?: string, id: number }[] = []
  initialize = () => this.reply(extension('announcements/update'), extension('mcp/servers_updated'),
    { id: 1, result: initialization })
  newSession = () => this.reply(extension('session/setup'), update('available_commands_update'),
    { id: 2, result: session })

  constructor() {
    this.stdin.on('data', bytes => {
      const frame = JSON.parse(bytes.toString())
      this.frames.push(frame)
      if (frame.method === 'initialize') queueMicrotask(() => this.initialize())
      if (frame.method === 'session/new') queueMicrotask(() => this.newSession())
    })
  }

  reply(...frames: object[]) {
    this.stdout.write(frames.map(line).join(''))
  }
}

let grok: FakeGrok
let controller: AbortController
let socket: string
const resolveExecutable = vi.fn(async (command: string, _env: object, _signal: AbortSignal) => '/fake/' + command)
const spawn = vi.fn((spec: SubprocessSpawnSpec) => {
  socket = spec.argv.at(-1)!
  writeFileSync(socket, 'fixture', { flag: 'wx' })
  return grok
})
const subprocess = { spawn, resolveExecutable }

function register(config: Config = {}) {
  let provider!: SubagentProvider
  apply({
    subagents: { registerProvider(value: SubagentProvider) { provider = value } }, subprocess,
  } as unknown as Context, config)
  return provider
}

function start(config: Config = {}, request: Partial<ResolvedSubagentStartRequest> = {}) {
  return register(config).start!({
    cwd: process.cwd(), signal: controller.signal, parent: {} as ResolvedSubagentStartRequest['parent'],
    prompt: [{ type: 'text', text: '任务' }, { type: 'text', text: 'two' }], ...request,
  })
}

beforeEach(() => {
  grok = new FakeGrok()
  controller = new AbortController()
  socket = ''
  vi.stubEnv(override, undefined)
})

afterEach(() => {
  controller.abort()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

function cleaned() {
  expect(grok.terminate).toHaveBeenCalledTimes(1)
  expect(grok.waitForExit).toHaveBeenCalledTimes(1)
  expect(existsSync(dirname(socket))).toBe(false)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  expect(grok.stdout.listenerCount('data')).toBe(0)
  for (const stream of [grok.stdin, grok.stdout, grok.stderr]) expect(stream.listenerCount('error')).toBe(0)
}

it('registers only a one-shot named provider and a uniquely named tool', () => {
  expect(name).toBe('dsh-fishpond-subagent-grok')
  expect(inject).toEqual(['subagents', 'subprocess'])
  const provider = register(Config({}))
  expect(provider.name).toBe('fishpond-grok')
  expect(provider.capabilities).toBe(NO_START_CAPABILITIES)
  expect(provider.inheritsParentContext).toBe(false)
  expect(provider.continuable).toBeUndefined()
  expect(register({ providerName: 'other' }).name).toBe('other')
  const patch = readFileSync('cordis.patch.yml', 'utf8')
  expect(patch.match(/id: .+/g)).toEqual(['id: fishpond-subagent-grok', 'id: tool-fishpond-subagent-grok'])
  for (const field of [name, '@deepseek-ai/dsh-tool-subagent', 'provider: fishpond-grok',
    'toolName: subagent_grok', 'maxDepth: provider-managed']) expect(patch).toContain(field)
})

it('uses the native defaults, private socket and exact ACP exchange, returning only assistant text', async () => {
  const run = await start(Config({}))
  expect(spawn).toHaveBeenCalledWith({
    argv: ['/fake/grok', '--sandbox', 'workspace', '--permission-mode', 'bypassPermissions',
      '--disable-web-search', '--no-subagents', 'agent', '--no-leader', 'stdio', '--leader-socket', socket],
    cwd: process.cwd(), env: {}, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: 3000,
  })
  expect(basename(socket)).toBe('leader.sock')
  expect(statSync(dirname(socket)).mode & 0o777).toBe(0o700)
  expect(existsSync(socket)).toBe(true)
  expect(grok.frames).toEqual([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: process.cwd(), mcpServers: [] } },
    { jsonrpc: '2.0', id: 3, method: 'session/prompt',
      params: { sessionId: 's', prompt: [{ type: 'text', text: '任务\ntwo' }] } },
  ])
  grok.stderr.write('private')
  grok.reply(extension('future'), ...['available_commands_update', 'usage_update', 'session_info_update',
    'current_mode_update', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']
    .map(kind => update(kind, { type: 'text', text: 'private' })))
  const bytes = Buffer.from(line(message('答案')).replace('\n', '\r\n'))
  const cut = bytes.indexOf('答') + 1
  grok.stdout.write(bytes.subarray(0, cut))
  grok.stdout.write(bytes.subarray(cut))
  grok.reply(message('!'), final)
  expect(await run.result).toEqual({ output: [{ type: 'text', text: '答案!' }], stopReason: 'completed' })
  await run.dispose()
  cleaned()
})

it('passes explicit flags and prefers the configured executable, consuming only the override', async () => {
  vi.stubEnv(override, 'host')
  const run = await start(Config({ env: { [override]: 'plugin', PATH: '/explicit' },
    model: 'grok-4.7', reasoningEffort: 'xhigh', webSearch: true, sandbox: 'strict' }))
  expect(resolveExecutable).toHaveBeenCalledWith('plugin', { PATH: '/explicit' }, expect.any(AbortSignal))
  expect(spawn.mock.calls[0][0].env).toEqual({ PATH: '/explicit' })
  expect(spawn.mock.calls[0][0].argv).toEqual(['/fake/plugin', '--sandbox', 'strict',
    '--permission-mode', 'bypassPermissions', '--no-subagents', '--model', 'grok-4.7',
    '--reasoning-effort', 'xhigh', 'agent', '--no-leader', 'stdio', '--leader-socket', socket])
  await run.dispose()
  cleaned()
})

it('uses the process override and isolates overlapping starts', async () => {
  vi.stubEnv(override, 'host')
  const first = await start({ sandbox: 'read-only' })
  const firstSocket = socket
  expect(spawn.mock.calls[0][0].argv.slice(0, 3)).toEqual(['/fake/host', '--sandbox', 'read-only'])
  grok = new FakeGrok()
  const second = await start()
  expect(first.id).not.toBe(second.id)
  expect(dirname(socket)).not.toBe(dirname(firstSocket))
  await first.dispose()
  expect(existsSync(firstSocket)).toBe(false)
  expect(existsSync(socket)).toBe(true)
  await second.dispose()
  cleaned()
})

it.each([
  { providerName: ' ' }, { model: 'other' }, { model: 'grok-4 --foo' }, { reasoningEffort: 'bad' },
  { sandbox: 'off' }, { webSearch: 'false' }, { env: [] }, { env: null }, { env: { key: 1 } },
  { env: { 'a=b': 'bad' } }, { env: { key: 'nul\0' } }, { timeoutMs: 0 }, { timeoutMs: -1 },
  { timeoutMs: NaN }, { timeoutMs: Infinity }, { timeoutMs: 2_147_483_648 },
])('rejects invalid configuration %j', config => {
  expect(() => register(config as Config)).toThrow(/Invalid/)
})

it.each([
  { cwd: 'relative' }, { prompt: [] }, { prompt: [{ type: 'image' }] },
  { prompt: [{ type: 'text', text: 'a' }, { type: 'text', text: '  ' }] },
])('rejects malformed request %j before lookup', async request => {
  await expect(start({}, request as Partial<ResolvedSubagentStartRequest>)).rejects.toThrow(/request.*invalid/)
  expect(resolveExecutable).not.toHaveBeenCalled()
})

it.each([
  ['wrong version', { id: 1, result: { protocolVersion: 2 } }, 'protocol'],
  ['wrong id', { id: 2, result: initialization }, 'protocol'],
  ['permission', { id: 'req', method: 'session/request_permission' }, 'permission'],
  ['auth', { id: 1, error: { code: -32000, message: 'private' } }, 'auth.*README'],
] as const)('rolls back initialize on %s', async (_, frame, category) => {
  grok.initialize = () => grok.reply(frame)
  await expect(start()).rejects.toThrow(new RegExp('initialize.*' + category))
  cleaned()
})

it.each([
  ['blank session', { ...session, sessionId: ' ' }, 'protocol'],
  ['missing models', { sessionId: 's' }, 'model'],
  ['wrong family', { ...session, models: { currentModelId: 'other' } }, 'model'],
  ['invalid model', { ...session, models: { currentModelId: 'grok-' } }, 'model'],
  ['model mismatch', session, 'model'],
] as const)('refuses %s before sending the task', async (_, result, category) => {
  grok.newSession = () => grok.reply({ id: 2, result })
  await expect(start({ model: 'grok-4.7-build-fast' })).rejects.toThrow(new RegExp('session.*' + category))
  expect(grok.frames).toHaveLength(2)
  cleaned()
})

it('cancels permission requests without granting an option', async () => {
  const run = await start()
  grok.reply({ id: 'req', method: 'session/request_permission', params: { sessionId: 's', options: ['allow'] } })
  expect(grok.frames.at(-1)).toEqual({ jsonrpc: '2.0', id: 'req', result: { outcome: { outcome: 'cancelled' } } })
  expect(await run.result).toMatchObject({ stopReason: 'error', diagnostic: expect.stringContaining('permission') })
  cleaned()
})

it.each([
  ['unknown update', update('unknown'), 'protocol'],
  ['unknown method', { method: 'fs/read_text_file' }, 'protocol'],
  ['extension request', { id: 7, method: '_x.ai/unknown' }, 'protocol'],
  ['different session', update('plan', {}, 'other'), 'protocol'],
  ['non-text chunk', update('agent_message_chunk', { type: 'image' }), 'protocol'],
  ['wrong stop reason', { id: 3, result: { stopReason: 'cancelled' } }, 'protocol'],
  ['bad envelope', { jsonrpc: '1.0', ...final }, 'protocol'],
  ['wrong response', { ...final, id: 1 }, 'protocol'],
  ['auth', { id: 3, error: { code: -32603, message: 'Unauthenticated private' } }, 'auth.*README'],
  ['rpc', { id: 3, error: { code: -32603, message: 'private', data: 'private' } }, 'rpc'],
] as const)('flattens %s without exposing stderr, raw errors or partial output', async (_, frame, category) => {
  const run = await start()
  grok.stderr.write('private')
  grok.reply(message('private'), frame)
  const result = await run.result
  expect(result).toEqual({ stopReason: 'error', output: [], diagnostic: expect.stringMatching('prompt.*' + category) })
  expect(JSON.stringify(result)).not.toContain('private')
  cleaned()
})

it.each(['empty', 'oversize', 'invalid UTF-8', 'bad JSON', 'bare CR', 'extra frame',
  'unframed suffix', 'partial UTF-8', 'missing LF'])('rejects %s', async kind => {
  const run = await start()
  const output = grok.stdout
  switch (kind) {
    case 'empty': grok.reply(message(' '), final); break
    case 'oversize': output.write(Buffer.alloc(2_000_001, 97)); break
    case 'invalid UTF-8': output.write(Buffer.from([255])); break
    case 'bad JSON': output.write('{\n'); break
    case 'bare CR': output.write(line(message('a')).replace('{', '{\r')); break
    case 'extra frame': grok.reply(message('a'), final, final); break
    case 'unframed suffix': output.write(line(message('a')) + line(final) + 'x'); break
    case 'partial UTF-8': grok.reply(message('a'), final); output.write(Buffer.from([0xe4])); break
    case 'missing LF': output.end(line(message('a')) + line(final).trimEnd()); break
  }
  expect(await run.result).toMatchObject({ stopReason: 'error', output: [] })
  cleaned()
})

it('cleans up failed spawn without forwarding exception text', async () => {
  spawn.mockImplementationOnce(spec => {
    socket = spec.argv.at(-1)!
    throw Error('private')
  })
  await expect(start()).rejects.toThrow(/^Grok Build \(stage: launch, category: process\)$/)
  expect(existsSync(dirname(socket))).toBe(false)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})

it('does not start a process after cancellation during lookup', async () => {
  const pending = start()
  controller.abort(Error('private'))
  await expect(pending).rejects.toThrow(/cancelled/)
  expect(spawn).not.toHaveBeenCalled()
})

it('bounds a stalled executable lookup even if the resolver ignores abort', async () => {
  vi.useFakeTimers()
  const lookup = Promise.withResolvers<string>()
  resolveExecutable.mockReturnValueOnce(lookup.promise)
  const outcome = start({ timeoutMs: 10 }).then(() => 'started', error => error.message)
  await vi.advanceTimersByTimeAsync(10)
  const observed = await Promise.race([outcome, Promise.resolve('pending')])
  lookup.resolve('/fake/grok')
  await outcome
  expect(observed).toMatch(/launch.*timeout/)
  expect(spawn).not.toHaveBeenCalled()
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})

it('rejects cancellation before startup', async () => {
  controller.abort()
  await expect(start()).rejects.toThrow(/cancelled/)
  expect(resolveExecutable).not.toHaveBeenCalled()
})

it('rejects cancellation during initialize after rollback', async () => {
  grok.initialize = () => controller.abort()
  await expect(start()).rejects.toThrow(/initialize.*cancelled/)
  cleaned()
})

it('bounds session startup time', async () => {
  vi.useFakeTimers()
  grok.newSession = () => {}
  const rejected = expect(start({ timeoutMs: 50 })).rejects.toThrow(/session.*timeout/)
  await vi.advanceTimersByTimeAsync(50)
  await rejected
  cleaned()
})

it('applies the default 15 minute timeout to an unresponsive prompt', async () => {
  vi.useFakeTimers()
  const run = await start()
  await vi.advanceTimersByTimeAsync(899_999)
  expect(grok.terminate).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await run.result).toMatchObject({ stopReason: 'error', diagnostic: expect.stringMatching(/prompt.*timeout/) })
  cleaned()
})

it.each(['signal', 'dispose'])('cancels by %s and waits for the managed range once', async kind => {
  const exit = Promise.withResolvers<boolean>()
  grok.waitForExit.mockReturnValue(exit.promise)
  const run = await start()
  if (kind === 'signal') controller.abort()
  const disposing = run.dispose()
  expect(run.dispose()).toBe(disposing)
  await Promise.resolve()
  expect(existsSync(socket)).toBe(true)
  exit.resolve(true)
  await disposing
  expect(await run.result).toEqual({ output: [], stopReason: 'aborted' })
  cleaned()
})

it.each(['exit', 'rejection', 'stdin error', 'stdout error'])('handles premature %s', async kind => {
  const run = await start()
  if (kind === 'exit') grok.exit.resolve({ exitCode: 1, signal: null })
  else if (kind === 'rejection') grok.exit.reject(Error('private'))
  else if (kind === 'stdin error') grok.stdin.emit('error', Error('private'))
  else grok.stdout.emit('error', Error('private'))
  expect(await run.result).toEqual({ stopReason: 'error', output: [],
    diagnostic: 'Grok Build (stage: prompt, category: process)' })
  cleaned()
})

it('surfaces range observation failure on dispose without leaking details', async () => {
  const run = await start()
  grok.waitForExit.mockRejectedValue(Error('private'))
  grok.reply(message('a'), final)
  expect((await run.result).stopReason).toBe('error')
  await expect(run.dispose()).rejects.toThrow(/close.*process/)
  cleaned()
})
