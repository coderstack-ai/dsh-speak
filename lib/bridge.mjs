// dsh-speak — the bridge between an agent tool call and the open web page.
//
// The Host cannot play sound: a sound card is selected per browser page
// (`HTMLMediaElement.setSinkId`), and the audio graph lives in the renderer. So
// every audio operation is a command queued here and pulled by the page over the
// loopback API, which reports the result back. Nothing in this module imports a
// DSH package, so a linked directory install works unchanged.

import { randomBytes } from 'node:crypto'

/** A command older than this never plays late: stale audio is worse than silence. */
const COMMAND_TTL_MS = 30_000

/** Upper bound on registered media entries; the ids are per play call. */
const MEDIA_LIMIT = 64

let counter = 0

/** Short, collision-resistant id for one command or one media registration. */
function mint(prefix) {
  counter += 1
  return `${prefix}${counter.toString(36)}${randomBytes(4).toString('hex')}`
}

/**
 * @param options bridge tuning
 * @param options.pollWaitMs how long one idle poll is held open
 * @param options.resultTimeoutMs how long a caller waits for the page to answer
 * @param options.logger the plugin logger, when the loader provided one
 */
export function createBridge(options = {}) {
  const pollWaitMs = Math.max(1000, Number(options.pollWaitMs) || 20_000)
  const resultTimeoutMs = Math.max(1000, Number(options.resultTimeoutMs) || 15_000)
  const logger = options.logger

  /** @type {{ id: string, op: string, payload: object, at: number }[]} */
  const queue = []
  /** @type {{ resolve: (value: object) => void, res: object, timer: NodeJS.Timeout, at: number }[]} */
  const waiters = []
  /** @type {Map<string, { resolve: (value: object) => void, timer: NodeJS.Timeout }>} */
  const results = new Map()
  /** @type {Map<string, { path: string, mime: string, size: number, name: string, at: number }>} */
  const media = new Map()
  /** Last state a page reported: devices, selected sink, sink support, playback. */
  let pageState = null
  let pageSeenAt = 0
  let lastPollAt = 0
  /** Every page that talked to us: the newest instance owns the command queue. */
  const clients = new Map()

  function warn(message) {
    try {
      logger?.warn?.(`dsh-speak: ${message}`)
    } catch {
      // A logger that throws must not break playback.
    }
  }

  /** Drop queued commands no page could have picked up in time. */
  function prune(cutoff = Date.now() - COMMAND_TTL_MS) {
    while (queue.length > 0 && queue[0].at < cutoff) queue.shift()
  }

  /** Hand the head of the queue to a waiting poll, if both exist. */
  function flush() {
    prune()
    while (waiters.length > 0 && queue.length > 0) {
      const waiter = waiters.shift()
      if (!waiter) return
      clearTimeout(waiter.timer)
      const commands = queue.splice(0, 1)
      waiter.resolve({ ok: true, cmds: commands })
    }
  }

  /**
   * Queue one command and resolve with the page's result.
   * @param op command name the page implements
   * @param payload command fields
   * @param settings `signal` aborts the wait, `timeoutMs` overrides the wait budget,
   *   `detached` queues without waiting for an answer
   */
  async function call(op, payload = {}, settings = {}) {
    const command = { id: mint('c'), op, payload, at: Date.now() }
    if (settings.detached === true) {
      queue.push(command)
      flush()
      return { accepted: true, id: command.id, answered: false }
    }
    const answer = new Promise((resolve) => {
      const timer = setTimeout(() => {
        results.delete(command.id)
        const at = queue.indexOf(command)
        if (at !== -1) queue.splice(at, 1)
        resolve({ ok: false, error: `页面在 ${Math.round((settings.timeoutMs ?? resultTimeoutMs) / 1000)} 秒内没有响应`, timedOut: true })
      }, settings.timeoutMs ?? resultTimeoutMs)
      timer.unref?.()
      results.set(command.id, { resolve, timer })
    })
    const { signal } = settings
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) {
        results.delete(command.id)
        return { ok: false, error: '已取消', aborted: true }
      }
      signal.addEventListener('abort', () => {
        const entry = results.get(command.id)
        if (!entry) return
        clearTimeout(entry.timer)
        results.delete(command.id)
        entry.resolve({ ok: false, error: '已取消', aborted: true })
      }, { once: true })
    }
    queue.push(command)
    flush()
    return answer
  }

  /**
   * Hold one page poll open until a command arrives or the wait expires.
   * @param waitMs how long to hold this poll
   * @param clientId the polling page instance
   * @param bootAt when that instance loaded this module
   */
  function poll(waitMs = pollWaitMs, clientId = null, bootAt = 0) {
    lastPollAt = Date.now()
    touchClient(clientId, bootAt)
    if (clientId) {
      const own = owner()
      if (own !== null && own !== clientId) return idleAnswer(waitMs)
    }
    prune()
    if (queue.length > 0) return Promise.resolve({ ok: true, cmds: queue.splice(0, 1) })
    const budget = Math.min(Math.max(1000, Number(waitMs) || pollWaitMs), pollWaitMs)
    return new Promise((resolve) => {
      const waiter = { resolve, res: null, at: Date.now(), timer: null }
      waiter.timer = setTimeout(() => {
        const at = waiters.indexOf(waiter)
        if (at !== -1) waiters.splice(at, 1)
        resolve({ ok: true, cmds: [], idle: true })
      }, budget)
      waiter.timer.unref?.()
      waiters.push(waiter)
    })
  }

  /** Leave the queue and every pending waiter alone: the page is going away. */
  function dropWaiter(waiterLike) {
    const at = waiters.indexOf(waiterLike)
    if (at !== -1) waiters.splice(at, 1)
  }

  /**
   * Record what the page reported.
   * @param report a `state` report: devices, selected, sink support, playback
   * @param clientId the reporting page
   */
  function noteState(report, clientId) {
    pageState = { ...(report && typeof report === 'object' ? report : {}) }
    pageSeenAt = Date.now()
    pageState.clientId = clientId ?? pageState.clientId ?? null
    pageState.updatedAt = pageSeenAt
    if (clientId) touchClient(clientId, Number(report?.boot) || 0)
  }

  /** Note that a page polled, without replacing the state it last reported. */
  function noteSeen() {
    if (pageState !== null) pageSeenAt = Date.now()
  }

  /** Record one page instance and when it was last heard from. */
  function touchClient(clientId, bootAt) {
    if (!clientId) return
    const previous = clients.get(clientId)
    clients.set(clientId, {
      bootAt: Number.isFinite(bootAt) && bootAt > 0 ? bootAt : (previous?.bootAt ?? Date.now()),
      seenAt: Date.now(),
    })
    if (clients.size > 32) {
      const stale = [...clients.entries()]
        .filter(([, info]) => Date.now() - info.seenAt > 120_000)
        .sort((a, b) => a[1].seenAt - b[1].seenAt)
      for (const [id] of stale.slice(0, clients.size - 32)) clients.delete(id)
    }
  }

  /**
   * The instance that may take commands: the newest page still talking to us.
   * A live plugin toggle can leave an older module instance polling, and the old
   * engine must not answer for the new page.
   */
  function owner() {
    let best = null
    for (const [id, info] of clients) {
      if (Date.now() - info.seenAt > 45_000) continue
      if (best === null || info.bootAt > best.bootAt) best = { id, bootAt: info.bootAt }
    }
    return best === null ? null : best.id
  }

  /** Answer a non-owner page immediately-ish, so it neither idles nor spins. */
  function idleAnswer(waitMs) {
    const hold = Math.min(3000, Math.max(1000, Number(waitMs) || 3000))
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true, cmds: [], inactive: true }), hold)
      timer.unref?.()
    })
  }

  /**
   * Resolve the pending call a page answered.
   * @param report `{ cmdId, ok, data, error }`
   */
  function settle(report) {
    const cmdId = String(report?.cmdId ?? '')
    const entry = results.get(cmdId)
    if (!entry) return { ok: false, error: `unknown command ${cmdId || '(empty)'}` }
    clearTimeout(entry.timer)
    results.delete(cmdId)
    entry.resolve({
      ok: report.ok !== false,
      ...(report.data && typeof report.data === 'object' ? report.data : {}),
      ...(report.error ? { error: String(report.error) } : {}),
    })
    return { ok: true }
  }

  /** Register a file for `<audio src>` streaming; ids keep the path out of the URL. */
  function registerMedia(path, mime, size, name) {
    pruneMedia()
    const id = mint('m')
    media.set(id, { path, mime, size, name, at: Date.now() })
    return id
  }

  function pruneMedia() {
    if (media.size < MEDIA_LIMIT) return
    const entries = [...media.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const [id] of entries.slice(0, media.size - MEDIA_LIMIT + 1)) media.delete(id)
  }

  /** The media entry behind one id, or undefined. */
  function mediaOf(id) {
    return media.get(id)
  }

  /** How the bridge looks to a tool call, without waiting for a round trip. */
  function snapshot() {
    // A page that is polling is reachable even before it reported a state (a
    // restarted Host starts with no state, while the page keeps polling).
    const stateFresh = pageState !== null && Date.now() - pageSeenAt < 60_000
    const polling = lastPollAt > 0 && Date.now() - lastPollAt < 45_000
    return {
      connected: stateFresh || polling,
      pageSeenMsAgo: pageState === null ? null : Date.now() - pageSeenAt,
      lastPollMsAgo: lastPollAt === 0 ? null : Date.now() - lastPollAt,
      queuedCommands: queue.length,
      waitingPolls: waiters.length,
      waitingPollAgesMs: waiters.map((waiter) => Date.now() - waiter.at),
      owner: owner(),
      nextPollWaitMs: pollWaitMs,
      state: pageState,
    }
  }

  /** Release every pending promise; used when the plugin unloads. */
  function dispose() {
    for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer)
    for (const [id, entry] of results) {
      clearTimeout(entry.timer)
      results.delete(id)
      entry.resolve({ ok: false, error: '插件已卸载', aborted: true })
    }
    queue.length = 0
  }

  return {
    call, poll, dropWaiter, noteState, noteSeen, settle, registerMedia, mediaOf,
    snapshot, dispose, prune, warn, owner, touchClient,
  }
}
