/* Phone and tablet layout shared by the simulator pages (below 861px, where
   simulator.css stacks the controls under the results).
     1. The plot stays pinned to the top of the screen while the controls
        scroll under it, so the effect of a slider is visible as it moves.
        It is not pinned when it would take up too much of the screen
        (phones on their side, the two stacked 2 x 2 tables).
     2. Once the result tiles have scrolled away, a one-line copy of them is
        pinned above the plot.
     3. The tables go after the controls instead of between them and the plot.
   Load it after the simulator scripts. On wide screens it does nothing. */
(function () {
  "use strict";
  var narrow = window.matchMedia("(max-width: 860px)");
  var header = document.getElementById("quarto-header"), ticking = false;

  var apps = Array.prototype.map.call(document.querySelectorAll(".as-app"), function (app) {
    var out = app.querySelector(".as-output"), a = {
      app: app, out: out, body: app.querySelector(".as-body"), stats: app.querySelector(".as-stats"),
      plot: app.querySelector(".as-plot-wrap"), live: document.createElement("div"),
      tables: Array.prototype.slice.call(out.querySelectorAll(".tr-flow, .as-budget, .po-table"))
    };
    a.live.className = "as-live";
    a.live.setAttribute("aria-hidden", "true");           // the tiles are already announced
    out.insertBefore(a.live, a.plot);
    new MutationObserver(function () { copyTiles(a); }).observe(a.stats, { childList: true });
    copyTiles(a);
    return a;
  });

  // the highlighted tile, then others with short names, as many as fit (four at most)
  function copyTiles(a) {
    var tiles = Array.prototype.filter.call(a.stats.children, function (t) {
      return t.querySelector(".as-lead") || t.querySelector(".as-key").textContent.length <= 16;
    });
    tiles.sort(function (x, y) { return !!y.querySelector(".as-lead") - !!x.querySelector(".as-lead"); });
    a.live.replaceChildren.apply(a.live, tiles.slice(0, 4).map(function (t) {
      var d = document.createElement("div");
      d.appendChild(t.querySelector(".as-key").cloneNode(true));
      d.appendChild(t.querySelector(".as-stat-val").cloneNode(true));
      return d;
    }));
    fit(a);
  }
  // drop the last ones if they don't fit side by side
  function fit(a) {
    while (a.live.children.length > 1 && a.live.scrollWidth > a.live.clientWidth + 1) a.live.lastChild.remove();
  }

  function layout() {
    apps.forEach(function (a) {
      a.tables.forEach(function (t) { (narrow.matches ? a.app : a.out).appendChild(t); });
    });
    update();
  }

  // the navbar hides while scrolling down and comes back on the way up
  function update() {
    ticking = false;
    if (!narrow.matches) return;
    var top = header && !header.classList.contains("headroom--unpinned") ? header.offsetHeight : 0;
    document.documentElement.style.setProperty("--sim-top", top + "px");
    apps.forEach(function (a) {
      if (a.app.hidden) return;
      var h = a.plot.offsetHeight + a.live.offsetHeight;
      a.app.classList.toggle("is-pinned", h > 0 && h <= window.innerHeight * 0.62);
      a.app.classList.toggle("is-past", a.stats.getBoundingClientRect().bottom <= top + 2);
    });
  }
  function queue() { if (!ticking) { ticking = true; requestAnimationFrame(update); } }

  if (narrow.addEventListener) narrow.addEventListener("change", layout); else narrow.addListener(layout);
  window.addEventListener("scroll", queue, { passive: true });
  window.addEventListener("resize", function () { setTimeout(function () { apps.forEach(copyTiles); queue(); }, 200); });   // after the plots redraw
  document.addEventListener("sim:tab", function () { setTimeout(function () { apps.forEach(copyTiles); queue(); }, 0); });
  if (header) new MutationObserver(queue).observe(header, { attributes: true, attributeFilter: ["class"] });
  layout();
})();
