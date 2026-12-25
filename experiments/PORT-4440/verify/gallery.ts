/** One page that uses the house classes the way a flow UI does. Every text-bearing part has an id. */
const badges = ["ok", "finished", "success", "warn", "waiting", "running", "info", "bad", "failed", "cancelled", "queued"];

export const galleryHtml = `<div class="workflow-shell" style="height:auto">
<header class="topbar"><div class="title-group"><h1 id="t-title">Release checks</h1><span class="meta" id="t-meta">main, 4 min ago</span><span class="pill" id="t-pill">nightly</span></div>
<div class="toolbar"><button class="button" id="b-plain">Compare</button><button class="button danger" id="b-danger">Cancel run</button><button class="button primary" id="b-primary">Approve</button><button class="button" id="b-off" disabled>Retry</button></div></header>
<main class="workflow-content"><div class="workflow-launch"><input class="input" id="i-text" type="text" placeholder="Describe the change"><button class="button primary" id="b-start">Start</button></div>
<div class="workflow-dashboard"><div class="workflow-runs">
<button class="workflow-run-row" id="w-idle"><span class="workflow-run-main"><span class="workflow-run-id" id="w-idle-id">run-4417</span><span class="workflow-run-meta" id="w-idle-meta">12 steps</span></span><span class="badge ok" id="w-idle-badge">finished</span></button>
<button class="workflow-run-row active" id="w-active"><span class="workflow-run-main"><span class="workflow-run-id" id="w-active-id">run-4418</span><span class="workflow-run-meta" id="w-active-meta">3 of 12 steps</span></span><span class="badge running" id="w-active-badge">running</span></button>
<button class="run-row" id="r-idle">lint</button><button class="run-row active" id="r-active">typecheck</button>
</div><div class="workflow-detail"><section class="panel"><div class="section-head" id="p-head">Outcome</div><div style="display:flex;flex-wrap:wrap;gap:6px">${
  badges.map((b) => `<span class="badge ${b}" id="g-${b}">${b}</span>`).join("")
}</div><p id="p-body">Two checks need a decision. <a href="#x" id="l-link">Open the diff</a></p><p class="error-text" id="p-error">Type check failed in 3 files</p><div class="alert err" id="p-alert">The sandbox stopped before the last step.</div></section>
<section class="panel"><table class="table"><thead><tr><th id="h-file">File</th><th>Lines</th></tr></thead><tbody><tr><td id="c-file">src/index.ts</td><td><span class="plus" id="c-plus">+14</span> <span class="minus" id="c-minus">-3</span></td></tr></tbody></table>
<pre class="code" id="k-code">export const answer = 42
</pre><div class="livelog"><div class="livelog-line"><span class="livelog-event" id="k-event">step</span><span class="livelog-node" id="k-node">typecheck</span><span class="livelog-detail" id="k-detail">3 files failed</span></div></div></section></div></div></main></div>`;

/** Elements whose own text a reader has to read. */
export const TEXT_IDS = [...galleryHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]!)
  .filter((id) => !["i-text", "w-idle", "w-active", "b-off"].includes(id));
/** Controls a keyboard user lands on, and the rows that can be selected. */
export const SELECTED_IDS = ["w-active", "r-active"];
export const FOCUS_IDS = ["b-plain", "b-danger", "b-primary", "i-text", "b-start", "w-idle", "w-active", "r-idle", "r-active", "l-link"];
