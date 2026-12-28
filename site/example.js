// The page plays a recording and runs a small in-memory example. No agents or microphone.
const audio = document.querySelector("audio")
const player = document.querySelector(".player")
const play = document.querySelector(".play")
const flow = document.querySelector(".flow")
const playLabel = play.querySelector("span")
const notice = document.querySelector(".notice")

function updatePlayback() {
  flow.classList.toggle("playing", !audio.paused)
  playLabel.textContent = !audio.paused ? "Pause example" : audio.ended ? "Play again" :
    audio.currentTime ? "Resume" : "Play example"
}

function showProgress() {
  const progress = audio.currentTime / audio.duration || 0
  player.style.setProperty("--remaining", (1 - progress) * 100 + "%")
}

play.addEventListener("click", async () => {
  if (!audio.paused) return audio.pause()
  notice.textContent = ""
  try {
    if (audio.error) audio.load()
    await audio.play()
  } catch (error) {
    if (error.name !== "AbortError") {
      notice.textContent = "Audio unavailable. The full request is shown above."
      playLabel.textContent = "Try again"
    }
  }
})
audio.addEventListener("play", updatePlayback)
audio.addEventListener("pause", updatePlayback)
audio.addEventListener("ended", updatePlayback)
audio.addEventListener("timeupdate", showProgress)
audio.hidden = true
player.hidden = false

const earlier = { time: "09:10" }
const latest = { time: "09:45" }
const byOldest = (a, b) => a.time.localeCompare(b.time)
const byNewest = (a, b) => byOldest(b, a)

function runCase(name, comparator) {
  const feed = [earlier, latest].sort(comparator)
  const passed = feed[0] === latest
  const row = document.createElement("p")
  const verdict = document.createElement("strong")
  const order = document.createElement("small")
  verdict.className = passed ? "pass" : "fail"
  verdict.textContent = passed ? "Passed" : "Failed"
  order.textContent = feed.map(comment => comment.time).join(" → ")
  row.append(name, verdict, order)
  return row
}

const run = document.querySelector(".run")
const diff = document.querySelector("#diff")
const results = document.querySelector("#results")
const statusLine = document.querySelector(".review [role=status]")
run.addEventListener("click", () => {
  const testing = results.hidden
  if (testing) {
    results.querySelector(".cases").replaceChildren(runCase("Before", byOldest), runCase("After", byNewest))
  }
  diff.hidden = testing
  results.hidden = !testing
  run.querySelector("span").textContent = testing ? "Show diff" : "Run test"
  statusLine.textContent = testing ? results.innerText : "Showing the proposed changes."
})
run.hidden = false
