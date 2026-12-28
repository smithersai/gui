// The commands can be selected and copied by hand, so the button only appears when it can work.
const button = document.querySelector(".copy")
const commands = document.querySelector("#commands")
if (navigator.clipboard) {
  button.hidden = false
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(commands.innerText)
      button.textContent = "Copied"
    } catch {
      getSelection().selectAllChildren(commands)
      button.textContent = "Press ⌘C"
    }
    setTimeout(() => { button.textContent = "Copy" }, 2000)
  })
}
