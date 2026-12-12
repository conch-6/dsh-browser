/**
 * WebSocket client for the DSH remote carrier.
 *
 * Deliberately implements the same surface as NativeBrowserClient
 * (status / onEvent / connect / request / dispose) so ExtensionBrowserViewHost
 * can drive a paired phone Edge extension over the server relay without any
 * change to the provider or tool layer.
 *
 * Transport: the extension connects to the server relay first and authenticates
 * with a pairing code; this client speaks to the relay over loopback HTTP /rpc.
 *
 * `status()` is a synchronous read, so it can only report what the last probe
 * saw. Probing therefore runs on its own (immediately at construction, on a
 * timer, and on demand when the cached answer is old) instead of waiting for the
 * first command: the relay knows the phone is online, and the panel must not
 * claim "not connected" merely because nothing has been sent yet.
 */
import { request as httpRequest } from 'node:http'

const CONNECT_TIMEOUT_MS = 8_000
const REQUEST_TIMEOUT_MS = 60_000
/** How long a cached connectivity answer stays believable before status() re-probes. */
const STALE_MS = 5_000
/** Background refresh cadence, so a phone that drops off is noticed without a command. */
const POLL_MS = 15_000

/** Resolve the relay local RPC endpoint from environment or the standard config. */
function readEndpoint() {
  const fromEnv = process.env.DSH_REMOTE_RPC
  if (fromEnv) return fromEnv
  return `http://127.0.0.1:8901/rpc`
}

export class RemoteBrowserClient {
  #listeners = new Set()
  #disposed = false
  #connected = false
  #device = 'phone-edge'
  #rpcUrl
  /** When the last probe finished; 0 means "never probed". */
  #probedAt = 0
  /** The in-flight probe, so concurrent callers share one request. */
  #probing = null
  #timer = null

  constructor(browser = 'edge') {
    this.browser = browser
    this.#rpcUrl = readEndpoint()
    // Learn the real state now rather than on the first browser command: the panel reads
    // status() before anything else, and a synchronous read cannot do its own I/O.
    void this.probe()
    this.#timer = setInterval(() => { void this.probe() }, POLL_MS)
    this.#timer.unref?.()
  }

  status() {
    if (!this.#disposed && Date.now() - this.#probedAt > STALE_MS) void this.probe()
    return {
      state: this.#connected ? 'connected' : 'not-connected',
      connected: this.#connected,
      browser: this.browser,
      profile: this.#device,
      connectionId: 'remote-pair',
      epoch: 'remote',
      detail: this.#connected
        ? `Connected to phone ${this.browser} via remote relay`
        : 'Phone Edge extension is not connected to the remote relay',
    }
  }

  onEvent(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Ask the relay whether the phone is on the other end, and adopt the answer.
   *
   * A relay that answers "no link" is authoritative and flips the state to disconnected.
   * A probe that merely times out or cannot reach the relay proves nothing — the phone may
   * have been busy — so it leaves the previous answer alone instead of reporting a false
   * "not connected" the next command would immediately contradict.
   */
  async probe() {
    if (this.#disposed) return false
    if (this.#probing !== null) return this.#probing
    this.#probing = (async () => {
      try {
        const answer = await this.#rpc({ op: 'hello' }, CONNECT_TIMEOUT_MS)
        this.#probedAt = Date.now()
        if (answer && answer.ok === true) {
          this.#connected = true
          // The relay wraps the extension's own answer: { ok, value: { ok, device, caps } }.
          this.#device = answer.value?.device || answer.device || this.#device
          return true
        }
        // The relay answered and refused: there really is no paired phone on the link.
        this.#connected = false
        return false
      } catch {
        return this.#connected
      } finally {
        this.#probing = null
      }
    })()
    return this.#probing
  }

  async connect() {
    if (this.#disposed) throw Error('remote carrier was released')
    if (this.#connected) return
    if (!(await this.probe())) throw Error('remote relay unavailable: the phone Edge extension is not connected')
  }

  #rpc(payload, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify(payload))
      let done = false
      const finish = (error, value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        error ? reject(error) : resolve(value)
      }
      const timer = setTimeout(() => finish(Error('remote relay request timed out')), timeoutMs)
      let url
      try { url = new URL(this.#rpcUrl) } catch (error) { return finish(error) }
      const req = httpRequest({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks).toString()
            finish(null, text ? JSON.parse(text) : undefined)
          } catch (error) { finish(error) }
        })
      })
      req.on('error', error => finish(error))
      req.write(body)
      req.end()
    })
  }

  async request(operation) {
    await this.connect()
    const answer = await this.#rpc({ op: 'cdp', operation })
    if (!answer || answer.ok !== true) {
      // A refused operation means the link is gone (the phone's service worker died and the
      // relay dropped it); a real CDP error does not. Only the former changes the state.
      if (/未连接|not connected|not paired/i.test(String(answer?.error))) this.#connected = false
      throw Error(answer?.error || 'remote operation failed')
    }
    return answer.value
  }

  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.#connected = false
    if (this.#timer !== null) clearInterval(this.#timer)
    this.#timer = null
    this.#listeners.clear()
  }
}
