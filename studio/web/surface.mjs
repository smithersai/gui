import {
  node, button, icon, put, message, sheet, facts, phaseName, taskProblem, createApps, createReview, codeLine, turnSeparator,
  attachedText
} from "./review.mjs"
import { compactReferences, matchingFiles, sourceMarker, visibleSource } from "./diff.mjs"

const encoder = new TextEncoder()
const limit = 16384
const sourceScope = correction => correction ?
  "Only referenced files are in scope. Earlier changes carry over. No new files." :
  "Only referenced files are in scope. The worker cannot create new files."
const incompleteScope = task => task?.phase === "failed" && task.problem === "reference_incomplete"
const editScope = "Reference every file changed earlier, or remove all references to use all approved files."
function needsScopeEdit(task, state) {
  if (!incompleteScope(task)) return false
  const { text } = state.draft
  if (state.followup || text === task.text) return true
  if (!sourceMarker.test(text)) return false
  // Only a new path can cover a missing file. Validate whole tokens with
  // the preview reader before comparing their paths (which cannot contain ':').
  if (!compactReferences(text)) return true
  return text.split("[Source ").slice(1).every(token =>
    task.text.includes("[Source " + token.slice(0, token.indexOf(":") + 1)))
}
const roles = {
  lead: "Lead",
  build: "Implementation",
  ui: "Interface",
  review: "Independent review"
}
const executable = route => route.role === "build" || route.role === "ui"
const keyFor = id => id == null ? "new" : `task/${id}`
const turnKey = id => `followup/${id}`
const suggestionTitle = item => item.queueEdit ? "Unsaved queue edit" : "Transcript to review"
const viewSuggestion = "View suggestion"
const liveLayouts = view => view?.status === "online" ? view.layouts : undefined
const dirty = state => state?.editing && (!state.followup || Boolean(state.draft.text))
const canFollow = task => task && !incompleteScope(task) && !task.stopRequested && !task.decision &&
  !(task.candidate && task.applied?.candidate === task.candidate.digest) &&
  !["unknown", "applying", "stopping", "stopped", "applied", "deciding"].includes(task.phase) &&
  !task.runs.some(run => run.flow === "apply")
const running = task => task && ["starting", "working", "checking"].includes(task.phase)
const canDefer = task => running(task) && canFollow(task) && !task.problem &&
  task.runs.some(run => !run.withdrawn && run.revision === task.revision) &&
  !task.proofs.some(proof => proof.verdict === "failed" || proof.verdict === "consistent")
const canQueue = task => canDefer(task) && !task.queued
const noFollowupRoom = "Use Edit request to make room within 16 KiB."
const draftBytes = text => !text ? 0 : text.length > limit ? Infinity : encoder.encode(text).length
// Task rows are immutable. Measure the accepted request once, even while dictating.
const followupCapacity = new WeakMap()
function followupIssue(task, text, bytes = draftBytes(text)) {
  if (sourceMarker.test(text))
    return "Use Edit request to change source references."
  if (!followupCapacity.has(task))
    followupCapacity.set(task, limit - encoder.encode(task.text + turnSeparator).length)
  const room = followupCapacity.get(task)
  if (room <= 0) return noFollowupRoom
  if (bytes > room)
    return "The full request would exceed 16 KiB. Shorten your follow-up or edit the request."
  return ""
}
const short = text => text.replace(/\s+/gu, " ").trim().slice(0, 100)
const reason = error => error?.message || "The host could not complete this request."
/** The host refuses a branch while a test of the same proposal runs or stays unresolved on its Mac. Nothing was done then. */
const heldByTest = error => ["proposal_testing", "proposal_unresolved", "proposal_unreadable"].includes(error?.code)
const routeLabel = r => `${r.name} · ${r.model} · ${r.effort}`
/** False until the host has read the repository, and in one without a commit. */
const hasCommit = repo => /[^0]/.test(repo.base)
const repoLabel = r => `${r.name}${hasCommit(r) ? ` / ${r.branch ?? "Detached"}` : ""} · ${r.where}`
const cloudFlows = "This Mac · Cloud flows"
const cloudPaused = "This Mac · Cloud paused"
const uploadApproval = "Cloud proposal tests need separate upload approval."
const changed = (row, stamp) => Boolean(stamp) && (!row || !["", stamp].includes(choiceOf(row)))
const destination = r => `${r.provider} · ${r.account} · Paid by ${r.payer} · ${r.destination}`
/** What a person chose. Its status may change under the choice: "Checking this account" and then ready, or
 * one more edited file. Another account, payer or commit is another choice. */
const choiceOf = row => {
  if (!row || row.base && !hasCommit(row)) return ""
  const { ready: _ready, reason: _reason, excluded: _excluded, ...chosen } = row
  return JSON.stringify(chosen)
}
// A pause changes the status of the selected repository, not the destination.
// Correction confirmations and voice captures still compare the exact row.
const repoChoice = repo => repo?.where === cloudPaused ? { ...repo, where: cloudFlows } : repo
const sameSelection = (a, b) => a.anchor === b.anchor && a.head === b.head

// Only the accepted revision has a plan. A model's presence in the picker
// says nothing about who was requested, or who will review a correction.
const providerNames = new Map([["google", "Google"], ["openai", "OpenAI"], ["anthropic", "Anthropic"]])
function reviewRequest({ plan, revision }) {
  const reviews = plan.requirements.filter(item => item.kind === "review")
  const providers = [...new Set(reviews.map(({ route }) => providerNames.get(route.provider) ?? route.provider))]
  return providers.length ? `Requested from ${providers.join(", ")} for r${revision}. The next reviewer may change.` :
    `No model review requested for r${revision}. The next revision may request one.`
}

/** What a correction sends besides its words. It can change while the request stays at the same revision. */
const carriedStamp = (task, row) => JSON.stringify([
  task.candidate?.digest ?? task.seed ?? null, (row?.sent ?? []).map(({ revision, digest }) => [revision, digest])
])

/** Names all of it before the words, because comparing the words cannot show it. `correction_carries` in
 * crates/ui/src/attached.rs has the same sentences. See protocol/TRAY.md. */
function carriedAlong(task, row, openNew) {
  const attached = attachedText(row)
  const change = task.candidate ? `The change from r${task.revision}` : task.seed ? "An earlier change of this task" : ""
  if (!attached && !change) return null
  const title = "Goes along with this correction"
  const section = node("section", "stack carried", node("h3", "", title))
  section.setAttribute("aria-label", title)
  if (attached) section.append(
    node("p", "", `${attached} A correction replaces only the words. Removing a file reference does not remove an attachment.`),
    facts(row.sent.map(({ revision, names, files, blocks }) => {
      const more = files + blocks - names.length
      return [`r${revision}`, names.join(", ") + (more ? ` and ${more} more` : "")]
    })),
    node("p", "meta", "To read the exact text, choose Keep editing and open it under the current request."))
  if (change) section.append(node("p", "", `${change} goes along, and the worker continues from it.`))
  section.append(
    node("p", "", "Only new work leaves this behind. It has a draft of its own, so copy the words you want first. " +
      "Opening it sends nothing, and this correction stays here."),
    node("div", "row", button("Open New work", openNew, "small", "plus")))
  return section
}

function selection(field) {
  const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = field
  return direction === "backward" ? { anchor: end, head: start } : { anchor: start, head: end }
}

function setSelection(field, draft) {
  const { anchor, head } = draft
  field.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head), anchor > head ? "backward" : "forward")
}

function picker(label) {
  const select = node("select")
  select.setAttribute("aria-label", label)
  return select
}

function options(select, label, rows, format, value, readyOnly = false) {
  const items = [new Option(label, "")]
  for (const row of rows) {
    const item = new Option(`${format(row)}${row.ready ? "" : " · Unavailable"}`, row.id)
    item.disabled = readyOnly && !row.ready
    items.push(item)
  }
  select.replaceChildren(...items)
  select.value = value || ""
  if (select.selectedIndex < 0) select.selectedIndex = 0
}

function needsAttention(task) {
  return ["review", "deciding", "failed", "unknown"].includes(task.phase) ||
    Boolean(task.problem || task.queued?.held) || task.blocked === "proof_failed"
}

function searchText(task, repo) {
  return [
    task.id, task.text, task.branch, task.plan.repo, repo?.name, task.plan.route.id,
    task.plan.route.provider, task.phase, task.problem, taskProblem(task)?.what,
    task.note, task.decision?.id,
    task.applied?.branch, task.applied?.commit, task.candidate?.digest,
    ...task.proofs.map(p => `${p.id} ${p.verdict ?? ""}`),
    ...task.runs.map(r => `${r.flow} ${r.id} ${r.ref ?? ""}`)
  ].join(" ").toLocaleLowerCase()
}

