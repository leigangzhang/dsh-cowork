import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { createServer, createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { once } from 'node:events'

const START_MS = 10_000
const FINISH_MS = 10_000
const PEER_MS = 1_000
const MAX_PEERS = 4
const MAX_FRAME_BYTES = 256
const MAX_PATH_BYTES = 103
const SOCKET = 'DSH_LIVE_RUNNER_SOCKET'
const ATTEMPT = 'DSH_LIVE_RUNNER_ATTEMPT'
const GATE = 'test-e2e-live'
const FAILURE = 'live runner connection interrupted'

export function isLiveEntry(gate) {
  return gate.id === GATE && gate.command === 'npm' && gate.args.length === 2
    && gate.args[0] === 'run' && gate.args[1] === 'test:e2e:live'
}

export function setLiveEnvironment(env, endpoint) {
  delete env[SOCKET]
  delete env[ATTEMPT]
  if (endpoint) Object.assign(env, endpoint.environment)
}

function validatePath(path) {
  if (!isAbsolute(path) || normalize(path) !== path || path.includes('\0') || Buffer.byteLength(path) > MAX_PATH_BYTES) {
    throw new Error('invalid live runner socket path')
  }
}

function frame(attempt, type) {
  return `1 ${attempt} ${type}\n`
}

function readFrames(socket, receive, fail) {
  let partial = ''
  socket.on('error', fail)
  socket.on('data', data => {
    for (const byte of data) {
      if (byte === 10) {
        const message = partial
        partial = ''
        if (!receive(message)) return fail()
      } else if (byte < 32 || byte > 126 || partial.length >= MAX_FRAME_BYTES - 1) {
        return fail()
      } else partial += String.fromCharCode(byte)
    }
  })
  socket.on('end', () => {
    if (partial.length > 0) fail()
  })
}

function matches(message, attempt, type) {
  return message === frame(attempt, type).trimEnd()
}

/** The runner owns the listener and the only peer allowed to authorize completion. */
export async function prepareLiveEndpoint(signal, deadline = Infinity) {
  const expires = Math.min(deadline, performance.now() + START_MS)
  const directory = mkdtempSync(join(tmpdir(), 'live-'))
  const path = join(directory, 'watch')
  const attempt = randomUUID()
  const sockets = new Set()
  let peer
  let state = 'HELLO'
  let receipt
  let failed = false
  let onFailure
  let ended
  let closing
  let timer
  const server = createServer(socket => {
    if (peer || sockets.size >= MAX_PEERS) return socket.destroy()
    sockets.add(socket)
    const wait = setTimeout(() => socket.destroy(), PEER_MS)
    socket.once('close', () => {
      clearTimeout(wait)
      sockets.delete(socket)
      if (socket === peer && state !== 'EOF') fail()
    })
    socket.on('end', () => {
      if (socket !== peer) return
      if (state === 'END') state = 'EOF'
      else fail()
    })
    readFrames(socket, message => {
      if (peer && peer !== socket) return false
      const expected = state === 'RECEIVED' ? `RECEIVED ${receipt}` : state
      if (!matches(message, attempt, expected)) return false
      if (state === 'HELLO') {
        peer = socket
        ended = once(socket, 'close').catch(fail)
        clearTimeout(wait)
        state = 'READY'
        socket.write(frame(attempt, 'ACK'))
      } else if (state === 'READY') {
        if (performance.now() >= expires) return false
        clearTimeout(timer)
        state = 'DONE'
        socket.write(frame(attempt, 'GO'))
      } else if (state === 'DONE') {
        state = 'RECEIVED'
        timer = setTimeout(fail, FINISH_MS)
        receipt = randomUUID()
        socket.write(frame(attempt, `CONFIRM ${receipt}`))
      } else if (state === 'RECEIVED') state = 'END'
      else return false
      return true
    }, () => {
      if (socket === peer) fail()
      socket.destroy()
    })
  })
  const fail = () => {
    if (failed || closing) return
    failed = true
    onFailure?.()
    peer?.destroy()
  }
  const close = () => {
    if (closing) return closing
    clearTimeout(timer)
    signal.removeEventListener('abort', fail)
    for (const socket of sockets) socket.destroy()
    closing = new Promise((resolve, reject) => {
      const release = error => {
        if (error) return reject(error)
        try {
          rmdirSync(directory)
          resolve()
        } catch (cause) { reject(cause) }
      }
      if (server.listening) server.close(release)
      else release()
    })
    return closing
  }
  server.on('error', fail)
  signal.addEventListener('abort', fail, { once: true })
  try {
    validatePath(path)
    signal.throwIfAborted()
    timer = setTimeout(fail, Math.max(0, expires - performance.now()))
    server.listen(path)
    await once(server, 'listening', { signal })
    if (failed || performance.now() >= expires) throw new Error(FAILURE)
    return {
      environment: { [SOCKET]: path, [ATTEMPT]: attempt },
      checkStartup() {
        signal.throwIfAborted()
        if (failed || closing || performance.now() >= expires) throw new Error('live startup deadline exceeded')
      },
      attach(cancel) {
        onFailure = cancel
        if (failed || performance.now() >= expires) cancel()
      },
      waitForEnd() {
        if (['RECEIVED', 'END'].includes(state) && !failed) return ended
        return Promise.resolve()
      },
      get completed() { return !failed && state === 'EOF' },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Keep the cancellation handler installed until publication and final confirmation. */
export async function connectLiveRunner(signal, cancel, env = process.env) {
  const path = env[SOCKET]
  const attempt = env[ATTEMPT]
  setLiveEnvironment(env)
  if (env.DSH_GATE_ID !== GATE) return null
  if (typeof path !== 'string' || !/^[a-f0-9-]{36}$/u.test(attempt)) throw new Error(FAILURE)
  validatePath(path)
  signal.throwIfAborted()
  const socket = createConnection(path)
  let state = 'ACK'
  const fail = () => {
    socket.destroy()
    cancel()
  }
  const wait = async (event, ms) => {
    const timer = setTimeout(fail, ms)
    try { await once(socket, event, { signal }) }
    finally { clearTimeout(timer) }
  }
  socket.on('close', () => { if (state !== 'END') fail() })
  socket.on('end', () => { if (state !== 'END') fail() })
  readFrames(socket, message => {
    if (state === 'CONFIRM') {
      const [version, id, type, receipt] = message.split(' ')
      if (version !== '1' || id !== attempt || type !== state || !/^[a-f0-9-]{36}$/u.test(receipt)) return false
      if (!matches(message, attempt, `CONFIRM ${receipt}`)) return false
      state = 'END'
      socket.end(frame(attempt, `RECEIVED ${receipt}`))
      return true
    }
    if (!matches(message, attempt, state)) return false
    if (state === 'ACK') {
      state = 'GO'
      socket.write(frame(attempt, 'READY'))
    } else if (state === 'GO') {
      state = 'RUNNING'
      socket.emit('live-go')
    } else return false
    return true
  }, fail)
  socket.once('connect', () => socket.write(frame(attempt, 'HELLO')))
  signal.addEventListener('abort', () => socket.destroy(), { once: true })
  await wait('live-go', START_MS)
  return {
    async finish() {
      signal.throwIfAborted()
      state = 'CONFIRM'
      socket.write(frame(attempt, 'DONE'))
      await wait('close', FINISH_MS)
      signal.throwIfAborted()
    },
  }
}

/** Both pipes can fail independently of EOF. Cleanup must never depend on a writable log. */
export function watchLiveOutput(cancel, streams = [process.stdout, process.stderr]) {
  const failed = new Set()
  function error(stream) {
    failed.add(stream)
    cancel()
  }
  for (const stream of streams) stream.on('error', () => error(stream))
  return stream => !failed.has(stream)
}
