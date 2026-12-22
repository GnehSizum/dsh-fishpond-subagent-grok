import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { ResolvedSubagentStartRequest, SubagentRun } from '@deepseek-ai/dsh-subagent'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startGrokRun } from '../src/run.ts'

const ctx = new Context()
const runtime = new LocalSubprocessRuntime(ctx)
const launch = vi.fn(runtime.spawn.bind(runtime))
const override = 'DSH_FISHPOND_SUBAGENT_GROK_BIN'
let cwd: string
let bin: string
let run: SubagentRun | undefined

// Exercise real detached POSIX pipes and a private Unix socket with a Node fixture only.
beforeEach(() => {
  cwd = mkdtempSync(join(process.cwd(), 'node_modules', 'fixture-'))
  bin = join(cwd, 'grok')
  const script = join(cwd, 'fake.cjs')
  writeFileSync(script, `#!${process.execPath}
const respond = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
const socket = process.argv.at(-1)
require('node:net').createServer().listen(socket, () => {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id } = JSON.parse(line)
    if (id === 1) respond({ id, result: { protocolVersion: 1 } })
    if (id === 2) respond({ id, result: { sessionId: 's', models: { currentModelId: 'grok-4.7' } } })
    if (id !== 3 || process.env.HANG) return
    const clean = process.env.HOME === process.cwd() && process.env.EXTRA === 'explicit' &&
      !process.env.DSH_FISHPOND_SUBAGENT_GROK_BIN && !process.env.FIXTURE_API_KEY && !process.env.DSH_FIXTURE
    respond({ method: 'session/update', params: { sessionId: 's', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: clean ? 'ok' : 'bad env' },
    } } })
    respond({ id, result: { stopReason: 'end_turn' } })
  })
})
`, { mode: 0o700 })
  symlinkSync(script, bin)
  runtime.internals = {
    // Select the plain POSIX backend without probing the user's systemd.
    platform: 'darwin',
    spawn(program, args, options) {
      if (program !== bin && program !== script) throw Error('Only the fixture may run')
      return spawn(program, args, options)
    },
  }
  vi.stubEnv(override, undefined)
  vi.stubEnv('HOME', cwd)
  vi.stubEnv('DSH_FIXTURE', 'probe')
  vi.stubEnv('FIXTURE_API_KEY', 'probe')
})

afterEach(async () => {
  await run?.dispose()
  run = undefined
  vi.unstubAllEnvs()
  launch.mockClear()
  rmSync(cwd, { recursive: true, force: true })
})
afterAll(() => ctx.fiber.dispose())

async function start(env: Record<string, string> = {}) {
  run = await startGrokRun({
    cwd, signal: new AbortController().signal, parent: {} as ResolvedSubagentStartRequest['parent'],
    prompt: [{ type: 'text', text: 'task' }],
  }, {
    sandbox: 'workspace', webSearch: false, timeoutMs: 3000, env: { PATH: cwd, ...env },
  }, { resolveExecutable: runtime.resolveExecutable.bind(runtime), spawn: launch })
  return run
}

it.each(['missing', 'bad override', 'non-executable', 'directory'])('fails closed on %s', async kind => {
  if (kind === 'bad override') vi.stubEnv(override, join(cwd, 'missing'))
  if (kind === 'directory') vi.stubEnv(override, cwd)
  if (kind === 'non-executable') chmodSync(bin, 0o600)
  await expect(start({ PATH: kind === 'missing' ? join(cwd, 'missing') : cwd })).rejects.toThrow(/launch.*process/)
  expect(launch).not.toHaveBeenCalled()
})

it('resolves a symlink, preserves HOME and uses the scrubbed base plus explicit overrides', async () => {
  vi.stubEnv(override, join(cwd, 'missing'))
  const child = await start({ [override]: bin, EXTRA: 'explicit' })
  expect(await child.result).toEqual({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })
  expect(await launch.mock.results[0].value.waitForExit()).toBe(true)
  expect(existsSync(dirname(launch.mock.calls[0][0].argv.at(-1)!))).toBe(false)
})

it('reaps a hanging fixture and removes its Unix socket on dispose', async () => {
  const child = await start({ HANG: 'yes' })
  const socket = launch.mock.calls[0][0].argv.at(-1)!
  expect(statSync(socket).isSocket()).toBe(true)
  await Promise.all([child.dispose(), child.dispose()])
  expect((await child.result).stopReason).toBe('aborted')
  expect(await launch.mock.results[0].value.waitForExit()).toBe(true)
  expect(existsSync(dirname(socket))).toBe(false)
})
