export const maxBytes = 2_000_000
type Stage = 'request' | 'launch' | 'initialize' | 'session' | 'prompt' | 'close'
type Category = 'invalid' | 'process' | 'timeout' | 'cancelled' | 'protocol' | 'permission' | 'model' | 'rpc' | 'auth'

export class Failure extends Error {
  constructor(stage: Stage, category: Category) {
    const hint = category === 'auth' ? ' See README (grok login).' : ''
    super(`Grok Build (stage: ${stage}, category: ${category})${hint}`)
  }
}

export function isModel(value: unknown): value is string {
  return typeof value === 'string' && /^grok-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(value)
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const metadata = new Set(['available_commands_update', 'usage_update', 'session_info_update', 'current_mode_update'])
const ignored = new Set(['agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'])

/** A single ordered exchange. Only the session/new reply can select the session and model. */
export class GrokAcp {
  stage: Stage = 'initialize'
  private sessionId?: string
  private message = ''
  private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  private pending = ''
  private received = 0

  constructor(
    private readonly cwd: string,
    private readonly text: string,
    private readonly model: string | undefined,
    private readonly write: (line: string) => void,
    private readonly ready: () => void,
    private readonly complete: () => void,
  ) {}

  private send(frame: object) {
    const line = JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'
    if (Buffer.byteLength(line) > maxBytes) throw new Failure(this.stage, 'protocol')
    this.write(line)
  }

  start() {
    this.send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
  }

  receive(chunk: Buffer) {
    // Bound the whole stream, including metadata, incomplete lines and accumulated text.
    this.received += chunk.length
    if (this.received > maxBytes) throw new Failure(this.stage, 'protocol')
    const lines = this.decoder.decode(chunk, { stream: true }).split('\n')
    lines[0] = this.pending + lines[0]
    this.pending = lines.pop()!
    for (const line of lines) {
      const body = line.endsWith('\r') ? line.slice(0, -1) : line
      if (body.includes('\r')) throw new Failure(this.stage, 'protocol')
      this.frame(JSON.parse(body))
    }
  }

  finish() {
    if (this.pending || this.decoder.decode() || this.stage !== 'close') throw new Failure(this.stage, 'protocol')
    return this.message
  }

  private frame(frame: unknown) {
    const invalid = new Failure(this.stage, 'protocol')
    if (!object(frame) || frame.jsonrpc !== '2.0') throw invalid
    const { method, id, params, result, error } = frame
    if ('method' in frame) {
      if (typeof method !== 'string' || 'result' in frame || 'error' in frame) throw invalid
      if (method === 'session/request_permission') {
        if (typeof id === 'string' || Number.isSafeInteger(id)) {
          this.send({ id, result: { outcome: { outcome: 'cancelled' } } })
        }
        throw new Failure(this.stage, 'permission')
      }
      if ('id' in frame) throw invalid
      if (method.startsWith('_x.ai/')) return
      if (method !== 'session/update' || !object(params) || !object(params.update)) throw invalid
      const { sessionId, update } = params
      if (typeof sessionId !== 'string' || !sessionId.trim() ||
          (this.sessionId !== undefined && sessionId !== this.sessionId)) throw invalid
      const kind = update.sessionUpdate
      if (typeof kind !== 'string') throw invalid
      // Grok may send the available commands before replying to session/new.
      if (this.stage === 'session' && metadata.has(kind)) {
        this.sessionId = sessionId
        return
      }
      if (this.stage !== 'prompt') throw invalid
      if (metadata.has(kind) || ignored.has(kind)) return
      const content = update.content
      if (kind !== 'agent_message_chunk' || !object(content) ||
          content.type !== 'text' || typeof content.text !== 'string') throw invalid
      this.message += content.text
      return
    }

    const expected = this.stage === 'initialize' ? 1 : this.stage === 'session' ? 2 : 3
    if (this.stage === 'close' || id !== expected || 'params' in frame) throw invalid
    if ('error' in frame) {
      if ('result' in frame || !object(error) || typeof error.message !== 'string' ||
          !Number.isInteger(error.code)) throw invalid
      const auth = error.code === -32000 || error.code === 401 ||
        /authenticat|unauthori[sz]ed|\b401\b|log[ -]?in|sign[ -]?in|invalid token/i.test(error.message)
      throw new Failure(this.stage, auth ? 'auth' : 'rpc')
    }
    if (!object(result)) throw invalid
    if (this.stage === 'initialize') {
      if (result.protocolVersion !== 1) throw invalid
      this.stage = 'session'
      this.send({ id: 2, method: 'session/new', params: { cwd: this.cwd, mcpServers: [] } })
    } else if (this.stage === 'session') {
      const { sessionId, models } = result
      if (typeof sessionId !== 'string' || !sessionId.trim() ||
          (this.sessionId !== undefined && sessionId !== this.sessionId)) throw invalid
      if (!object(models) || !isModel(models.currentModelId) ||
          (this.model !== undefined && models.currentModelId !== this.model)) throw new Failure('session', 'model')
      this.sessionId = sessionId
      this.stage = 'prompt'
      this.send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: this.text }] } })
      this.ready()
    } else {
      if (result.stopReason !== 'end_turn' || !this.message.trim()) throw invalid
      this.stage = 'close'
      this.complete()
    }
  }
}
