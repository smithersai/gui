import { branchStart, indexDiff, diffPage, redundantHeader, requestSize, compactReferences, splitNames, visibleSource, sourceParts } from "./diff.mjs"
import problems from "./problems.json" with { type: "json" }

export const turnSeparator = "\n\nFollow-up:\n"

// The host sends one literal request. A person can type the separator too,
// so this split is for reading only. Commands, full editing and approvals
// always use task.text, and revision numbers only ever come from the host.
function displayTurns(task) {
  if (task.revision < 2) return null
  const parts = task.text.split(turnSeparator)
  if (parts.length < 2 || parts.length > task.revision || parts.some(part => !part.trim())) return null
  return parts
}

const paths = {
  refresh: "M20 3v6h-6M4 21v-6h6M4 9a8 8 0 0 1 14-3l2 3M20 15a8 8 0 0 1-14 3l-2-3",
  apps: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  layout: "M3 4h18v16H3zM3 10h18M10 10v10",
  up: "m6 14 6-6 6 6",
  down: "m6 10 6 6 6-6",
  undo: "M3 10h11a6 6 0 0 1 6 6v2M8 5l-5 5 5 5",
  speaker: "M3 9h4l6-5v16l-6-5H3ZM16 9a4.5 4.5 0 0 1 0 6M19 6a8.5 8.5 0 0 1 0 12",
  silence: "M3 9h4l6-5v16l-6-5H3ZM17 10l4 4m0-4-4 4",
  keyboard: "M2 5h20v14H2zM6 9h.5m3.5 0h.5m3.5 0h.5m3.5 0h.5M6 12h.5m3.5 0h.5m3.5 0h.5m3.5 0h.5M8 15h8",
  file: "M6 3h8l5 5v13H6zM14 3v6h5M9 13h7m-7 4h5",
  files: "M8 3h8l4 4v10H8zM15 3v5h5M4 7v14h12",
  folder: "M3 6a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 10h18",
  expand: "M4 10V4h6M14 4h6v6m0 4v6h-6m-4 0H4v-6",
  check: "m5 12 5 5L20 6",
  evidence: "M12 2 4 5v7q0 6 8 10 8-4 8-10V5ZM8 11l3 3 5-5",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  model: "m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5",
  panel: "M3 4h18v16H3zM9 4v16",
  target: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18Zm0 5a4 4 0 1 0 0 8 4 4 0 1 0 0-8Z",
  log: "M3 5h18v14H3zM6 9l3 3-3 3m6 0h5",
  quote: "M4 5h16v12H9l-5 4zM8 9h8m-8 4h5",
  inbox: "M3 13 6 5h12l3 8v6H3ZM3 13h5l2 3h4l2-3h5",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18ZM12 7v5l3 2",
  mic: "M8 6a4 4 0 0 1 8 0v6a4 4 0 0 1-8 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6",
  hold: "M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4",
  stop: "M6 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z",
  arrow: "M4 12h15m-6-6 6 6-6 6",
  back: "m15 5-7 7 7 7",
  forward: "m9 5 7 7-7 7",
  search: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Zm-1.5 4.5 5 5",
  plus: "M5 12h14M12 5v14",
  menu: "M4 6h16M4 12h12M4 18h16",
  close: "M6 6l12 12M18 6 6 18",
  edit: "m5 15 11-11 4 4L9 19l-5 1Zm9-9 4 4",
  branch: "M6 8v8M6 8a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm0 14a3 3 0 1 0 0-6 3 3 0 1 0 0 6ZM18 8a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm0 0c0 8-12 3-12 8"
}

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  const path = document.createElementNS(ns, "path")
  for (const [key, value] of Object.entries({
    viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.75",
    "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "icon"
  })) svg.setAttribute(key, value)
  path.setAttribute("d", paths[name])
  svg.append(path)
  return svg
}

export function node(tag, className = "", ...children) {
  const element = document.createElement(tag)
  if (className) element.className = className
  element.append(...children)
  return element
}

export function codeLine(text, highlight = true) {
  const shown = visibleSource(text)
  if (!highlight) return node("code", "", shown)
  return node("code", "", ...sourceParts(shown).map(part =>
    part.tone ? node("span", `syntax-${part.tone}`, part.text) : part.text))
}

export function button(label, action, className = "", symbol) {
  const element = node("button", className)
  element.type = "button"
  if (symbol) element.append(icon(symbol))
  element.append(node("span", "", label))
  element.addEventListener("click", action)
  return element
}

export function put(element, value) {
  const text = String(value ?? "")
  if (element.textContent !== text) element.textContent = text
}

export function message(element, text) {
  put(element, text)
  element.hidden = !text
}

export function facts(entries) {
  const list = node("dl", "facts")
  for (const [label, value] of entries) {
    if (value == null) continue
    list.append(node("dt", "", label), node("dd", "mono", String(value)))
  }
  return list
}

let dialogNumber = 0

export function sheet(root, title, onClose) {
  const previous = document.activeElement
  const dialog = node("dialog")
  const heading = node("h2", "", title)
  heading.id = `studio-sheet-${++dialogNumber}`
  heading.tabIndex = -1
  heading.autofocus = true
  dialog.setAttribute("aria-labelledby", heading.id)
  const body = node("div", "sheet-body")
  const actions = node("div", "sheet-actions")
  let closed = false
  function close() {
    if (closed) return
    closed = true
    if (dialog.open) dialog.close()
    onClose?.()
    dialog.remove()
    if (previous?.isConnected && !previous.disabled && !root.querySelector("dialog[open]"))
      previous.focus({ preventScroll: true })
  }
  const dismiss = button("Close", close, "quiet square", "close")
  dismiss.lastChild.className = "sr"
  dialog.append(node("div", "sheet-head", heading, dismiss), body, actions)
  dialog.addEventListener("cancel", event => {
    event.preventDefault()
    close()
  })
  dialog.addEventListener("close", close, { once: true })
  root.append(dialog)
  dialog.showModal()
  heading.focus({ preventScroll: true })
  return { dialog, body, actions, heading, close }
}

const phases = {
  starting: "Starting",
  working: "Working",
  checking: "Checking",
  review: "Ready for review",
  deciding: "Branch decision needed",
  applying: "Creating local branch",
  applied: "Local branch created",
  stopping: "Stopping",
  stopped: "Stopped",
  failed: "Work interrupted",
  unknown: "Outcome unknown"
}

export function phaseName(task) {
  if (task.phase === "review" && task.blocked === "proof_failed") return "Evidence failed"
  if (task.phase === "review" && task.blocked === "proof_missing") return "Evidence incomplete"
  if (task.phase === "review" && task.blocked === "busy") return "Earlier work still running"
  return phases[task.phase] || "Status unavailable"
}

// A withdrawn worker can still be running. Earlier cancellation codes do
// not establish the outcome of the outstanding stop request.
export function taskProblem(task) {
  if (task.phase === "stopping" && ["aborted", "cancelled"].includes(task.problem)) return null
  return task.problem ? problemOf(task.problem) : null
}

/** The sentence for a host code. A newer host may send a code that this page does not know. */
export function problemOf(code) {
  return Object.hasOwn(problems, code) ? problems[code] :
    { what: `This step stopped with the code ${code}.`, next: "Send the request again." }
}

/** The task row names one problem. Only work without a change needs the advice about sending it again. */
function problemText(task) {
  const problem = taskProblem(task)
  if (!problem) return ""
  const { what, next } = problem
  return task.blocked === null || task.blocked === "no_candidate" ? `${what} ${next}` : what
}

function hasOnlyEarlierChange(task) {
  return ["failed", "stopped"].includes(task.phase) && !task.candidate && Boolean(task.seed)
}

function blocker(task) {
  // The host blocks branch creation as soon as a stop is requested. Only
  // its phase tells us when the outstanding workers have finished.
  if (task.phase === "stopping") return task.runs.length === 1 ?
    "Waiting for the worker to stop." : "Waiting for workers to stop."
  if (task.problem === "check_unknown" && task.blocked === "outcome_unknown")
    return "Look for the job in cfbox. Start new work for a new result."
  const earlier = hasOnlyEarlierChange(task) ?
    "This attempt made no new change. Studio has an earlier change on record for the next revision." : ""
  const stopped = `${earlier ? "" : "Work was stopped. "}Edit the request to start a new revision.`
  const retry = earlier ? "Send the request again." : "The work ended without a change. Send the request again."
  const explanations = {
    outcome_unknown: "A run has no confirmed outcome. Changes to this task are on hold.",
    busy: task.runs.some(run => run.withdrawn) ?
      "Earlier workers have not confirmed they stopped. Branch creation is on hold." : "",
    stopped: task.phase === "stopped" ? stopped : "",
    no_candidate: task.phase === "failed" && !task.problem ? retry : "",
    proof_failed: "Required evidence failed. Inspect the results and recheck or revise the request.",
    proof_missing: "Required evidence is incomplete. Recheck the missing results.",
    queue_pending: "A follow-up is waiting. Review it in the request editor.",
    already_applied: ""
  }
  return [earlier, explanations[task.blocked] ?? task.blocked].filter(Boolean).join(" ")
}

