/**
 * The bookkeeping behind the plugin, kept free of OpenCode so it can be tested on its own.
 *
 * A slot is held by a child session (a subagent) while it works. Each slot belongs to a pool: one pool for
 * everything (scope "all"), or one pool per top-level session (scope "session"). New subagents wait in a
 * first-in, first-out queue until their pool has a free slot.
 */

export interface Ticket {
  /** How long the call waited for its slot, in milliseconds. */
  readonly waited: number
  /** The pool size when the call was let through, so the tool result can say why it waited. */
  readonly busy: number
  /** Hands the slot to the child session the call started (or continued). */
  claim(sessionID: string): void
  /** Gives the slot back when the call failed before any child started. */
  release(): void
}

interface Reservation {
  readonly pool: string
  readonly requester: string
  /** Marks the ticket as settled when its child turns up before the call returns. */
  readonly settle: () => void
}

interface Waiter {
  readonly pool: string
  readonly requester: string
  readonly since: number
  readonly resolve: (ticket: Ticket) => void
  readonly reject: (error: unknown) => void
  readonly cleanup: () => void
}

/** How long a claimed child may take to report that it started before its slot is freed anyway. */
export const START_GRACE_MS = 120_000

export class AbortedError extends Error {
  constructor() {
    super("Stopped while waiting for a free subagent slot.")
    this.name = "AbortError"
  }
}

export class Limiter {
  /** Child sessions holding a slot, by session ID, with the pool they count against. */
  private readonly busy = new Map<string, string>()
  /** Children that have been seen working (an execution started), as opposed to only claimed. */
  private readonly confirmed = new Set<string>()
  /** Slots handed to calls whose child is not known yet, with the session that asked for them. */
  private readonly reserved = new Map<symbol, Reservation>()
  private readonly waiting: Waiter[] = []
  /** When each session last started and stopped working, to settle a claim that arrives after the fact. */
  private readonly startedAt = new Map<string, number>()
  private readonly endedAt = new Map<string, number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  private readonly now: () => number
  private readonly onChange: (event: string, detail: Record<string, unknown>) => void
  private readonly startGraceMs: number

  constructor(
    readonly max: number,
    options: {
      readonly now?: () => number
      readonly onChange?: (event: string, detail: Record<string, unknown>) => void
      readonly startGraceMs?: number
    } = {},
  ) {
    if (!Number.isInteger(max) || max < 1) throw new Error(`max must be a whole number of at least 1, got ${max}`)
    this.now = options.now ?? Date.now
    this.onChange = options.onChange ?? (() => {})
    this.startGraceMs = options.startGraceMs ?? START_GRACE_MS
  }

  /** Slots in use in a pool: working children plus calls that were let through but have no child yet. */
  inUse(pool: string) {
    let count = 0
    for (const value of this.busy.values()) if (value === pool) count++
    for (const value of this.reserved.values()) if (value.pool === pool) count++
    return count
  }

  /** Number of calls waiting for a slot in a pool. */
  queued(pool?: string) {
    return pool === undefined ? this.waiting.length : this.waiting.filter((waiter) => waiter.pool === pool).length
  }

  isBusy(sessionID: string) {
    return this.busy.has(sessionID)
  }

