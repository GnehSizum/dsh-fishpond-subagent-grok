import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  assertUsableCwd, settleRunResult, subprocessRunHandle,
  type ResolvedSubagentStartRequest, type SubagentRun,
} from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { Failure, GrokAcp, maxBytes } from './acp.ts'
import type { RunConfig } from './index.ts'

function argumentsFor(config: RunConfig, directory: string) {
  return [
    '--sandbox', config.sandbox, '--permission-mode', 'bypassPermissions',
    ...(config.webSearch ? [] : ['--disable-web-search']),
    '--no-subagents',
    ...(config.model ? ['--model', config.model] : []),
    ...(config.reasoningEffort ? ['--reasoning-effort', config.reasoningEffort] : []),
    'agent', '--no-leader', 'stdio', '--leader-socket', join(directory, 'leader.sock'),
  ]
}

function task({ cwd, prompt }: ResolvedSubagentStartRequest) {
  try {
    assertUsableCwd('Grok Build', 'cwd', cwd)
    if (!Array.isArray(prompt) || !prompt.length) throw Error()
    const parts: string[] = []
    for (const block of prompt) {
      if (block.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) throw Error()
      parts.push(block.text)
    }
    const text = parts.join('\n')
    if (Buffer.byteLength(text) > maxBytes) throw Error()
    return text
  } catch {
    throw new Failure('request', 'invalid')
  }
}

export async function startGrokRun(
  request: ResolvedSubagentStartRequest, config: RunConfig,
  subprocess: Pick<SubprocessRuntime, 'resolveExecutable' | 'spawn'>,
): Promise<SubagentRun> {
  const { signal, cwd } = request
  if (signal.aborted) throw new Failure('request', 'cancelled')
  const text = task(request)
  const controller = new AbortController()
  const cancel = () => controller.abort('cancelled')
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort('timeout'), config.timeoutMs)
  const ready = Promise.withResolvers<void>()
  const terminal = Promise.withResolvers<void>()
  let failure: Failure | undefined
  let cleanupFailure: Failure | undefined
  let child: SubprocessHandle | undefined
  let directory: string | undefined

  function fail(error: Failure) {
    failure ??= error
    terminal.resolve()
  }

  const acp = new GrokAcp(cwd, text, config.model, line => {
    if (!child?.stdin) throw new Failure(acp.stage, 'process')
    try { child.stdin.write(line) } catch { throw new Failure(acp.stage, 'process') }
  }, ready.resolve, terminal.resolve)
  const receive = (chunk: Buffer) => {
    if (failure) return
    try { acp.receive(chunk) }
    catch (error) { fail(error instanceof Failure ? error : new Failure(acp.stage, 'protocol')) }
  }
  const ioFailure = () => fail(new Failure(acp.stage, 'process'))
  const ended = () => {
    if (acp.stage !== 'close') ioFailure()
  }
  const interrupt = () => fail(new Failure(child ? acp.stage : 'launch', controller.signal.reason))
  controller.signal.addEventListener('abort', interrupt, { once: true })

  async function execute() {
    const { DSH_FISHPOND_SUBAGENT_GROK_BIN: override, ...env } = config.env
    const command = override ?? process.env.DSH_FISHPOND_SUBAGENT_GROK_BIN ?? 'grok'
    // A stalled filesystem lookup need not observe abort until its next I/O completes.
    const bin = await Promise.race([
      subprocess.resolveExecutable(command, env, controller.signal),
      terminal.promise,
    ])
    controller.signal.throwIfAborted()
    if (!bin) throw new Failure('launch', 'process')
    directory = mkdtempSync(resolve(tmpdir(), 'grok-'))
    child = subprocess.spawn({
      argv: [bin, ...argumentsFor(config, directory)], cwd, env, graceMs: 3000,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    })
    void child.done.then(ended, ioFailure)
    child.stdin?.on('error', ioFailure)
    child.stderr?.on('error', ioFailure).resume()
    child.stdout?.on('error', ioFailure).on('end', ended).on('data', receive)
    if (!child.stdout) ioFailure()
    else if (!failure) acp.start()
    await terminal.promise
  }

  async function cleanup() {
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', interrupt)
    try {
      if (child) {
        try { child.stdin?.end() } catch { /* The pipe may already be closed. */ }
        // A stdio server may outlive end_turn. Terminate the whole managed range,
        // keeping the decoder attached until queued stdout has drained.
        child.terminate()
        if (!await child.waitForExit()) throw Error()
        await child.done.catch(ioFailure)
      }
    } finally {
      child?.stdin?.off('error', ioFailure)
      child?.stderr?.off('error', ioFailure)
      child?.stdout?.off('error', ioFailure).off('end', ended).off('data', receive)
      if (directory) rmSync(directory, { recursive: true, force: true })
    }
  }

  const result = settleRunResult({
    signal, onAbort: cancel,
    cancelled: () => controller.signal.reason === 'cancelled',
    collectOutput: () => [],
    collectDiagnostic: () => (cleanupFailure ?? failure)?.message,
    async attempt() {
      try {
        await execute()
      } catch (error) {
        fail(error instanceof Failure ? error : new Failure('launch', controller.signal.reason ?? 'process'))
      } finally {
        try { await cleanup() }
        catch { cleanupFailure = new Failure('close', 'process') }
      }
      if (cleanupFailure || failure) throw cleanupFailure ?? failure
      try {
        return { stopReason: 'completed', output: [{ type: 'text', text: acp.finish() }] }
      } catch {
        failure = new Failure(acp.stage, 'protocol')
        throw failure
      }
    },
  })
  // A startup failure is not observable until all partially acquired resources are released.
  void result.then(() => ready.reject(cleanupFailure ?? failure))
  await ready.promise
  if (signal.aborted) {
    await result
    throw cleanupFailure ?? new Failure('prompt', 'cancelled')
  }
  return subprocessRunHandle({
    id: brandString<SubagentRun['id']>(randomUUID()),
    result, signal, onAbort: cancel, requestCancel: cancel,
    teardown: async () => {
      await result
      if (cleanupFailure) throw cleanupFailure
    },
  })
}
