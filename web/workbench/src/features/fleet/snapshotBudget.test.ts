// A host's replacement snapshot under MCP's request limit: what a plan may drop, and what the server ends when it lands.
import { describe, expect, test } from "vitest"
import {
  FLEET_REPORT_MAX_BYTES,
  MIN_TRANSCRIPT_ENTRIES,
  planSessionsReport,
  type SessionsReportRequest,
  trimTranscripts,
} from "./snapshotBudget"

interface Session {
  readonly sessionKey: string
  readonly title: string
  readonly transcriptJson?: ReadonlyArray<string> | null
}

const NODE = "mac-mini"
const SNAPSHOT = "snapshot-1"

/** UTF-8 bytes on the wire, counted without the module's own encoder. */
const wireBytes = (value: unknown) => new Blob([JSON.stringify(value)]).size

/** `entries` transcript entries, `000` the oldest, each three bytes per padding character. */
const session = (sessionKey: string, entries: number, padding = 10): Session => ({
  sessionKey,
  title: `${sessionKey} — 実行中`,
  transcriptJson: Array.from({ length: entries }, (_, index) => `${String(index).padStart(3, "0")}${"語".repeat(padding)}`),
})

const plan = (sessions: ReadonlyArray<Session>, maxBytes?: number) =>
  planSessionsReport({ nodeId: NODE, sessions, snapshotId: SNAPSHOT, ...(maxBytes === undefined ? {} : { maxBytes }) })

/**
 * The server's half of the contract: a request without a snapshot replaces the host's sessions at once; chunks are
 * staged under their snapshot, and only the final one ends the sessions the snapshot left out.
 */
const deliver = (requests: ReadonlyArray<SessionsReportRequest<Session>>, live: ReadonlyArray<string>) => {
  let active = new Set(live)
  const staged: Array<string> = []
  const afterEach: Array<ReadonlyArray<string>> = []
  requests.forEach((request, index) => {
    expect(request.nodeId).toBe(NODE)
    expect(request.replaceActive).toBe(true)
    const keys = request.sessions.map((row) => row.sessionKey)
    if (request.snapshotId === undefined) active = new Set(keys)
    else {
      expect(request).toMatchObject({ snapshotId: SNAPSHOT, chunkIndex: index, totalChunks: requests.length })
      staged.push(...keys)
      if (request.final === true) active = new Set(staged)
    }
    afterEach.push([...active])
  })
  return afterEach
}

describe("a snapshot that fits one request", () => {
  test("goes whole, with no snapshot fields and every transcript intact", () => {
    const sessions = [session("a", 6), { sessionKey: "b", title: "b", transcriptJson: null }, { sessionKey: "c", title: "c" }]
    expect(plan(sessions)).toEqual([{ nodeId: NODE, replaceActive: true, sessions }])
  })

  test("with no sessions still reports, so the host's last session ends", () => {
    const requests = plan([])
    expect(requests).toEqual([{ nodeId: NODE, replaceActive: true, sessions: [] }])
    expect(deliver(requests, ["ended"])).toEqual([[]])
  })
})

describe("trimming", () => {
  test("keeps the newest entries, as many as fit, and leaves shorter transcripts alone", () => {
    const sessions = [session("long", 12), session("short", 5), { sessionKey: "none", title: "none" }]
    const keeping = (count: number) => [
      { ...sessions[0], transcriptJson: session("long", 12).transcriptJson!.slice(12 - count) },
      ...sessions.slice(1),
    ]
    // Exactly the bytes nine entries take: nine fit, and one byte less leaves eight.
    const nine = wireBytes(keeping(9))
    expect(trimTranscripts(sessions, nine)).toEqual(keeping(9))
    expect(trimTranscripts(sessions, nine - 1)).toEqual(keeping(8))
    // One byte over drops one entry, not more.
    expect(trimTranscripts(sessions, wireBytes(sessions) - 1)).toEqual(keeping(11))
    expect(sessions[0]!.transcriptJson).toHaveLength(12)
  })

  test("comes before chunking: a snapshot over the limit only by its transcripts stays one request", () => {
    const sessions = [session("a", 80, 1000), session("b", 80, 1000)]
    expect(wireBytes(sessions)).toBeGreaterThan(FLEET_REPORT_MAX_BYTES)
    const requests = plan(sessions)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.snapshotId).toBeUndefined()
    expect(wireBytes(requests[0])).toBeLessThanOrEqual(FLEET_REPORT_MAX_BYTES)
    for (const [index, sent] of requests[0]!.sessions.entries()) {
      const kept = sent.transcriptJson!
      expect(kept.length).toBeGreaterThan(MIN_TRANSCRIPT_ENTRIES)
      expect(kept).toEqual(sessions[index]!.transcriptJson!.slice(-kept.length))
    }
  })

  test("stops at the floor, however far over the limit the list still is", () => {
    const [sent] = trimTranscripts([session("a", 12)], 1)
    expect(sent!.transcriptJson).toEqual(session("a", 12).transcriptJson!.slice(-MIN_TRANSCRIPT_ENTRIES))
  })
})

describe("a snapshot too large for one request", () => {
  const sessions = Array.from({ length: 9 }, (_, index) => session(`s${index}`, 4 + index))
  const keys = sessions.map((row) => row.sessionKey)

  test("ends a missing session only once every running one has arrived", () => {
    const requests = plan(sessions, 1000)
    expect(requests.length).toBeGreaterThan(2)
    expect(requests.map((request) => request.final)).toEqual(requests.map((_, index) => index === requests.length - 1))
    const live = [...keys, "gone"]
    const states = deliver(requests, live)
    expect(states.slice(0, -1)).toEqual(states.slice(0, -1).map(() => live))
    expect(states.at(-1)).toEqual(keys)
  })

  test("at every limit delivers each session once, in order, with its newest entries, and no request over the limit", () => {
    const sizes = new Set<number>()
    // From room for one or two sessions up to the whole snapshot, a byte at a time, so each chunk boundary is crossed.
    for (let maxBytes = 450; maxBytes <= 4500; maxBytes += 1) {
      const requests = plan(sessions, maxBytes)
      sizes.add(requests.length)
      const over = requests.filter((request) => wireBytes(request) > maxBytes)
      expect(over, `requests over ${maxBytes} bytes`).toEqual([])
      const sent = requests.flatMap((request) => request.sessions)
      expect(sent.map((row) => row.sessionKey), `sessions at ${maxBytes} bytes`).toEqual(keys)
      const newest = sent.every((row, index) => {
        const whole = sessions[index]!.transcriptJson!
        const kept = row.transcriptJson!
        return kept.length >= MIN_TRANSCRIPT_ENTRIES && kept.join() === whole.slice(-kept.length).join()
      })
      expect(newest, `transcripts at ${maxBytes} bytes`).toBe(true)
    }
    expect(sizes.has(1)).toBe(true)
    expect(Math.max(...sizes)).toBeGreaterThan(4)
  })

  test.each([0, 1, 2])("sends only the session no request can hold without its transcript (position %i)", (position) => {
    const huge = session("huge", 4, 1000)
    const mixed: Array<Session> = [session("a", 6), session("b", 6)]
    mixed.splice(position, 0, huge)
    const requests = plan(mixed, 1000)
    const sent = requests.flatMap((request) => request.sessions)
    expect(sent).toEqual(mixed.map((row) =>
      row === huge ? { ...huge, transcriptJson: null } : { ...row, transcriptJson: row.transcriptJson!.slice(-4) }
    ))
    for (const request of requests) expect(wireBytes(request)).toBeLessThanOrEqual(1000)
  })
})