  /**
   * Waits for a free slot in `pool`. `requester` is the session that asked for the subagent; when it is itself a
   * subagent holding a slot, the deadlock check below knows it is blocked.
   */
  acquire(pool: string, requester: string, signal?: AbortSignal): Promise<Ticket> {
    if (signal?.aborted) return Promise.reject(new AbortedError())
    const since = this.now()
    if (!this.waiting.some((waiter) => waiter.pool === pool) && this.inUse(pool) < this.max)
      return Promise.resolve(this.admit(pool, requester, since))
    return new Promise<Ticket>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiting.indexOf(waiter)
        if (index === -1) return
        this.waiting.splice(index, 1)
        this.onChange("cancelled", { pool, requester })
        reject(new AbortedError())
        // A cancelled call may have been the one holding a deadlock open.
        this.pump()
      }
      const waiter: Waiter = {
        pool,
        requester,
        since,
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      this.waiting.push(waiter)
      this.onChange("queued", { pool, requester, inUse: this.inUse(pool), queued: this.queued(pool) })
      // Joining the queue can complete a deadlock (every slot held by a session that is now waiting).
      this.pump()
    })
  }

  /**
   * A child session started working. Children the plugin did not let through (follow-ups, re-wakes) count too.
   * When the child's parent holds a slot that was let through but has no child yet, the child takes that slot
   * instead of a second one, so a child that starts before its call returns is not counted twice.
   */
  started(sessionID: string, pool: string, parentID?: string) {
    this.startedAt.set(sessionID, this.now())
    this.confirmed.add(sessionID)
    this.clearTimer(sessionID)
    if (this.busy.has(sessionID)) return
    if (parentID !== undefined)
      for (const [token, reservation] of this.reserved)
        if (reservation.pool === pool && reservation.requester === parentID) {
          this.reserved.delete(token)
          reservation.settle()
          break
        }
    this.busy.set(sessionID, pool)
    this.onChange("started", { sessionID, pool, inUse: this.inUse(pool) })
  }

  /** A child session stopped working (finished, failed, was stopped or deleted). */
  ended(sessionID: string) {
    this.endedAt.set(sessionID, this.now())
    this.confirmed.delete(sessionID)
    this.clearTimer(sessionID)
    const pool = this.busy.get(sessionID)
    if (pool === undefined) return
    this.busy.delete(sessionID)
    this.onChange("ended", { sessionID, pool, inUse: this.inUse(pool) })
    this.pump()
  }

  /** Drops every waiter and timer, rejecting the waiters, for when the plugin is unloaded. */
  dispose() {
    for (const waiter of this.waiting.splice(0)) {
      waiter.cleanup()
      waiter.reject(new AbortedError())
    }
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private admit(pool: string, requester: string, since: number): Ticket {
    const token = Symbol("slot")
    let settled = false
    this.reserved.set(token, { pool, requester, settle: () => (settled = true) })
    const admittedAt = this.now()
    const waited = admittedAt - since
    const busy = this.inUse(pool) - 1
    this.onChange("admitted", { pool, waited, inUse: this.inUse(pool) })
    return {
      waited,
      busy,
      claim: (sessionID) => {
        if (settled) return
        settled = true
        this.reserved.delete(token)
        const started = this.startedAt.get(sessionID) ?? -Infinity
        const ended = this.endedAt.get(sessionID) ?? -Infinity
        // The child already finished before the call returned: nothing left to hold.
        if (ended >= admittedAt && ended >= started) return this.pump()
        if (!this.busy.has(sessionID)) {
          this.busy.set(sessionID, pool)
          // A child that never reports starting (it failed to launch) must not hold the slot forever.
          if (!this.confirmed.has(sessionID)) this.armTimer(sessionID)
        }
        this.onChange("claimed", { sessionID, pool, inUse: this.inUse(pool) })
        this.pump()
      },
      release: () => {
        if (settled) return
        settled = true
        this.reserved.delete(token)
        this.onChange("released", { pool, inUse: this.inUse(pool) })
        this.pump()
      },
    }
  }

  /** Lets waiting calls through, oldest first, while their pool has room. */
  private pump() {
    for (;;) {
      const next = this.next()
      if (next === undefined) return
      this.waiting.splice(this.waiting.indexOf(next), 1)
      next.cleanup()
      next.resolve(this.admit(next.pool, next.requester, next.since))
    }
  }

  /** The waiter to let through now, if any. */
  private next(): Waiter | undefined {
    const pools = [...new Set(this.waiting.map((waiter) => waiter.pool))]
    for (const pool of pools) {
      const queue = this.waiting.filter((waiter) => waiter.pool === pool)
      // First-in, first-out inside a pool: nobody overtakes the oldest waiter while there is room.
      if (this.inUse(pool) < this.max) return queue[0]
      const unstick = this.deadlockBreaker(pool, queue)
      if (unstick !== undefined) return unstick
    }
    return undefined
  }

  /**
   * When no slot in a pool can ever free up on its own (every slot is held by a subagent that is itself waiting
   * to start a subagent of its own), lets one of those subagents through, going over the limit by one, rather
   * than leaving everything stuck.
   */
  private deadlockBreaker(pool: string, queue: Waiter[]) {
    for (const value of this.reserved.values()) if (value.pool === pool) return undefined
    const holders = new Set([...this.busy].filter(([, value]) => value === pool).map(([sessionID]) => sessionID))
    if (holders.size === 0) return undefined
    const waitingRequesters = new Set(this.waiting.map((waiter) => waiter.requester))
    for (const holder of holders) if (!waitingRequesters.has(holder)) return undefined
    return queue.find((waiter) => holders.has(waiter.requester))
  }

  private armTimer(sessionID: string) {
    this.clearTimer(sessionID)
    const timer = setTimeout(() => {
      this.timers.delete(sessionID)
      if (this.confirmed.has(sessionID)) return
      this.onChange("expired", { sessionID })
      this.ended(sessionID)
    }, this.startGraceMs)
    ;(timer as { unref?: () => void }).unref?.()
    this.timers.set(sessionID, timer)
  }

  private clearTimer(sessionID: string) {
    const timer = this.timers.get(sessionID)
    if (timer === undefined) return
    clearTimeout(timer)
    this.timers.delete(sessionID)
  }
}
