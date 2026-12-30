/* Excel Forensics: the page. xlsx.js reads the file, report.js writes the PDF. */
(function () {
  "use strict";
  var app = document.getElementById("xf-app"); if (!app) return;
  var $ = function (s) { return app.querySelector(s); }, R = null, job = 0, worker = null, logo = null, MAX_ROWS = 300;
  var NOT_A_SHEET = { "Unknown": 1, "Word document": 1, "PowerPoint file": 1, "XML file": 1 };
  // the logo for the PDF report
  fetch("excel-forensics/logo.jpg").then(function (r) { return r.ok ? r.arrayBuffer() : null; }).then(function (b) { if (b) logo = { bytes: new Uint8Array(b), w: 420, h: 357 }; }).catch(function () {});
  function stop() { job++; if (worker) { worker.terminate(); worker = null; } }
  // Clear: forget the file, stop any reading that is still going, and put the page back as it was
  function clear() { stop(); R = null; $(".xf-out").innerHTML = ""; $(".xf-name").textContent = "Choose a workbook"; $(".xf-clear").hidden = true; $(".xf-slot input").value = ""; $(".xf-slot").classList.remove("is-over"); say(""); }
  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]; }); }
  function say(t, bad) { var s = $(".xf-status"); s.textContent = t; s.hidden = !t; s.classList.toggle("is-bad", !!bad); }
  function size(n) { return n > 1048576 ? (n / 1048576).toFixed(2) + " MB" : n > 1024 ? (n / 1024).toFixed(1) + " KB" : n + " bytes"; }
  function save(data, name, type) { var a = document.createElement("a"), u = URL.createObjectURL(new Blob([data], { type: type })); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 2000); }
  function stem() { return ((R.file.name || "workbook").replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80)) || "workbook"; }
  function short(t, n) { t = String(t === undefined || t === null ? "" : t); return t.length > n ? t.slice(0, n) + "…" : t; }
  // a table with a ceiling on its rows, so that a workbook with thousands of entries does not freeze the page
  function table(head, rows, note) {
    var more = rows.length > MAX_ROWS ? rows.length - MAX_ROWS : 0;
    return '<div class="xf-scroll"><table><thead><tr>' + head.map(function (h) { return "<th>" + esc(h) + "</th>"; }).join("") + "</tr></thead><tbody>" + rows.slice(0, MAX_ROWS).map(function (r) { return "<tr>" + r.map(function (c) { return "<td>" + (c && c.html ? c.html : esc(short(c, 1200))) + "</td>"; }).join("") + "</tr>"; }).join("") + "</tbody></table></div>" + (more ? '<p class="xf-hint">' + more + " more rows are not shown here. " + (note || "The JSON download has them.") + "</p>" : "");
  }
  function bullets(items) { var more = items.length > MAX_ROWS ? items.length - MAX_ROWS : 0; return '<ul class="xf-plain">' + items.slice(0, MAX_ROWS).map(function (s) { return "<li>" + esc(short(s, 600)) + "</li>"; }).join("") + "</ul>" + (more ? '<p class="xf-hint">' + more + " more are not shown here. The JSON download has them.</p>" : ""); }
  function section(title, count, body, open) { return "<details" + (open ? " open" : "") + '><summary>' + esc(title) + (count !== "" ? ' <span class="xf-n">' + esc(count) + "</span>" : "") + "</summary>" + body + "</details>"; }
  function pretty(x) { var d = 0; return x.replace(/>\s*</g, ">\n<").split("\n").map(function (l) { if (/^<\//.test(l)) d = Math.max(0, d - 1); var s = new Array(Math.min(d, 40) + 1).join("  ") + l; if (/^<[^!?\/][^>]*[^\/]>$/.test(l) && !/<\/[^>]+>$/.test(l)) d++; return s; }).join("\n"); }
  function labels(r) { return r.labels ? [r.labels[0], r.labels[1]].filter(function (l, k, a) { return l && a.indexOf(l) === k; }).join(" / ") : ""; }

  // xlsx.js runs in a worker when the browser allows it, so a large file does not freeze the page. Otherwise it runs here
  function analyze(bytes, name) {
    return new Promise(function (done, fail) {
      var w = null;
      try { w = new Worker("excel-forensics/xlsx.js"); } catch (e) { w = null; }
      if (!w) { ExcelForensics.analyze(bytes, name).then(done, fail); return; }
      worker = w;
      w.onmessage = function (e) { w.terminate(); if (worker === w) worker = null; if (e.data && e.data.report) done(e.data.report); else fail(new Error(e.data && e.data.failed || "failed")); };
      w.onerror = function (e) { if (e && e.preventDefault) e.preventDefault(); w.terminate(); if (worker === w) worker = null; ExcelForensics.analyze(bytes, name).then(done, fail); };
      w.postMessage({ bytes: bytes, name: name });
    });
  }
  async function take(file) {
    if (!file) return;
    stop(); var mine = job; R = null;
    $(".xf-out").innerHTML = ""; $(".xf-clear").hidden = false; $(".xf-name").textContent = file.name; say("Reading " + file.name + "…");
    var out;
    try { var bytes = new Uint8Array(await file.arrayBuffer()); if (mine !== job) return; await new Promise(function (r) { setTimeout(r, 30); }); out = await analyze(bytes, file.name); }
    catch (e) { if (mine === job) say("The file could not be read. It may be damaged, or too large for this browser.", true); return; }
    if (mine !== job) return;                     // cleared, or another file was added, while this one was being read
    R = out;
    // a file that is not a spreadsheet at all gets the message and no result card
    if (R.error && NOT_A_SHEET[R.file.kind]) { say(R.error, true); R = null; return; }
    if (R.error) { say(R.error, true); show(); return; }
    say(""); show();
  }
  function show() {
    var n = { flag: 0, note: 0, info: 0 }, LEVEL = { flag: "Check first", note: "Unusual", info: "For the record" }, h = "", runs = R.runs || [];
    R.findings.forEach(function (f) { n[f.level]++; });
    h += '<div class="xf-card"><h3>' + esc(R.file.name) + '</h3><p class="xf-meta">' + esc(R.file.kind) + ", " + size(R.file.bytes) + (R.file.sha256 ? "<br>SHA-256 " + R.file.sha256 : "") + "</p>";
    if (R.error) { h += '<div class="xf-actions"><button type="button" class="btn btn-secondary xf-pdf">Download PDF report</button></div></div>'; $(".xf-out").innerHTML = h; return; }
    h += '<div class="as-stats"><div class="as-stat"><div class="as-stat-val as-lead">' + n.flag + '</div><div class="as-stat-label">to check first</div></div><div class="as-stat"><div class="as-stat-val">' + n.note + '</div><div class="as-stat-label">unusual</div></div><div class="as-stat"><div class="as-stat-val">' + R.sheets.length + '</div><div class="as-stat-label">sheet' + (R.sheets.length === 1 ? "" : "s") + '</div></div><div class="as-stat"><div class="as-stat-val">' + (R.workbook.runCount || 0) + '</div><div class="as-stat-label">repeated runs</div></div></div>' +
      '<div class="xf-actions"><button type="button" class="btn btn-secondary xf-pdf">Download PDF report</button><button type="button" class="btn btn-primary xf-json">Download findings (JSON)</button></div></div>';
    h += '<div class="xf-card"><h3>Findings</h3>' + (R.findings.length ? "<ul class=\"xf-find\">" + R.findings.slice(0, 400).map(function (f) { return '<li class="is-' + f.level + '"><span class="xf-tag">' + LEVEL[f.level] + "</span><b>" + esc(short(f.title, 300)) + "</b>" + (f.detail ? "<p>" + esc(short(f.detail, 3000)) + "</p>" : "") + "</li>"; }).join("") + "</ul>" + (R.findings.length > 400 ? '<p class="xf-hint">' + (R.findings.length - 400) + " more findings are in the JSON download.</p>" : "") : "<p>None of the checks found anything to report.</p>") + "</div>";
    h += '<div class="xf-card xf-more"><h3>Everything that was read</h3>';
    if (R.props.length) h += section("Document properties", R.props.length, table(["Property", "Value", "Stored in"], R.props));
    h += section("Sheets", R.sheets.length, table(["Sheet", "State", "Rows", "Columns", "Numbers", "Text", "Formulas", "Stated range", "Filled range", "Selected cell", "Hidden rows", "Hidden columns", "Filter", "Last sort"], R.sheets.map(function (S) { var s = S.stats || {}, kind = S.kind && S.kind !== "worksheet" ? { chart: "chart sheet", macro: "macro sheet", dialog: "dialog sheet", module: "code module" }[S.kind] || S.kind : ""; return [S.name, (S.state === "veryHidden" ? "very hidden" : S.state) + (kind ? ", " + kind : ""), s.rows, s.cols, s.numbers, s.text, s.formulas, S.dim, S.used || "", S.active, (S.hiddenRows || []).length || "", (S.hiddenCols || []).join(", "), S.filter, S.sort]; })));
    if (runs.length) h += section("Repeated runs of numbers", R.workbook.runCount > runs.length ? runs.length + " of " + R.workbook.runCount : runs.length, '<p class="xf-hint">Chance is a rough estimate of how many such repeats luck alone would give, as a power of ten. It treats the values in a column as unrelated to each other. The note says why a repeat may be ordinary.</p>' + table(["Length", "Where", "Columns", "Shift", "Chance", "Note", "First values"], runs.map(function (r) { return [r.length, r.where, labels(r), r.shift ? (r.shift > 0 ? "+" : "") + r.shift : "", r.chance !== undefined ? "10^" + r.chance : "", { whole: "whole column", aligned: "same rows of two columns", layout: "labels repeat too" + (r.with ? " (" + r.with + ")" : ""), sequence: "rising or falling sequence", subset: "column matches another with rows left out", periodic: "starts again every " + r.every + " rows" }[r.kind] || (r.dir === "row" ? "across a row" : ""), r.values.join(", ") + (r.length > r.values.length ? ", …" : "")]; })), true);
    if (R.related && R.related.length) h += section("Columns that match", R.related.length, table(["Sheet", "Column", "Matches", "How", "Rows", "Rows that differ"], R.related.map(function (p) { return [p.sheet, p.b + (p.labels[1] ? " (" + p.labels[1] + ")" : ""), p.a + (p.labels[0] ? " (" + p.labels[0] + ")" : ""), p.kind === "equal" ? "equal" : p.kind === "plus" ? (p.k < 0 ? "minus " + (-p.k) : "plus " + p.k) : "times " + p.k, p.same + " of " + p.n, p.breaks.join(", ")]; })));
    if (R.rows.length) h += section("Identical rows", R.rows.reduce(function (a, g) { return a + (g.total || g.groups.length); }, 0), table(["Sheet", "Rows", "Numbers in each", "First values"], [].concat.apply([], R.rows.map(function (g) { return g.groups.map(function (x) { return [g.sheet, x.rows.join(", "), x.n, x.values.join(", ") + (x.n > 6 ? ", …" : "")]; }); }))));
    if (R.near && R.near.length) h += section("Rows that differ in one number", R.near.reduce(function (a, g) { return a + (g.total || g.pairs.length); }, 0), table(["Sheet", "Rows", "Numbers that match", "Column that differs", "Its two values"], [].concat.apply([], R.near.map(function (g) { return g.pairs.map(function (x) { return [g.sheet, x.rows.join(" and "), x.n - 1, x.col, x.values.join(" and ")]; }); }))));
    if (R.formulas && R.formulas.length) h += section("Formulas", R.formulas.length, table(["Column", "What", "Cells"], R.formulas.map(function (f) { return [f.column, f.kind, f.cells.join("; ")]; })));
    if (R.columns.length) h += section("Columns of numbers", R.workbook.columnCount > R.columns.length ? R.columns.length + " of " + R.workbook.columnCount : R.columns.length, table(["Column", "Plain numbers", "Different", "Lowest", "Highest", "Decimals", "Last digits 0 to 9", "p", "Notes"], R.columns.map(function (c) { return [c.name, c.n, c.distinct, c.min, c.max, c.decimals, c.digits ? c.digits.map(function (d) { return d === null ? "–" : d; }).join(" ") : "", c.digitP !== undefined ? (c.digitP < 0.001 ? c.digitP.toExponential(1) : c.digitP.toFixed(3)) : "", (c.notes || []).join(" ")]; })));
    if (R.chain.length) h += section("Calculation chain", R.chain.length, table(["Column", "Formulas", "Listed", "Rows out of sequence"], R.chain.map(function (c) { return [c.sheet + "!" + c.col, c.n, c.order, (c.groups || []).map(function (g) { return g.rows.join(", ") + " (between " + g.between.join(" and ") + ")"; }).join("; ")]; })));
    if (R.revisions) h += section("Change history", R.revisions.total, table(["When", "User", "Changes"], R.revisions.saves.map(function (s) { return [s.when, s.user, s.n]; })) + table(["When", "User", "Change"], R.revisions.changes.map(function (c) { return [c.when, c.user, c.what]; }), "The parts under xl/revisions hold the full log."));
    if (R.rules && R.rules.length) h += section("Validation and conditional formatting rules", R.rules.length, table(["Sheet", "Cells", "Kind", "Rule", "Messages"], R.rules.map(function (r) { return [r.sheet, r.range, r.kind, r.rule, r.note]; })));
    if (R.orphans.length) h += section("Text stored but not used by any cell", R.workbook.orphanCount || R.orphans.length, bullets(R.orphans));
    if (R.names.length) h += section("Defined names", R.names.length, table(["Name", "Refers to", "Hidden", "Only on sheet"], R.names.map(function (x) { return [x.name, x.value, x.hidden ? "yes" : "", x.sheet || ""]; })));
    if (R.links.length) h += section("Links to other files", R.links.length, bullets(R.links));
    if (R.comments.length) h += section("Comments", R.comments.reduce(function (a, c) { return a + c.n; }, 0), table(["Part", "Sheet", "Authors", "Comments", "First ones"], R.comments.map(function (c) { return [c.part, c.sheet || "", c.authors.join(", "), c.n, c.sample.join(" | ")]; })));
    if (R.pivots.length) h += section("Pivot table caches", R.pivots.length, table(["Part", "Source", "Records", "Refreshed by", "Refreshed", "Fields"], R.pivots.map(function (p) { return [p.part, p.source + (p.missing ? " (sheet not in this workbook)" : ""), p.records, p.by, p.when, (p.fields || []).join(", ")]; })));
    if (R.parts.length) h += section("Parts inside the file", R.parts.length, "<p class=\"xf-hint\">" + (/\.xls\)$/.test(R.file.kind) ? "An .xls file is a container of binary streams. They are listed here and can't be opened as text." : "An .xlsx file is a zip folder of XML files. Open one to read it, or save it.") + "</p>" + table(["Part", "Size", "Stamped", ""], R.parts.map(function (p, i) { return [p.name, size(p.size), p.date, { html: R.texts[p.name] !== undefined ? '<button type="button" class="xf-link" data-view="' + i + '">Open</button> <button type="button" class="xf-link" data-save="' + i + '">Save</button>' : "" }]; }), "The PDF report and the JSON download list more of them.") + '<div class="xf-viewer" hidden><div class="xf-vhead"><b></b><button type="button" class="xf-link xf-close">Close</button></div><pre></pre></div>');
    if (R.skipped.length) h += section("Not checked", R.skipped.length, bullets(R.skipped), true);
    h += "</div>";
    $(".xf-out").innerHTML = h;
  }
  app.addEventListener("click", function (e) {
    var t = e.target; if (!R || !t.closest || t.closest(".xf-clear")) return;
    if (t.closest(".xf-pdf")) { var d = new Date(), when = d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2) + " " + ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2); try { save(ExcelReport.build(R, when, logo), stem() + "-forensics-report.pdf", "application/pdf"); } catch (x) { say("The PDF report could not be written. The JSON download still works.", true); } }
    else if (t.closest(".xf-json")) { var o = {}; Object.keys(R).forEach(function (k) { if (k !== "texts") o[k] = R[k]; }); save(JSON.stringify(o, null, 2), stem() + "-forensics.json", "application/json"); }
    else if (t.dataset.view !== undefined) { var p = R.parts[+t.dataset.view], v = $(".xf-viewer"), raw = R.texts[p.name], x = raw.length > 600000 ? raw.slice(0, 600000) : raw; x = pretty(x); v.hidden = false; v.querySelector("b").textContent = p.name; v.querySelector("pre").textContent = x.length > 400000 || raw.length > 600000 ? x.slice(0, 400000) + "\n… (the rest is in the saved file)" : x; v.scrollIntoView({ block: "nearest" }); }
    else if (t.dataset.save !== undefined) { var q = R.parts[+t.dataset.save]; save(R.texts[q.name], stem() + "__" + q.name.replace(/[^\w.-]+/g, "_").replace(/^_+/, "").slice(-80), "application/xml"); }
    else if (t.closest(".xf-close")) $(".xf-viewer").hidden = true;
  });
  $(".xf-clear").addEventListener("click", clear);
  var slot = $(".xf-slot");
  slot.querySelector("input").addEventListener("change", function () { var f = this.files[0]; this.value = ""; take(f); });
  ["dragenter", "dragover"].forEach(function (n) { slot.addEventListener(n, function (e) { e.preventDefault(); slot.classList.add("is-over"); }); });
  ["dragleave", "drop"].forEach(function (n) { slot.addEventListener(n, function (e) { e.preventDefault(); slot.classList.remove("is-over"); }); });
  slot.addEventListener("drop", function (e) { take(e.dataTransfer.files[0]); });
  ["dragover", "drop"].forEach(function (n) { window.addEventListener(n, function (e) { if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0) e.preventDefault(); }); });
  $(".xf-example").addEventListener("click", async function () { stop(); var mine = job; say("Loading the example…"); try { var r = await fetch("excel-forensics/example.xlsx"); if (!r.ok) throw new Error("missing"); var b = await r.arrayBuffer(); if (mine !== job) return; take(new File([b], "example-simulated-study.xlsx")); } catch (e) { if (mine === job) say("The example could not be loaded.", true); } });
  say("");
})();