const limited = "The check definition changed or the check did not receive every changed file. See the check log."
const counted = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`

// Only current verdicts describe this change. The failure counter also
// includes earlier attempts, and a limited pass does not say which limit.
function reviewResult(task) {
  const { checks, passed = 0, consistent = 0 } = task.evidence
  const parts = []
  const marker = checks === 1 && task.proofs.find(p => p.kind === "check" && p.id === "merge-markers")
  const reviews = task.proofs.filter(p => p.kind === "review")
  const failed = task.proofs.some(p => p.verdict === "failed")
  const missing = task.proofs.some(p => p.verdict === null)
  for (const verdict of ["failed", null, "passed"]) {
    if (marker && marker.verdict === verdict) {
      parts.push(verdict === "passed" ? "No new merge markers" :
        verdict === "failed" ? "Merge marker check failed" : "Merge marker result missing")
      // Tests that a person ran in the Mac app are not in this row.
      parts.push("Host ran no project tests")
    } else if (verdict === "passed") {
      if (!checks) parts.push("No required checks")
      if (passed + consistent) parts.push(counted(passed + consistent, "check") + " passed")
      if (consistent && checks === 1) parts[parts.length - 1] += " with limited coverage"
      else if (consistent) parts.push(`${consistent} with limited coverage`)
    } else {
      const count = task.proofs.filter(p => p.kind === "check" && p.verdict === verdict).length
      if (count) parts.push(verdict ? `${counted(count, "check")} failed` : `${counted(count, "check result")} missing`)
    }
    for (const independent of [true, false]) {
      const count = reviews.filter(p => p.verdict === verdict && p.independent === independent).length
      if (!count) continue
      const kind = independent ? "Independent review" : "Shared provider review"
      const name = count === 1 ? kind : counted(count, kind.toLowerCase())
      parts.push(`${name} ${verdict ?? (count === 1 ? "has no result" : "have no result")}`)
    }
  }
  const tone = failed ? "failed" : missing ? "missing" : consistent ? "limited" : checks ? "passed" : "unchecked"
  return { tone, text: parts.join(" · ") }
}

function verdictOf(proof) {
  return proof.verdict === "consistent" ? "Passed · Limited coverage" :
    proof.verdict === "passed" ? "Passed" : proof.verdict === "failed" ? "Failed" : "No verdict"
}

function runState(run) {
  if (run.status === "unknown") return run.withdrawn ? "Withdrawn · Outcome unknown" : "Outcome unknown"
  return run.withdrawn ? "Withdrawn · Awaiting stop confirmation" :
    run.status === "acknowledged" ? "Acknowledged" : "Requested"
}
const runLabels = { attempt: "Implementation", check: "Check", review: "Review", apply: "Create branch" }

function evidenceText(task) {
  const e = task.evidence
  const requiredReviews = task.plan.requirements.filter(r => r.kind === "review").length
  const marker = e.checks === 1 && task.proofs.find(p => p.kind === "check" && p.id === "merge-markers")
  return [
    marker ? `Merge marker check only · ${verdictOf(marker)} · Host ran no project tests` :
    e.checks ? `${e.passed + (e.consistent || 0)} of ${counted(e.checks, "required check")} passed` : "Unchecked · No required checks",
    e.consistent ? (marker ? limited : `${e.consistent} with limited coverage. ${limited}`) : "",
    requiredReviews ? `${e.reviews} of ${requiredReviews} reviews passed` + (e.reviews ? ` · ${e.independent} independent` : "") :
      "No independent review required",
    e.failures ? `${e.failures} recorded failure${e.failures === 1 ? "" : "s"}` : ""
  ].filter(Boolean).join(" · ")
}

// Context that a person attached beside a message. The models read it, so the
// request and its approval both name it. The text is read only when it is opened.
const attachedTitles = {
  editable: "Editable", reference: "Reference", signatures: "Signatures",
  rule: "Rule", note: "Note", item: "Item", other: "Context"
}

function attachedSize(trays) {
  const sum = key => trays.reduce((total, tray) => total + tray[key], 0)
  const [files, blocks] = [sum("files"), sum("blocks")]
  return [files && counted(files, "file"), blocks && counted(blocks, "text"),
    `${Math.ceil(sum("bytes") / 1024)} KiB`].filter(Boolean).join(" · ")
}

export function attachedText(row) {
  return row?.sent.length ? `The worker and every model review also read ${
    counted(row.sent.length, "attachment")} · ${attachedSize(row.sent)}.` : ""
}

function attachedEntries(text) {
  let entries
  try { entries = JSON.parse(text).entries } catch { /* Shown as it is below. */ }
  // Never hide a text that this page cannot take apart.
  if (!Array.isArray(entries)) return [node("p", "literal", visibleSource(text))]
  return entries.map(entry => node("div", "turn",
    node("span", "meta", visibleSource(
      `${attachedTitles[entry.role ?? entry.kind] ?? "Context"}: ${entry.path ?? entry.label}`)),
    node("p", "literal", visibleSource(String(entry.text)))))
}

function attachment(port, when, tray) {
  const more = tray.files + tray.blocks - tray.names.length
  const names = tray.names.join(", ") + (more ? ` and ${more} more` : "")
  const body = node("div", "turn-list")
  const details = node("details", "turns attached",
    node("summary", "", when, node("span", "meta", ` · ${attachedSize([tray])} · ${names}`)), body)
  let unread = true
  details.ontoggle = async () => {
    if (!details.open || !unread) return
    unread = false
    body.replaceChildren(node("p", "meta", "Loading attached context…"))
    try { body.replaceChildren(...attachedEntries(await port.blob(tray.digest))) }
    catch {
      unread = true
      body.replaceChildren(node("p", "error",
        "The attached context could not be read. Close this and open it again."))
    }
  }
  return details
}

function time(at) {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? String(at) : date.toLocaleString()
}

function artifact(port, label, digest, memory, isDiff, onQuote, onChange) {
  const details = node("details", isDiff ? "artifact patch" : "artifact")
  const summary = node("summary", "", isDiff ? node("h2", "", "All task changes") : label)
  const status = node("div", "meta")
  status.setAttribute("role", "status")
  const retry = button("Try again", load, "small")
  const previous = button("Previous lines", () => move(-1), "quiet small", "back")
  const next = button("Next lines", () => move(1), "quiet small", "forward")
  const range = node("span", "meta grow")
  const tools = node("div", "row artifact-tools", range, previous, next)
  const viewport = node("div", "code-view")
  viewport.tabIndex = 0
  viewport.setAttribute("role", "region")
  viewport.setAttribute("aria-label", label)
  const pan = isDiff ? patchScroll(viewport, tools) : null
  const excerpt = node("code")
  const include = button("Include line in request", () => {
    if (!disposed && allowQuote && selected) onQuote(selected.number, selected.text)
  }, "small", "quote")
  const clear = button("Clear selection", () => choose(null), "quiet small")
  const quote = node("div", "quote stack bracket", excerpt, node("div", "row", include, clear))
  const key = `${isDiff ? "diff" : "blob"}/${digest}`
  const saved = memory.get(key) || { open: isDiff, file: 0, page: 0, top: 0, left: 0, selected: null, exact: false }
  let content = null
  let generation = 0
  let seek = 0
  let loadState = "unread"
  let disposed = false
  let page = 0
  let selected = saved.selected
  let activeLine = null
  let allowQuote = true
  let files = []
  let file = 0
  let pages = []
  const fileTitle = node("span", "path grow")
  const added = node("span", "good mono")
  const removed = node("span", "error mono")
  const previousFile = button("Previous file", () => showFile(file - 1), "quiet small", "back")
  const nextFile = button("Next file", () => showFile(file + 1), "quiet small", "forward")
  for (const jump of [previousFile, nextFile]) {
    jump.title = jump.lastChild.textContent
    jump.lastChild.className = "sr"
  }
  const list = node("div", "file-list")
  const filter = node("input")
  filter.type = "search"
  filter.placeholder = "Find a file"
  filter.setAttribute("aria-label", "Find a file")
  filter.oninput = () => renderFiles()
  const filesPanel = node("nav", "file-panel", filter, list)
  filesPanel.setAttribute("aria-label", "Files in this patch")
  const showList = button("Files", () => {
    filesPanel.hidden = !filesPanel.hidden
    showList.setAttribute("aria-expanded", String(!filesPanel.hidden))
    if (!filesPanel.hidden) {
      renderFiles()
      if (!filter.hidden) filter.focus()
    }
  }, "quiet small", "files")
  const exact = button("Exact patch", () => {
    saved.exact = !saved.exact
    renderPage(true)
  }, "quiet small")
  const toolbar = node("div", "patch-bar", showList, previousFile, nextFile,
    node("div", "patch-path", icon("file"), fileTitle), added, removed, exact)
  const source = node("div", "source", viewport, tools, quote)
  if (isDiff) {
    const layout = node("div", "patch-layout", filesPanel, source)
    toolbar.hidden = filesPanel.hidden = true
    details.append(summary, status, retry, toolbar, layout)
  } else details.append(summary, status, retry, source)
  retry.hidden = tools.hidden = viewport.hidden = quote.hidden = true
  details.open = saved.open

  function remember() {
    if (disposed) return
    saved.open = details.open
    if (content !== null) {
      saved.page = page
      saved.file = file
      saved.selected = selected
      saved.top = viewport.scrollTop
      saved.left = viewport.scrollLeft
    }
    memory.set(key, saved)
    if (memory.size > 24) memory.delete(memory.keys().next().value)
  }

  function choose(item) {
    selected = item
    if (activeLine) {
      activeLine.classList.remove("selected")
      activeLine.firstChild.setAttribute("aria-pressed", "false")
    }
    activeLine = item ? viewport.querySelector(`[data-line="${item.number}"]`) : null
    if (activeLine) {
      activeLine.classList.add("selected")
      activeLine.firstChild.setAttribute("aria-pressed", "true")
    }
    quote.hidden = !item
    include.disabled = !allowQuote
    if (item) put(excerpt, visibleSource(`Diff line ${item.number}${item.path ? " · " + item.path : ""}\n${item.text}`))
    remember()
  }

  function renderFiles(start = null) {
    if (filesPanel.hidden) return
    const query = filter.value.trim().toLowerCase()
    const matching = files.map((_, i) => i).filter(i => files[i].path.toLowerCase().includes(query))
    const limit = 60
    const offset = start ?? Math.max(0, Math.floor(matching.indexOf(file) / limit) * limit)
    const items = []
    if (offset) items.push(button("Earlier files", () => renderFiles(offset - limit), "quiet small", "back"))
    for (const i of matching.slice(offset, offset + limit)) {
      const item = files[i]
      const row = button(visibleSource(item.path) || `Patch ${i + 1}`, () => showFile(i), "file-link quiet small", "file")
      row.title = `${row.lastChild.textContent} · +${item.added} −${item.removed}`
      if (i === file) row.setAttribute("aria-current", "true")
      items.push(row)
    }
    if (offset + limit < matching.length)
      items.push(button("More files", () => renderFiles(offset + limit), "quiet small", "forward"))
    if (!items.length) items.push(node("p", "meta", "No matching files."))
    list.replaceChildren(...items)
    list.scrollTop = 0
    if (start !== null) list.querySelector("button")?.focus()
    else {
      const active = list.querySelector("[aria-current]")
      if (active) list.scrollTop = active.offsetTop - list.clientHeight / 2
    }
  }

  function showFile(index, restore = false) {
    if (disposed || !files[index]) return
    file = index
    page = 0
    const entry = files[index]
    pages = [entry]
    if (restore) {
      while (page < saved.page) {
        readPage(page)
        if (!pages[page + 1]) break
        page++
      }
    }
    if (isDiff) {
      toolbar.hidden = false
      previousFile.disabled = file === 0
      nextFile.disabled = file === files.length - 1
      previousFile.hidden = nextFile.hidden = showList.hidden = files.length < 2
      put(showList.lastChild, `Files (${files.length})`)
      showList.setAttribute("aria-expanded", String(!filesPanel.hidden))
      put(fileTitle, entry.path ? visibleSource(entry.path) : (entry.raw ? "Exact patch" : `Patch ${file + 1}`))
      fileTitle.title = fileTitle.textContent
      message(added, entry.raw ? "" : "+" + entry.added)
      message(removed, entry.raw ? "" : "−" + entry.removed)
      if (!restore) choose(null)
      renderFiles()
    }
    renderPage(restore)
    if (!restore) viewport.focus()
  }

  function readPage(index) {
    const { lines, next } = diffPage(content, pages[index], files[file].end)
    if (next) pages[index + 1] = next
    return lines
  }

  function renderPage(restore = false) {
    seek++
    const lines = readPage(page)
    const block = node("div", "lines")
    activeLine = null
    if (isDiff) {
      const path = files[file].path
      const compact = lines.filter(item => !redundantHeader(item, path))
      const visible = saved.exact || !compact.length ? lines : compact
      block.classList.toggle("short-numbers", visible.every(item =>
        saved.exact || (!item.before && !item.after) ? item.number < 1_000_000 :
          item.before.length <= 3 && item.after.length <= 3))
      exact.hidden = !path
      exact.setAttribute("aria-pressed", String(saved.exact))
      const hasSelection = visible.some(item => item.number === selected?.number)
      for (const item of visible) {
        const line = item.text
        const selectLine = () => choose(selected?.number === item.number ? null : { ...item, path })
        const gutter = button(String(item.number), selectLine, "gutter")
        // Handle Enter at keydown, even on keyboards that omit keypress.
        // Cancel native activation so a single press selects exactly once.
        gutter.addEventListener("keydown", event => {
          if (event.key !== "Enter" || event.isComposing || event.ctrlKey || event.metaKey ||
              event.shiftKey || event.altKey) return
          event.preventDefault()
          if (!event.repeat) selectLine()
        })
        const location = [item.before && "Old line " + item.before, item.after && "New line " + item.after].filter(Boolean)
        const gutterLabel = [`Select diff line ${item.number}`, ...location].join(" · ")
        gutter.setAttribute("aria-label", gutterLabel)
        gutter.title = gutterLabel
        if (!saved.exact && location.length) {
          gutter.replaceChildren(node("span", "", item.before), node("span", "", item.after))
        }
        gutter.setAttribute("aria-pressed", "false")
        gutter.tabIndex = (hasSelection ? selected.number === item.number : item === visible[0]) ? 0 : -1
        const code = codeLine(line, !saved.exact && Boolean(location.length))
        const row = node("div", `line ${item.kind}`, gutter, code)
        row.dataset.line = String(item.number)
        gutter.onfocus = () => {
          const other = block.querySelector(".gutter[tabindex='0']")
          if (other && other !== gutter) other.tabIndex = -1
          gutter.tabIndex = 0
        }
        block.append(row)
      }
    } else {
      const start = pages[page].offset
      const end = pages[page + 1]?.offset ?? files[file].end
      block.append(node("pre", "", visibleSource(content.slice(start, end))))
    }
    viewport.replaceChildren(block)
    viewport.hidden = !lines.length
    tools.hidden = !lines.length
    previous.hidden = next.hidden = !page && !pages[page + 1]
    previous.disabled = page === 0
    next.disabled = !pages[page + 1]
    put(range, lines.length ? `Lines ${lines[0].number}–${lines.at(-1).number}${pages[page + 1] ? " · More available" : ""}` : "")
    message(status, !lines.length ? "Empty file." : "")
    if (isDiff && lines.length) {
      put(range, `${files.length > 1 ? `File ${file + 1} of ${files.length} · ` : ""}Patch lines ${lines[0].number}–${lines.at(-1).number} · Select a line number to quote`)
    }
    const top = restore ? saved.top : 0
    const left = restore ? saved.left : 0
    viewport.scrollTop = top
    viewport.scrollLeft = left
    pan?.watch(block)
    if (isDiff) choose(selected)
  }

  function move(delta) {
    if (pages[page + delta] && content !== null) {
      page += delta
      renderPage()
      viewport.focus({ preventScroll: true })
    }
  }

  // Seek without mounting intermediate pages. A long single hunk can span
  // many pages, so yield to edits and cancel on navigation or focus loss.
  async function seekHunk(direction, owner) {
    const request = ++seek
    const cursor = Number(owner.parentElement.dataset.line || 0)
    let index = page
    let checkpoint = performance.now()
    while (pages[index]) {
      const lines = readPage(index)
      const item = direction > 0 ?
        lines.find(item => item.kind === "hunk" && item.number > cursor) :
        lines.findLast(item => item.kind === "hunk" && item.number < cursor)
      if (item) {
        if (index !== page) {
          page = index
          renderPage()
        }
        viewport.querySelector(`[data-line="${item.number}"] .gutter`)?.focus()
        return
      }
      index += direction
      if (performance.now() - checkpoint > 8) {
        await new Promise(done => setTimeout(done, 0))
        if (disposed || seek !== request || owner !== document.activeElement) return
        checkpoint = performance.now()
      }
    }
  }

  if (isDiff) viewport.onkeydown = event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !content) return
    const key = event.key
    if (key === "p" || key === "n") {
      event.preventDefault()
      if (!event.repeat) seekHunk(key === "n" ? 1 : -1, event.target)
    } else if (files.length > 1 && (key === "ArrowLeft" || key === "ArrowRight")) {
      event.preventDefault()
      showFile(file + (key === "ArrowRight" ? 1 : -1))
    } else if (key === "ArrowUp" || key === "ArrowDown") {
      event.preventDefault()
      const down = key === "ArrowDown"
      const row = event.target === viewport ? null : event.target.parentElement
      const adjacent = down ? row?.nextElementSibling : row?.previousElementSibling
      if (adjacent) adjacent.firstChild.focus()
      else if (!row) viewport.querySelector(".gutter[tabindex='0']")?.focus()
      else if (pages[page + (down ? 1 : -1)]) {
        move(down ? 1 : -1)
        const block = viewport.firstElementChild
        const target = down ? block.firstElementChild : block.lastElementChild
        target.firstChild.focus()
      }
    }
  }

  async function load() {
    if (disposed || loadState === "loading" || content !== null || !details.open) return
    loadState = "loading"
    const request = ++generation
    retry.hidden = true
    message(status, "Loading…")
    onChange?.()
    try {
      const result = await port.blob(digest)
      if (disposed || generation !== request) return
      files = isDiff ? await indexDiff(result, () => disposed || generation !== request) : []
      if (disposed || generation !== request) return
      if (!files.length) files = [{ offset: 0, number: 1, end: result.length, raw: true }]
      content = result
      if (isDiff) {
        filesPanel.hidden = files.length < 2 || matchMedia("(max-width: 900px)").matches
        filter.hidden = files.length <= 8
      }
      showFile(saved.file, true)
      // The port verifies the digest. A response received while collapsed
      // still needs to be shown before this particular diff is ready.
      loadState = details.open ? "ready" : "unread"
    } catch (error) {
      if (disposed || generation !== request) return
      content = null
      loadState = "failed"
      message(status, `Could not read ${label.toLocaleLowerCase()}. ${error?.message || "Reconnect and try again."}`)
      retry.hidden = false
    } finally {
      if (!disposed && request === generation) onChange?.()
    }
  }

  details.ontoggle = () => {
    if (disposed) return
    if (!details.open) remember()
    else if (content !== null) loadState = "ready"
    else if (loadState === "unread") {
      load()
      return
    }
    onChange?.()
  }
  if (details.open) queueMicrotask(load)
  return {
    element: details,
    focus() {
      details.open = true
      if (!viewport.hidden) viewport.focus({ preventScroll: true })
    },
    get state() {
      return details.open || loadState === "ready" ? loadState : "closed"
    },
    get displayedText() {
      return !disposed && details.open && loadState === "ready" ? content : null
    },
    recap(expected) {
      // Use only the completed index of this verified patch. Raw fallback
      // pages and unknown headers are displayable but not countable.
      if (!isDiff || disposed || loadState !== "ready" || digest !== expected || !files.length) return null
      let added = 0
      let removed = 0
      for (const file of files) {
        if (file.raw || !file.path) return null
        added += file.added
        removed += file.removed
      }
      return { files: files.length, added, removed }
    },
    remember,
    enable(value) {
      allowQuote = value
      include.disabled = !value
    },
    dispose() {
      remember()
      disposed = true
      pan?.dispose()
      generation++
      content = null
      details.ontoggle = null
    }
  }
}

// Keep the scroll direction discoverable even with overlay scrollbars. On
// multi-file patches the left and right keys already switch files.
function patchScroll(viewport, tools) {
  const step = direction => {
    const gutter = viewport.querySelector(".gutter")?.offsetWidth ?? 0
    viewport.scrollLeft += direction * Math.max(44, viewport.clientWidth - gutter - 32)
    update()
  }
  const left = button("Scroll left", () => step(-1), "quiet small", "back")
  const right = button("Scroll right", () => step(1), "quiet small", "forward")
  for (const control of [left, right]) {
    control.title = control.lastChild.textContent
    control.lastChild.className = "sr"
  }
  const controls = node("div", "patch-scroll", left, node("span", "meta", "Scroll"), right)
  tools.append(controls)
  controls.hidden = true
  function update() {
    const end = viewport.scrollWidth - viewport.clientWidth
    controls.hidden = end <= 1
    left.disabled = viewport.scrollLeft <= 1
    right.disabled = viewport.scrollLeft >= end - 1
  }
  const sizes = new ResizeObserver(update)
  viewport.onscroll = update
  return {
    watch(block) {
      sizes.disconnect()
      sizes.observe(viewport)
      sizes.observe(block)
      update()
    },
    dispose() {
      sizes.disconnect()
      viewport.onscroll = null
    }
  }
}

// Navigate the literal request without assuming where any revision begins.
function requestScroll(request, sheetId, signal) {
  request.id = `${sheetId}-request`
  request.setAttribute("role", "region")
  request.setAttribute("aria-label", "Full request")
  const position = node("span", "meta grow")
  position.id = `${request.id}-position`
  position.setAttribute("aria-live", "polite")
  request.setAttribute("aria-describedby", position.id)
  const start = button("Start", () => { request.scrollTop = 0 }, "quiet small", "up")
  const end = button("End", () => { request.scrollTop = request.scrollHeight }, "quiet small", "down")
  for (const control of [start, end]) {
    control.setAttribute("aria-label", `${control.lastChild.textContent} of request`)
    control.setAttribute("aria-controls", request.id)
  }
  const controls = node("div", "row request-scroll", position, start, end)
  controls.hidden = true
  request.before(controls)

  function describe() {
    if (controls.hidden) return
    const below = request.scrollHeight - request.clientHeight - request.scrollTop > 1
    put(position, request.scrollTop <= 0 ? "More text below" :
      below ? "More above and below" : "Earlier text above")
  }

  // Position once. Subsequent measurements must leave the reader in control.
  let firstOverflow = true
  function measure() {
    controls.hidden = request.scrollHeight <= request.clientHeight
    if (controls.hidden) {
      request.removeAttribute("tabindex")
      put(position, "")
      return
    }
    request.tabIndex = 0
    if (firstOverflow) {
      firstOverflow = false
      request.scrollTop = request.scrollHeight
    }
    describe()
  }

  const sizes = new ResizeObserver(measure)
  sizes.observe(request)
  signal.addEventListener("abort", () => sizes.disconnect(), { once: true })
  request.addEventListener("scroll", describe, { signal })
  measure()
}

// A confirmation owns its listeners and its activation history. A press is
// dispatched synchronously from a trusted event while the exact row is current.
function confirmation(root, task, repo, attached, valid, press) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  let timer
  let armedAt = Infinity
  let pointer = null
  let key = null
  let consumed = false
  const modal = sheet(root, "Create local branch", () => {
    clearTimeout(timer)
    lifetime.abort()
  })
  const { dialog, body, actions, close } = modal
  const request = node("div", "prose")
  request.textContent = task.text
  const guard = node("p", "meta")
  guard.setAttribute("role", "status")
  const approve = button("Create local branch", activate, "primary", "branch")
  approve.disabled = true
  const decision = task.decision
  const candidate = task.candidate
  // A change of either row closes this dialog, so these words stay true to what the page knows.
  const start = branchStart(task.plan.base, repo.base, task.problem)
  const startTitle = node("strong", "", start.title)
  startTitle.id = `${modal.heading.id}-start`
  const source = node("div", start.moved ? "branch-start moved" : "branch-start", startTitle,
    ...start.lines.map(line => node("p", start.moved ? "" : "meta", line)))
  // No row says what was tested in the Mac app, so this page claims neither a pass nor that nothing ran.
  // It stands beside the button, which also says it. crates/ui/src/proposal.rs has the same words.
  const unseen = node("p", "grow", "This window does not know whether proposal tests ran on this change or passed.")
  unseen.id = `${modal.heading.id}-tests`
  dialog.setAttribute("aria-describedby", startTitle.id)
  approve.setAttribute("aria-describedby", `${startTitle.id} ${unseen.id}`)
  const exact = node("details", "", node("summary", "", "Exact identifiers"), facts([
    ["Exact ref", `refs/heads/${task.branch}`], ["Exact base", task.plan.base], ["Task", task.id],
    ["Candidate", candidate.digest], ["Tree", candidate.tree], ["Diff", candidate.diff],
    ["Files", candidate.files], ["Decision", decision.id], ["Subject SHA-256", decision.subject]
  ]))
  body.append(
    node("p", "", "The new local branch will include all task changes shown in the diff. The current checkout stays untouched. Nothing is pushed."),
    source,
    facts([
      ["Branch", task.branch], ["Repository", `${repo.name} · ${repo.where}`], ["Revision", `r${task.revision}`],
      ["Requested by", decision.by]
    ]),
    request,
    ...(attached ? [node("p", "", attached)] : []),
    node("p", "", evidenceText(task)),
    node("p", "meta", "Proposal test results stay on the host’s computer. If one of them holds this change, the host creates no branch. A created branch does not mean that tests passed."),
    exact,
    guard
  )
  actions.append(unseen, button("Cancel", close), approve)

  const listen = (target, type, handler, capture = false) =>
    target.addEventListener(type, handler, { signal, capture })

  function visible() {
    return dialog.open && dialog.isConnected && !document.hidden && document.hasFocus()
  }

  function reset() {
    clearTimeout(timer)
    pointer = key = null
    approve.disabled = true
    armedAt = Infinity
    if (!visible() || consumed) {
      put(guard, "Return to this window to confirm.")
      return
    }
    put(guard, "Review the destination and changes before confirming.")
    armedAt = performance.now() + 400
    const arm = () => {
      if (signal.aborted || consumed || !visible() || !valid()) return
      const remaining = armedAt - performance.now()
      if (remaining > 0) {
        timer = setTimeout(arm, Math.ceil(remaining))
        return
      }
      approve.disabled = false
      put(guard, "Ready for your confirmation.")
    }
    timer = setTimeout(arm, 400)
  }

  function fresh(event) {
    return event.isTrusted && !consumed && !approve.disabled && visible() &&
      performance.now() >= armedAt && event.timeStamp >= armedAt && valid()
  }

  function commit(event) {
    if (!fresh(event)) return
    consumed = true
    approve.disabled = true
    close()
    press(task)
  }

  function activate(event) {
    if (!fresh(event)) return
    if (event.detail > 0 || event.pointerType) {
      const gesture = pointer
      pointer = null
      if (!gesture?.released || (event.pointerId != null && event.pointerId !== gesture.id)) return
      commit(event)
      return
    }
    // Native assistive activation can arrive without pointer or key events.
    if (!key && !pointer && event.detail === 0 && !event.sourceCapabilities?.firesTouchEvents)
      commit(event)
  }

  listen(approve, "pointerdown", event => {
    pointer = null
    if (fresh(event) && event.isPrimary && event.button === 0)
      pointer = { id: event.pointerId, released: false }
  })
  listen(document, "pointerup", event => {
    if (!pointer) return
    if (event.pointerId !== pointer.id || !approve.contains(event.target) || !fresh(event)) pointer = null
    else pointer.released = true
  }, true)
  listen(document, "pointercancel", () => { pointer = null }, true)
  listen(document, "keydown", event => {
    if (event.key !== "Enter" && event.key !== " ") return
    if (!approve.contains(event.target)) {
      key = null
      return
    }
    event.preventDefault()
    if (event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
        event.shiftKey || !fresh(event)) {
      key = null
      return
    }
    key = event.code || event.key
  }, true)
  listen(document, "keyup", event => {
    if (event.key !== "Enter" && event.key !== " ") return
    const matched = key && key === (event.code || event.key)
    key = null
    if (!approve.contains(event.target)) return
    event.preventDefault()
    if (matched && !event.isComposing && !event.repeat && !event.metaKey && !event.ctrlKey &&
        !event.shiftKey && !event.altKey) commit(event)
  }, true)
  listen(approve, "blur", () => { key = null; pointer = null })
  listen(window, "blur", reset)
  listen(window, "focus", reset)
  listen(window, "pageshow", reset)
  listen(document, "visibilitychange", reset)
  reset()
  if (task.revision > 1) requestScroll(request, modal.heading.id, signal)
  return { close, valid, dialog }
}

// A request is a read-only comparison, never a draft or an artifact of the
// current revision. Keep one host result, only while the disclosure is open.
function earlierRequests(article, port, announce) {
  const summary = node("summary")
  const body = node("div")
  const details = node("details", "prior", summary, body)
  let owner = null
  let generation = 0
  let unsupported = false

  function close() {
    generation++
    details.open = false
    body.replaceChildren()
  }

  function canRead() {
    return owner?.online && !unsupported && typeof port.request === "function"
  }

  function availability() {
    const count = owner?.seen.length ?? 0
    details.hidden = !owner || owner.revision < 2 || (!canRead() && !count)
    put(summary, canRead() ? "Earlier requests" : `Earlier requests (${count})`)
  }

  function local() {
    body.replaceChildren(node("div", "meta", "Earlier revisions seen in this window."),
      ...owner.seen.map(item => node("section", "prior-item", node("strong", "mono", `r${item.revision}`),
        node("p", "literal", item.text))))
  }

  function compare() {
    if (!canRead()) return local()
    const { id, revision, seen } = owner
    const picker = node("select", "mono")
    picker.setAttribute("aria-label", "Earlier revision")
    // The host's window of 32 includes the current request. Revision numbers
    // are lookup targets, not claims that every text is still retained.
    for (let r = revision - 1; r >= Math.max(1, revision - 31); r--)
      picker.append(new Option(`r${r}`, String(r)))
    const label = picker.length > 1 ? picker : node("strong", "mono", `r${revision - 1}`)
    const note = node("span", "meta grow", `Compared with r${revision} above`)
    const text = node("p", "literal")
    const status = node("p", "meta")
    status.setAttribute("role", "status")
    const retry = button("Try again", event => { if (event.isTrusted) read() }, "small")
    const bar = node("div", "row", label, note, retry)
    body.replaceChildren(node("section", "prior-item bracket", bar, status, text))
    if (revision > 32) body.append(node("p", "meta", "The host keeps up to 32 requests, including the current one."))

    async function read() {
      const earlier = Number(picker.value)
      const token = ++generation
      const active = () => token === generation && owner?.id === id && owner.revision === revision &&
        Number(picker.value) === earlier &&
        details.open && details.isConnected && !details.closest("[hidden]") && !document.hidden
      if (!active() || earlier < 1 || earlier >= revision || !Number.isSafeInteger(earlier)) return
      retry.hidden = true
      message(text, "")
      message(status, `Loading r${earlier}…`)
      try {
        const known = seen.find(item => item.revision === earlier)
        const value = known ? known.text : await port.request(id, earlier)
        if (!active()) return
        if (value === null) {
          message(status, `The host did not keep the text of r${earlier}.`)
          return
        }
        if (typeof value !== "string" || value.length > 16384 || !value.trim() || !value.isWellFormed() ||
            new TextEncoder().encode(value).length > 16384) throw new Error()
        message(status, "")
        message(text, value)
      } catch (error) {
        if (!active()) return
        if (error?.code === "unknown_tag" || error?.code === "forbidden") {
          unsupported = true
          availability()
          if (seen.length) local()
          else {
            close()
            announce("Earlier requests are unavailable on this host.")
          }
          return
        }
        message(status, `Could not load r${earlier}.`)
        retry.hidden = false
      }
    }
    picker.onchange = event => { if (event.isTrusted) read() }
    read()
  }

  summary.onclick = event => {
    event.preventDefault()
    if (details.open) return close()
    if (!event.isTrusted || details.hidden || !owner) return
    details.open = true
    compare()
  }
  // Opening source hides the reading pane without replacing the active task.
  const visibility = new MutationObserver(close)
  visibility.observe(article.parentElement, { attributes: true, attributeFilter: ["hidden"] })
  const onVisibility = () => { if (document.hidden) close() }
  document.addEventListener("visibilitychange", onVisibility)
  window.addEventListener("pagehide", close)
  return {
    details, close,
    update(task, { online, prior = [] }) {
      if (owner?.id === task?.id && owner?.revision === task?.revision &&
          owner?.online === online && owner?.seen === prior) return
      close()
      if (!online) unsupported = false
      owner = task && { id: task.id, revision: task.revision, online, seen: prior }
      availability()
    },
    dispose() {
      close()
      visibility.disconnect()
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", close)
    }
  }
}

// A queued instruction belongs to the person’s composer. Neither the
// installed view nor an optional visual renderer receives that field.
function taskForView(task) {
  if (!task?.queued) return task
  const { queued, ...accepted } = task
  return Object.freeze(accepted)
}

// Installed apps and My view share Studio's own links and read-only task values.
const viewLinks = { changes: "Show changes", activity: "Show activity", evidence: "Show evidence" }

function missingChange(task, kind) {
  if (!hasOnlyEarlierChange(task)) return "No changes to review yet."
  return kind === "evidence" ? "No results for this attempt." : "No new changes to review."
}

function liveLink(kind, inspect) {
  const go = button(viewLinks[kind], event => {
    if (event.isTrusted && !go.disabled && go.isConnected) inspect(kind)
  }, "small", kind === "changes" ? "files" : kind)
  const draw = row => {
    go.disabled = !row || (kind !== "activity" && !row.candidate)
    go.title = !row ? "Open a task first." : go.disabled ? missingChange(row, kind) : ""
  }
  return { go, draw }
}

function liveData(kind, block) {
  let stamp = null
  return row => {
    const signature = JSON.stringify(row && (kind === "request" ? row.text :
      kind === "branch" ? [row.branch, row.revision] : row[kind]))
    if (stamp === signature) return
    stamp = signature
    if (!row) return put(block, "—")
    if (kind === "request") block.replaceChildren(node("p", "literal", row.text))
    if (kind === "branch") block.replaceChildren(node("span", "row", icon("branch"),
      node("span", "mono", row.branch), node("span", "stamp", `r${row.revision}`)))
    if (kind === "runs") {
      block.replaceChildren(...row.runs.map(run => node("div", "app-result",
        node("div", "", node("strong", "", runLabels[run.flow]),
          node("div", "mono meta", `${run.ref ?? run.id} · r${run.revision}`)),
        node("span", run.status === "unknown" ? "error" : "meta", runState(run)))))
      if (!row.runs.length) put(block, "No outstanding runs.")
    }
    if (kind === "proofs") {
      block.replaceChildren(...row.proofs.map(proof => node("div", "app-result",
        node("div", "", node("strong", "", proof.id), node("div", "meta", [
          proof.kind === "check" ? "Required check" : proof.independent ? "Independent review" : "Shared provider review",
          proof.failures ? `${proof.failures} recorded failure${proof.failures === 1 ? "" : "s"}` : ""
        ].filter(Boolean).join(" · "))),
        node("span", proof.verdict === "failed" ? "error" : proof.verdict === "passed" ? "good" : "", verdictOf(proof)))))
      if (!row.proofs.length) put(block, row.plan.requirements.length ?
        "No check or review results yet." : "No checks or reviews required.")
      if (row.proofs.some(p => p.verdict === "consistent")) block.append(node("p", "meta", limited))
    }
  }
}

// Installed views are data. Only Studio supplies controls, navigation targets
// and live values. App copy is always literal and distinct from task results.
export function createApps(parent, leave, inspect, reload) {
  const exit = button("Back to request", leave, "small quiet", "back")
  exit.title = "Back to request (Escape)"
  const other = button("All apps", list, "small quiet", "apps")
  other.hidden = true
  const refreshView = button("Refresh view", reload, "small quiet", "refresh")
  refreshView.title = "Read the installed views again from this host"
  const status = node("span", "meta")
  status.setAttribute("role", "status")
  const body = node("div", "app-body")
  const content = node("div", "app-content")
  const toolbar = node("div", "app-toolbar row", exit, other, refreshView,
    node("span", "end meta", "Personal app · Read only"))
  const title = node("h1", "literal", "Apps")
  title.tabIndex = -1
  const origin = node("div", "mono meta")
  const heading = node("div", "app-heading", icon("apps"), node("div", "", title, origin), status)
  body.append(heading, content)
  parent.replaceChildren(toolbar, body)
  let views = []
  let task
  let render = []
  let choice = 0
  let selected = null
  status.textContent = "Loading apps…"

  function list() {
    selected = null
    other.hidden = true
    render = []
    put(title, "Apps")
    put(origin, "Installed on this host")
    put(status, "")
    const choices = views.map((item, i) => {
      const row = button(item.title, () => show(i), "app-choice quiet", "apps")
      row.lastChild.className = "literal"
      row.append(node("span", "mono meta", item.id), icon("forward"))
      row.onkeydown = event => {
        const to = { Home: 0, End: choices.length - 1, ArrowUp: i - 1, ArrowDown: i + 1 }[event.key]
        if (typeof to !== "number") return
        event.preventDefault()
        choices[(to + choices.length) % choices.length].focus()
      }
      return row
    })
    content.replaceChildren(...choices)
    if (parent.contains(document.activeElement) || document.activeElement === document.body) choices[choice].focus()
  }

  function show(index) {
    choice = index
    const item = views[index]
    selected = item.id
    other.hidden = views.length < 2
    put(title, item.title)
    put(origin, item.id)
    content.replaceChildren()
    render = []
    let links
    const names = { request: "Request", branch: "Target branch", runs: "Runs", proofs: "Checks and reviews" }
    for (const { kind, text } of item.blocks) {
      if (Object.hasOwn(viewLinks, kind)) {
        if (!links) {
          links = node("div", "app-links row")
          content.append(links)
        }
        const { go, draw } = liveLink(kind, inspect)
        links.append(go)
        render.push(draw)
        continue
      }
      links = null
      if (kind === "text") {
        content.append(node("p", "app-copy literal bracket", text))
        continue
      }
      if (!Object.hasOwn(names, kind)) continue
      const block = node("div", "app-data")
      content.append(node("section", "app-block", node("h2", "", names[kind]), block))
      render.push(liveData(kind, block))
    }
    refresh()
    parent.scrollTop = 0
    if (parent.contains(document.activeElement) || document.activeElement === document.body) title.focus({ preventScroll: true })
  }

  function refresh() {
    if (!render.length) return put(status, "")
    put(status, task ? `${task.plan.repo} · r${task.revision} · ${phaseName(task)}` : "Open a task to see its data.")
    const shown = taskForView(task)
    for (const draw of render) draw(shown)
  }
  return {
    exit,
    update(row) {
      if (row === task) return
      task = row
      if (render.length) refresh()
    },
    loading() {
      refreshView.disabled = true
      put(refreshView.lastChild, "Refreshing…")
      body.setAttribute("aria-busy", "true")
    },
    loaded(items) {
      body.removeAttribute("aria-busy")
      refreshView.disabled = false
      put(refreshView.lastChild, "Refresh view")
      // Array position can change when an app is added or removed.
      const index = items.findIndex(item => item.id === selected)
      const removed = selected !== null && index < 0
      views = items
      if (index >= 0) show(index)
      else if (items.length === 1 && !removed) show(0)
      else {
        choice = 0
        list()
        if (removed) put(status, "The previous view is no longer installed.")
      }
    },
    failed() {
      // A failed read can mean the user removed the last trusted manifest.
      // Retire its copy and live bindings together, leaving a way to retry.
      views = []
      render = []
      other.hidden = true
      parent.scrollTop = 0
      body.removeAttribute("aria-busy")
      refreshView.disabled = false
      put(refreshView.lastChild, "Retry")
      put(title, "Apps")
      put(origin, "")
      put(status, "Apps could not be loaded.")
      content.replaceChildren(node("p", "meta", "Check the installed views on the host, then retry."))
      if (document.activeElement === document.body) refreshView.focus({ preventScroll: true })
    }
  }
}

const builtIn = { rev: 0, blocks: "", previous: null, suggestion: null }
const blockNames = {
  proofs: "Checks", changes: "Changes", evidence: "Evidence", runs: "Runs",
  request: "Request", branch: "Branch", activity: "Activity"
}
const orderOf = blocks => (blocks || "proofs,changes,evidence,runs,request").split(",")

// The layout is a separate subject. It has no entry in the work queue or the
// request draft store. Keep an unsaved arrangement in this task's page session.
function createMyView(article, port, actions, inspect, recap) {
  const entry = button("My view", open, "quiet small my-view-open", "layout")
  const badge = node("span", "view-badge")
  badge.setAttribute("role", "status")
  entry.append(badge)
  entry.hidden = true
  entry.setAttribute("aria-controls", "my-view")
  entry.setAttribute("aria-expanded", "false")
  const exit = button("Back to request", () => close(true), "quiet small", "back")
  exit.title = "Back to request (Escape)"
  const title = node("h1", "", "My view")
  title.tabIndex = -1
  const revision = node("span", "stamp")
  const tools = node("div", "row view-tools")
  const head = node("div", "row my-view-head", exit, title, revision, tools)
  const notice = node("p", "meta view-notice")
  notice.setAttribute("role", "status")
  const proposal = node("div", "view-proposal row")
  const list = node("div", "view-blocks")
  const add = node("div", "row view-add")
  const body = node("section", "my-view", notice, proposal, list, add)
  body.id = "my-view"
  body.setAttribute("aria-label", "My view")
  head.hidden = body.hidden = true
  let task, memory, row
  let scroll = 0
  let render = []

  function active() {
    return memory && actions.layoutReady(task.id, task.revision, row.rev)
  }

  function open(event) {
    if (!event.isTrusted || !active() || !body.hidden) return
    scroll = article.parentElement.scrollTop
    entry.setAttribute("aria-expanded", "true")
    article.classList.add("personal")
    head.hidden = body.hidden = false
    paint()
    article.parentElement.scrollTop = 0
    title.focus({ preventScroll: true })
  }

  function close(focus = false) {
    if (body.hidden) return
    entry.setAttribute("aria-expanded", "false")
    article.classList.remove("personal")
    head.hidden = body.hidden = true
    if (memory.draft?.preview && !memory.pending) memory.draft = null
    render = []
    for (const part of [tools, proposal, list, add]) part.replaceChildren()
    article.parentElement.scrollTop = scroll
    if (focus) actions.returnToRequest(entry)
  }

  function back() {
    if (memory.draft && !memory.pending) discard()
    else close(true)
  }

  function discard() {
    memory.draft = null
    memory.error = ""
    memory.conflict = false
    paint("Edit view")
  }

  function begin(blocks, preview = false) {
    memory.draft = { version: row.rev, revision: task.revision, blocks, preview }
    memory.error = ""
    paint(preview ? "Use view" : "Cancel")
  }

  // Acceptance and projection may arrive in either order. Never fill in a
  // guessed previous value, nor take another person's update as our receipt.
  function settle() {
    const op = memory.pending
    if (!op?.accepted || row.rev <= op.version) return
    memory.pending = null
    if (row.rev !== op.version + 1 || row.blocks !== op.blocks || row.suggestion !== null) {
      memory.conflict = true
      return
    }
    memory.draft = null
    memory.error = ""
    memory.conflict = false
    if (!body.hidden) actions.announce(op.message)
  }

  async function save(blocks, message) {
    const owner = memory
    const expect = { task: task.id, revision: task.revision }
    const op = owner.pending = { version: row.rev, blocks, message }
    owner.error = ""
    paint()
    try {
      const receipt = await port.submit("task.layout", { version: op.version, blocks }, expect)
      if (receipt.task !== expect.task) throw { uncertain: true }
      op.accepted = true
    } catch (error) {
      owner.pending = null
      owner.conflict = error?.code === "stale_subject" || Boolean(error?.uncertain)
      owner.error = error?.uncertain ? "Save unconfirmed. Review the latest view before trying again." :
        owner.conflict ? "" : "Couldn’t save this view. Try again."
    }
    if (memory === owner) {
      settle()
      paint()
    }
  }

  function control(label, run, symbol, style = "small quiet") {
    const el = button(label, event => {
      if (event.isTrusted && el.isConnected && !el.disabled && !body.hidden && active()) run()
    }, style, symbol)
    el.dataset.action = label
    el.disabled = Boolean(memory.pending)
    return el
  }

  function move(kind, step) {
    const order = orderOf(memory.draft.blocks)
    const index = order.indexOf(kind)
    order.splice(index, 1)
    if (step) order.splice(index + step, 0, kind)
    const name = blockNames[kind]
    const up = step < 0
    memory.draft.blocks = order.join()
    memory.error = ""
    if (step) paint(`Move ${name} ${up ? "up" : "down"}`, `Move ${name} ${up ? "down" : "up"}`)
    else paint(`Remove ${blockNames[order[index] ?? order.at(-1)]}`, `Add ${name}`)
    actions.announce(step ? `${name} moved to position ${index + step + 1} of ${order.length}.` : `${name} removed.`)
  }

  function drawBlock(kind, index, order) {
    const name = blockNames[kind]
    const data = node("div", "app-data")
    const block = node("section", "view-block", node("h2", "", name), data)
    block.dataset.block = kind
    if (Object.hasOwn(viewLinks, kind)) {
      const { go, draw } = liveLink(kind, target => { if (active()) inspect(target) })
      go.dataset.action = viewLinks[kind]
      const detail = node("span", "meta")
      data.classList.add("row", "view-link")
      data.append(go, detail)
      render.push(live => {
        draw(live)
        if (kind === "activity") return put(detail, phaseName(live))
        if (!live.candidate) return put(detail, missingChange(live, kind))
        if (kind === "evidence") return put(detail, reviewResult(live).text)
        const counts = recap(live.candidate.diff)
        put(detail, counts ? `${counted(counts.files, "file")} · +${counts.added} −${counts.removed}` : `All task changes · r${live.revision}`)
      })
    } else render.push(liveData(kind, data))
    if (memory.draft && !memory.draft.preview) {
      const controls = node("div", "view-move")
      for (const [label, symbol, step, disabled] of [
        [`Move ${name} up`, "up", -1, !index],
        [`Move ${name} down`, "down", 1, index === order.length - 1],
        [`Remove ${name}`, "close", 0, order.length === 1]
      ]) {
        const item = control(label, () => move(kind, step), symbol, "small quiet square")
        item.title = label
        item.lastChild.className = "sr"
        item.disabled ||= disabled
        controls.append(item)
      }
      block.append(controls)
    }
    return block
  }

  function refresh() {
    const live = taskForView(task)
    for (const draw of render) draw(live)
  }

  function paint(preferred, fallback) {
    message(badge, row.suggestion ? "Suggestion" : memory.draft && !memory.draft.preview ? "Draft" : "")
    if (body.hidden) return
    const { draft, pending } = memory
    const preview = draft?.preview
    const editing = draft && !preview
    const conflict = memory.conflict || (draft && (draft.version !== row.rev || draft.revision !== task.revision))
    const current = document.activeElement
    const restore = preferred || current?.dataset?.action
    const refocus = preferred || tools.contains(current) || body.contains(current)
    put(revision, `r${task.revision}`)
    put(title, preview ? "Suggested view" : "My view")
    tools.replaceChildren()
    proposal.replaceChildren()
    add.replaceChildren()
    const order = orderOf(draft?.blocks ?? row.blocks)
    const edit = control("Edit view", () => begin(preview ? draft.blocks : row.blocks), "edit", "small")
    if (pending) {
      tools.append(node("span", "meta", pending.accepted ? "Waiting for saved view…" : "Saving view…"))
    } else if (conflict) {
      tools.append(control("Reload view", discard, "refresh", "small"))
    } else if (editing) {
      const commit = control("Save view", () => save(draft.blocks, "View saved."), "check", "small primary")
      commit.disabled = draft.blocks === row.blocks
      tools.append(commit)
    } else if (preview) {
      tools.append(edit, control("Use view", () => save(draft.blocks, "View saved."), "check", "small primary"))
    } else {
      if (!row.suggestion) {
        if (row.blocks) tools.append(control("Reset", () => save("", "Built-in view restored.")))
        if (row.previous !== null) tools.append(control("Undo", () => save(row.previous, "Previous view restored."), "undo"))
      }
      tools.append(edit)
    }
    if (draft && !pending) tools.prepend(control("Cancel", discard))
    const latest = orderOf(row.blocks).map(kind => blockNames[kind]).join(" · ")
    const warning = !pending && conflict
    notice.classList.toggle("error", Boolean(warning || memory.error))
    message(notice, memory.error || (warning ?
      `The task or view changed. ${draft ? "Your preview is still here. " : ""}Current view · ${latest}` :
      editing ? row.suggestion ? "Editing a preview. Saving also clears the suggestion." :
        "Live preview · Save for this task only" : ""))
    proposal.hidden = !row.suggestion || Boolean(editing || warning || pending)
    if (!proposal.hidden) {
      if (preview) {
        proposal.append(node("div", "grow", node("strong", "", "Preview · Not saved"),
          node("div", "view-order", order.map(kind => blockNames[kind]).join(" · "))))
      } else {
        proposal.append(node("strong", "grow", "ChatGPT suggested a view"),
          control("Preview suggestion", () => begin(row.suggestion, true), null, "small"))
      }
      proposal.append(control("Dismiss", () => save(row.blocks, "Suggestion dismissed.")))
    }
    render = []
    list.replaceChildren(...order.map(drawBlock))
    refresh()
    add.hidden = !editing || order.length === Object.keys(blockNames).length
    if (!add.hidden) {
      for (const [kind, name] of Object.entries(blockNames)) {
        if (order.includes(kind)) continue
        const item = control(`Add ${name}`, () => {
          draft.blocks = [...order, kind].join()
          memory.error = ""
          paint(`Move ${name} up`)
          actions.announce(`${name} added at position ${order.length + 1}.`)
        }, "plus", "small")
        add.append(item)
      }
    }
    if (refocus) {
      const enabled = [...article.querySelectorAll("[data-action]:enabled")]
      const find = name => enabled.find(el => el.dataset.action === name)
      const target = find(restore) || find(fallback) || title
      target.focus({ preventScroll: true })
      if (preferred) target.scrollIntoView({ block: "nearest" })
    }
  }

  return {
    entry, head, body, exit, close, back, refresh,
    get opened() { return !body.hidden },
    update(next, layout, state, busy) {
      if (memory !== state) close()
      entry.hidden = !state
      entry.disabled = busy
      const incoming = layout || builtIn
      const changed = row !== incoming || task?.revision !== next?.revision || memory !== state
      const live = task !== next
      task = next
      row = incoming
      memory = state
      if (!state) return
      if (changed) {
        settle()
        paint()
      } else if (live && !body.hidden) refresh()
    }
  }
}

export function createReview(article, port, actions) {
  let task = null
  let repo = null
  let flags = {}
  let decision = null
  let diff = null
  let files = null
  let proofStamp = ""
  let runStamp = ""
  let planStamp = ""
  let branchStamp = ""
  let lastStatus = ""
  let lastNote = ""
  let paintDispose = null
  let painted = null
  let whole = false
  let focus = ""
  let restore = null
  const logs = new Map()

  const stamp = node("div", "stamp")
  const request = node("h1", "scope")
  const unfold = button("Show the whole request", () => {
    whole = !whole
    renderRequest()
  }, "small unfold")
  const prior = earlierRequests(article, port, actions.announce)
  const earlier = node("summary")
  const previousTurns = node("div", "turn-list")
  const turns = node("details", "turns", earlier, previousTurns)
  turns.ontoggle = () => { if (!turns.open && prior.details.parentNode === turns) prior.close() }
  const latest = node("span", "meta", "Latest follow-up")
  const attachments = node("div", "stack")
  attachments.hidden = true
  let attachedRow = null
  const requestBody = node("div", "stack request-body", latest, request, unfold, attachments, turns, prior.details)
  const personal = createMyView(article, port, actions, focusPanel, digest => diff?.recap(digest))
  const scope = node("section", "section annotated", stamp, requestBody, personal.entry)
  let shownText = ""
  const phase = node("strong")
  const acknowledgement = node("span", "meta")
  const outcome = button("", () => focusPanel("evidence"), "quiet small proof-summary")
  outcome.firstChild.id = "branch-proof-summary"
  outcome.append(icon("forward"))
  // The attempt may combine a host routing notice with the model's own note.
  const noteText = node("p", "prose")
  const progress = node("div", "attempt-note", node("strong", "meta", "Before checks · "), noteText)
  progress.setAttribute("aria-live", "off")
  const problem = node("p", "error")
  const blocked = node("p", "meta")
  const stale = node("p", "stale", "Last known state · Reconnect to refresh the evidence.")
  const runList = node("div", "runs")
  const activity = node("details", "assignment", node("summary", "", "Activity and assignment"))
  const assignment = node("div", "stack")
  activity.append(assignment)
  const assigned = node("span", "meta assigned")
  const state = node("div", "status", icon("activity"), phase, acknowledgement, outcome, assigned)
  const status = node("section", "section stack live-run", stale, state, progress, problem, blocked, runList, activity)
  status.tabIndex = -1
  const exit = button("Back to request", () => focusPanel(""), "quiet small", "back")
  exit.title = "Back to request (Escape)"
  const focusTitle = node("strong", "grow")
  const focusBar = node("div", "focus-bar row", exit, focusTitle)
  focusBar.hidden = true
  const snapshot = node("div", "stack")
  const frame = node("div", "frame")
  frame.inert = true
  frame.setAttribute("aria-hidden", "true")
  const paintStatus = node("p", "meta")
  const flow = node("details", "", node("summary", "", "Visual flow"), paintStatus, frame)
  flow.hidden = typeof port.paint !== "function"
  const expand = button("Focus changes", () => focusPanel("changes"), "quiet small", "expand")
  expand.setAttribute("aria-keyshortcuts", "Control+Shift+D Meta+Shift+D")
  expand.title = "Focus changes (Command or Control + Shift + D)"
  const change = node("section", "section stack changes", node("div", "row", expand), snapshot, flow)
  const evidence = node("p")
  const proofs = node("div")
  const recheck = button("Recheck", () => {
    if (task && canRecheck()) actions.command("task.recheck", { candidate: task.candidate.digest }, task)
  })
  const inspect = button("Focus evidence", () => focusPanel("evidence"), "quiet small", "expand")
  inspect.setAttribute("aria-keyshortcuts", "Control+Shift+E Meta+Shift+E")
  inspect.title = "Focus evidence (Command or Control + Shift + E)"
  const proofSection = node("section", "section stack evidence", node("div", "row",
    node("h2", "grow", "Evidence"), recheck, inspect), evidence, proofs)
  proofSection.id = "review-evidence"
  outcome.setAttribute("aria-controls", proofSection.id)
  proofSection.tabIndex = -1
  const result = node("div", "stack")
  const destination = node("details", "branch-info")
  const create = button("Create branch…", requestBranch, "primary", "branch")
  const deny = button("Deny request", () => {
    if (task?.decision && flags.online && !flags.busy)
      actions.command("task.deny", { decision: task.decision.id }, task)
  }, "quiet")
  const actionReason = node("p", "meta")
  actionReason.id = "branch-action-reason"
  actionReason.setAttribute("role", "status")
  const branch = node("section", "section stack", result, destination)
  // The next step stays in view however long the change is.
  const next = node("div", "next row", actionReason, deny, create)
  article.append(focusBar, scope, personal.head, status, personal.body, change, proofSection, branch, next)

  // Expand the existing artifact. Keep the original controls, scroll and
  // line selection alive and leave the request editor mounted throughout.
  function focusPanel(name, returnToRequest = true) {
    if (name && (!task || (name !== "activity" && !task.candidate))) return
    if (name) prior.close()
    const reading = article.parentElement
    if (name && !focus) restore = { element: document.activeElement, top: reading.scrollTop }
    const fromApp = actions.showInspector?.(Boolean(name))
    focus = name
    focusBar.hidden = !focus
    article.dataset.focus = focus
    if (focus) {
      put(exit.lastChild, fromApp ? "Back to app" : personal.opened ? "Back to My view" : "Back to request")
      exit.title = exit.textContent + " (Escape)"
      const label = { changes: "All task changes", activity: "Activity", evidence: "Evidence" }[name]
      put(focusTitle, `${label} · r${task.revision} · ${task.plan.repo}`)
      reading.scrollTop = 0
      if (name === "changes") {
        exit.focus({ preventScroll: true })
        diff.focus()
      }
      else (name === "activity" ? status : proofSection).focus({ preventScroll: true })
    } else {
      if (returnToRequest && restore) {
        reading.scrollTop = restore.top
        const target = restore.element?.isConnected && !restore.element.disabled ? restore.element :
          fromApp || (personal.opened ? personal.exit : reading)
        target.focus({ preventScroll: true })
      }
      restore = null
    }
  }

  function handleKey(event) {
    if (event.key === "Escape" && focus && event.target.tagName !== "INPUT") {
      event.preventDefault()
      focusPanel("")
      return
    }
    if (!task?.candidate || !event.shiftKey || !(event.metaKey || event.ctrlKey) || event.altKey) return
    const name = { d: "changes", e: "evidence" }[event.key.toLowerCase()]
    if (name) {
      event.preventDefault()
      if (!event.repeat) focusPanel(name === focus ? "" : name)
    }
  }

  function releasePaint() {
    try { paintDispose?.() }
    catch { message(paintStatus, "The visual frame could not close cleanly.") }
    paintDispose = null
    painted = null
    frame.replaceChildren()
  }

  function showFlow() {
    if (!flow.open || flow.hidden || !task?.candidate) {
      releasePaint()
      return
    }
    if (painted) return
    painted = task
    message(paintStatus, `Visual snapshot · r${task.revision} · ${time(task.at)}`)
    try {
      paintDispose = port.paint(frame, taskForView(task))
    } catch {
      releasePaint()
      message(paintStatus, "Visual rendering is unavailable. The change and evidence remain readable here.")
    }
  }
  flow.ontoggle = showFlow

  function remember() {
    diff?.remember()
    files?.remember()
    for (const log of logs.values()) log.remember()
  }

  function releaseArtifacts() {
    diff?.dispose()
    files?.dispose()
    diff = files = null
    for (const log of logs.values()) log.dispose()
    logs.clear()
    snapshot.replaceChildren()
    proofs.replaceChildren()
    proofStamp = ""
    flow.open = false
    releasePaint()
  }

  function canRecheck() {
    return Boolean(task?.candidate && !task.queued && !task.stopRequested && !task.runs.length &&
      task.proofs.some(p => p.verdict === "failed" || p.verdict === null) &&
      flags.online && !flags.busy)
  }

  function canCreate() {
    return Boolean(task?.candidate && !task.queued && diff?.state === "ready" && task.blocked === null && repo?.ready &&
      flags.online && !flags.busy && !flags.dirty && !flags.capture)
  }

  function requestBranch() {
    if (!canCreate() || decision?.dialog.open) return
    if (!task.decision) {
      actions.command("task.propose", { candidate: task.candidate.digest, branch: task.branch }, task)
      return
    }
    const original = task
    const location = JSON.stringify(repo)
    const exact = JSON.stringify(original)
    const valid = () => canCreate() && task?.id === original.id &&
      task.decision?.id === original.decision.id && task.decision.subject === original.decision.subject &&
      task.rev === original.rev && JSON.stringify(task) === exact && JSON.stringify(repo) === location
    decision = confirmation(actions.root, original, repo, attachedText(flags.trays), valid, actions.press)
  }

  function renderRequest() {
    const text = shownText
    const { long, folds } = requestSize(text)
    const preview = compactReferences(text)
    put(request, whole ? text : preview ?? text)
    if (preview) request.setAttribute("aria-label", text)
    else request.removeAttribute("aria-label")
    request.classList.toggle("long", long)
    request.classList.toggle("folded", folds && !whole)
    unfold.hidden = !folds && !preview
    unfold.setAttribute("aria-expanded", String(whole))
    put(unfold.lastChild, folds ? (whole ? "Show less" : turns.hidden ? "Show the whole request" : "Show the whole follow-up") :
      (whole ? "Hide source IDs" : "Show source IDs"))
  }

  function renderTurns() {
    const parts = flags.showTurns && displayTurns(task)
    shownText = parts ? parts.pop() : task.text
    latest.hidden = turns.hidden = !parts
    turns.open = false
    previousTurns.replaceChildren()
    if (parts) {
      const preview = parts[0].replace(/\s+/gu, " ").trim()
      earlier.replaceChildren("Earlier turns", node("span", "meta", ` · ${parts.length}`),
        node("span", "clip turn-preview", preview))
      previousTurns.append(...parts.map((text, i) => node("div", "turn",
        node("span", "meta", i ? "Follow-up" : "Request"), node("p", "literal", text))))
      turns.append(prior.details)
    } else requestBody.append(prior.details)
    renderRequest()
  }

  function renderAttached() {
    const row = flags.trays ?? null
    if (row === attachedRow) return
    attachedRow = row
    const rows = (row?.sent ?? []).map(tray => attachment(port, `Attached · r${tray.revision}`, tray))
    if (row?.queued) rows.push(attachment(port, "Attached to the queued follow-up", row.queued))
    attachments.replaceChildren(...rows)
    attachments.hidden = !rows.length
  }

  function renderNote() {
    const note = task.note ?? ""
    progress.hidden = !note
    if (note === lastNote) return
    lastNote = note
    noteText.replaceChildren(...splitNames(note).map(part => part.code ? node("code", "", part.text) : part.text))
  }

  function renderActivity() {
    const signature = JSON.stringify([task.runs, task.revision])
    if (runStamp !== signature) {
      runStamp = signature
      const existing = new Map(Array.from(runList.children, row => [row.dataset.id, row]))
      const rows = task.runs.map(run => {
        const state = runState(run)
        const label = runLabels[run.flow]
        const row = existing.get(run.id) || node("details", "run", node("summary"))
        row.dataset.id = run.id
        row.classList.toggle("stale", run.revision !== task.revision)
        row.classList.toggle("run-warning", run.withdrawn || run.status === "unknown")
        row.firstChild.replaceChildren(node("span", "run-name", `${label} · ${run.ref ?? run.id.slice(0, 8)}`),
          node("span", "meta", `r${run.revision} · ${state}`))
        row.querySelector(".facts")?.remove()
        row.append(facts([["Flow", run.flow], ["Run", run.id], ["Reference", run.ref],
          ["Candidate", run.candidate], ["Requested", time(run.at)]]))
        return row
      })
      for (const row of existing.values()) if (!rows.includes(row)) row.remove()
      rows.forEach((row, i) => {
        if (row !== runList.children[i]) runList.insertBefore(row, runList.children[i] ?? null)
      })
      runList.hidden = !rows.length
    }
    const plan = JSON.stringify([task.id, task.plan, task.seed, task.branch, !!task.candidate, task.runs.length])
    if (planStamp !== plan) {
      planStamp = plan
      assignment.replaceChildren(facts([
        ["Task", task.id], ["Repository", task.plan.repo], ["Base", task.plan.base],
        ["Target", task.branch], ["Route", task.plan.route.id],
        ["Provider", task.plan.route.provider], ["Seed", task.seed]
      ]), node("p", "meta", "This is the assigned route. The served model is not reported in this view."))
      if (!task.candidate && task.plan.requirements.length) {
        assignment.append(node("p", "meta", `Required work · ${task.plan.requirements.map(r => r.id).join(", ")}`))
      }
      if (!task.runs.length) assignment.prepend(node("p", "meta", "No outstanding runs."))
    }
  }

  function proofLog(key, proof) {
    const label = proof.verdict === null ? "Earlier log" : "View log"
    if (proof.kind !== "check" || proof.verdict !== "failed" || !actions.failureExcerpt)
      return artifact(port, label, proof.log, flags.memory, false)

    const target = { task: task.id, revision: task.revision, candidate: task.candidate.digest,
      check: proof.id, log: proof.log }
    const log = artifact(port, label, proof.log, flags.memory, false, null, refresh)
    let excerpt
    const add = button("Add failure to request", event => {
      if (!event.isTrusted || !add.isConnected || add.disabled || !excerpt ||
          logs.get(key) !== log || log.displayedText === null) return
      actions.failureDraft(target, excerpt, true)
    }, "small", "plus")
    const hint = node("span", "meta grow")
    const row = node("div", "row failure-action", add, hint)
    function refresh() {
      if (logs.get(key) !== log || log.displayedText === null) return row.remove()
      // Transform only once, from the full verified blob, never screen text.
      if (excerpt === undefined) excerpt = actions.failureExcerpt(
        target.check, target.revision, target.candidate, log.displayedText)
      if (!excerpt) return
      const reason = actions.failureDraft(target, excerpt, false)
      if (reason === null) return row.remove()
      const duplicate = reason === "Already in request"
      put(add.lastChild, duplicate ? reason : "Add failure to request")
      add.disabled = Boolean(reason)
      message(hint, duplicate ? "" : reason || "Adds a quoted excerpt to your draft.")
      if (!row.parentNode) log.element.append(row)
    }
    log.refreshFailure = refresh
    return log
  }

  function refreshFailures() {
    for (const log of logs.values()) log.refreshFailure?.()
  }

  function renderProofs() {
    const signature = JSON.stringify([task.proofs, task.plan.requirements])
    if (signature === proofStamp) return
    proofStamp = signature
    const retained = new Map()
    const rows = task.proofs.map((proof, index) => {
      const requirement = task.plan.requirements[index]
      const verdict = verdictOf(proof)
      const kind = proof.kind === "review" ?
        (proof.independent ? "Independent review" : "Review · Shared provider") : "Required check"
      const record = node("section", "proof stack",
        node("div", "row", node("strong", "grow", proof.id),
          node("span", proof.verdict === "failed" ? "error" : proof.verdict === "passed" ? "good" : "", verdict)),
        node("div", "meta", `${kind} · r${task.revision}${proof.failures ? ` · ${proof.failures} recorded failures` : ""}`))
      const details = node("details", "", node("summary", "", "Definition and inputs"),
        facts([["Definition", requirement.spec], ["Candidate", task.candidate.digest],
          ["Requested route", requirement.route?.id], ["Requested provider", requirement.route?.provider], ["Log", proof.log]]))
      record.append(details)
      if (proof.log) {
        const key = `${proof.id}/${proof.kind}/${proof.log}/${proof.verdict}`
        const log = logs.get(key) || proofLog(key, proof)
        retained.set(key, log)
        record.append(log.element)
      }
      return record
    })
    for (const [key, log] of logs) if (!retained.has(key)) log.dispose()
    logs.clear()
    for (const [key, log] of retained) logs.set(key, log)
    proofs.replaceChildren(...rows)
  }

  function renderBranch() {
    const signature = JSON.stringify([task.applied, task.candidate?.digest, task.branch,
      task.plan.base, task.plan.repo, task.revision, task.decision, repo?.where, repo?.name])
    if (branchStamp !== signature) {
      branchStamp = signature
      result.replaceChildren()
      if (task.applied) {
        const applied = task.applied
        const earlier = applied.revision !== task.revision || applied.candidate !== task.candidate?.digest
        result.append(node("h2", "", earlier ? "Earlier local branch" : "Local branch created"),
          facts([["Branch", applied.branch], ["Commit", applied.commit], ["Revision", `r${applied.revision}`],
            ["Candidate", applied.candidate], ["Decision", applied.decision]]))
      }
      destination.replaceChildren()
      if (task.candidate && task.blocked !== "already_applied") {
          destination.append(node("summary", "", task.decision ? "Review the branch decision" : "Local branch"),
          facts([["Destination", `${repo?.name || task.plan.repo}${repo ? ` · ${repo.where}` : ""}`],
            ["Branch", task.branch], ["Base", task.plan.base], ["Candidate", task.candidate.digest],
            ["Decision", task.decision?.id], ["Subject", task.decision?.subject]]),
          node("p", "meta", "A new local branch with all changes for this task. Your checkout stays untouched. No push."))
      }
    }
    branch.hidden = !task.applied && !task.candidate
    destination.hidden = !destination.childElementCount
    deny.hidden = !task.decision
    deny.disabled = !flags.online || flags.busy
    create.hidden = !task.candidate || task.blocked === "already_applied" ||
      task.phase === "applying" || task.stopRequested
    create.disabled = !canCreate()
    next.hidden = create.hidden && deny.hidden
    put(create.lastChild, task.decision ? "Review decision…" : "Create branch…")
    const diffReason = diff?.state === "ready" ? "" :
      diff?.state === "closed" ? `Open All task changes to review r${task.revision}.` :
      diff?.state === "failed" ? `The diff for r${task.revision} could not be shown. Choose Try again under All task changes.` :
      `Loading the diff for r${task.revision} before branch review.`
    const otherReason = task.queued?.held ? "Remove the held follow-up before creating a branch." :
      task.queued ? "Wait for the queued follow-up or remove it before creating a branch." : flags.dirty ?
      `Send or discard the unsent ${flags.followup ? "follow-up" : "correction"} before creating a branch.` :
      flags.capture ? "Finish dictation before reviewing the decision." :
      !repo?.ready ? repo?.reason || "The destination is unavailable." :
      !flags.online ? "Reconnect to review this decision." :
      task.blocked === "busy" ? "Wait for all outstanding work to finish." : ""
    message(actionReason, create.hidden ? "" : [diffReason, otherReason].filter(Boolean).join(" "))
  }

  function update(next, nextRepo, nextFlags) {
    const previous = task
    const turnsChanged = flags.showTurns !== nextFlags.showTurns
    const changed = previous?.id !== next?.id
    const candidateChanged = changed || previous?.revision !== next?.revision ||
      previous?.candidate?.digest !== next?.candidate?.digest ||
      previous?.candidate?.tree !== next?.candidate?.tree ||
      previous?.candidate?.diff !== next?.candidate?.diff ||
      previous?.candidate?.files !== next?.candidate?.files
    const sameFlags = Object.keys(nextFlags).every(key => flags[key] === nextFlags[key])
    if (previous === next && repo === nextRepo && sameFlags) return refreshFailures()
    if (candidateChanged) {
      if (focus && (focus !== "activity" || changed || previous?.revision !== next?.revision))
        focusPanel("", !changed && previous?.revision === next?.revision)
      if (previous && !changed) {
        article.parentElement.scrollTop = 0
        actions.announce("The request or change was updated. Review the latest revision.")
      }
      destination.open = false
      releaseArtifacts()
    }
    task = next
    repo = nextRepo
    flags = nextFlags
    if (decision?.dialog.open && !decision.valid()) {
      decision.close()
      actions.announce("The branch decision changed or became unavailable. Review the current state again.")
    }
    if (changed || previous?.revision !== next?.revision) whole = false
    if (changed) {
      activity.open = false
      runStamp = planStamp = branchStamp = lastStatus = ""
    }
    article.hidden = !task
    prior.update(task, flags)
    if (!task) return
    put(stamp, `r${task.revision}`)
    if (changed || turnsChanged || previous?.revision !== task.revision || previous?.text !== task.text) renderTurns()
    renderAttached()
    put(phase, phaseName(task))
    put(assigned, `Assigned · ${task.plan.route.id}`)
    state.dataset.phase = task.phase
    const ack = ["stopping", "stopped"].includes(task.phase) ? "" :
      task.workersUpdated ? `Workers updated · r${task.revision}` :
      task.stopRequested || task.phase === "failed" ? `No worker acknowledgement for r${task.revision}` :
      `Worker acknowledgement pending · r${task.revision}`
    const summary = task.candidate && !flags.stale && ["review", "deciding"].includes(task.phase) ?
      reviewResult(task) : null
    state.dataset.result = summary?.tone || ""
    outcome.hidden = !summary
    put(outcome.firstChild, summary?.text)
    outcome.title = summary?.tone === "limited" ? limited : "Inspect evidence"
    outcome.setAttribute("aria-label", summary ? `${summary.text}. Inspect evidence` : "")
    create.setAttribute("aria-describedby", summary ? `${outcome.firstChild.id} ${actionReason.id}` : actionReason.id)
    message(acknowledgement, summary && task.workersUpdated ? "" : ack)
    renderNote()
    const issue = problemText(task)
    const reason = blocker(task)
    message(problem, issue)
    message(blocked, reason)
    stale.hidden = !flags.stale
    const stampKey = JSON.stringify([task.id, task.revision, task.phase, task.workersUpdated,
      task.problem, task.blocked, reason, summary?.text])
    if (lastStatus !== stampKey && !flags.stale) {
      lastStatus = stampKey
      actions.announce([phaseName(task) + ".", summary ? summary.text + "." : ack && ack + ".",
        issue, reason].filter(Boolean).join(" "))
    }
    renderActivity()
    change.hidden = proofSection.hidden = !task.candidate
    if (task.candidate) {
      if (candidateChanged) {
        // Same-revision activity can replace the task row without replacing
        // this artifact. Quote against the latest row only while it owns it.
        const currentDiff = artifact(port, "Diff", task.candidate.diff, flags.memory, true,
          (line, text) => {
            if (diff === currentDiff) actions.quote(task, line, text)
          }, () => {
            if (diff === currentDiff) {
              renderBranch()
              if (personal.opened) personal.refresh()
            }
          })
        diff = currentDiff
        files = artifact(port, "Changed files", task.candidate.files, flags.memory, false)
        snapshot.replaceChildren(diff.element,
          node("details", "snapshot-details", node("summary", "", "Snapshot details"),
            facts([["Base", task.plan.base], ["Tree", task.candidate.tree],
              ["Candidate", task.candidate.digest], ["Diff", task.candidate.diff], ["Files", task.candidate.files]]), files.element))
      }
      diff.enable(!flags.capture && !flags.busy && !flags.stale)
      put(evidence, evidenceText(task))
      renderProofs()
      refreshFailures()
      recheck.hidden = task.stopRequested || task.runs.length > 0 ||
        !task.proofs.some(p => p.verdict === null || p.verdict === "failed")
      recheck.disabled = !canRecheck()
    }
    renderBranch()
  }

  return {
    update,
    personal,
    handleKey,
    focusPanel,
    get focused() { return Boolean(focus) },
    recap(current) {
      if (!flags.online || flags.stale || flags.busy || !task?.candidate || !current?.candidate ||
          current.id !== task.id || current.revision !== task.revision ||
          current.candidate.digest !== task.candidate.digest) return null
      return diff?.recap(current.candidate.diff) ?? null
    },
    remember,
    dispose() {
      personal.close()
      decision?.close()
      prior.dispose()
      flow.ontoggle = null
      releaseArtifacts()
      article.replaceChildren()
    }
  }
}
