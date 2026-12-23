import type { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"
import { Limiter } from "./limiter.ts"
import { parseOptions } from "./options.ts"

/** OpenCode's built-in tool that starts (or continues) a subagent in a child session. */
export const SUBAGENT_TOOL = "subagent"

const STARTED = "session.execution.started"
const ENDED = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
] as const

/** Sessions nested deeper than this are treated as top-level, so a broken parent chain can't loop forever. */
const MAX_DEPTH = 64

type ToolResult = { output?: unknown; content?: unknown; metadata?: Record<string, unknown> }

const plugin: Plugin.Plugin = {
  id: "opencode-subagent-limit",
  setup: async (ctx) => {
    const log = logger(process.env.OPENCODE_SUBAGENT_LIMIT_LOG)
    const options = parseOptions(ctx.options, process.env, (message) => {
      console.warn(`[opencode-subagent-limit] ${message}`)
      log("warning", { message })
    })
    const limiter = new Limiter(options.max, { onChange: log })
    log("loaded", { max: options.max, scope: options.scope })

    // Parent of each session we have looked up; null means top-level.
    const parents = new Map<string, string | null>()
    const parentOf = async (sessionID: string) => {
      const known = parents.get(sessionID)
      if (known !== undefined) return known
      const session = (await ctx.session.get({ sessionID: sessionID as never })) as { parentID?: string }
      const parent = session.parentID ?? null
      parents.set(sessionID, parent)
      return parent
    }
    const rootOf = async (sessionID: string) => {
      let current = sessionID
      for (let depth = 0; depth < MAX_DEPTH; depth++) {
        const parent = await parentOf(current)
        if (parent === null) return current
        current = parent
      }
      return current
    }
    const poolOf = (sessionID: string) => (options.scope === "all" ? Promise.resolve("all") : rootOf(sessionID))

    // Keep track of which child sessions are working. Events are handled one at a time, in order, so a quick
    // start-then-stop can never be seen the wrong way round.
    const events = ctx.event.subscribe({ types: [STARTED, ...ENDED] } as never)[Symbol.asyncIterator]()
    let stopped = false
    const watching = (async () => {
      while (!stopped) {
        const next = await events.next()
        if (next.done) return
        const event = next.value as { type: string; data: { sessionID?: string } }
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string") continue
        try {
          if (event.type === STARTED) {
            // Only subagents count; top-level sessions are what the people at the keyboard started.
            const parent = await parentOf(sessionID)
            if (parent === null) continue
            limiter.started(sessionID, await poolOf(sessionID), parent)
          } else {
            limiter.ended(sessionID)
            if (event.type === "session.deleted") parents.delete(sessionID)
          }
        } catch (error) {
          log("error", { where: event.type, sessionID, error: String(error) })
        }
      }
    })().catch((error) => {
      if (!stopped) log("error", { where: "events", error: String(error) })
    })

    // Hold each new subagent at the door until its pool has a free slot.
    await ctx.tool.transform((editor) => {
      if (editor.get(SUBAGENT_TOOL) === undefined) {
        log("warning", { message: `the ${SUBAGENT_TOOL} tool was not found, so nothing is limited` })
        return
      }
      editor.update(SUBAGENT_TOOL, (tool) => {
        const run = tool.execute
        tool.execute = async (input, context) => {
          const target = continued(input)
          // A follow-up to a subagent that is still working joins its current run: no new slot needed.
          if (target !== undefined && limiter.isBusy(target)) return run(input, context)
          const requester = String(context.sessionID)
          const ticket = await limiter.acquire(await poolOf(requester), requester, context.signal)
          let result: ToolResult
          try {
            result = (await run(input, context)) as ToolResult
          } catch (error) {
            ticket.release()
            throw error
          }
          const child = typeof result?.metadata?.sessionID === "string" ? result.metadata.sessionID : target
          if (child === undefined) ticket.release()
          else {
            parents.set(child, requester)
            ticket.claim(child)
          }
          const final = ticket.waited >= 1000 ? withNote(result, ticket.waited, ticket.busy, options.max) : result
          return final as Awaited<ReturnType<typeof run>>
        }
      })
    })

    return async () => {
      stopped = true
      limiter.dispose()
      await events.return?.()
      await watching
    }
  },
}

export default plugin

function continued(input: unknown) {
  if (typeof input !== "object" || input === null) return undefined
  const sessionID = (input as { sessionID?: unknown }).sessionID
  return typeof sessionID === "string" && sessionID !== "" ? sessionID : undefined
}

/** Tells the model (and anyone reading the tool output) that the subagent was queued, and for how long. */
export function withNote<T extends ToolResult>(result: T, waited: number, busy: number, max: number): T {
  const seconds = Math.round(waited / 1000)
  const note = `(This subagent waited ${seconds}s in the queue: ${busy} of ${max} subagent slots were busy.)`
  if (typeof result.content !== "string") return result
  return { ...result, content: `${result.content}\n${note}` }
}

function logger(file: string | undefined) {
  return (event: string, detail: Record<string, unknown>) => {
    if (!file) return
    try {
      appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), event, ...detail }) + "\n")
    } catch {}
  }
}
