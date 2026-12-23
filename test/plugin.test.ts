import { describe, expect, test } from "bun:test"
import plugin, { SUBAGENT_TOOL, withNote } from "../src/index.ts"
import { parseOptions } from "../src/options.ts"

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

type Event = { type: string; data: { sessionID: string } }

/** A small stand-in for the parts of OpenCode the plugin touches. */
function fakeOpenCode(options: Record<string, unknown>, sessions: Record<string, string | undefined>) {
  const queue: Event[] = []
  let wake: (() => void) | undefined
  let closed = false
  let created = 0
  const calls: string[] = []
  const tool = {
    name: SUBAGENT_TOOL,
    execute: async (input: { sessionID?: string }, context: { sessionID: string }) => {
      const child = input.sessionID ?? `child-${++created}`
      sessions[child] = context.sessionID
      calls.push(child)
      return { output: { sessionID: child }, content: "The subagent is working in the background.", metadata: { sessionID: child } }
    },
  }
  const ctx = {
    options,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: sessions[sessionID] }),
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<Event>> => {
            while (queue.length === 0 && !closed) await new Promise<void>((resolve) => (wake = resolve))
            if (queue.length === 0) return { done: true, value: undefined }
            return { done: false, value: queue.shift()! }
          },
          return: async () => {
            closed = true
            wake?.()
            return { done: true, value: undefined } as IteratorResult<Event>
          },
        }),
      }),
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({
          get: (id: string) => (id === SUBAGENT_TOOL ? tool : undefined),
          update: (id: string, update: (value: typeof tool) => void) => {
            if (id === SUBAGENT_TOOL) update(tool)
          },
        })
      },
    },
  }
  const emit = (type: string, sessionID: string) => {
    queue.push({ type, data: { sessionID } })
    wake?.()
  }
  const call = (sessionID: string, input: Record<string, unknown> = {}, signal = new AbortController().signal) =>
    tool.execute(input as never, { sessionID, signal } as never) as Promise<{ content: string; metadata: { sessionID: string } }>
  return { ctx, emit, call, calls }
}

describe("plugin", () => {
  test("holds the extra subagent until a running one finishes", async () => {
    const oc = fakeOpenCode({ max: 1 }, { root: undefined })
    const cleanup = await plugin.setup(oc.ctx as never)
    const first = await oc.call("root")
    oc.emit("session.execution.started", first.metadata.sessionID)
    let second: { content: string } | undefined
    oc.call("root").then((result) => (second = result))
    await tick()
    expect(second).toBeUndefined()
    expect(oc.calls).toEqual(["child-1"])
    oc.emit("session.execution.succeeded", first.metadata.sessionID)
    await tick()
    expect(second).toBeDefined()
    expect(oc.calls).toEqual(["child-1", "child-2"])
    await (cleanup as () => Promise<void>)()
  })

  test("a follow-up to a subagent that is still working goes straight through", async () => {
    const oc = fakeOpenCode({ max: 1 }, { root: undefined })
    const cleanup = await plugin.setup(oc.ctx as never)
    const first = await oc.call("root")
    oc.emit("session.execution.started", first.metadata.sessionID)
    await tick()
    const followUp = await oc.call("root", { sessionID: first.metadata.sessionID })
    expect(followUp.metadata.sessionID).toBe("child-1")
    await (cleanup as () => Promise<void>)()
  })

  test("a follow-up that wakes a finished subagent waits for a slot like a new one", async () => {
    const oc = fakeOpenCode({ max: 1 }, { root: undefined })
    const cleanup = await plugin.setup(oc.ctx as never)
    const first = await oc.call("root")
    oc.emit("session.execution.started", "child-1")
    oc.emit("session.execution.succeeded", "child-1")
    await tick()
    const second = await oc.call("root")
    oc.emit("session.execution.started", second.metadata.sessionID)
    await tick()
    let followUp: unknown
    oc.call("root", { sessionID: first.metadata.sessionID }).then((result) => (followUp = result))
    await tick()
    expect(followUp).toBeUndefined()
    oc.emit("session.execution.failed", second.metadata.sessionID)
    await tick()
    expect(followUp).toBeDefined()
    await (cleanup as () => Promise<void>)()
  })

  test("top-level sessions never use up slots", async () => {
    const oc = fakeOpenCode({ max: 1 }, { root: undefined, other: undefined })
    const cleanup = await plugin.setup(oc.ctx as never)
    oc.emit("session.execution.started", "root")
    oc.emit("session.execution.started", "other")
    await tick()
    const result = await oc.call("root")
    expect(result.metadata.sessionID).toBe("child-1")
    await (cleanup as () => Promise<void>)()
  })

  test('scope "session" gives each top-level session its own limit', async () => {
    const oc = fakeOpenCode({ max: 1, scope: "session" }, { a: undefined, b: undefined })
    const cleanup = await plugin.setup(oc.ctx as never)
    const fromA = await oc.call("a")
    oc.emit("session.execution.started", fromA.metadata.sessionID)
    await tick()
    const fromB = await oc.call("b")
    expect(fromB.metadata.sessionID).toBe("child-2")
    let again: unknown
    oc.call("a").then(
      (result) => (again = result),
      () => {},
    )
    await tick()
    expect(again).toBeUndefined()
    await (cleanup as () => Promise<void>)()
  })

  test("stopping the parent while it waits cancels the queued subagent", async () => {
    const oc = fakeOpenCode({ max: 1 }, { root: undefined })
    const cleanup = await plugin.setup(oc.ctx as never)
    const first = await oc.call("root")
    oc.emit("session.execution.started", first.metadata.sessionID)
    await tick()
    const stop = new AbortController()
    const waiting = oc.call("root", {}, stop.signal)
    stop.abort()
    await expect(waiting).rejects.toThrow("waiting for a free subagent slot")
    expect(oc.calls).toEqual(["child-1"])
    await (cleanup as () => Promise<void>)()
  })

  test("the tool result says how long a subagent waited", () => {
    const result = withNote({ content: "Working.", output: {} }, 12_400, 3, 3)
    expect(result.content).toBe("Working.\n(This subagent waited 12s in the queue: 3 of 3 subagent slots were busy.)")
  })
})

describe("options", () => {
  test("defaults to 3 subagents shared by everything", () => {
    expect(parseOptions(undefined)).toEqual({ max: 3, scope: "all" })
  })

  test("reads max and scope from the config entry", () => {
    expect(parseOptions({ max: 5, scope: "session" })).toEqual({ max: 5, scope: "session" })
  })

  test("the environment variable overrides max", () => {
    expect(parseOptions({ max: 5 }, { OPENCODE_SUBAGENT_LIMIT: "2" }).max).toBe(2)
  })

  test("bad values fall back to the defaults with a warning", () => {
    const warnings: string[] = []
    const options = parseOptions({ max: 0, scope: "everyone" }, {}, (message) => warnings.push(message))
    expect(options).toEqual({ max: 3, scope: "all" })
    expect(warnings).toHaveLength(2)
    expect(parseOptions({ max: "4" }).max).toBe(4)
    expect(parseOptions({ max: 2.5 }).max).toBe(3)
  })
})
