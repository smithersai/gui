const gate = document.querySelector("#gate")
const heading = document.querySelector("#heading")
const status = document.querySelector("#status")
const pair = document.querySelector("#pair")
const input = document.querySelector("#pairing-token")
const invalid = document.querySelector("#invalid")
const retry = document.querySelector("#retry")

// One GPUI application per document. A retry opens a fresh document and asks again.
let phase = "pairing"
let pendingCode = ""
let studio
let timer

function shutdown() {
  clearTimeout(timer)
  pendingCode = ""
  const app = studio
  studio = undefined
  // A failed WebAssembly instance may already have stopped responding.
  try { app?.shutdown() } catch {}
}

function fail(message) {
  if (phase === "closed" || phase === "failed") return
  heading.textContent = phase === "ready" ? "Studio stopped" : "Studio couldn’t open"
  phase = "failed"
  gate.hidden = false
  gate.classList.remove("opening")
  status.textContent = message
  retry.hidden = false
  // Let the Rust notification return before releasing the app and moving focus.
  queueMicrotask(() => {
    shutdown()
    if (phase === "failed") heading.focus()
  })
}

function notify(event) {
  if (event === "error") {
    fail(`Check that the host is running and copy the pairing code for ${location.host}.`)
  } else if (event === "ready" && phase === "opening") {
    clearTimeout(timer)
    phase = "ready"
    // The GPUI window owns keyboard focus from here on.
    gate.hidden = true
  }
}

async function openStudio() {
  try {
    const module = await import("/gpui/studio_browser.js")
    if (phase !== "opening") return
    await module.default()
    if (phase !== "opening") return
    studio = module
    status.textContent = "Connecting to the host and opening your workspace…"
    const launched = studio.launch(pendingCode, notify)
    pendingCode = ""
    await launched
  } catch {
    fail("This browser couldn’t start GPUI. Check that WebAssembly and hardware acceleration are available.")
  }
}

function connect() {
  if (phase !== "pairing") return
  // Use the same opaque token alphabet and limits as Studio's hello message.
  const code = input.value.trim()
  if (!/^[A-Za-z0-9._~+/=:-]{16,512}$/.test(code)) {
    input.setAttribute("aria-invalid", "true")
    invalid.textContent = code ? "Copy just the pairing code and try again." : "Enter your pairing code."
    input.focus()
    input.select()
    return
  }

  pendingCode = code
  input.value = ""
  phase = "opening"
  pair.hidden = true
  gate.classList.add("opening")
  heading.textContent = "Opening Studio"
  status.classList.remove("host")
  status.textContent = "Loading the GPUI renderer…"
  heading.focus()
  timer = setTimeout(() => {
    fail("Studio took more than 30 seconds to open. Check the host connection and try again.")
  }, 30_000)
  void openStudio()
}

input.addEventListener("input", () => {
  input.removeAttribute("aria-invalid")
  invalid.textContent = ""
})
input.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.isComposing && !event.repeat) {
    event.preventDefault()
    connect()
  }
})
document.querySelector("#connect").addEventListener("click", connect)

window.addEventListener("pagehide", () => {
  phase = "closed"
  input.value = ""
  gate.hidden = false
  shutdown()
})
window.addEventListener("pageshow", event => {
  if (event.persisted) location.reload()
})

heading.textContent = "Connect to your host"
status.classList.add("host")
status.textContent = location.host
pair.hidden = false
