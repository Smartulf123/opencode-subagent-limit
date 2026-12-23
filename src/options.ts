export type Scope = "all" | "session"

export interface Options {
  /** Most subagents working at the same time. */
  readonly max: number
  /** "all": one limit shared by every session on this computer. "session": a separate limit per top-level session. */
  readonly scope: Scope
}

export const DEFAULT_MAX = 3

/**
 * Reads the plugin options from the config entry, with `OPENCODE_SUBAGENT_LIMIT` overriding `max` so the limit
 * can be tried without editing config. Bad values fall back to the defaults with a warning instead of stopping
 * OpenCode from starting.
 */
export function parseOptions(
  input: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> = {},
  warn: (message: string) => void = () => {},
): Options {
  const raw = env.OPENCODE_SUBAGENT_LIMIT ?? input?.max
  const max = toMax(raw)
  if (raw !== undefined && max === undefined)
    warn(`max must be a whole number of at least 1, got ${JSON.stringify(raw)}; using ${DEFAULT_MAX}`)
  const scope = input?.scope
  if (scope !== undefined && scope !== "all" && scope !== "session")
    warn(`scope must be "all" or "session", got ${JSON.stringify(scope)}; using "all"`)
  return {
    max: max ?? DEFAULT_MAX,
    scope: scope === "session" ? "session" : "all",
  }
}

function toMax(value: unknown) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  return typeof number === "number" && Number.isInteger(number) && number >= 1 ? number : undefined
}