export function mount(root, port, speaker = null, checklist = null, spoken = null, failureExcerpt = null) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const on = (target, name, fn, options = {}) =>
    target.addEventListener(name, fn, { ...options, signal })
  const narrow = matchMedia("(max-width: 1023px)")
  const sessions = new Map()
  const operations = new Set()
  const history = []
  const forward = []
  let tasks = new Map()
  let layouts = new Map()
  let trays = new Map()
  let repos = new Map()
  let pausedRepos = new Set()
  let routes = new Map()
  let view
  let current
  let composing = false
  let capture = null
  let reply = null
  let tucked = false
  let drawer = null
  let modal = null
  let listFrame = 0
  let pageSize = 60
  let filter = false
  let attentionCount = 0
  let lastRepoRows
  let lastRouteRows
  let lastTitle
  let lastAnnouncement = ""
  let lastSelection = null
  let navGeneration = 0
  let first = true
  let restoring = true
  let permissionPending = false
  let connectionPending = false
  let localError = ""
  let queueNotice = null
  let previouslyFocused = null
  let source = null
  let lookup = null
  let app = null

  function taskTitle(task) {
    if (view.followup && task.revision > 1) {
      const original = short(task.text.split(turnSeparator, 1)[0])
      if (original) return original
    }
    return short(task.text)
  }

  const brand = node("div", "brand")
  const commandName = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl "
  const mark = node("img")
  mark.src = "/paper/mark.svg"
  mark.alt = ""
  brand.append(mark, node("span", "", "Smithers"))
  const workButton = button("Work", () => {
    if (narrow.matches) openWork()
    else {
      tucked = !tucked
      syncRail()
      sizeEditor()
    }
  }, "quiet square work-toggle", "panel")
  workButton.lastChild.className = "sr"
  const back = button("Back", () => {
    if (app) backFromApp()
    else if (!source && review.personal.opened) backFromView()
    else travel(history, forward)
  }, "quiet square history", "back")
  const next = button("Forward", () => travel(forward, history), "quiet square history", "forward")
  for (const b of [back, next]) {
    b.lastChild.className = "sr"
    b.title = b.textContent
  }
  const workspaceName = node("strong", "clip")
  const branchName = node("span", "clip")
  const crumb = node("div", "crumb", icon("folder"), workspaceName, icon("branch"), branchName)
  const models = button("Models", openModels, "quiet models", "model")
  models.setAttribute("aria-haspopup", "dialog")
  const openFile = button("Open file", pickSource, "quiet open-file", "file")
  openFile.setAttribute("aria-keyshortcuts", "Meta+P Control+P")
  openFile.append(node("kbd", "", commandName + "P"))
  const connection = button("Connect host", connect, "quiet")
  const online = node("span", "connection online", "Online")
  const shortcuts = button("Keyboard shortcuts", openShortcuts, "quiet square small", "keyboard")
  shortcuts.lastChild.className = "sr"
  shortcuts.title = "Keyboard shortcuts"
  const device = node("span", "clip grow")
  const hostInfo = node("div", "rail-footer", device, shortcuts)
  const stop = button("Stop work", stopWork, "danger", "stop")
  const top = node("header", "top", brand, workButton, back, next, crumb, openFile, models, online, connection, stop)
  const banner = node("div", "banner")
  banner.setAttribute("role", "status")
  const live = node("div", "sr")
  live.setAttribute("role", "status")
  live.setAttribute("aria-atomic", "true")

  const newWork = button("New work", () => navigate(null), "quiet new", "plus")
  const search = node("input")
  search.type = "search"
  search.placeholder = "Search work"
  search.setAttribute("aria-label", "Search work")
  search.setAttribute("aria-keyshortcuts", "Meta+K Control+K")
  const searchBox = node("div", "search", icon("search"), search, node("kbd", "", commandName + "K"))
  const attention = button("Needs you", () => {
    filter = !filter
    pageSize = 60
    renderList()
  }, "quiet small attention", "inbox")
  const taskList = node("div", "rail-list")
  const emptyWork = node("p", "meta")
  emptyWork.id = "work-empty"
  emptyWork.setAttribute("role", "status")
  const apps = button("Apps", openApps, "quiet apps", "apps")
  apps.hidden = true
  apps.setAttribute("aria-controls", "installed-app")
  apps.setAttribute("aria-expanded", "false")
  const rail = node("nav", "rail", newWork, searchBox, apps, attention, taskList, hostInfo)
  rail.id = "work-list"
  workButton.setAttribute("aria-controls", rail.id)
  rail.setAttribute("aria-label", "Work")

  const article = node("article")
  const reading = node("div", "reading", article)
  reading.tabIndex = 0
  reading.setAttribute("aria-label", "Request, activity and evidence")
  const heading = node("h1", "sr", "New work")
  const editorLabel = node("label", "meta")
  editorLabel.htmlFor = "request"
  // Separate native undo histories. Undo in a follow-up must never restore
  // the entire accepted request as if it were additional instructions.
  const request = node("textarea")
  request.id = "request"
  const followup = node("textarea")
  followup.id = "followup"
  followup.hidden = true
  for (const input of [request, followup]) {
    input.rows = input === request ? 3 : 1
    input.setAttribute("aria-describedby", "source-scope request-context request-state")
    input.setAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter Alt+Space")
    input.spellcheck = true
  }
  let field = request
  const draftPreview = node("div", "source-preview")
  draftPreview.setAttribute("aria-hidden", "true")
  draftPreview.hidden = true
  const partial = node("div", "partial")
  partial.setAttribute("aria-live", "off")
  const mic = button("Turn on microphone", toggleVoice, "quiet dictate", "mic")
  const hold = button("Hold to talk", () => {}, "quiet hold", "hold")
  hold.setAttribute("aria-keyshortcuts", "Alt+Space")
  hold.title = "Hold Alt+Space while editing"
  const micStatus = node("span", "meta end")
  const micReason = node("p")
  const unavailable = node("details", "mic-unavailable meta",
    node("summary", "", icon("mic"), "Mic unavailable", icon("forward")), micReason)
  const micRow = node("div", "row mic-row", mic, hold, micStatus, unavailable)
  let readStatus = null
  const repoSelect = picker("Repository")
  const routeSelect = picker("Model for this request")
  const start = button("Start", () => submitDraft(), "primary end", "arrow")
  const after = button("After this", () => submitDraft(true), "after", "clock")
  after.setAttribute("aria-keyshortcuts", "Meta+Shift+Enter Control+Shift+Enter")
  after.setAttribute("aria-describedby", "request-state")
  start.setAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter")
  const sendHint = node("kbd", "send-hint", commandName + "↵")
  sendHint.setAttribute("aria-hidden", "true")
  const sendActions = node("div", "row send-actions", after, sendHint, start)
  const footer = node("div", "editor-footer", micRow, sendActions)
  const editor = node("div", "editor", request, followup, draftPreview, partial, footer)
  const cancel = button("Cancel edit", cancelEdit, "quiet")
  const edit = button("Edit request", () => beginEdit(), "", "edit")
  const replace = button("Edit request", () => beginEdit(), "quiet small", "edit")
  replace.title = "Edit the full request or change the model"
  const repoPicker = node("div", "picker", icon("folder"), repoSelect)
  const routePicker = node("div", "picker", icon("model"), routeSelect)
  const controls = node("div", "row destination", editorLabel, repoPicker, routePicker, cancel, replace)
  const context = node("div", "context meta")
  context.id = "request-context"
  const repoInfo = node("div")
  const routeInfo = node("div")
  const baseInfo = node("div", "extra mono")
  context.append(repoInfo, routeInfo, baseInfo)
  const stateLine = node("div", "meta grow")
  stateLine.id = "request-state"
  const statusRow = node("div", "row request-status", stateLine)
  const problem = node("div", "error")
  problem.setAttribute("role", "alert")
  const reconcile = button("Compare requests", compareDraft)
  const recover = button("Open accepted work", () => {
    if (current.accepted) navigate(current.accepted)
  }, "quiet small")
  const quoteHint = node("div", "bracket meta")
  const scopeHint = node("div", "bracket meta")
  scopeHint.id = "source-scope"
  const suggestions = node("div", "suggestions stack")
  const heard = node("span", "literal meta")
  const answer = node("strong")
  const answerDetail = node("p", "literal meta")
  const answerText = node("div", "stack grow", node("div", "row", answer, heard), answerDetail)
  answerText.setAttribute("role", "status")
  answerText.setAttribute("aria-atomic", "true")
  const insertWords = button("Insert as text", insertReply, "small")
  const dismiss = button("Dismiss", () => {
    clearReply()
    const target = current.editing ? field : dictateEdit.hidden ? edit : dictateEdit
    target.focus({ preventScroll: true })
  }, "quiet small")
  const response = node("section", "voice-answer bracket row", answerText,
    node("div", "row", insertWords, dismiss))
  response.setAttribute("aria-label", "Dictation response")
  response.hidden = true
  const dictateEdit = button("Dictate correction", event => {
    if (composing || (!capture && (pending(current) || !tasks.has(current.id)))) return
    // A spoken question must not open or persist an unsent correction.
    toggleVoice(event)
  }, "quiet", "mic")
  const correctionHint = node("span", "meta grow")
  const closedPartial = node("div", "partial literal")
  closedPartial.setAttribute("aria-live", "off")
  const closed = node("div", "row correction", correctionHint, dictateEdit, edit, closedPartial)
  const queueTitle = node("strong")
  const queueHint = node("span", "meta")
  queueHint.id = "queued-hint"
  const queueText = node("p", "literal queued-text")
  queueText.tabIndex = 0
  queueText.id = "queued-text"
  const queueHeading = node("div", "row", icon("clock"), queueTitle)
  queueHeading.setAttribute("role", "status")
  queueHeading.setAttribute("aria-atomic", "true")
  const queueActions = node("div", "queue-actions")
  const queuePanel = node("section", "queued bracket", queueHeading, queueText, queueHint, queueActions)
  queuePanel.setAttribute("aria-label", "Queued follow-up")
  let shownQueue = null
  if (speaker) speaker.onChange = failed => {
    paintReader()
    if (failed) announce("Could not read the status on this device.")
  }
  const composeInner = node("div", "compose-inner", heading, response, queuePanel, closed, controls, quoteHint,
    editor, scopeHint, statusRow, context, problem, reconcile, recover, suggestions)
  const composer = node("section", "composer", composeInner)
  composer.setAttribute("aria-label", "Request editor")
  const inspector = node("section", "source-inspector")
  inspector.setAttribute("aria-label", "Committed source")
  inspector.hidden = true
  const appPage = node("section", "app-page")
  appPage.id = "installed-app"
  appPage.setAttribute("aria-label", "Installed apps")
  appPage.hidden = true
  const page = node("main", "page", reading, inspector, appPage, composer)
  const workspace = node("div", "workspace", rail, page)
  root.replaceChildren(top, banner, workspace, live)

  const review = createReview(article, port, {
    root,
    command: (tag, payload, task) => dispatch(tag, payload, task),
    press: task => dispatch("press", null, task),
    quote: includeLine,
    failureExcerpt,
    failureDraft,
    announce,
    layoutReady(id, revision, version) {
      return !signal.aborted && !document.hidden && !app && !source && !capture && !composing &&
        !root.querySelector("dialog[open]") && liveLayouts(view) !== undefined &&
        current.id === id && tasks.get(id)?.revision === revision && (layouts.get(id)?.rev ?? 0) === version
    },
    returnToRequest(entry) {
      if (composing) return
      const target = current.editing ? field : entry
      target.focus({ preventScroll: true })
      if (target === field) field.scrollIntoView({ block: "nearest" })
    },
    showInspector(active) {
      if (!app) return null
      appPage.hidden = active
      reading.hidden = !active
      return app.panel.exit
    },
    error: text => {
      current.error = text
      draw()
    }
  })

  function announce(text) {
    if (!text || text === lastAnnouncement) return
    lastAnnouncement = text
    put(live, text)
  }

  function readDraft(key) {
    try {
      const saved = port.draft(key)
      if (key === "new" && saved && saved.revision !== 0) {
        localError = "A saved correction cannot be used as a new request."
        return null
      }
      return saved
    } catch (error) {
      localError = `Draft could not be read. ${reason(error)}`
      return null
    }
  }

  function session(id) {
    const key = keyFor(id)
    if (sessions.has(key)) {
      const state = sessions.get(key)
      restoreDraft(state)
      return state
    }
    const saved = readDraft(key)
    const task = tasks.get(id)
    const state = {
      key, id, last: task, editing: id == null || Boolean(saved), followup: false,
      savedTurn: id == null ? null : readDraft(turnKey(id)),
      awaitingDraft: !saved && view.status !== "online",
      draft: saved ? { ...saved } : { text: "", anchor: 0, head: 0, revision: 0 },
      route: task?.plan.route.id || "", repo: task?.plan.repo || "",
      routeStamp: "", repoStamp: "", version: 0, error: "", accepted: null,
      scroll: 0, editorScroll: 0, quote: "", suggestions: [], artifacts: new Map(),
      prior: [], layout: {}
    }
    sessions.set(key, state)
    return state
  }

  // Only the port knows when stored drafts can be read. Preserve the saved
  // revision so a stale correction still goes through Compare requests.
  function restoreDraft(state) {
    if (!state.awaitingDraft || view.status !== "online" || capture?.state === state) return false
    state.awaitingDraft = false
    if (state.id != null) state.savedTurn = readDraft(turnKey(state.id))
    const saved = readDraft(state.key)
    if (!saved) return false
    state.draft = { ...saved }
    state.editing = true
    state.version++
    if (state.id != null) scheduleList()
    return true
  }

  function remember(state, value = state.draft) {
    // A local edit, even a deletion or a failed write, wins over a late read.
    state.awaitingDraft = false
    try { port.save(state.followup ? turnKey(state.id) : state.key, value ? { ...value } : null) }
    catch (error) { state.error = `Draft not saved. Copy your text. ${reason(error)}` }
  }

  // An idle composer follows the current revision. Never rebase words a
  // person wrote, or change modes while speech or a send is in flight.
  function syncFollowup(state, task) {
    if (!task || (state.editing && !state.followup) || dirty(state) ||
        capture?.state === state || pending(state) || view.status !== "online") return
    const offered = Boolean((view.followup && canFollow(task)) || (view.queue && canQueue(task)))
    if (!state.savedTurn && state.followup === offered &&
        (!offered || state.draft.revision === task.revision)) return
    state.editing = state.followup = Boolean(state.savedTurn || offered)
    // The port freezes stored drafts. Selection changes and reconciliation
    // belong to this editor's copy, just as in a full replacement.
    state.draft = state.savedTurn ? { ...state.savedTurn } : {
      text: "", anchor: 0, head: 0, revision: offered ? task.revision : 0
    }
    state.savedTurn = null
    state.route = task.plan.route.id
    state.routeStamp = choiceOf(routes.get(state.route))
    state.editorScroll = 0
    state.version++
    scheduleList()
  }

  function saveSelection() {
    paintPreview()
    if (!current?.editing || composing || field.value !== current.draft.text) return
    const range = selection(field)
    if (sameSelection(current.draft, range)) return
    Object.assign(current.draft, range)
    if (reply) insertWords.disabled = !matchesReply()
    if (capture && capture.state === current && !sameSelection(capture, range)) capture.changed = true
    if (current.draft.text || current.id != null) remember(current)
  }

  // The textarea retains its full text, geometry, selection and native undo
  // history. Only paint over it while idle and both versions fit unscrolled.
  function paintPreview() {
    const idle = current?.editing && !composing && !capture && document.activeElement !== field &&
      field.selectionStart === field.selectionEnd && field.value === current.draft.text
    const preview = idle && compactReferences(field.value)
    if (!preview || !field.clientHeight || field.scrollTop || field.scrollHeight > field.clientHeight) {
      if (!draftPreview.hidden) draftPreview.hidden = true
      return
    }
    put(draftPreview, preview)
    draftPreview.hidden = false
    if (draftPreview.scrollHeight > draftPreview.clientHeight || draftPreview.scrollWidth > draftPreview.clientWidth)
      draftPreview.hidden = true
  }

  function sizeEditor() {
    if (field.hidden || !current.editing || composing) return
    const top = field.scrollTop
    const min = current.id == null && !source ? 3 : 1
    field.rows = min
    const height = parseFloat(getComputedStyle(field).lineHeight) || 30
    field.rows = Math.min(6, Math.max(min, Math.ceil(field.scrollHeight / height)))
    field.scrollTop = top
    paintPreview()
  }

  function loadEditor(focus = false) {
    if (composing) return
    const d = current.draft
    if (field.value !== d.text) field.value = d.text
    setSelection(field, d)
    sizeEditor()
    field.scrollTop = current.editorScroll
    if (focus && current.editing) field.focus({ preventScroll: true })
  }

  function commitInput() {
    if (composing || !current.editing) return
    const wasDirty = dirty(current)
    const changed = current.draft.text !== field.value
    Object.assign(current.draft, { text: field.value }, selection(field))
    if (changed) {
      current.version++
      current.error = ""
      if (capture?.state === current) capture.changed = true
      if (current.quote && !field.value.includes(current.quote)) current.quote = ""
    }
    if (changed || !current.awaitingDraft)
      remember(current, current.id == null && !field.value ? null : current.draft)
    if (wasDirty !== dirty(current)) scheduleList()
    sizeEditor()
    draw()
  }

  function beginEdit(focus = true, replacement = null) {
    const task = tasks.get(current.id)
    if (!task || composing || capture || pending(current)) return
    if (current.followup || !current.editing) {
      if (current.followup && current.draft.text) current.savedTurn = current.draft
      current.followup = false
      current.editing = true
      current.route = task.plan.route.id
      current.routeStamp = choiceOf(routes.get(current.route))
      const text = replacement ?? task.text
      current.draft = { text, anchor: text.length, head: text.length, revision: task.revision }
      current.version++
      current.quote = ""
      current.error = ""
      current.editorScroll = 0
      remember(current)
      scheduleList()
    }
    draw()
    loadEditor(focus)
  }

  function discard(state) {
    if (reply?.state === state) clearReply()
    state.editing = state.id == null
    state.draft = { text: "", anchor: 0, head: 0, revision: 0 }
    state.quote = ""
    state.version++
    state.error = ""
    state.editorScroll = 0
    remember(state, null)
    state.followup = false
    if (state === current && !composing) {
      draw()
      loadEditor()
    }
    scheduleList()
  }

  function cancelEdit() {
    if (composing || capture || pending(current)) return
    const state = current
    const task = tasks.get(state.id)
    if (state.followup && !state.draft.text) {
      reading.focus({ preventScroll: true })
      return
    }
    const finish = () => {
      discard(state)
      if (current === state) (state.followup ? field : edit).focus({ preventScroll: true })
    }
    if (!state.followup && task && state.draft.revision === task.revision && state.draft.text === task.text) {
      finish()
      return
    }
    const dialog = openSheet(state.followup ? "Discard this follow-up?" : "Discard this correction?")
    dialog.body.append(node("p", "", "The accepted request will stay as it is. This draft will be removed."))
    dialog.actions.append(button("Keep editing", dialog.close), button("Discard draft", () => {
      dialog.close()
      finish()
    }, "danger"))
  }

  function compareDraft() {
    const state = current
    const task = tasks.get(state.id)
    if (!task || capture || composing) return
    const revision = task.revision
    const version = state.version
    const dialog = openSheet("Reconcile the request")
    dialog.body.append(
      node("h3", "", `Accepted · r${revision}`), node("div", "prose", task.text),
      node("h3", "", `Your draft · r${state.draft.revision}`), node("div", "prose", state.draft.text),
      node("p", "meta", state.followup ?
        "Sending this follow-up will add it to the latest request. Check that it still applies." :
        "Keep your draft to edit it against the latest revision. Sending it will replace the entire accepted request.")
    )
    dialog.actions.append(button("Cancel", dialog.close), button(`Keep draft for r${revision}`, () => {
      dialog.close()
      const latest = tasks.get(state.id)
      if (current !== state || latest?.revision !== revision || state.version !== version) {
        announce("The request changed again. Compare the latest revision.")
        return
      }
      state.draft.revision = revision
      if (state.followup) {
        state.route = latest.plan.route.id
        state.routeStamp = choiceOf(routes.get(state.route))
      }
      state.version++
      state.quote = ""
      remember(state)
      draw()
      loadEditor(true)
    }, "primary"))
  }

  function includeLine(task, line, text) {
    const latest = tasks.get(current.id)
    if (composing || capture || pending(current) || !latest || latest.id !== task.id ||
        latest.revision !== task.revision || latest.candidate?.diff !== task.candidate?.diff) return
    if (current.editing && current.draft.revision !== latest.revision) {
      compareDraft()
      return
    }
    beginEdit(false)
    const quote = `Diff r${task.revision}, line ${line} (${task.candidate.diff})\n${text}`
    const value = `${field.value}${field.value.endsWith("\n") ? "\n" : "\n\n"}${quote}\n`
    if (value.length > limit || encoder.encode(value).length > limit) {
      current.error = "This line would exceed 16 KiB. Select and copy a shorter excerpt."
      draw()
      return
    }
    field.setRangeText(value.slice(field.value.length), field.value.length, field.value.length, "end")
    current.quote = quote
    commitInput()
    field.focus()
    field.scrollTop = field.scrollHeight
    announce(`Diff line ${line} included in the editable request.`)
  }

  // Re-read both the host row and the editor at activation. Log reads may
  // finish after edits, another check attempt or a whole new revision.
  function failureDraft(target, excerpt, apply) {
    const task = tasks.get(current.id)
    if (signal.aborted || view.status !== "online" || !task || task.id !== target.task ||
        task.revision !== target.revision || task.candidate?.digest !== target.candidate ||
        task.phase === "unknown" || task.blocked === "outcome_unknown" ||
        !task.proofs.some(p => p.id === target.check && p.kind === "check" &&
          p.verdict === "failed" && p.log === target.log)) return null
    if (composing || micBusy() || pending(current)) return "Finish the current action first."
    if (current.editing && current.draft.revision !== task.revision)
      return "Compare requests before adding the failure."
    if (current.editing && current.draft.text !== field.value) return "Finish editing the draft first."
    const text = current.editing && !current.followup ? field.value : task.text
    if (text.includes(excerpt)) return "Already in request"
    const addition = (text ? "\n\n" : "") + excerpt
    if (text.length + addition.length > limit || encoder.encode(text + addition).length > limit)
      return "Shorten the request to fit 16 KiB."
    if (apply) {
      if (document.hidden || reading.hidden || root.querySelector("dialog[open]")) return null
      closeApps(false)
      if (review.focused) review.focusPanel("", false)
      if (!current.editing || current.followup) beginEdit(false)
      const end = field.value.length
      field.setRangeText(addition, end, end, "end")
      commitInput()
      field.focus()
      field.scrollTop = field.scrollHeight
      announce("Failure added to your draft. Review it before sending.")
    }
    return ""
  }

  function savePlace() {
    if (!current) return
    saveSelection()
    current.scroll = app?.scroll ?? source?.scroll ?? reading.scrollTop
    current.editorScroll = field.scrollTop
    review.remember()
  }

  // Remember only the opaque host ID in this browser history entry. No URL,
  // request, revision text or evidence is needed to resume the current task.
  function rememberTask(id) {
    try {
      const entry = { ...window.history.state }
      if ((entry.studioTask ?? null) === id) return
      if (id == null) delete entry.studioTask
      else entry.studioTask = id
      window.history.replaceState(entry, "")
    } catch { /* Navigation still works in a restricted browser. */ }
  }

  function resumeTask() {
    if (!restoring || (view.status !== "online" && view.status !== "unpaired")) return
    restoring = false
    let id
    try { id = window.history.state?.studioTask } catch { return }
    if (id == null) return
    // A live host snapshot must confirm the task. Never interrupt a new
    // draft, microphone session or interaction that began while connecting.
    if (view.status === "online" && tasks.has(id) && !current.version && !field.value &&
        !composing && !micBusy() && !modal && !drawer &&
        [field, root, document.body].includes(document.activeElement)) navigate(id, false)
    else rememberTask(null)
  }

  function navigate(id, record = true) {
    if (composing) return
    restoring = false
    rememberTask(id)
    closeDrawer()
    closeApps(false)
    closeSource(false)
    review.personal.close()
    if (current?.id === id) {
      if (current.editing) field.focus()
      else reading.focus()
      return
    }
    speaker?.stop()
    if (capture) finishVoice(true)
    clearReply()
    savePlace()
    if (record && current) {
      history.push(current.id)
      if (history.length > 100) history.shift()
      forward.length = 0
    }
    navGeneration++
    current = session(id)
    lastRepoRows = lastRouteRows = null
    draw()
    // A history button takes focus before its click handler. Restore the
    // destination's actual editor and range, never the departing button.
    // Selecting work on a touch screen should leave room for the change.
    const reviewFirst = current.followup && !dirty(current) && matchMedia("(pointer: coarse)").matches
    loadEditor(current.editing && !reviewFirst)
    reading.scrollTop = current.scroll
    if (!current.editing || reviewFirst) reading.focus({ preventScroll: true })
    scheduleList()
  }

  function travel(from, to) {
    if (!from.length || composing) return
    to.push(current.id)
    navigate(from.pop(), false)
  }

  function syncAttention() {
    const label = `Needs you · ${attentionCount}`
    put(attention.lastChild, label)
    if (rail.hidden && attentionCount) {
      workButton.setAttribute("aria-description", label)
      workButton.title = `Show work · ${label}`
    } else {
      workButton.removeAttribute("aria-description")
      workButton.title = rail.hidden ? "Show work" : "Hide work"
    }
  }

  function syncRail() {
    // Capture focus before hiding either side of the responsive navigation.
    const focused = document.activeElement
    const inline = !drawer && !narrow.matches && !tucked
    workspace.classList.toggle("alone", !inline)
    rail.hidden = !drawer && !inline
    workButton.setAttribute("aria-expanded", String(!rail.hidden))
    syncAttention()
    attention.hidden = !view.tasks.length
    if (signal.aborted) return
    if (rail.hidden && rail.contains(focused)) workButton.focus({ preventScroll: true })
  }

  function openWork() {
    if (composing || modal) return
    if (drawer && !drawer.dialog.open) closeDrawer()
    if (!drawer && root.querySelector("dialog[open]")) return
    if (!narrow.matches) tucked = false
    if (!drawer && narrow.matches) {
      drawer = sheet(root, "Work", () => {
        workspace.prepend(rail)
        drawer = null
        syncRail()
        if (!signal.aborted && document.activeElement === document.body) {
          const target = current.editing ? field : reading
          target.focus({ preventScroll: true })
        }
      })
      drawer.dialog.classList.add("drawer")
      drawer.body.replaceWith(rail)
      drawer.actions.remove()
    }
    syncRail()
    renderList()
    search.focus()
    search.select()
  }

  function closeDrawer() {
    drawer?.close()
  }

  function scheduleList() {
    if (listFrame || signal.aborted) return
    listFrame = requestAnimationFrame(() => {
      listFrame = 0
      if (!composing) renderList()
    })
  }

  function renderList() {
    const term = search.value.trim()
    const query = term.toLocaleLowerCase()
    const exact = tasks.get(term)
    // Rank an exact task ID before substring matches, even beyond the first page.
    const ordered = exact ? [exact, ...view.tasks.filter(task => task !== exact)] : view.tasks
    const groups = new Map()
    let count = 0
    let matching = 0
    for (const task of ordered) {
      const state = sessions.get(keyFor(task.id))
      const needs = requiresAttention(task, state)
      if (needs) count++
      if (filter && !needs) continue
      if (query && !searchText(task, repos.get(task.plan.repo)).includes(query)) continue
      matching++
      if (matching > pageSize) continue
      if (!groups.has(task.plan.repo)) groups.set(task.plan.repo, [])
      groups.get(task.plan.repo).push(task)
    }
    attentionCount = count
    syncAttention()
    attention.setAttribute("aria-pressed", String(filter))
    const existing = new Map(Array.from(taskList.children, el => [el.dataset.key, el]))
    const rows = []
    for (const [repo, group] of groups) {
      const groupKey = `group/${repo}`
      const title = existing.get(groupKey) || node("h3", "group", icon("folder"), node("span", "clip"))
      title.dataset.key = groupKey
      put(title.lastChild, repos.get(repo)?.name || repo)
      rows.push(title)
      const names = new Map()
      for (const task of group) {
        const name = taskTitle(task)
        names.set(name, (names.get(name) || 0) + 1)
      }
      for (const task of group) {
        const key = keyFor(task.id)
        const state = sessions.get(key)
        let item = existing.get(key)
        if (!item) {
          item = button("", () => navigate(task.id), "task-link")
          item.dataset.key = key
          item.firstChild.className = "clip"
          item.append(node("small", "clip"))
        }
        const name = taskTitle(task)
        const duplicate = names.get(name) > 1
        put(item.firstChild, name)
        const detail = state?.suggestions.length ? suggestionTitle(state.suggestions[0]) :
          dirty(state) ? `Unsent${state.followup ? " follow-up" : ""} · r${state.draft.revision}` :
          task.phase === "stopping" ? phaseName(task) : taskProblem(task)?.what ?? phaseName(task)
        const queued = task.queued?.held ? "Follow-up held · " : task.queued ? "Queued · " : ""
        const proposed = layouts.get(task.id)?.suggestion
        const subtitle = (duplicate ? `${task.id.slice(0, 8)} · ` : "") + queued + detail +
          (proposed ? ` · ${viewSuggestion}` : "")
        item.lastChild.classList.toggle("clip", !duplicate && !proposed)
        put(item.lastChild, subtitle)
        item.title = `${name} · ${subtitle}`
        item.dataset.phase = task.phase
        if (current.id === task.id) item.setAttribute("aria-current", "page")
        else item.removeAttribute("aria-current")
        rows.push(item)
      }
    }
    if (!matching) {
      put(emptyWork, view.tasks.length ? "No matching work." :
        view.status === "online" ? "Your requests will appear here." :
        view.status === "connecting" ? "Connecting to the host to load its work." :
        view.status === "offline" ? "Reconnect to see work from your host." :
        "Connect a host to see your work.")
      rows.push(emptyWork)
      search.setAttribute("aria-describedby", emptyWork.id)
    } else search.removeAttribute("aria-describedby")
    if (matching > pageSize) {
      const more = button(`Show more · ${matching - pageSize} remaining`, () => {
        const index = pageSize
        pageSize += 60
        renderList()
        taskList.querySelectorAll(".task-link")[index]?.focus()
      }, "quiet small")
      rows.push(more)
    }
    let cursor = taskList.firstChild
    for (const row of rows) {
      if (row === cursor) cursor = cursor.nextSibling
      else taskList.insertBefore(row, cursor)
    }
    while (cursor) {
      const nextRow = cursor.nextSibling
      cursor.remove()
      cursor = nextRow
    }
  }

  function openSheet(title, onClose) {
    if (capture) finishVoice(true)
    modal?.close()
    const dialog = sheet(root, title, () => {
      onClose?.()
      if (modal === dialog) modal = null
    })
    modal = dialog
    return dialog
  }

  // One read per explicit open or refresh. Bind it to the person session's live
  // capability and request revision, allowing progress within that revision.
  function appsAvailable() {
    return view.status === "online" && view.apps === true && typeof port.apps === "function" &&
      (current.id == null || tasks.has(current.id))
  }

  function activeApp(ticket) {
    return app === ticket && !signal.aborted && !document.hidden && appsAvailable() &&
      ticket.state === current && ticket.revision === tasks.get(current.id)?.revision
  }

  function syncApps() {
    apps.hidden = !appsAvailable()
    apps.disabled = Boolean(capture)
    if (!app) return
    if (!activeApp(app)) {
      closeApps(appPage.contains(document.activeElement) || reading.contains(document.activeElement))
      announce("Apps closed because the task or host changed.")
    } else app.panel.update(tasks.get(current.id))
  }

  function backFromApp() {
    if (review.focused) review.focusPanel("")
    else closeApps()
  }

  function backFromView() {
    if (review.focused) review.focusPanel("")
    else review.personal.back()
  }

  function syncMyView() {
    const task = tasks.get(current.id)
    const enabled = task && liveLayouts(view) !== undefined
    if (!enabled && review.personal.opened && review.focused && !app) review.focusPanel("", false)
    review.personal.update(task, layouts.get(current.id), enabled ? current.layout : null, Boolean(capture))
  }

  function closeApps(focus = true) {
    if (!app) return
    const { scroll } = app
    if (review.focused) review.focusPanel("", false)
    app = null
    appPage.replaceChildren()
    appPage.hidden = true
    apps.setAttribute("aria-expanded", "false")
    reading.hidden = false
    page.classList.remove("inspecting")
    reading.scrollTop = scroll
    if (signal.aborted) return
    sizeEditor()
    if (focus && !composing) (current.editing ? field : reading).focus({ preventScroll: true })
  }

  function openApps(event) {
    if (!event.isTrusted || !appsAvailable() || composing || capture || modal || document.hidden) return
    closeDrawer()
    if (app) return closeApps()
    closeSource(false)
    if (review.focused) review.focusPanel("")
    const scroll = reading.scrollTop
    reading.hidden = true
    appPage.hidden = false
    page.classList.add("inspecting")
    apps.setAttribute("aria-expanded", "true")
    const panel = createApps(appPage, () => closeApps(), name => {
      if (activeApp(ticket) && !capture && !composing && !appPage.hidden) review.focusPanel(name)
    }, event => {
      if (event.isTrusted && !composing && !capture && !modal && !drawer && !appPage.hidden)
        loadApps(ticket)
    })
    const task = tasks.get(current.id)
    const ticket = app = { state: current, revision: task?.revision, scroll, panel, loading: false }
    panel.update(task)
    panel.exit.focus({ preventScroll: true })
    sizeEditor()
    loadApps(ticket)
  }

  async function loadApps(ticket) {
    if (!activeApp(ticket) || ticket.loading) return
    ticket.loading = true
    const { panel } = ticket
    panel.loading()
    try {
      const items = await port.apps()
      if (activeApp(ticket)) panel.loaded(items)
    } catch {
      if (activeApp(ticket)) panel.failed()
    } finally {
      ticket.loading = false
    }
  }

  // Resolve the committed tree from current host rows at both ends of each
  // request. A newer checkout cannot silently replace an older task's base.
  function sourceTarget() {
    if (view.status !== "online" || signal.aborted) return null
    const repo = repos.get(current.repo)
    const task = tasks.get(current.id)
    if (!repo?.ready || !hasCommit(repo) || (current.id != null &&
        (!task || task.plan.repo !== repo.id || task.plan.base !== repo.base ||
          (current.editing && current.draft.revision !== task.revision)))) return null
    return { key: current.key, repo: repo.id, base: repo.base, revision: task?.revision }
  }

  function sameSource(target) {
    const now = sourceTarget()
    return now && now.key === target.key && now.repo === target.repo &&
      now.base === target.base && now.revision === target.revision
  }

  function canReference(target) {
    return !composing && !capture && !pending(current) && sameSource(target) &&
      (current.id == null || !current.editing || current.draft.revision === target.revision)
  }

  function syncReader() {
    const target = sourceTarget()
    openFile.hidden = typeof port.files !== "function" || typeof port.source !== "function" || !view.repos.length
    openFile.disabled = !target || Boolean(capture)
    openFile.title = capture ? "Finish dictation before opening a file." :
      !target ? (current.id == null ? "Choose a ready repository to open a file." :
        "The current repository must match this request’s base commit.") :
      `Open file at ${target.base} (${commandName}P)`
    if ((lookup && !sameSource(lookup.target)) || (source && !sameSource(source.target))) {
      lookup?.dialog.close()
      closeSource()
      current.error = "The source is no longer current. Reconnect or check the repository and revision."
    }
    if (source) source.enable(canReference(source.target), current.followup)
  }

  function closeSource(focus = true) {
    if (!source) return
    const { previous, scroll } = source
    source = null
    inspector.replaceChildren()
    inspector.hidden = true
    reading.hidden = false
    page.classList.remove("inspecting")
    reading.scrollTop = scroll
    if (!signal.aborted) sizeEditor()
    if (!focus || composing) return
    const fallback = current.editing ? field : reading
    const target = previous?.isConnected && !previous.disabled && previous !== document.body ? previous : fallback
    target.focus({ preventScroll: true })
  }

  function referenceLine(target, path, number) {
    if (!source || current.followup || source.target !== target || !canReference(target)) return
    const token = `[Source ${path}:${number} · ${target.repo}@${target.base}]`
    closeSource(false)
    if (!current.editing) beginEdit(false)
    const at = selection(field).head
    const before = field.value.slice(0, at)
    const after = field.value.slice(at)
    const insertion = (/\S$/.test(before) ? " " : "") + token + (/^\S/.test(after) ? " " : "")
    if (encoder.encode(before + insertion + after).length > limit) {
      current.error = "The reference would exceed 16 KiB. Shorten the request first."
      draw()
    } else {
      field.setRangeText(insertion, at, at, "end")
      commitInput()
      announce(`Source line ${number} referenced in the draft.`)
    }
    field.focus()
  }

  // Check again at activation. The draft can change while the source is open.
  function checklistDraft(target, text, apply) {
    if (source?.target !== target || !canReference(target) || micBusy())
      return "Wait for the current action to finish."
    if (!current.editing || current.followup) return "Edit the request to add these steps."
    if (current.draft.text !== field.value) return "Finish editing the draft first."
    const end = field.value.length
    const addition = (end && !field.value.endsWith("\n") ? "\n" : "") + text
    if (end > limit || encoder.encode(field.value + addition).length > limit)
      return "This would exceed 16 KiB. Shorten the request or select fewer steps."
    if (apply) {
      const prior = selection(field)
      closeSource(false)
      field.setRangeText(addition, end, end, "end")
      if (prior.anchor !== end || prior.head !== end) setSelection(field, prior)
      current.checklistAddedAt = current.version + 1
      commitInput()
      field.focus()
      announce("Checklist added to your draft.")
    }
    return ""
  }

  function pickSource() {
    const target = sourceTarget()
    if (!target || composing || capture || lookup || modal || drawer || openFile.hidden) return
    closeApps()
    const previous = source?.previous ?? document.activeElement
    const scroll = source?.scroll ?? reading.scrollTop
    let timer
    let generation = 0
    let busy = false
    let queued = false
    let selected = -1
    let paths = []
    let listing = null
    const dialog = openSheet("Open file", () => {
      clearTimeout(timer)
      generation++
      lookup = null
    })
    lookup = { target, dialog }
    dialog.dialog.classList.add("file-picker")
    const input = node("input")
    input.type = "text"
    input.autocomplete = "off"
    input.maxLength = 161
    input.spellcheck = false
    input.placeholder = "Find a file by path"
    input.setAttribute("role", "combobox")
    input.setAttribute("aria-label", "Find a file by path")
    input.setAttribute("aria-autocomplete", "list")
    const list = node("div", "source-options")
    list.setAttribute("role", "listbox")
    list.setAttribute("aria-label", "Matching files")
    list.id = "source-options"
    input.setAttribute("aria-controls", list.id)
    const status = node("p", "meta")
    status.setAttribute("role", "status")
    const retry = button("Try again", searchNow, "small")
    const open = button("Open", () => read(selected), "primary", "arrow")
    dialog.body.append(node("div", "meta source-pin", icon("branch"), node("span", "", target.repo),
      node("span", "mono", target.base)), input, list, status)
    dialog.actions.append(retry, button("Cancel", dialog.close), open)
    const valid = request => request === generation && dialog.dialog.open && sameSource(target)
    function select(index) {
      list.children[selected]?.setAttribute("aria-selected", "false")
      selected = index
      open.disabled = index < 0 || input.readOnly
      if (index < 0) {
        input.removeAttribute("aria-activedescendant")
        return
      }
      const row = list.children[index]
      row.setAttribute("aria-selected", "true")
      row.scrollIntoView({ block: "nearest" })
      input.setAttribute("aria-activedescendant", row.id)
    }
    function reset() {
      paths = []
      retry.hidden = true
      select(-1)
      list.replaceChildren()
      list.hidden = true
      input.setAttribute("aria-expanded", "false")
      put(status, "Finding files…")
    }
    async function read(index) {
      const path = paths[index]
      if (!path || !valid(generation) || input.readOnly) return
      const request = ++generation
      input.readOnly = open.disabled = true
      put(status, "Opening file…")
      let text
      try {
        text = await port.source(target.repo, target.base, path)
        if (typeof text !== "string" || text.length > 131072 || encoder.encode(text).length > 131072 || text.includes("\0"))
          throw new Error("Invalid source response.")
      } catch (error) {
        if (!valid(request)) return
        put(status, `Could not open the file. ${reason(error)}`)
        input.readOnly = open.disabled = false
        input.focus()
        return
      }
      if (!valid(request)) return
      dialog.close()
      page.classList.add("inspecting")
      reading.hidden = true
      inspector.hidden = false
      inspector.scrollTop = 0
      source = { target, previous, scroll, ...showSource(inspector, target, path, text,
        () => closeSource(), number => referenceLine(target, path, number),
        checklist, (text, apply) => checklistDraft(target, text, apply)) }
      source.enable(canReference(target), current.followup)
      sizeEditor()
    }
    // Keep at most one list request in flight. Only the most recent input
    // may repopulate the picker, even if a previous answer arrives late.
    async function searchNow() {
      if (!valid(generation) || input.readOnly) return
      if (busy) {
        queued = true
        return
      }
      const filter = input.value
      const request = ++generation
      reset()
      if (encoder.encode(filter).length > 160) {
        put(status, "Shorten the filter to 160 bytes.")
        return
      }
      busy = true
      try {
        let matches = listing && matchingFiles(listing, filter)
        if (!matches) {
          const found = await port.files(target.repo, target.base, filter)
          if (!valid(request)) return
          if (!Array.isArray(found.paths) || found.paths.length > 100 || typeof found.more !== "boolean" ||
              found.paths.some(path => !path || typeof path !== "string" || encoder.encode(path).length > 512 ||
                /[\t\n\\]/.test(path) || visibleSource(path) !== path ||
                path.split("/").some(part => !part || part === ".." || part === "." || part.toLowerCase() === ".git")))
            throw new Error("Invalid file listing.")
          listing = { paths: found.paths, more: found.more, filter }
          matches = matchingFiles(listing, filter)
        }
        if (!valid(request)) return
        paths = matches
        const rows = paths.map((path, index) => {
          const row = node("div", "source-option", icon("file"), node("span", "mono", path))
          row.id = `source-file-${index}`
          row.setAttribute("role", "option")
          row.setAttribute("aria-selected", "false")
          row.onmousedown = event => event.preventDefault()
          row.onclick = () => read(index)
          return row
        })
        list.replaceChildren(...rows)
        list.hidden = !paths.length
        input.setAttribute("aria-expanded", String(Boolean(paths.length)))
        select(paths.length ? 0 : -1)
        put(status, listing.more ? "Showing the first 100 files. Refine the path to see more." :
          paths.length ? "Committed files in scope · ↑ ↓ to choose · Enter to open" : "No matching files in scope.")
      } catch (error) {
        if (valid(request)) {
          put(status, `Could not list files. ${reason(error)}`)
          retry.hidden = false
        }
      } finally {
        busy = false
        if (queued && dialog.dialog.open) {
          queued = false
          searchNow()
        }
      }
    }
    input.oninput = () => {
      generation++
      clearTimeout(timer)
      queued = false
      reset()
      if (listing && !listing.more && input.value.toLowerCase().includes(listing.filter.toLowerCase())) searchNow()
      else timer = setTimeout(searchNow, 90)
    }
    input.onkeydown = event => {
      if (event.isComposing || input.readOnly || !paths.length) return
      if (event.key === "Enter") {
        event.preventDefault()
        if (!event.repeat) read(selected)
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        select((selected + (event.key === "ArrowDown" ? 1 : -1) + paths.length) % paths.length)
      }
    }
    input.focus()
    searchNow()
  }

  function openShortcuts() {
    if (composing) return
    closeDrawer()
    const dialog = openSheet("Keyboard shortcuts")
    const rows = [
      ["Search work", commandName + "K"],
      ["Back or forward", "Alt + ← / →"],
      [view.followup ? "Start, send a follow-up or review a correction" : "Start or review a correction", commandName + "Enter"],
      ["Focus changes", commandName + "Shift + D"],
      ["Focus evidence", commandName + "Shift + E"],
      ["Move between diff lines", "↑ / ↓"],
      ["Previous or next changed file", "← / →"],
      ["Previous or next hunk", "P / N"],
      ["Select a diff line", "Enter"],
      ["End dictation for review, leave focus or cancel edit", "Esc"]
    ]
    if (view.queue) rows.splice(3, 0, ["After this · queue a follow-up while work is running", commandName + "Shift + Enter"])
    if (readStatus) rows.splice(2, 0, ["Read status or stop speaking", "Shift + F8"])
    if (view.voice.state === "ready") rows.splice(2, 0, ["Hold to talk in the editor", "Alt + Space"])
    if (!openFile.hidden) rows.splice(1, 0, ["Open file", commandName + "P"], ["Go to line in source", commandName + "G"])
    dialog.body.append(facts(rows))
    if (view.voice.state === "ready") explainVoice(dialog.body)
    dialog.actions.append(button("Done", dialog.close))
  }

  function modelLock() {
    if (view.status === "unpaired") return "Connect your host to see its models and accounts."
    if (view.status === "connecting") return "Connecting to the host…"
    if (view.status !== "online") return "Reconnect to check model availability."
    const task = tasks.get(current.id)
    if (current.id != null && !task) return "This task is missing from the host."
    if (pending(current)) return "Waiting for the host."
    if (capture) return "Finish dictation before choosing a model."
    if (!current.editing) return "Edit the request to change models."
    if (task && current.draft.revision !== task.revision) return "Compare requests before changing models."
    if (current.followup) {
      if (current.route !== task.plan.route.id || routes.get(current.route)?.provider !== task.plan.route.provider)
        return "The original model changed. Edit the request to choose again."
      return "Follow-ups keep the original model. Edit the request to switch."
    }
    return ""
  }

  function openModels() {
    if (composing) return
    const state = current
    const dialog = openSheet("Models")
    dialog.dialog.classList.add("model-picker")
    const status = node("strong")
    status.setAttribute("role", "status")
    const step = node("p")
    const voice = node("p", "meta", "ChatGPT Voice is optional and experimental. Set it up separately in Studio on Mac.")
    const intro = node("div", "stack", status, step, voice)
    const catalog = node("div", "stack")
    const pause = node("p")
    pause.setAttribute("role", "status")
    const coordination = node("p", "meta")
    const guidance = node("div", "stack")
    const tips = node("details", "meta", node("summary", "", "How Studio uses models"), guidance)
    dialog.body.append(pause, intro, catalog, coordination, tips)
    // Only fold the standard host checklist. Show unfamiliar fields and errors in full.
    const prompt = 'Add to "confirmed" in settings.json what is true, then restart the host: '
    const checks = new Set(["account-names-login", "plan-covers-use", "extra-usage-off", "single-profile",
      "profile-locked", "no-local-extensions", "no-auto-update"])
    const needsSetup = route => !route.ready && route.reason?.startsWith(prompt) && route.reason.endsWith(".") &&
      route.reason.slice(prompt.length, -1).split(", ").every(field => checks.has(field))
    const setups = new Map()
    let previous
    const render = () => {
      if (current !== state) return dialog.close()
      const lock = modelLock()
      const { version } = state
      const online = view.status === "online"
      const location = online && repos.get(state.repo)?.where
      message(pause, location === cloudPaused ?
        "Cloud paused. Work is waiting for Smithers Cloud to schedule a job or confirm a saved result. " +
        "In the terminal running Studio, type RETRY and press Return. This can start queued jobs without repeating " +
        "finished work. “Stop work” cancels the job and discards any pending result. " + uploadApproval : "")
      message(coordination, location === cloudFlows ?
        "Smithers Cloud picks the next jobs from the Mac’s queue. A Cloud flow must start before each attempt, " +
        "check or review and confirm its result. The Mac runs agent clients and Git and enforces approvals and stops. " +
        "Scheduling and confirmation use anonymous queue data, job types and hashes, never source code or client credentials. " +
        uploadApproval : "")
      // Preserve keyboard focus while unrelated task and speech updates arrive.
      if (previous?.rows === view.routes && previous.version === version && previous.lock === lock) return
      previous = { rows: view.routes, version, lock }
      catalog.hidden = !online || !view.routes.length
      tips.hidden = !online || !view.routes.length
      const focused = document.activeElement
      const existing = new Map(setups)
      setups.clear()
      catalog.replaceChildren()
      guidance.replaceChildren()
      if (!online) {
        intro.hidden = false
        voice.hidden = step.hidden = true
        message(status, lock)
        if (!focused.isConnected || tips.contains(focused)) dialog.heading.focus()
        return
      }
      const coding = view.routes.filter(executable)
      const ready = coding.filter(r => r.ready)
      const pinned = tasks.get(state.id)?.plan.route
      const selected = state.editing && coding.find(r => r.id === state.route &&
        (!state.followup || (r.id === pinned?.id && r.provider === pinned.provider)))
      message(status, lock || (!coding.length ? "Set up a coding model on the host." :
        !ready.length ? "No coding models are ready." :
        !state.route && state.routeStamp ? "Model settings changed. Check the account and choose again." :
        !selected ? "Choose a model for this request." :
        !selected.ready ? "The selected model is unavailable. Choose another." : ""))
      message(step, !ready.length && coding.length && !lock ?
        coding.every(needsSetup) ? "On the host, confirm the account settings for just one model." :
        "You need one ready coding model on the host." : "")
      voice.hidden = !!ready.length
      intro.hidden = status.hidden && voice.hidden
      const first = selected?.ready ? selected : ready[0]
      const order = first?.role === "ui" ? ["ui", "build"] : ["build", "ui"]
      const rank = r => !r.ready ? 2 : r === selected ? 0 : 1
      for (const role of [...order, "lead", "review"]) {
        const choices = view.routes.filter(r => r.role === role)
        if (!choices.length) continue
        const group = node("section", "stack", node("h3", "", roles[role]))
        choices.sort((a, b) => rank(a) - rank(b))
        for (const route of choices) {
          const chosen = route === selected
          const detail = node("div", "stack", node("strong", "", routeLabel(route)))
          const account = node("div", "meta", destination(route))
          const setup = needsSetup(route)
          if (!setup) detail.append(account)
          if (route.ready) detail.append(node("div", "good", chosen ? "Selected · Ready" : "Ready"))
          else {
            if (chosen) detail.append(node("div", "meta", "Selected · Unavailable"))
            if (setup) {
              const key = choiceOf(route)
              const row = existing.get(key) || node("details", "", node("summary", "", `Host setup · ${route.account}`))
              row.replaceChildren(row.firstChild, node("div", "stack", account, node("p", "", route.reason)))
              setups.set(key, row)
              detail.append(row)
            } else if (route.reason || !chosen) detail.append(node("div", "error", route.reason || "Unavailable"))
          }
          if (!lock && !chosen && executable(route) && route.ready) {
            const choose = button("Use for this request", () => {
              if (!dialog.dialog.open || !choose.isConnected || current !== state ||
                  state.version !== version || routes.get(route.id) !== route || modelLock()) return
              selectRoute(route.id)
              dialog.close()
              field.focus()
            }, "small")
            choose.setAttribute("aria-label", `Use for this request · ${routeLabel(route)} · ${route.account}`)
            detail.append(choose)
          }
          group.append(detail)
        }
        catalog.append(group)
      }
      if (!focused.isConnected || (tips.hidden && tips.contains(focused))) dialog.heading.focus()
      else if (catalog.contains(focused)) focused.focus({ preventScroll: true })
      guidance.append(node("p", "", "The host reports readiness. Check its log for details of each request."))
      if (ready.length) guidance.append(node("p", "", voice.textContent))
      if (coding.length > 1) guidance.append(node("p", "", "Try Opus for implementation and Astra for UI."))
      if (view.routes.some(r => r.role === "lead"))
        guidance.append(node("p", "", "Use a fast, low-cost model for the lead."))
      if (view.routes.some(r => r.role === "review"))
        guidance.append(node("p", "", "For independent review, choose another provider."))
    }
    dialog.refresh = render
    render()
    dialog.actions.append(button("Done", dialog.close))
  }

  async function connect() {
    if (connectionPending || composing) return
    if (view.status === "offline") {
      connectionPending = true
      localError = ""
      draw()
      try { await port.reconnect() }
      catch (error) { localError = `Reconnect failed. ${reason(error)}` }
      finally {
        connectionPending = false
        if (!signal.aborted) draw()
      }
      return
    }
    if (view.status !== "unpaired") return
    const dialog = openSheet("Connect host")
    const input = node("input")
    input.type = "password"
    input.autocomplete = "off"
    input.spellcheck = false
    input.id = "pairing-token"
    const label = node("label", "", "Pairing token")
    label.htmlFor = input.id
    const failure = node("p", "error")
    failure.setAttribute("role", "alert")
    const submit = button("Connect", async () => {
      if (!input.value || connectionPending || view.status !== "unpaired") return
      connectionPending = true
      submit.disabled = true
      input.disabled = true
      put(failure, "")
      try {
        await port.connect(input.value)
        input.value = ""
        if (dialog.dialog.open) {
          dialog.close()
          if (!signal.aborted && !composing && current.editing) field.focus({ preventScroll: true })
        }
      } catch (error) {
        put(failure, reason(error))
        input.disabled = false
        input.focus()
        input.select()
      } finally {
        connectionPending = false
        submit.disabled = false
        if (!signal.aborted) draw()
      }
    }, "primary")
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.repeat && !event.isComposing) {
        event.preventDefault()
        submit.click()
      }
    }
    dialog.body.append(label, input, failure)
    dialog.actions.append(button("Cancel", dialog.close), submit)
    dialog.dialog.addEventListener("close", () => { input.value = "" }, { once: true })
    input.focus()
  }

  function selectRoute(id) {
    const route = routes.get(id)
    if (modelLock() || (id && (!route?.ready || !executable(route)))) {
      routeSelect.value = current.route
      return
    }
    current.route = id
    current.routeStamp = choiceOf(route)
    current.version++
    routeSelect.value = id
    draw()
  }

  /** A choice that is gone keeps its stamp until the person chooses again. */
  function lost(state) {
    if (!state.repo && state.repoStamp) return "The repository changed. Choose the destination again."
    if (!state.route && state.routeStamp) return "The model route changed. Review the account and destination again."
    return ""
  }

  /** A blank request can follow repository changes. A change of model or account
   * always needs another choice, even before the person starts writing. */
  function chooseOnly(state) {
    if (state.id != null) return
    const empty = !state.draft.text && !state.suggestions.length && capture?.state !== state
    const models = view.routes.filter(executable)
    if (!state.repo && (empty || !state.repoStamp) && view.repos.length === 1) {
      Object.assign(state, { repo: view.repos[0].id, repoStamp: "" })
    }
    if (!state.route && !state.routeStamp && models.length === 1) {
      Object.assign(state, { route: models[0].id, routeStamp: "" })
    }
  }

  function syncDestinations() {
    const state = current
    const repo = repoChoice(repos.get(state.repo))
    const route = routes.get(state.route)
    if (state.id == null && state.repo && changed(repo, state.repoStamp)) {
      state.repo = ""
      state.version++
    }
    if (state.route && changed(route, state.routeStamp)) {
      state.route = ""
      state.version++
    }
    chooseOnly(state)
    if (state.repo && !state.repoStamp) state.repoStamp = choiceOf(repoChoice(repos.get(state.repo)))
    if (state.route && !state.routeStamp) state.routeStamp = choiceOf(routes.get(state.route))
    if (view.repos !== lastRepoRows) {
      options(repoSelect, "Choose repository", view.repos, repoLabel, state.repo)
      lastRepoRows = view.repos
    }
    if (view.routes !== lastRouteRows) {
      const coding = view.routes.filter(executable)
      options(routeSelect, "Choose model", coding,
        r => coding.length > 1 ? `${routeLabel(r)} · ${r.account}` : routeLabel(r), state.route, true)
      lastRouteRows = view.routes
    }
    if (repoSelect.value !== state.repo) repoSelect.value = state.repo
    if (routeSelect.value !== state.route) routeSelect.value = state.route
  }

  function pending(state, tag) {
    for (const op of operations) if (op.state === state && (!tag || op.tag === tag)) return op
    return null
  }

  // A separate editor keeps both composer drafts and their undo histories
  // intact. Never rebase these words onto the ticket from a later projection.
  function editQueued(task, opener) {
    const state = current
    const { id, revision, queued, plan } = task
    const route = plan.route.id
    const destination = choiceOf(routes.get(route))
    const dialog = openSheet("Edit queued follow-up", () => {
      if (signal.aborted || current !== state || (opener.isConnected && !opener.hidden && !opener.disabled)) return
      const target = !queuePanel.hidden ? queueText : state.editing ? field : reading
      target.focus({ preventScroll: true })
    })
    const input = node("textarea")
    input.id = "queued-edit"
    input.rows = 3
    input.value = queued.text
    const original = input.value
    input.setAttribute("aria-label", "Queued follow-up")
    input.setAttribute("aria-describedby", "queued-edit-status")
    input.setAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter")
    const status = node("p", "meta")
    status.id = "queued-edit-status"
    status.setAttribute("role", "status")
    const otherTitle = node("strong")
    const otherText = node("p", "literal queued-text")
    otherText.tabIndex = 0
    const other = node("div", "stack bracket", otherTitle, otherText)
    const cancel = button("Cancel", dialog.close)
    const save = button("Save change", submit, "primary")
    save.title = commandName + "Enter"
    dialog.body.append(node("div", "editor", input), status, other)
    dialog.actions.append(cancel, save)
    let entering = false

    function refresh() {
      if (state !== current || !dialog.dialog.open) return dialog.close()
      const latest = tasks.get(id)
      const waiting = latest?.queued
      const op = pending(state, "task.replace_queued")
      const error = dialog.rejection
      const online = view.status === "online" && view.queue
      const stale = !latest || latest.revision !== revision || waiting?.id !== queued.id ||
        waiting.text !== queued.text || waiting.held || error?.code === "stale_subject"
      other.hidden = !online || !stale || !waiting || Boolean(op)
      put(otherTitle, waiting?.held ? "Now held" : "Now queued")
      put(otherText, other.hidden ? "" : waiting.text)
      input.readOnly = Boolean(op)
      put(cancel.lastChild, op ? "Close" : "Cancel")
      let issue = ""
      if (!online) issue = "Reconnect to a host with queue support to check this follow-up."
      else if (op) issue = op.receipt ? "Change accepted. Waiting for the updated follow-up." :
        "Saving… Closing won’t cancel this change."
      else if (stale) {
        issue = !latest ? "This task is no longer available." :
          latest.revision !== revision ? `Work moved on to r${latest.revision}.` :
          waiting?.held ? "The follow-up is now held." :
          !waiting ? "This follow-up is no longer queued." : "The queued follow-up changed."
        issue += " Copy any edits you want to keep before closing."
      } else if (error?.code === "unknown_tag") issue = "This host can’t edit queued follow-ups. The original is still queued."
      else if (error?.uncertain) issue = "Save not confirmed. Check the queued follow-up before editing again."
      else if (!canDefer(latest) || error?.code === "nothing_running")
        issue = "This work has finished. The original follow-up is still queued."
      else if (latest.plan.route.id !== route || latest.plan.repo !== plan.repo || latest.plan.base !== plan.base ||
          latest.plan.route.provider !== plan.route.provider || changed(routes.get(route), destination) ||
          !routes.get(route)?.ready || !repos.get(plan.repo)?.ready || repos.get(plan.repo).base !== plan.base)
        issue = "The original destination changed or is unavailable. Check it before editing again."
      else if (!input.value.trim()) issue = "Enter a follow-up to save."
      else issue = followupIssue(latest, input.value)
      save.disabled = Boolean(issue || entering || pending(state) || input.value === original)
      put(status, issue || (error ? `Change not saved. ${reason(error)}` :
        "Only the queued follow-up will change. Current work continues."))
      status.classList.toggle("error", Boolean(!op && (issue || error)))
    }

    function submit() {
      refresh()
      if (!dialog.dialog.open || save.disabled || signal.aborted || capture || composing) return
      input.focus({ preventScroll: true })
      dispatch("task.replace_queued", { ticket: queued.id, route, text: input.value }, tasks.get(id), dialog)
    }

    dialog.syncQueue = refresh
    input.oninput = refresh
    input.addEventListener("compositionstart", () => { entering = true; refresh() })
    input.addEventListener("compositionend", () => { entering = false; refresh() })
    input.onkeydown = event => {
      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.altKey ||
          event.isComposing || event.keyCode === 229 || entering) return
      event.preventDefault()
      if (!event.shiftKey && !event.repeat) submit()
    }
    refresh()
    input.focus()
    input.setSelectionRange(original.length, original.length)
  }

  // Copy only into an idle editor. Even an empty full replacement or a saved
  // turn from an earlier revision belongs to the person who was editing it.
  function canUseHeld(task) {
    return task?.queued?.held && ["stopped", "failed"].includes(task.phase) &&
      !task.runs.length && !incompleteScope(task) && !current.awaitingDraft &&
      !dirty(current) && !current.savedTurn && (!current.editing ||
        (current.draft.revision === task.revision && field.value === current.draft.text)) &&
      current.route === task.plan.route.id && routes.get(current.route)?.provider === task.plan.route.provider &&
      !changed(routes.get(current.route), current.routeStamp) && !followupIssue(task, task.queued.text)
  }

  // Bind the buttons themselves to one ticket. A same-revision replacement
  // between pointerdown and click must never inherit the earlier gesture.
  function drawQueue(task, available) {
    const queued = task?.queued
    const wasFocused = queuePanel.contains(document.activeElement)
    queuePanel.hidden = !queued
    if (!queued) {
      if (shownQueue) {
        queueActions.replaceChildren()
        shownQueue = null
        put(queueText, "")
      }
      return wasFocused
    }
    const { id, revision } = task
    const ticket = queued.id
    if (shownQueue?.id !== id || shownQueue.revision !== revision || shownQueue.ticket !== ticket) {
      const target = () => {
        const latest = tasks.get(current.id)
        if (latest?.id !== id || latest.revision !== revision || latest.queued?.id !== ticket ||
            view.status !== "online" || !view.queue || pending(current) || composing || capture || modal) return
        return latest
      }
      const change = button("Edit", () => {
        const latest = target()
        if (canDefer(latest) && !latest.queued.held) editQueued(latest, change)
      }, "small", "edit")
      change.setAttribute("aria-label", "Edit queued follow-up")
      change.setAttribute("aria-haspopup", "dialog")
      const use = button("Use in draft", () => {
        if (signal.aborted || !use.isConnected || use.hidden || use.disabled) return
        const latest = target()
        if (!canUseHeld(latest) || latest.text !== task.text || latest.queued.text !== queued.text ||
            micBusy() || document.hidden || root.querySelector("dialog[open]")) return
        beginEdit(true, latest.text + turnSeparator + latest.queued.text)
        field.scrollTop = field.scrollHeight
        field.scrollIntoView({ block: "nearest" })
        announce("Follow-up added to your draft. Remove the held message before reviewing the correction.")
      }, "small use-held", "plus")
      use.setAttribute("aria-describedby", `${queueText.id} ${queueHint.id}`)
      const remove = button("Remove", () => {
        const latest = target()
        if (!latest) return
        queueText.focus({ preventScroll: true })
        dispatch("task.unqueue", { ticket }, latest)
      }, "small", "close")
      remove.setAttribute("aria-label", "Remove queued follow-up")
      remove.title = "Remove this follow-up without stopping work"
      for (const action of [change, remove]) action.setAttribute("aria-describedby", queueText.id)
      shownQueue = { id, revision, ticket, change, use, remove }
      queueActions.replaceChildren(change, use, remove)
      queueText.scrollTop = 0
      if (wasFocused) queueText.focus({ preventScroll: true })
    }
    shownQueue.change.hidden = queued.held || !canDefer(task)
    shownQueue.use.hidden = !available || !canUseHeld(task)
    shownQueue.use.disabled = Boolean(pending(current) || micBusy())
    shownQueue.change.disabled = shownQueue.remove.disabled = !available || Boolean(pending(current) || capture)
    queuePanel.classList.toggle("held", queued.held)
    put(queueTitle, queued.held ? "Follow-up held" : "After this · Queued")
    put(queueText, queued.text)
    put(queueHint, !available ? "Last known follow-up. Connect to a host with queue support to manage it." :
      !shownQueue.use.hidden ? "Won’t run automatically. Use in draft adds this to the full request for review." :
      queued.held && current.editing && !current.followup && current.draft.revision === revision &&
        current.draft.text === task.text + turnSeparator + queued.text ?
        "In your draft. Remove the held message, then review the correction." :
      queued.held ? "Won’t run automatically. Copy what you need, then remove it to make a correction." :
      "Runs after this work and its checks succeed. Editing or removing it won’t stop the current work.")
    return false
  }

  function obstacle(defer = false) {
    const state = current
    const task = tasks.get(state.id)
    const route = routes.get(state.route)
    const repo = repos.get(state.repo)
    if (composing) return "Finish editing before sending."
    if (capture) return "Finish dictation and review your words."
    if (pending(state)) return "Waiting for the host."
    if (state.id != null && !task) return "This task is missing from the current host view. Your draft is still here."
    if (task && state.draft.revision !== task.revision) return `Draft bound to r${state.draft.revision} · Now r${task.revision}. Compare before sending.`
    if (task?.queued) return task.queued.held ? "Remove the held follow-up before sending." :
      "Wait for the queued follow-up or remove it before sending."
    if (task?.problem === "check_unknown" && task.phase === "unknown")
      return "The Cloudflare job may still be running. Check cfbox and start new work for a new result."
    if (task?.phase === "unknown") return "A run has no confirmed outcome. Changes to this task are on hold."
    if (task?.runs.some(run => run.flow === "apply")) return "Wait for the branch operation to settle."
    if (!defer && task && task.runs.length >= 24) return "Earlier workers are still stopping. Wait for them to finish."
    const bytes = draftBytes(state.draft.text)
    if (bytes > limit) return "The request exceeds 16 KiB. Shorten it before sending."
    if (view.status === "unpaired") return state.awaitingDraft ?
      "Connect to restore drafts saved in this browser and start work." :
      "Connect to start work and to see saved drafts."
    if (view.status === "connecting") return "You can keep editing while the host connects."
    if (view.status !== "online") return "Keep drafting. Reconnect to send your request."
    if (needsScopeEdit(task, state)) return editScope
    if (defer && (!state.followup || !view.queue || !canQueue(task))) return "This work can’t take a queued follow-up."
    if (state.followup) {
      if (!defer && !view.followup) return "This host does not accept follow-ups. Your draft is still here."
      if (!canFollow(task)) return task.decision ?
        "A branch decision is open. Discard this follow-up to review it, or edit the full request." :
        "This work is closed. Edit the full request to start a new revision."
      if (task.plan.route.id !== state.route || route?.provider !== task.plan.route.provider)
        return "The original model route changed. Edit the request to review the destination."
      if (defer && repo?.base !== task.plan.base) return "The repository changed. Review the destination before continuing."
      const issue = followupIssue(task, state.draft.text, bytes)
      if (issue) return issue
    }
    if (lost(state)) return lost(state)
    if (state.id == null && !view.repos.length) return "Add a repository on the host to start work."
    if (!repo) return state.id == null ? "Choose a repository to start." : "This repository is unavailable on the host."
    if (!repo.ready) return repo.reason || "The repository is unavailable. Check the host."
    if (!route || !executable(route)) return view.routes.some(executable) ?
      "Choose a model for this request." : "No implementation or interface route is configured on the host."
    if (!route.ready) return route.reason || "Choose a ready model."
    if (state.followup) return state.draft.text.trim() ? "" : "Enter a follow-up before sending."
    if (!state.draft.text.trim()) return "Enter a request before sending."
    if (task && task.text === state.draft.text && task.plan.route.id === state.route &&
        !["failed", "stopped"].includes(task.phase)) return "Edit the full request or choose a different model."
    return ""
  }

  function submitDraft(defer = false) {
    // A textarea displays CRLF from another client as LF. Keep the exact
    // original request and held words for review until the person edits them.
    if (!current.editing || current.draft.text.replace(/\r\n?/g, "\n") !== field.value || obstacle(defer)) return
    const state = current
    const task = tasks.get(state.id)
    if (state.followup) {
      field.focus({ preventScroll: true })
      dispatch(defer ? "task.queue" : "task.followup", { text: state.draft.text, route: task.plan.route.id }, task)
      return
    }
    if (!task) {
      const repo = repos.get(state.repo)
      dispatch("task.start", {
        text: state.draft.text, repo: repo.id, base: repo.base,
        route: state.route, branch: "smithers/auto"
      }, null)
      return
    }
    const { revision, plan } = task
    const { version } = state
    const repo = repos.get(state.repo)
    const route = routes.get(state.route)
    const repoStamp = choiceOf(repo)
    const routeStamp = choiceOf(route)
    const carries = carriedStamp(task, trays.get(task.id))
    const hints = new Map()
    const sizes = new ResizeObserver(entries => {
      for (const { target } of entries) {
        const overflow = target.scrollHeight > target.clientHeight
        hints.get(target).hidden = !overflow
        target.tabIndex = overflow ? 0 : -1
      }
    })
    const dialog = openSheet(`Replace request r${revision}?`, () => sizes.disconnect())
    dialog.dialog.classList.add("correction-review")
    const requested = reviewRequest(task)
    dialog.body.append(
      node("p", "", task.phase === "stopped" ?
        `A new worker starts r${revision + 1} with the full replacement.` :
        "This withdraws any active work and closes any open branch decision. A new worker gets the full replacement."),
      facts([
        ["Repository", `${repo.name} (${repo.id}) · ${repo.where}`],
        ["Worker", routeLabel(route)],
        ["Account", `${route.provider} · ${route.account}`],
        ["Paid by", route.payer],
        ["Destination", route.destination],
        ["Review", requested],
        ["Review scope", "The request, any attached context and the diff."]
      ])
    )
    const carried = carriedAlong(task, trays.get(task.id), () => {
      dialog.close()
      navigate(null)
    })
    if (carried) dialog.body.append(carried)
    for (const [label, text] of [["Current request", task.text], ["Complete replacement", state.draft.text]]) {
      const hint = node("span", "meta end", "Scroll to read")
      hint.hidden = true
      const wording = node("div", "prose", text)
      wording.setAttribute("role", "region")
      wording.setAttribute("aria-label", label)
      const heading = node("div", "row", node("h3", "", label), hint)
      dialog.body.append(node("div", "stack", heading, wording))
      hints.set(wording, hint)
      sizes.observe(wording)
    }
    const confirm = button("Send correction", () => {
      dialog.close()
      const latest = tasks.get(state.id)
      if (current !== state || version !== state.version || latest?.revision !== revision ||
          latest.plan.repo !== repo.id || latest.plan.base !== plan.base || reviewRequest(latest) !== requested ||
          choiceOf(repos.get(state.repo)) !== repoStamp || choiceOf(routes.get(state.route)) !== routeStamp || obstacle()) {
        state.error = "The request or destination changed. Review it again."
        draw()
        return
      }
      if (carriedStamp(latest, trays.get(latest.id)) !== carries) {
        state.error = "What goes along with this correction changed. Review it again."
        draw()
        return
      }
      dispatch("task.revise", { text: state.draft.text, route: state.route }, latest)
    }, "primary")
    dialog.actions.append(button("Keep editing", dialog.close), confirm)
  }

  function stopWork() {
    const task = tasks.get(current.id)
    if (!task || !task.runs.length || task.stopRequested || pending(current, "task.stop")) return
    dispatch("task.stop", {}, task)
  }

  function dispatch(tag, payload, task, queueEdit = null) {
    const state = current
    if (signal.aborted || view.status !== "online" || (task && tasks.get(state.id) !== task)) return
    if (pending(state, tag) || (tag !== "task.stop" && pending(state))) return
    speaker?.stop()
    const op = {
      tag, state, task, version: state.version, navigation: navGeneration,
      receipt: null, text: queueEdit ? payload.text : state.draft.text, queueEdit
    }
    operations.add(op)
    if (queueEdit) queueEdit.rejection = null
    else state.error = ""
    let request
    try {
      request = tag === "press" ? port.press(task.decision.id, task.decision.subject) :
        port.submit(tag, payload, task ? { task: task.id, revision: task.revision } : undefined)
    } catch (error) {
      failed(op, error)
      return
    }
    draw()
    Promise.resolve(request).then(receipt => {
      if (signal.aborted) return
      op.receipt = receipt
      settle()
      draw()
    }, error => failed(op, error))
  }

  function failed(op, error) {
    if (signal.aborted) return
    operations.delete(op)
    if (op.queueEdit) {
      if (op.queueEdit === modal) op.queueEdit.rejection = error
      else {
        // Closing a pending save leaves Stop accessible. Keep refused or
        // unconfirmed words only with the original task, outside both drafts.
        const status = error?.uncertain ? "Save not confirmed. Check the queue." :
          error?.code === "stale_subject" ? "The queued follow-up changed." :
          error?.code === "unknown_tag" ? "This host can’t edit queued follow-ups." : "Change not saved."
        op.state.suggestions.unshift({ queueEdit: true, text: op.text, origin: `r${op.task.revision} · ${status}` })
        if (op.state !== current) queueNotice = op.state.id
        else announce(`${status} Your queue edit is available to copy.`)
        scheduleList()
      }
      draw()
      return
    }
    op.state.error = error?.code === "queue_pending" ? "A follow-up is already queued. Review it before sending." :
      op.tag === "task.queue" && error?.code === "nothing_running" ?
        "The work finished before this could be queued. Review the result, then send your draft when ready." :
      op.tag === "task.unqueue" && error?.code === "stale_subject" ?
        "The queued follow-up changed. Check the current request before removing anything." :
      `${op.tag === "task.stop" ? "Stop not confirmed. " :
      op.tag === "task.unqueue" ? "Removal not confirmed. " :
      op.tag === "task.queue" ? "Queueing not confirmed. " :
      op.tag === "press" ? heldByTest(error) ? "No branch was created. " : "Branch creation not confirmed. " : ""}${reason(error)}${
      op.tag === "press" && error?.code === "proposal_unresolved" ? " Deny the request before you ask for a fix." : ""}`
    if (op.state !== current) localError = `Work ${op.state.id ?? "draft"} · ${op.state.error}`
    draw()
    scheduleList()
  }

  function observed(op, row) {
    if (!row) return false
    const previous = op.task
    switch (op.tag) {
      case "task.start": return true
      // The host may coalesce enqueue and consumption or removal. A single
      // progress report at the old revision proves none of those things.
      case "task.queue": return Boolean(row.queued) || row.revision > previous.revision || row.rev > previous.rev + 1
      case "task.replace_queued":
      case "task.unqueue": return row.queued?.id !== previous.queued.id
      case "task.followup":
      case "task.revise": return row.revision > previous.revision
      case "task.stop": return row.stopRequested || !row.runs.length || row.revision > previous.revision
      case "task.deny":
      case "press": return row.decision?.id !== previous.decision.id
      case "task.propose": return Boolean(row.decision) || row.rev > previous.rev
      case "task.recheck": return row.rev > previous.rev
      default: return false
    }
  }

  function settle() {
    if (composing) return
    for (const op of [...operations]) {
      if (!op.receipt) continue
      const row = tasks.get(op.receipt.task)
      if (!observed(op, row)) continue
      operations.delete(op)
      const state = op.state
      if (op.tag === "task.replace_queued") {
        const waiting = row.revision === op.task.revision && row.queued?.text === op.text
        const joined = op.task.text + turnSeparator + op.text
        if (waiting || row.text === joined || row.text.startsWith(joined + turnSeparator)) {
          op.queueEdit.close()
          announce(waiting ? "Queued follow-up updated." : "The updated follow-up has started.")
        } else {
          announce("The change was accepted, then the queued follow-up changed again.")
        }
      } else if (op.tag === "task.unqueue") {
        announce(row.queued ? "Follow-up removed. Another follow-up is queued." : "Queued follow-up removed.")
      } else if (op.tag === "task.start" || op.tag === "task.revise" ||
                 op.tag === "task.followup" || op.tag === "task.queue") {
        const unchanged = state.version === op.version && state.draft.text === op.text &&
          capture?.state !== state
        const queued = op.tag === "task.queue" && row.revision === op.task.revision && row.queued?.text === op.text
        if (op.tag === "task.followup" || (op.tag === "task.queue" && !queued)) {
          const expected = op.task.text + turnSeparator + op.text
          if (row.text !== expected && !row.text.startsWith(expected + turnSeparator)) {
            state.error = "Your follow-up was accepted but the task changed again. Review it before sending."
            scheduleList()
            continue
          }
        }
        if (unchanged) discard(state)
        if (queued) {
          // The preview announces the queued or held state, not a new revision.
          scheduleList()
          continue
        }
        if (op.tag === "task.start") {
          if (unchanged && state === current && op.navigation === navGeneration && !modal && !drawer) {
            navigate(row.id)
          } else state.accepted = row.id
        }
        announce(`${op.tag === "task.followup" || op.tag === "task.queue" ? "Follow-up" : "Request"} accepted · r${row.revision}. ${row.workersUpdated ? "Workers updated." : "Worker acknowledgement pending."}`)
      }
      scheduleList()
    }
  }

  function requiresAttention(task, state) {
    return needsAttention(task) || dirty(state) || state?.suggestions.length || Boolean(layouts.get(task.id)?.suggestion)
  }

  function spokenSummary(recap = false) {
    if (view.status !== "online") return { kind: view.status }
    if (recap) return { kind: "recap", counts: pending(current) ? null : review.recap(tasks.get(current.id)) }
    if (pending(current)) return { kind: "pending" }
    if (current.id != null) {
      const task = tasks.get(current.id)
      return task ? spoken.taskStatus(task, pausedRepos.has(task.plan.repo)) : { kind: "missing" }
    }
    return spokenOverview()
  }

  function spokenOverview(onAttention) {
    let attention = 0
    let unfinished = 0
    for (const task of view.tasks) {
      // A repository pause doesn't tell us which tasks are waiting or still running.
      if (running(task) || task.phase === "applying" || task.phase === "stopping") unfinished++
      const state = sessions.get(keyFor(task.id))
      if (!requiresAttention(task, state)) continue
      attention++
      onAttention?.(task, state)
    }
    return { kind: "overview", total: view.tasks.length, attention, running: unfinished, pausedRepos: pausedRepos.size }
  }

  function micBusy() {
    return Boolean(capture || permissionPending || ["requesting", "listening", "ending"].includes(view.voice.state))
  }

  function paintReader() {
    if (!speaker?.available || !current) {
      readStatus?.remove()
      readStatus = null
      return
    }
    const active = speaker.active
    const action = active ? "stop" : "read"
    const focused = document.activeElement === readStatus
    // A Space or pointer press belongs to one reading. Even another Stop
    // must be a new button so an old release cannot activate it.
    if (readStatus?.value !== action) {
      readStatus?.remove()
      readStatus = button(active ? "Stop speaking" : "Read status", event => {
        if (event.currentTarget === readStatus && speaker.active === active) toggleReader(event)
      }, "quiet square read-status", active ? "silence" : "speaker")
      readStatus.value = action
      readStatus.lastChild.className = "sr"
      readStatus.title = active ? "Stop speaking (Esc)" : "Read status on this device (Shift + F8)"
      readStatus.setAttribute("aria-keyshortcuts", active ? "Escape Shift+F8" : "Shift+F8")
      readStatus.addEventListener("keydown", event => {
        if (event.repeat && (event.key === " " || event.key === "Enter")) event.preventDefault()
      })
    }
    const row = current.editing ? micRow : closed
    if (readStatus.parentNode !== row) row.insertBefore(readStatus, current.editing ? hold : dictateEdit)
    readStatus.disabled = micBusy()
    if (focused && document.activeElement !== readStatus) readStatus.focus({ preventScroll: true })
  }

  function toggleReader(event) {
    if (!speaker || !event.isTrusted || signal.aborted || composing || document.hidden ||
        root.querySelector("dialog[open]")) return
    if (speaker.active) speaker.stop()
    else if (speaker.available && !micBusy()) speaker.start(spokenSummary())
  }

  function voiceSubject(state) {
    const task = tasks.get(state.id)
    return JSON.stringify([
      state.key, state.followup, state.draft.revision, state.repo, state.route,
      choiceOf(repos.get(state.repo)), choiceOf(routes.get(state.route)),
      task?.revision, task?.branch, task?.plan.base, task?.candidate?.digest, task?.candidate?.diff,
      task?.decision?.id, state.quote
    ])
  }

  function explainVoice(body) {
    if (!spoken) return
    body.append(node("p", "meta",
      "Try “Smithers, what needs me?” or “Smithers, show changes.” Ask “Smithers, what changed?” for file and line counts or “Smithers, what’s the status?” for an update. A local voice reads these answers when available. Other words go into your draft for review."))
  }

  function showMicPermission() {
    speaker?.stop()
    const dialog = openSheet("Dictation on this device")
    dialog.body.append(
      node("p", "", "Dictation is experimental. It never starts work. Check the words before you send them."),
      // dictation.ts asks for local recognition and cannot see whether the browser keeps to it.
      node("p", "", "Studio uses only your browser’s on-device speech recognition and relies on it to keep audio here. Allowing the microphone does not start a recording."))
    explainVoice(dialog.body)
    const allow = button("Allow microphone", async () => {
      if (permissionPending) return
      permissionPending = true
      const state = current
      dialog.close()
      draw()
      try { await port.allowMic() }
      catch (error) { state.error = `Microphone unavailable. ${reason(error)} You can keep typing.` }
      finally {
        permissionPending = false
        if (!signal.aborted) {
          draw()
          if (state === current && !modal && !drawer && [mic, dictateEdit, document.body].includes(document.activeElement)) {
            const target = state.editing ? field : dictateEdit
            target.focus({ preventScroll: true })
          }
        }
      }
    }, "primary")
    dialog.actions.append(button("Cancel", dialog.close), allow)
  }

  function toggleVoice(event) {
    if (capture) {
      finishVoice(false)
      return
    }
    if (view.voice.state === "off") showMicPermission()
    else if (view.voice.state === "ready") beginVoice("toggle", event)
  }

  function beginVoice(mode, event) {
    if (capture || composing || view.voice.state !== "ready" ||
        (!current.editing && (mode !== "toggle" || !tasks.has(current.id) || pending(current))) ||
        document.hidden || root.querySelector("dialog[open]")) return
    speaker?.stop()
    clearReply()
    saveSelection()
    const state = current
    const task = tasks.get(state.id)
    const session = {
      state, mode, pointerId: event.pointerId, subject: voiceSubject(state), version: state.version,
      trusted: event.isTrusted,
      editing: state.editing, source, status: view.status,
      ...state.draft, changed: false, ending: false, partial: "",
      origin: `${task ? `${task.plan.repo} · ${task.branch} · r${state.editing ? state.draft.revision : task.revision}` :
        `New work · ${repos.get(state.repo)?.name || "No repository selected"}`}`
    }
    capture = session
    current.error = ""
    let result
    try { result = port.dictate() }
    catch (error) {
      completeVoice(session, "", error)
      return
    }
    draw()
    Promise.resolve(result).then(
      text => completeVoice(session, text, null),
      error => completeVoice(session, "", error)
    )
  }

  function finishVoice(ambiguous) {
    if (!capture) return
    if (ambiguous) capture.changed = true
    if (capture.ending) return
    capture.ending = true
    try { port.stopDictation() }
    catch (error) {
      capture.changed = true
      capture.state.error = `Microphone stop not confirmed. ${reason(error)}`
    }
    if (!signal.aborted) draw()
  }

  // A single transient answer, separate from the editable request and from
  // unresolved transcripts. It never contributes to Needs you or blocks review.
  function clearReply() {
    if (!reply) return
    if (reply.intent === "status" || reply.intent === "recap") speaker?.stop()
    reply = null
    response.hidden = true
    put(heard, "")
    put(answer, "")
    put(answerDetail, "")
  }

  function insertTranscript(words) {
    const startCorrection = !current.editing
    if (startCorrection) beginEdit(false)
    if (!current.editing) return
    const at = selection(field).head
    field.setRangeText(words, at, at, "end")
    commitInput()
    if (startCorrection) field.focus()
  }

  function matchesReply() {
    if (!reply) return false
    const { state, version, subject } = reply
    if (voiceSubject(state) !== subject || state.version !== version || pending(state)) return false
    if (state.editing && !sameSelection(reply, state === current ? selection(field) : state.draft)) return false
    return current === state || forward.at(-1) === state.id
  }

  function insertReply() {
    if (composing || capture || !matchesReply()) return
    const { state, words, subject } = reply
    // A spoken Back may have moved to a different draft. Never insert there.
    if (state !== current) travel(forward, history)
    if (current !== state || voiceSubject(state) !== subject) return
    clearReply()
    insertTranscript(words)
    field.focus()
  }

  function attentionAnswer() {
    if (view.status !== "online") return [spoken.spokenStatus({ kind: view.status })]
    const lines = []
    const suggestions = []
    const summary = spokenOverview((task, state) => {
      if (lines.length === 3) return
      const why = task.decision ? `Branch decision ${task.decision.id}` :
        task.queued?.held ? "Follow-up held" :
        state?.suggestions.length ? suggestionTitle(state.suggestions[0]) :
        needsAttention(task) ? (running(task) && pausedRepos.has(task.plan.repo) ? "Unfinished" : phaseName(task)) :
        dirty(state) ? state.followup ? "Unsent follow-up" : "Unsent correction" : null
      // A view suggestion alone never displaces a decision, problem or draft.
      const group = why ? lines : suggestions
      if (group.length < 3) group.push(`${task.plan.repo} / ${task.branch} · r${task.revision} · ${why || viewSuggestion}`)
    })
    const count = summary.attention
    lines.push(...suggestions.slice(0, 3 - lines.length))
    if (count > lines.length) lines.push(`See ${count - lines.length} more in Needs you.`)
    if (pausedRepos.size) return [spoken.spokenStatus(summary), lines.join("\n")]
    return [count === 0 ? "No tasks need you." : count === 1 ? "1 task needs you." : `${count} tasks need you.`,
      lines.join("\n")]
  }

  function localAnswer(intent) {
    if (intent === "status" || intent === "recap") {
      const summary = spokenSummary(intent === "recap")
      if (speaker?.available && !micBusy() && !document.hidden && document.hasFocus()) speaker.start(summary)
      return [spoken.spokenStatus(summary)]
    }
    if (view.status !== "online") return [spoken.spokenStatus({ kind: view.status })]
    switch (intent) {
      case "attention": return attentionAnswer()
      case "changes":
      case "evidence": {
        const task = tasks.get(current.id)
        if (source) return ["Return to the request to inspect this work."]
        if (!task) return ["Open a task to inspect its work."]
        if (!task.candidate) return ["No changes to review yet."]
        review.focusPanel(intent)
        return [`${intent === "changes" ? "All task changes" : "Evidence"} · r${task.revision}`]
      }
      case "files":
        if (source) return ["Files are already open."]
        if (openFile.hidden || !sourceTarget()) return ["Choose a current repository to see its committed files."]
        pickSource()
        return ["Committed files"]
      case "back":
        if (source) source.back()
        else if (review.focused) review.focusPanel("")
        else if (app) closeApps()
        else if (review.personal.opened) review.personal.back()
        else if (history.length) travel(history, forward)
        else return ["There’s no earlier view."]
        return ["Went back."]
    }
  }

  function respond(session, intent, words) {
    const [title, detail] = localAnswer(intent)
    const { state, subject, version, anchor, head } = session
    reply = { state, subject, version, anchor, head, words, intent }
    put(heard, `“${words}”`)
    put(answer, title)
    message(answerDetail, state === current ? detail :
      `Insert as text returns to ${session.origin} to add these words.`)
    response.hidden = false
    // The file picker is modal. Keep the same literal phrase visible there
    // and leave the response in the composer when the picker closes.
    if (lookup) lookup.dialog.body.prepend(node("p", "meta literal", heard.textContent))
    else {
      if (state === current && state.editing && document.activeElement === document.body)
        field.focus({ preventScroll: true })
      response.scrollIntoView({ block: "nearest" })
    }
  }

  function completeVoice(session, final, error) {
    if (signal.aborted || capture !== session) return
    capture = null
    const state = session.state
    const hasFinal = typeof final === "string" && /\S/u.test(final)
    const incomplete = !hasFinal || Boolean(session.partial && session.partial !== final)
    const words = incomplete ? session.partial : final
    const task = tasks.get(state.id)
    const safe = !error && hasFinal && !session.changed && !composing &&
      current === state && state.editing === session.editing && state.version === session.version &&
      voiceSubject(state) === session.subject && source === session.source && session.status === view.status &&
      (!state.editing || (field.value === session.text && sameSelection(session, selection(field)))) &&
      !document.hidden && document.hasFocus() && !root.querySelector("dialog[open]")
    // A recognizer can return the final prefix of an incomplete utterance,
    // or return text alongside a failure. Never parse a partial or a prefix.
    const certain = safe && !incomplete && view.voice.state === "ready" && !view.voice.reason &&
      (state.id == null || (task && (!state.editing || state.draft.revision === task.revision)))
    const intent = certain && session.trusted && spoken?.parse(final)
    if (error) state.error = `Dictation interrupted. ${reason(error)} You can keep typing.`
    if (words && /\S/u.test(words)) {
      if (intent) {
        respond(session, intent, final)
      } else if (certain && session.anchor === session.head) {
        insertTranscript(words)
        announce("Dictation finished. Review the request before sending.")
      } else {
        state.suggestions.push({ text: words, origin: session.origin, subject: session.subject,
          partial: Boolean(error || incomplete || view.voice.reason) })
        scheduleList()
        if (state === current) announce("Transcript ready to review. Your text is unchanged.")
        else {
          localError = `Transcript waiting in ${session.origin}. Return to that draft to review it.`
          announce(localError)
        }
      }
    } else if (!error) state.error = "No words were received. Try dictation again or keep typing."
    renderSuggestions()
    draw()
  }

  function renderSuggestions() {
    if (composing || !current) return
    const state = current
    const blocks = state.suggestions.map(suggestion => {
      const remove = () => {
        const index = state.suggestions.indexOf(suggestion)
        if (index >= 0) state.suggestions.splice(index, 1)
        renderSuggestions()
        scheduleList()
        draw()
      }
      if (suggestion.queueEdit) {
        const title = suggestionTitle(suggestion)
        const text = node("textarea", "literal", suggestion.text)
        text.readOnly = true
        text.setAttribute("aria-label", title)
        return node("section", "suggestion stack",
          node("div", "row", node("strong", "grow", title), button("Dismiss", remove, "quiet small")),
          node("div", "meta", suggestion.origin + " Copy any words you want to keep."),
          node("div", "editor", text))
      }
      const insert = button(state.editing ? "Insert at caret" : "Insert as text", () => {
        if (current !== state || composing || capture || (!state.editing && pending(state)) ||
            voiceSubject(state) !== suggestion.subject) return
        insertTranscript(suggestion.text)
        remove()
        field.focus()
      }, "small")
      const matching = (state.editing || tasks.has(state.id)) && voiceSubject(state) === suggestion.subject
      insert.disabled = !matching || Boolean(capture)
      const text = node("div", "literal", suggestion.text)
      text.tabIndex = 0
      return node("section", "suggestion stack",
        node("strong", "", suggestion.partial ? "Partial transcript" : suggestionTitle(suggestion)),
        node("div", "meta", suggestion.origin), text,
        node("div", "row", insert, button("Dismiss", remove, "quiet small")),
        node("div", "meta", matching ? "Insertion keeps the selected text." :
          "The original subject changed. Select and copy the words you want to keep."))
    })
    suggestions.replaceChildren(...blocks)
    lastSelection = `${state.key}/${state.suggestions.length}/${voiceSubject(state)}/${Boolean(capture)}/${state.editing}`
  }

  function drawVoice(noRoom) {
    const voice = view.voice
    const active = capture?.state === current
    const listening = voice.state === "listening"
    const ending = voice.state === "ending" || capture?.ending
    const ready = voice.state === "ready"
    const repeated = voice.reason && current.error.includes(voice.reason)
    const explain = !capture && voice.state === "unavailable" && Boolean(voice.reason) && !repeated
    unavailable.hidden = !explain
    if (!explain) unavailable.open = false
    put(micReason, explain ? voice.reason : "")
    mic.hidden = explain
    put(mic.lastChild, explain ? "" : capture ? (ending ? "Finishing…" : "Finish dictation") :
      voice.state === "off" ? "Turn on microphone" :
      voice.state === "requesting" || permissionPending ? "Requesting access…" :
      voice.state === "unavailable" ? "Mic unavailable" : "Dictate")
    mic.disabled = Boolean(ending || permissionPending || (!capture && !ready && voice.state !== "off"))
    mic.classList.toggle("primary", !noRoom && !mic.disabled && !capture && !current.draft.text.trim())
    mic.classList.toggle("quiet", !mic.classList.contains("primary"))
    mic.classList.toggle("listening", listening)
    field.placeholder = listening ? "Listening on this device…" :
      noRoom ? "No room for a follow-up" :
      current.followup ? (ready ? "Dictate or type a follow-up…" : "Add a follow-up…") :
      ready ? "Dictate or type a request…" : "What should change?"
    hold.hidden = !ready && capture?.mode !== "pointer" && capture?.mode !== "key"
    hold.disabled = !capture && !ready
    hold.setAttribute("aria-pressed", String(Boolean(capture && capture.mode !== "toggle")))
    const seconds = voice.seconds
    const clock = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
    const status = listening ? `Listening locally · ${clock}` :
      ending ? "Ending dictation" : explain || repeated ? "" : voice.reason ||
      (ready ? "On device · Alt+Space" : voice.state === "off" ? "Mic off" : "")
    message(micStatus, status)
    micStatus.classList.toggle("shortcut", ready && !voice.reason && !capture)
    message(partial, active && current.editing ? voice.partial : "")
    message(closedPartial, active && !current.editing ? voice.partial : "")
    const closedCapture = active && !current.editing
    dictateEdit.hidden = !closedCapture && !["off", "ready"].includes(voice.state)
    dictateEdit.disabled = closedCapture ? Boolean(ending) : edit.disabled || permissionPending
    if (closedCapture) {
      put(correctionHint, status || "Starting dictation…")
      put(dictateEdit.lastChild, ending ? "Finishing…" : "Finish dictation")
    } else put(dictateEdit.lastChild, "Dictate correction")
    if (reply) {
      insertWords.disabled = !matchesReply()
      insertWords.title = insertWords.disabled ? "The original request or selection changed. Copy the words you want to keep." :
        "Insert at the caret and keep any selected text."
    }
    const stamp = `${current.key}/${current.suggestions.length}/${voiceSubject(current)}/${Boolean(capture)}/${current.editing}`
    if (lastSelection !== stamp) renderSuggestions()
  }

  function draw() {
    if (!view || !current || signal.aborted || composing) return
    const state = current
    const restored = state.awaitingDraft && field.value === state.draft.text && restoreDraft(state)
    const task = tasks.get(state.id)
    syncFollowup(state, task)
    syncDestinations()
    const turn = state.followup
    const swapped = field !== (turn ? followup : request)
    const leavingInput = swapped && document.activeElement === field
    if (swapped) {
      const old = field
      field = turn ? followup : request
      editorLabel.htmlFor = field.id
      old.hidden = true
      old.value = ""
      field.hidden = false
    }
    if (task) {
      if (state.last && state.last.revision < task.revision) {
        const { revision, text } = state.last
        state.prior = [{ revision, text }, ...state.prior.slice(0, 7)]
      }
      state.last = task
    }
    const fresh = state.id == null
    const repo = repos.get(state.repo)
    const route = routes.get(state.route)
    const op = pending(state)
    const stale = Boolean(task && state.editing && state.draft.revision !== task.revision)
    const connected = view.status === "online"
    const missing = !fresh && !task
    const known = task || state.last
    const busyStop = pending(state, "task.stop")
    syncApps()
    syncReader()
    const coding = view.routes.filter(executable)
    const ready = coding.filter(r => r.ready).length
    const title = fresh ? "New work" : known ? taskTitle(known) : state.id
    if (title !== lastTitle) {
      document.title = `${title} · Smithers Studio`
      lastTitle = title
    }
    page.classList.toggle("fresh", fresh)
    top.classList.toggle("opening", fresh && !view.tasks.length)
    syncRail()
    back.disabled = !history.length
    next.disabled = !forward.length
    back.hidden = next.hidden = back.disabled && next.disabled
    const project = repo?.name || known?.plan.repo || state.id
    const branch = known?.branch || (repo && hasCommit(repo) ? repo.branch ?? "Detached" : "")
    put(workspaceName, project || "New work")
    message(branchName, branch)
    branchName.previousSibling.classList.toggle("absent", !branch)
    crumb.title = [project, branch].filter(Boolean).join(" / ")
    if (fresh) newWork.setAttribute("aria-current", "page")
    else newWork.removeAttribute("aria-current")
    put(models.lastChild, !connected ? "Models" : coding.length ? `Models · ${ready}/${coding.length} ready` : "Models · Set up")
    online.hidden = !connected
    put(device, connected ? `Host connected · ${view.repos.length} ${view.repos.length === 1 ? "repository" : "repositories"}`
      : view.status === "connecting" ? "Connecting…" : view.status === "offline" ? "Host offline" : "No host connected")
    if (fresh && connection.parentNode !== footer) footer.append(connection)
    if (!fresh && connection.parentNode !== top) top.insertBefore(connection, stop)
    connection.className = fresh ? "primary" : "quiet"
    connection.hidden = connected
    connection.disabled = connectionPending || view.status === "connecting"
    put(connection.lastChild, view.status === "unpaired" ? "Connect host" :
      view.status === "connecting" || connectionPending ? "Connecting…" : "Reconnect")
    stop.hidden = !task?.runs.length
    stop.disabled = !connected || !task || task.stopRequested || Boolean(busyStop)
    put(stop.lastChild, task?.phase === "stopping" ? "Stopping…" :
      task?.stopRequested || busyStop ? "Stop requested" : "Stop work")
    if (queueNotice === state.id) queueNotice = null
    put(banner, [
      !connected && !fresh ? "Last known work · Updates and actions unavailable until connected." : "",
      view.notice, localError,
      queueNotice ? `Work ${queueNotice} · Return to this task to review an unsaved queue edit.` : "",
      capture && capture.state !== state ? `Finishing dictation for ${capture.origin}.` : ""
    ].filter(Boolean).join(" "))
    heading.hidden = !fresh
    const queueClosed = drawQueue(known, connected && !missing && view.queue)
    modal?.syncQueue?.()
    modal?.refresh?.()
    closed.hidden = fresh || state.editing
    edit.disabled = !task || Boolean(op || capture)
    const fixScope = incompleteScope(task)
    for (const action of [edit, replace]) put(action.lastChild, fixScope ? "Edit references" : "Edit request")
    edit.classList.toggle("primary", fixScope)
    put(correctionHint, known ? `r${known.revision} · ${phaseName(known)}` : "")
    editorLabel.hidden = !state.editing
    editorLabel.classList.toggle("sr", fresh)
    put(editorLabel, fresh ? "Request" : `${turn ? "Follow-up" : "Full replacement"} · r${state.draft.revision}`)
    composeInner.classList.toggle("following", turn)
    editor.hidden = !state.editing
    repoPicker.hidden = repoSelect.hidden = !fresh || !view.repos.length
    routePicker.hidden = routeSelect.hidden = turn || !coding.length
    const offerQueue = turn && view.queue && canQueue(task)
    const wasAfter = document.activeElement === after
    after.hidden = !offerQueue
    followup.setAttribute("aria-keyshortcuts", offerQueue ?
      "Meta+Enter Control+Enter Meta+Shift+Enter Control+Shift+Enter Alt+Space" : "Meta+Enter Control+Enter Alt+Space")
    start.hidden = (fresh && !connected) || (offerQueue && !view.followup) || (turn && fixScope)
    controls.hidden = !state.editing || (fresh && repoSelect.hidden && routeSelect.hidden)
    replace.hidden = !turn
    replace.disabled = edit.disabled
    cancel.hidden = fresh || (turn && !state.draft.text)
    put(cancel.lastChild, turn ? "Discard…" : state.savedTurn ? "Back to follow-up" : "Cancel edit")
    cancel.disabled = Boolean(capture || op)
    routeSelect.disabled = Boolean(modelLock())
    repoSelect.disabled = Boolean(capture)
    put(start.lastChild, fresh ? "Start" : !turn ? "Review correction" :
      view.queue && running(task) ? "Send now" : "Send follow-up")
    const obstruction = state.editing ? obstacle() : ""
    const queueReason = offerQueue ? obstacle(true) : ""
    after.disabled = Boolean(queueReason)
    after.title = queueReason || `Build on the result if this work succeeds (${commandName}Shift + Enter)`
    start.disabled = Boolean(obstruction)
    sendHint.hidden = start.disabled || start.hidden
    start.title = obstruction || "Command or Control + Enter"
    recover.hidden = !state.accepted || !tasks.has(state.accepted)
    reconcile.hidden = !stale || Boolean(op)
    reconcile.disabled = Boolean(capture)
    message(quoteHint, state.checklistAddedAt === state.version ? "Checklist added to your draft." :
      state.quote ? state.quote.split("\n", 1)[0] : "")
    message(scopeHint, turn || !state.editing || obstruction === editScope ? "" :
      state.draft.text.includes("[Source ") ? sourceScope(!fresh) :
      fixScope && !obstruction ? "The full request will use all approved files." : "")
    message(repoInfo, repo ? `${fresh ? "" : repoLabel(repo) + " · "}Isolated copy${repo.excluded ?
      ` · ${repo.excluded} local item${repo.excluded === 1 ? "" : "s"} excluded` : ""}` : known ? `${known.plan.repo} · ${known.branch}` : "")
    message(baseInfo, known?.plan.base || repo?.base ? `Base ${known?.plan.base || repo.base}` : "")
    message(routeInfo, route ? `${roles[route.role]} · ${destination(route)}` : "")
    if (turn) {
      repoInfo.hidden = baseInfo.hidden = true
      message(routeInfo, route && state.draft.text ? `${routeLabel(route)} · ${destination(route)}` : "")
    }
    context.hidden = !state.editing || (repoInfo.hidden && routeInfo.hidden && baseInfo.hidden)
    let status = obstruction || (fresh ? "Ready to start" :
      turn ? (task?.runs.some(run => !run.withdrawn) ?
        "Adds to this request and restarts the current work." : "Adds to this request in a new revision.") :
        "Unsent correction · Replaces the full request")
    if (turn && obstruction === "Enter a follow-up before sending.") status = ""
    if (offerQueue && (!queueReason || queueReason === "Enter a follow-up before sending.")) status =
      (view.followup ? "Send now restarts the work. " : "") + "After this builds on the result if all required checks pass."
    else if (offerQueue && (!view.followup || !obstruction) && queueReason) status = queueReason
    if (task?.queued && turn && !dirty(state)) status = ""
    if (fresh && connected && (!obstruction || obstruction === "Enter a request before sending.")) status = ""
    if (op) status = op.receipt ? "Host accepted · Waiting for the updated work" :
      connected ? (op.tag === "task.stop" ? "Stop sent · Awaiting host confirmation" : "Waiting for host acceptance") :
      "Interrupted · Host acceptance unknown. Reconnect before taking further action."
    if (missing) status = "This work is missing from the current host view. Earlier information may be stale."
    const noRoom = turn && status === noFollowupRoom
    replace.classList.toggle("primary", fixScope || noRoom)
    replace.classList.toggle("quiet", !fixScope && !noRoom)
    if (noRoom && state.draft.text) status += " Your follow-up stays separate."
    message(stateLine, state.editing || op || missing ? status : "")
    statusRow.hidden = stateLine.hidden && !(fresh && !connected)
    stateLine.classList.toggle("stale", stale || missing)
    message(problem, state.error)
    drawVoice(noRoom)
    paintPreview()
    paintReader()
    if (restored || swapped) loadEditor()
    if ((queueClosed || (wasAfter && (after.hidden || after.disabled))) && !modal && !drawer)
      (state.editing ? field : edit.disabled ? reading : edit).focus({ preventScroll: true })
    if (leavingInput && !state.editing && !modal && !drawer) reading.focus({ preventScroll: true })
    if (restored) announce("Draft restored from this browser.")
    review.update(known, repo, {
      online: connected && !missing, busy: Boolean(op), dirty: !fresh && dirty(state), followup: turn,
      showTurns: view.followup, trays: trays.get(known?.id) ?? null,
      capture: Boolean(capture), stale: missing || !connected, memory: state.artifacts, prior: state.prior
    })
    syncMyView()
  }

  function receive(nextView) {
    if (signal.aborted) return
    const previous = view
    const previousTask = tasks.get(current?.id)
    view = nextView
    const layoutsChanged = liveLayouts(previous) !== liveLayouts(view)
    const workChanged = previous?.tasks !== view.tasks || layoutsChanged
    if (previous?.tasks !== view.tasks) tasks = new Map(view.tasks.map(t => [t.id, t]))
    if (layoutsChanged) layouts = new Map(liveLayouts(view)?.map(row => [row.id, row]))
    if (previous?.trays !== view.trays) trays = new Map(view.trays?.map(row => [row.id, row]))
    const earlierPauses = pausedRepos
    if (previous?.repos !== view.repos) {
      repos = new Map(view.repos.map(r => [r.id, r]))
      pausedRepos = new Set(view.repos.filter(r => r.where === cloudPaused).map(r => r.id))
    }
    const pauseChanged = earlierPauses !== pausedRepos && (earlierPauses.size !== pausedRepos.size ||
      [...pausedRepos].some(id => !earlierPauses.has(id)))
    if (previous?.routes !== view.routes) routes = new Map(view.routes.map(r => [r.id, r]))
    if (!current) current = session(null)
    resumeTask()
    if (speaker?.active) {
      const task = tasks.get(current.id)
      const outdated = current.id == null ? workChanged || pauseChanged : previousTask?.rev !== task?.rev ||
        earlierPauses.has(previousTask?.plan.repo ?? current.repo) !== pausedRepos.has(task?.plan.repo ?? current.repo)
      if (micBusy() || previous?.status !== view.status || outdated) speaker.stop()
    }
    if (view.status === "online" && previous?.status !== "online") {
      // The visible editor waits for composition or dictation to finish in draw().
      for (const state of sessions.values()) if (state !== current) restoreDraft(state)
    }
    if (reply && (previous?.status !== view.status || workChanged || pauseChanged)) {
      if (reply.intent === "status") put(answer, spoken.spokenStatus(spokenSummary()))
      // Retire a stale answer, never replace it with counts from a new patch.
      if (reply.intent === "recap" && (previous?.status !== view.status || voiceSubject(reply.state) !== reply.subject)) {
        speaker?.stop()
        put(answer, spoken.spokenStatus(view.status === "online" ? { kind: "recap", counts: null } : { kind: view.status }))
      }
      if (reply.intent === "attention") {
        const [title, detail] = attentionAnswer()
        put(answer, title)
        message(answerDetail, detail)
      }
    }
    if (capture) {
      if (view.voice.partial) capture.partial = view.voice.partial
      if (capture.status !== view.status) capture.changed = true
      if (voiceSubject(capture.state) !== capture.subject || view.voice.state === "unavailable") finishVoice(true)
    }
    if (composing && app) syncApps()
    if (composing) syncMyView()
    if (composing && (source || lookup)) syncReader()
    if (previous?.voice.state !== view.voice.state) {
      if (view.voice.state === "listening") announce("Listening on this device. Finish dictation to review your words.")
      if (view.voice.state === "ending") announce("Ending dictation.")
    }
    if (composing) return
    settle()
    draw()
    if (workChanged || previous?.repos !== view.repos ||
        (!view.tasks.length && previous?.status !== view.status)) scheduleList()
    if (first) {
      first = false
      loadEditor(document.activeElement === document.body || document.activeElement === root)
    }
  }

  on(search, "input", () => {
    pageSize = 60
    scheduleList()
  })
  on(search, "keydown", event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === "Enter" && !event.repeat) {
      event.preventDefault()
      // Input and Return can arrive before the queued list render.
      renderList()
      taskList.querySelector(".task-link")?.click()
    }
    if (event.key === "Escape" && search.value) {
      event.preventDefault()
      search.value = ""
      scheduleList()
    }
  })
  on(repoSelect, "change", () => {
    if (capture) finishVoice(true)
    current.repo = repoSelect.value
    current.repoStamp = choiceOf(repoChoice(repos.get(current.repo)))
    current.version++
    draw()
  })
  on(routeSelect, "change", () => selectRoute(routeSelect.value))
  function onEditor(name, handler) {
    for (const input of [request, followup]) on(input, name, event => {
      if (input === field && current.editing) handler(event)
    })
  }
  onEditor("pointerdown", event => {
    if (draftPreview.hidden || !event.isPrimary || event.button !== 0) return
    // Coordinates in abbreviated text cannot identify a literal offset.
    event.preventDefault()
    field.focus({ preventScroll: true })
  })
  onEditor("focus", () => { draftPreview.hidden = true })
  onEditor("compositionstart", () => {
    composing = true
    draftPreview.hidden = true
    if (source) syncReader()
    if (capture) capture.changed = true
  })
  onEditor("compositionend", () => {
    composing = false
    commitInput()
    settle()
    draw()
    scheduleList()
  })
  onEditor("input", event => {
    if (!event.isComposing && !composing) commitInput()
  })
  for (const name of ["select", "selectionchange", "blur", "keyup", "pointerup"]) onEditor(name, saveSelection)
  on(hold, "pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || capture || composing) return
    event.preventDefault()
    hold.setPointerCapture(event.pointerId)
    beginVoice("pointer", event)
  })
  on(hold, "contextmenu", event => event.preventDefault())
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    on(hold, type, event => {
      if (capture?.mode === "pointer" && capture.pointerId === event.pointerId && !capture.ending)
        finishVoice(type !== "pointerup")
    })
  }
  on(hold, "keydown", event => {
    if (event.key !== " " && event.key !== "Enter") return
    event.preventDefault()
    if (!event.repeat && !event.isComposing) beginVoice("key", event)
  })
  on(document, "keydown", event => {
    if (event.isComposing || composing || event.keyCode === 229 || event.defaultPrevented) return
    const command = (event.metaKey || event.ctrlKey) && !event.altKey
    const findWork = command && event.key.toLowerCase() === "k"
    if (root.querySelector("dialog[open]") && !(findWork && drawer?.dialog.open)) return
    if (readStatus && ((event.key === "Escape" && speaker.active) ||
        (event.key === "F8" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey))) {
      event.preventDefault()
      if (!event.repeat) toggleReader(event)
      return
    }
    if (command && !event.shiftKey && event.key.toLowerCase() === "p" && !openFile.hidden && !drawer) {
      event.preventDefault()
      if (!event.repeat && !openFile.disabled) pickSource()
      else if (openFile.disabled) announce(openFile.title)
      return
    }
    if (!capture && source && event.key === "Escape") {
      event.preventDefault()
      if (!event.repeat) source.back()
      return
    }
    if (source && !capture && command && !event.shiftKey && event.key.toLowerCase() === "g") {
      event.preventDefault()
      source.find()
      return
    }
    if (!capture && !source) review.handleKey(event)
    if (event.defaultPrevented) return
    if ((app || (!source && review.personal.opened)) && !capture && (event.key === "Escape" ||
        (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "ArrowLeft"))) {
      event.preventDefault()
      if (!event.repeat) app ? backFromApp() : backFromView()
      return
    }
    if (findWork) {
      event.preventDefault()
      if (!event.repeat) openWork()
    } else if (command && event.key === "Enter" && event.target === field && (!event.shiftKey || !after.hidden)) {
      event.preventDefault()
      if (!event.repeat) submitDraft(event.shiftKey)
    } else if (event.code === "Space" && event.altKey && !event.ctrlKey && !event.metaKey &&
               !event.shiftKey && event.target === field && (capture || view.voice.state === "ready")) {
      event.preventDefault()
      if (!event.repeat) beginVoice("shortcut", event)
    } else if (event.key === "Escape" && capture) {
      event.preventDefault()
      finishVoice(true)
    } else if (event.key === "Escape" && event.target === field && current.id != null) {
      event.preventDefault()
      cancelEdit()
    } else if (!capture && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
               (event.target === field || !["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)) &&
               (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      const direction = event.key === "ArrowLeft" ? back : next
      if (direction.disabled) return
      event.preventDefault()
      if (!event.repeat) direction.click()
    }
  })
  on(document, "keyup", event => {
    if (capture?.mode === "shortcut" && (event.code === "Space" || event.key === "Alt")) finishVoice(false)
    if (capture?.mode === "key" && (event.key === " " || event.key === "Enter")) finishVoice(false)
  }, { capture: true })
  on(document, "focusin", event => {
    if (speaker?.active && event.target.closest("dialog[open]")) speaker.stop()
    if (capture && ![field, mic, hold, dictateEdit].includes(event.target) && event.target !== previouslyFocused)
      finishVoice(true)
    previouslyFocused = event.target
  })
  on(window, "blur", () => {
    speaker?.stop()
    finishVoice(true)
  })
  on(window, "pagehide", () => {
    speaker?.stop()
    finishVoice(true)
    closeApps(false)
    review.personal.close()
    savePlace()
  })
  on(document, "visibilitychange", () => {
    if (document.hidden) {
      speaker?.stop()
      finishVoice(true)
      closeApps(false)
    }
  })
  on(narrow, "change", () => {
    if (!narrow.matches && drawer) {
      const focused = document.activeElement
      const inWork = drawer.dialog.contains(focused)
      closeDrawer()
      if (inWork && !tucked) {
        const target = rail.contains(focused) ? focused : search
        target.focus({ preventScroll: true })
      }
    } else syncRail()
    sizeEditor()
  })
  on(window, "resize", sizeEditor)

  const unsubscribe = port.subscribe(receive)
  return () => {
    if (signal.aborted) return
    savePlace()
    lifetime.abort()
    speaker?.dispose()
    unsubscribe()
    if (listFrame) cancelAnimationFrame(listFrame)
    if (capture) {
      capture = null
      try { port.stopDictation() } catch {}
    }
    modal?.close()
    closeApps(false)
    closeSource(false)
    closeDrawer()
    review.dispose()
    root.replaceChildren()
    sessions.clear()
    operations.clear()
  }
}

// The caller owns draft writes and rechecks the target on each activation.
// Only the visible page allocates rows, even for thousands of short lines.
function showSource(parent, target, path, text, back, reference, checklist, editDraft) {
  const lines = text === "" ? [] : text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  const pageSize = 160
  let selected = 0
  let first = -1
  const exit = button("Back to request", back, "quiet small", "back")
  const title = node("h2", "source-title", icon("file"), node("span", "mono", path))
  const pin = node("div", "meta source-pin", icon("branch"), node("span", "", target.repo),
    node("span", "mono", target.base))
  const insert = button("Insert reference", () => {
    if (selected) reference(selected)
  }, "small", "quote")
  const range = node("span", "meta grow")
  const previous = button("Previous lines", () => move(first - pageSize, true), "quiet small", "back")
  const next = button("Next lines", () => move(first + pageSize, true), "quiet small", "forward")
  previous.hidden = next.hidden = lines.length <= pageSize
  const find = node("input")
  find.type = "text"
  find.inputMode = "numeric"
  find.setAttribute("aria-label", "Go to line")
  find.setAttribute("aria-keyshortcuts", "Meta+G Control+G")
  find.maxLength = 8
  const go = button("Go", jump, "small")
  const label = node("label", "row meta", "Line", find)
  const error = node("p", "error")
  error.setAttribute("role", "alert")
  error.hidden = true
  const view = node("div", "code-view")
  view.setAttribute("role", "region")
  view.setAttribute("aria-label", "Source lines")
  view.tabIndex = 0
  const block = node("div", "lines")
  view.append(block)
  const tools = node("div", "row source-tools", range, previous, next, label, go)
  if (!lines.length) {
    view.hidden = true
    find.disabled = go.disabled = true
    put(range, "Empty file.")
  }
  const hint = node("p", "meta")
  hint.id = "insert-scope"
  insert.setAttribute("aria-describedby", hint.id)
  const head = node("div", "row source-head", exit, title, insert)
  parent.replaceChildren(head, pin, view, error, tools, hint)
  const list = checklist?.parse(path, text)
  const app = list && showChecklist(parent, head, path, target.base, list, checklist.draft, editDraft)
  function move(number, focus) {
    if (number < 1 || number > lines.length) return
    const start = 1 + Math.floor((number - 1) / pageSize) * pageSize
    const end = Math.min(start + pageSize - 1, lines.length)
    if (first !== start) {
      first = start
      const rows = []
      for (let i = start; i <= end; i++) {
        const gutter = button(String(i), () => move(i, true), "gutter")
        gutter.setAttribute("aria-label", "Select source line " + i)
        gutter.setAttribute("aria-pressed", "false")
        gutter.tabIndex = -1
        gutter.onkeydown = event => {
          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
          const step = {
            ArrowUp: i - 1, ArrowDown: i + 1, PageUp: Math.max(1, i - pageSize),
            PageDown: Math.min(lines.length, i + pageSize), Home: 1, End: lines.length
          }[event.key]
          if (typeof step !== "number") return
          event.preventDefault()
          move(step, true)
        }
        rows.push(node("div", "line", gutter, codeLine(lines[i - 1])))
      }
      block.replaceChildren(...rows)
      view.scrollTop = 0
      previous.disabled = first === 1
      next.disabled = end === lines.length
      put(range, `Lines ${start}–${end} of ${lines.length} · Read only`)
    }
    const prior = block.querySelector(".selected")
    if (prior) {
      prior.classList.remove("selected")
      prior.firstChild.tabIndex = -1
      prior.firstChild.setAttribute("aria-pressed", "false")
    }
    selected = number
    find.value = String(number)
    insert.title = `Insert a reference to line ${number} in the draft`
    message(error, "")
    const row = block.children[number - first]
    row.classList.add("selected")
    row.firstChild.tabIndex = 0
    row.firstChild.setAttribute("aria-pressed", "true")
    if (focus) row.firstChild.focus()
  }
  function jump() {
    if (!/^\d+$/.test(find.value) || Number(find.value) < 1 || Number(find.value) > lines.length) {
      message(error, `Choose a line from 1 to ${lines.length}.`)
      find.focus()
      find.select()
      return
    }
    move(Number(find.value), true)
  }
  find.onkeydown = event => {
    if (event.key !== "Enter" || event.isComposing) return
    event.preventDefault()
    jump()
  }
  move(1, false)
  if (lines.length) block.firstChild.firstChild.focus({ preventScroll: true })
  else exit.focus({ preventScroll: true })
  return {
    enable(value, followup) {
      insert.disabled = followup || !value || !lines.length
      put(hint, followup ? "Follow-ups keep the current file scope. Edit the full request to insert a reference." :
        "Inserting references limits the worker to those files and prevents file creation.")
      app?.refresh()
    },
    back() { if (!app?.leave()) back() },
    find() {
      app?.leave()
      if (find.disabled) return
      find.focus()
      find.select()
    }
  }
}

// The list and its selections live exactly as long as this committed file.
function showChecklist(parent, head, path, base, list, draft, editDraft) {
  const open = button("Open checklist", () => {
    file.hidden = true
    app.hidden = false
    parent.scrollTop = 0
    refresh()
    checks[0].focus({ preventScroll: true })
  }, "small", "evidence")
  head.append(open)
  const file = node("div", "source-page", ...parent.childNodes)
  const pin = node("span", "meta mono", base.slice(0, 8))
  pin.title = base
  const header = node("div", "row source-head", button("Back to source", leave, "small quiet", "back"),
    node("div", "source-title", icon("file"), node("span", "mono", path)), node("div", "source-pin", icon("branch"), pin))
  const title = node("h2", "", list.title)
  title.id = "checklist-title"
  const steps = node("div", "steps", title, node("p", "meta", "Choose steps to append to your draft."))
  steps.setAttribute("role", "group")
  steps.setAttribute("aria-labelledby", title.id)
  const checks = list.steps.map((text, index) => {
    const box = node("input")
    box.type = "checkbox"
    box.onchange = refresh
    box.onkeydown = event => {
      if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      if (event.key === "Enter") {
        event.preventDefault()
        if (!event.repeat) box.click()
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault()
        checks[index + (event.key === "ArrowUp" ? -1 : 1)]?.focus()
      }
    }
    steps.append(node("label", "", box, node("span", "literal", text)))
    return box
  })
  const preview = node("div", "literal")
  const note = node("p", "meta")
  note.setAttribute("role", "status")
  const add = button("Add to request", event => {
    if (!event.isTrusted || app.hidden || !app.isConnected) return
    const shown = preview.textContent
    const text = refresh()
    if (text && text === shown) editDraft(text, true)
  }, "primary", "plus")
  const output = node("div", "stack checklist-preview", node("h3", "", "What will be added"), preview,
    node("div", "row", note, add))
  const app = node("div", "stack", header, node("div", "checklist", steps, output))
  app.hidden = true
  parent.replaceChildren(file, app)
  function refresh() {
    if (app.hidden) return null
    const selected = checks.map(box => box.checked)
    const text = draft(list, selected)
    const problem = text ? editDraft(text, false) : "No steps selected."
    message(preview, text ?? "")
    put(note, problem || `${selected.filter(Boolean).length} of ${selected.length} selected`)
    add.disabled = Boolean(problem)
    return add.disabled ? null : text
  }
  function leave() {
    if (app.hidden) return false
    app.hidden = true
    file.hidden = false
    open.focus()
    return true
  }
  return { refresh, leave }
}
