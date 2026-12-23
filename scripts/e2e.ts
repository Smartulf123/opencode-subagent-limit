// End-to-end check in a real OpenCode: runs prompts that start several subagents at once and reads the plugin's
// log to see how many worked at the same time. Uses its own config and data folders under playground/, a private
// server (--standalone) and a free model, so it never touches your own OpenCode setup.
//
//   bun scripts/e2e.ts                 uses `opencode` from PATH
//   OPENCODE_BIN=/path/to/opencode bun scripts/e2e.ts
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const play = join(root, "playground", "e2e")
const bin = process.env.OPENCODE_BIN ?? "opencode"
const model = process.env.OPENCODE_E2E_MODEL ?? "opencode/deepseek-v4.1-flash-free"

type Entry = { event: string; inUse?: number; waited?: number; sessionID?: string }

async function scenario(name: string, max: number, prompt: string) {
  const home = join(play, name)
  rmSync(home, { recursive: true, force: true })
  for (const dir of ["config/opencode", "data", "state", "cache", "project"]) mkdirSync(join(home, dir), { recursive: true })
  writeFileSync(
    join(home, "config/opencode/opencode.json"),
    JSON.stringify({ plugins: [{ package: root.replaceAll("\\", "/"), options: { max } }] }, null, 2),
  )
  const log = join(home, "limit.log")
  const started = Date.now()
  const proc = Bun.spawn([bin, "run", "--standalone", "--auto", "-m", model, prompt], {
    cwd: join(home, "project"),
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_STATE_HOME: join(home, "state"),
      XDG_CACHE_HOME: join(home, "cache"),
      OPENCODE_SUBAGENT_LIMIT_LOG: log,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => proc.kill(), 6 * 60_000)
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  await proc.exited
  clearTimeout(timer)
  const entries: Entry[] = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const peak = Math.max(0, ...entries.map((entry) => entry.inUse ?? 0))
  const admitted = entries.filter((entry) => entry.event === "admitted")
  const queued = entries.filter((entry) => entry.event === "queued").length
  const ended = new Set(entries.filter((entry) => entry.event === "ended").map((entry) => entry.sessionID)).size
  const longest = Math.max(0, ...admitted.map((entry) => entry.waited ?? 0))
  const seconds = Math.round((Date.now() - started) / 1000)
  return { name, max, out: out + err, entries, peak, admitted: admitted.length, queued, ended, longest, seconds, code: proc.exitCode }
}

const results = []
const check = (ok: boolean, message: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${message}`)
  if (!ok) process.exitCode = 1
}

{
  const r = await scenario(
    "max1-three",
    1,
    "Start three subagents at the same time: put three subagent tool calls in this one response, using the general agent. Subagent 1 writes a four-line poem about rivers, subagent 2 about mountains, subagent 3 about forests. Each replies with only its poem. When all three have reported back, reply with the word FINISHED.",
  )
  results.push(r)
  check(r.code === 0 && /FINISHED/.test(r.out), `max 1: the run finished (${r.seconds}s)`)
  check(r.admitted >= 3, `max 1: all 3 subagents were let through (${r.admitted})`)
  check(r.queued >= 1, `max 1: extra subagents were queued (${r.queued})`)
  check(r.peak <= 1, `max 1: never more than 1 working at once (peak ${r.peak})`)
  check(r.ended >= 3, `max 1: every slot was freed when its subagent finished (${r.ended})`)
}

{
  const r = await scenario(
    "max2-four",
    2,
    "Start four subagents at the same time: put four subagent tool calls in this one response, using the general agent. Each one writes a two-sentence description of a different animal (cat, owl, whale, fox) and replies with only that. When all four have reported back, reply with the word FINISHED.",
  )
  results.push(r)
  check(r.code === 0 && /FINISHED/.test(r.out), `max 2: the run finished (${r.seconds}s)`)
  check(r.admitted >= 4, `max 2: all 4 subagents were let through (${r.admitted})`)
  check(r.peak === 2, `max 2: two worked side by side, never more (peak ${r.peak})`)
  check(r.queued >= 1, `max 2: the rest were queued (${r.queued})`)
}

{
  const r = await scenario(
    "max1-nested",
    1,
    "Use the subagent tool once, with the general agent, and give it exactly these instructions: 'Use the subagent tool to start one subagent of your own, with the general agent, that replies with the word PONG. Wait for its result, then reply with the word PONG-RECEIVED.' When your subagent reports back, reply with the word FINISHED.",
  )
  results.push(r)
  check(r.code === 0 && /FINISHED/.test(r.out), `nested, max 1: no standstill, the run finished (${r.seconds}s)`)
  if (r.admitted >= 2) check(true, `nested, max 1: both the subagent and its own subagent ran (${r.admitted})`)
  else console.log("SKIP  nested, max 1: the model's subagent did not start one of its own this time, so nothing to check")
}

for (const r of results) if (process.exitCode) console.log(`\n--- ${r.name} output ---\n${r.out.slice(-3000)}`)
