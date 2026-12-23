import { describe, expect, test } from "bun:test"
import { AbortedError, Limiter, type Ticket } from "../src/limiter.ts"

/** Settles pending promise callbacks. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Starts an acquire and reports whether it has been let through yet. */
function track(promise: Promise<Ticket>) {
  const state: { ticket?: Ticket; error?: unknown } = {}
  promise.then(
    (ticket) => (state.ticket = ticket),
    (error) => (state.error = error),
  )
  return state
}

describe("Limiter", () => {
  test("lets up to max subagents through at once and queues the rest", async () => {
    const limiter = new Limiter(2)
    const a = track(limiter.acquire("all", "root"))
    const b = track(limiter.acquire("all", "root"))
    const c = track(limiter.acquire("all", "root"))
    await tick()
    expect(a.ticket).toBeDefined()
    expect(b.ticket).toBeDefined()
    expect(c.ticket).toBeUndefined()
    expect(limiter.queued()).toBe(1)
  })

  test("a queued subagent starts when a running one finishes, oldest first", async () => {
    const limiter = new Limiter(1)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    a.ticket!.claim("child-a")
    const b = track(limiter.acquire("all", "root"))
    const c = track(limiter.acquire("all", "root"))
    await tick()
    expect(b.ticket).toBeUndefined()
    limiter.started("child-a", "all")
    limiter.ended("child-a")
    await tick()
    expect(b.ticket).toBeDefined()
    expect(c.ticket).toBeUndefined()
    b.ticket!.release()
    await tick()
    expect(c.ticket).toBeDefined()
  })

  test("a newcomer never jumps ahead of the queue", async () => {
    const limiter = new Limiter(1)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    const b = track(limiter.acquire("all", "root"))
    await tick()
    a.ticket!.release()
    const c = track(limiter.acquire("all", "root"))
    await tick()
    expect(b.ticket).toBeDefined()
    expect(c.ticket).toBeUndefined()
  })

  test("a call that fails before starting a child gives its slot back", async () => {
    const limiter = new Limiter(1)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    const b = track(limiter.acquire("all", "root"))
    await tick()
    a.ticket!.release()
    await tick()
    expect(b.ticket).toBeDefined()
    expect(limiter.inUse("all")).toBe(1)
  })

  test("claiming or releasing twice has no extra effect", async () => {
    const limiter = new Limiter(2)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    a.ticket!.claim("child-a")
    a.ticket!.claim("child-b")
    a.ticket!.release()
    expect(limiter.inUse("all")).toBe(1)
    expect(limiter.isBusy("child-a")).toBe(true)
    expect(limiter.isBusy("child-b")).toBe(false)
  })

  test("a child that already finished before its call returned holds no slot", async () => {
    let now = 1000
    const limiter = new Limiter(1, { now: () => now })
    const a = track(limiter.acquire("all", "root"))
    await tick()
    now = 1001
    limiter.started("child-a", "all")
    now = 1002
    limiter.ended("child-a")
    now = 1003
    a.ticket!.claim("child-a")
    expect(limiter.inUse("all")).toBe(0)
  })

  test("a child that starts before its call returns is counted once, not twice", async () => {
    const limiter = new Limiter(2)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    limiter.started("child-a", "all", "root")
    expect(limiter.inUse("all")).toBe(1)
    const b = track(limiter.acquire("all", "root"))
    await tick()
    expect(b.ticket).toBeDefined()
    a.ticket!.claim("child-a")
    expect(limiter.inUse("all")).toBe(2)
  })

  test("a call that returns only after its child finished leaves no slot behind", async () => {
    // Older OpenCode versions run the subagent tool until the child is done.
    const limiter = new Limiter(1)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    limiter.started("child-a", "all", "root")
    limiter.ended("child-a")
    a.ticket!.claim("child-a")
    expect(limiter.inUse("all")).toBe(0)
  })

  test("children the limiter did not let through still take up slots", async () => {
    const limiter = new Limiter(1)
    limiter.started("woken-child", "all")
    const a = track(limiter.acquire("all", "root"))
    await tick()
    expect(a.ticket).toBeUndefined()
    limiter.ended("woken-child")
    await tick()
    expect(a.ticket).toBeDefined()
  })

  test("stopping a waiting call removes it from the queue", async () => {
    const limiter = new Limiter(1)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    const stop = new AbortController()
    const b = track(limiter.acquire("all", "root", stop.signal))
    const c = track(limiter.acquire("all", "root"))
    await tick()
    stop.abort()
    await tick()
    expect(b.error).toBeInstanceOf(AbortedError)
    a.ticket!.release()
    await tick()
    expect(c.ticket).toBeDefined()
    expect(limiter.queued()).toBe(0)
  })

  test("an already stopped call is refused straight away", async () => {
    const limiter = new Limiter(1)
    const stop = new AbortController()
    stop.abort()
    await expect(limiter.acquire("all", "root", stop.signal)).rejects.toBeInstanceOf(AbortedError)
    expect(limiter.inUse("all")).toBe(0)
  })

  test("pools are counted separately", async () => {
    const limiter = new Limiter(1)
    const a = track(limiter.acquire("session-1", "session-1"))
    const b = track(limiter.acquire("session-2", "session-2"))
    const c = track(limiter.acquire("session-1", "session-1"))
    await tick()
    expect(a.ticket).toBeDefined()
    expect(b.ticket).toBeDefined()
    expect(c.ticket).toBeUndefined()
  })

  test("nested subagents can't get stuck waiting for each other", async () => {
    // One slot, held by child A. A now wants a subagent of its own; waiting for A's slot would never end.
    const limiter = new Limiter(1)
    const a = track(limiter.acquire("all", "root"))
    await tick()
    a.ticket!.claim("child-a")
    limiter.started("child-a", "all")
    // The top-level session also queued another subagent first.
    const fromRoot = track(limiter.acquire("all", "root"))
    const fromA = track(limiter.acquire("all", "child-a"))
    await tick()
    // A's own request goes through (over the limit by one), the top-level one still waits.
    expect(fromA.ticket).toBeDefined()
    expect(fromRoot.ticket).toBeUndefined()
    fromA.ticket!.claim("grandchild")
    limiter.started("grandchild", "all")
    limiter.ended("grandchild")
    limiter.ended("child-a")
    await tick()
    expect(fromRoot.ticket).toBeDefined()
  })

  test("no over-limit when a slot holder is not itself waiting", async () => {
    const limiter = new Limiter(2)
    limiter.started("busy-worker", "all")
    limiter.started("child-a", "all")
    const fromA = track(limiter.acquire("all", "child-a"))
    await tick()
    expect(fromA.ticket).toBeUndefined()
    limiter.ended("busy-worker")
    await tick()
    expect(fromA.ticket).toBeDefined()
  })

  test("a claimed child that never starts frees its slot after the grace period", async () => {
    const limiter = new Limiter(1, { startGraceMs: 20 })
    const a = track(limiter.acquire("all", "root"))
    await tick()
    a.ticket!.claim("never-starts")
    const b = track(limiter.acquire("all", "root"))
    await tick()
    expect(b.ticket).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(b.ticket).toBeDefined()
  })

  test("a claimed child that does start keeps its slot past the grace period", async () => {
    const limiter = new Limiter(1, { startGraceMs: 20 })
    const a = track(limiter.acquire("all", "root"))
    await tick()
    a.ticket!.claim("child-a")
    limiter.started("child-a", "all")
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(limiter.isBusy("child-a")).toBe(true)
  })

  test("reports how long a call waited and how many slots were busy", async () => {
    let now = 0
    const limiter = new Limiter(1, { now: () => now })
    const a = track(limiter.acquire("all", "root"))
    await tick()
    const b = track(limiter.acquire("all", "root"))
    now = 5000
    a.ticket!.release()
    await tick()
    expect(b.ticket!.waited).toBe(5000)
    expect(a.ticket!.waited).toBe(0)
  })

  test("dispose rejects everyone still waiting", async () => {
    const limiter = new Limiter(1)
    track(limiter.acquire("all", "root"))
    const b = track(limiter.acquire("all", "root"))
    await tick()
    limiter.dispose()
    await tick()
    expect(b.error).toBeInstanceOf(AbortedError)
  })

  test("refuses a max below 1", () => {
    expect(() => new Limiter(0)).toThrow()
    expect(() => new Limiter(1.5)).toThrow()
  })
})
