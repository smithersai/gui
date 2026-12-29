// Leave the commands selectable on browsers without clipboard access.
if (navigator.clipboard?.writeText) {
  for (const button of document.querySelectorAll(".copy")) {
    const commands = document.getElementById(button.getAttribute("aria-controls"))
    let reset
    button.hidden = false
    button.addEventListener("click", async () => {
      clearTimeout(reset)
      try {
        await navigator.clipboard.writeText(commands.textContent)
        button.textContent = "Copied"
      } catch {
        getSelection().selectAllChildren(commands)
        button.textContent = "Press ⌘C"
      }
      reset = setTimeout(() => { button.textContent = "Copy" }, 2400)
    })
  }
}
