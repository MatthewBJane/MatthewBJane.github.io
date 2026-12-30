/* Excel Forensics: the page. xlsx.js reads the file, report.js writes the PDF. */
(function () {
  "use strict";
  var app = document.getElementById("xf-app"); if (!app) return;
  var $ = function (s) { return app.querySelector(s); }, R = null, busy = false, logo = null;
  // the logo for the PDF report
  fetch("excel-forensics/logo.jpg").then(function (r) { return r.ok ? r.arrayBuffer() : null; }).then(function (b) { if (b) logo = { bytes: new Uint8Array(b), w: 420, h: 357 }; }).catch(function () {});
  function clear() { if (busy) return; R = null; $(".xf-out").innerHTML = ""; $(".xf-name").textContent = "Choose a workbook"; $(".xf-clear").hidden = true; say(""); }
  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]; }); }
  function say(t, bad) { var s = $(".xf-status"); s.textContent = t; s.hidden = !t; s.classList.toggle("is-bad", !!bad); }
  function size(n) { return n > 1048576 ? (n / 1048576).toFixed(2) + " MB" : n > 1024 ? (n / 1024).toFixed(1) + " KB" : n + " bytes"; }
  function save(data, name, type) { var a = document.createElement("a"), u = URL.createObjectURL(new Blob([data], { type: type })); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 2000); }
  function stem() { return (R.file.name || "workbook").replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_"); }
  function table(head, rows, cls) { return '<div class="xf-scroll"><table class="' + (cls || "") + '"><thead><tr>' + head.map(function (h) { return "<th>" + esc(h) + "</th>"; }).join("") + "</tr></thead><tbody>" + rows.map(function (r) { return "<tr>" + r.map(function (c) { return "<td>" + (c && c.html ? c.html : esc(c === undefined || c === null ? "" : c)) + "</td>"; }).join("") + "</tr>"; }).join("") + "</tbody></table></div>"; }
  function section(title, count, body, open) { return "<details" + (open ? " open" : "") + '><summary>' + esc(title) + (count !== "" ? ' <span class="xf-n">' + esc(count) + "</span>" : "") + "</summary>" + body + "</details>"; }
  function pretty(x) { var d = 0; return x.replace(/>\s*</g, ">\n<").split("\n").map(function (l) { if (/^<\//.test(l)) d = Math.max(0, d - 1); var s = new Array(d + 1).join("  ") + l; if (/^<[^!?\/][^>]*[^\/]>$/.test(l) && !/<\/[^>]+>$/.test(l)) d++; return s; }).join("\n"); }

  async function take(file) {
    if (busy || !file) return; busy = true; $(".xf-out").innerHTML = ""; $(".xf-clear").hidden = false; say("Reading " + file.name + "…");
    try { R = await ExcelForensics.analyze(await file.arrayBuffer(), file.name); } catch (e) { R = null; say("The file could not be read.", true); busy = false; return; }
    busy = false; $(".xf-name").textContent = file.name;
    if (R.error) { say(R.error, true); return; }
    say(""); show();
  }
  function show() {
    var n = { flag: 0, note: 0, info: 0 }, LEVEL = { flag: "Check first", note: "Unusual", info: "For the record" }, h = "";
    R.findings.forEach(function (f) { n[f.level]++; });
    h += '<div class="xf-card"><h3>' + esc(R.file.name) + '</h3><p class="xf-meta">' + esc(R.file.kind) + ", " + size(R.file.bytes) + (R.file.sha256 ? "<br>SHA-256 " + R.file.sha256 : "") + "</p>" +
      '<div class="as-stats"><div class="as-stat"><div class="as-stat-val as-lead">' + n.flag + '</div><div class="as-stat-label">to check first</div></div><div class="as-stat"><div class="as-stat-val">' + n.note + '</div><div class="as-stat-label">unusual</div></div><div class="as-stat"><div class="as-stat-val">' + R.sheets.length + '</div><div class="as-stat-label">sheet' + (R.sheets.length === 1 ? "" : "s") + '</div></div><div class="as-stat"><div class="as-stat-val">' + R.runs.length + '</div><div class="as-stat-label">repeated runs</div></div></div>' +
      '<div class="xf-actions"><button type="button" class="btn btn-secondary xf-pdf">Download PDF report</button><button type="button" class="btn btn-primary xf-json">Download findings (JSON)</button></div></div>';
    h += '<div class="xf-card"><h3>Findings</h3>' + (R.findings.length ? "<ul class=\"xf-find\">" + R.findings.map(function (f) { return '<li class="is-' + f.level + '"><span class="xf-tag">' + LEVEL[f.level] + "</span><b>" + esc(f.title) + "</b>" + (f.detail ? "<p>" + esc(f.detail) + "</p>" : "") + "</li>"; }).join("") + "</ul>" : "<p>None of the checks found anything to report.</p>") + "</div>";
    h += '<div class="xf-card xf-more"><h3>Everything that was read</h3>';
    if (R.props.length) h += section("Document properties", R.props.length, table(["Property", "Value", "Stored in"], R.props));
    h += section("Sheets", R.sheets.length, table(["Sheet", "State", "Rows", "Columns", "Numbers", "Text", "Formulas", "Stated range", "Selected cell", "Hidden rows", "Hidden columns", "Filter", "Last sort"], R.sheets.map(function (S) { var s = S.stats || {}; return [S.name, S.state === "veryHidden" ? "very hidden" : S.state, s.rows, s.cols, s.numbers, s.text, s.formulas, S.dim, S.active, (S.hiddenRows || []).length || "", (S.hiddenCols || []).join(", "), S.filter, S.sort]; })));
    if (R.runs.length) h += section("Repeated runs of numbers", R.runs.length, table(["Length", "Where", "Columns", "Shift", "First values"], R.runs.slice(0, 200).map(function (r) { return [r.length, r.where, [r.labels[0], r.labels[1]].filter(function (l, k, a) { return l && a.indexOf(l) === k; }).join(" / "), r.shift ? "+" + r.shift : "", r.values.join(", ") + (r.length > r.values.length ? ", …" : "")]; })), true);
    if (R.rows.length) h += section("Identical rows", R.rows.reduce(function (a, g) { return a + g.groups.length; }, 0), table(["Sheet", "Rows", "Numbers in each", "First values"], [].concat.apply([], R.rows.map(function (g) { return g.groups.map(function (x) { return [g.sheet, x.rows.join(", "), x.n, x.values.join(", ") + (x.n > 6 ? ", …" : "")]; }); }))));
    if (R.columns.length) h += section("Columns of numbers", R.columns.length, table(["Column", "Numbers", "Different", "Lowest", "Highest", "Decimals", "Last digits 0 to 9", "p", "Notes"], R.columns.map(function (c) { return [c.name, c.n, c.distinct, c.min, c.max, c.decimals, c.digits ? c.digits.join(" ") : "", c.digitP !== undefined ? (c.digitP < 0.001 ? c.digitP.toExponential(1) : c.digitP.toFixed(3)) : "", c.notes.join(" ")]; })));
    if (R.chain.length) h += section("Calculation chain", R.chain.length, table(["Column", "Formulas", "Listed", "Rows out of sequence"], R.chain.map(function (c) { return [c.sheet + "!" + c.col, c.n, c.order, c.rows.map(function (x) { return x.row + " (between " + x.between.join(" and ") + ")"; }).join(", ")]; })));
    if (R.orphans.length) h += section("Text stored but not used by any cell", R.orphans.length, "<ul class=\"xf-plain\">" + R.orphans.slice(0, 300).map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + "</ul>");
    if (R.names.length) h += section("Defined names", R.names.length, table(["Name", "Refers to", "Hidden"], R.names.map(function (x) { return [x.name, x.value, x.hidden ? "yes" : ""]; })));
    if (R.links.length) h += section("Links to other files", R.links.length, "<ul class=\"xf-plain\">" + R.links.map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + "</ul>");
    if (R.comments.length) h += section("Comments", R.comments.reduce(function (a, c) { return a + c.n; }, 0), table(["Part", "Authors", "Comments", "First ones"], R.comments.map(function (c) { return [c.part, c.authors.join(", "), c.n, c.sample.join(" | ")]; })));
    if (R.pivots.length) h += section("Pivot table caches", R.pivots.length, table(["Part", "Source", "Records", "Refreshed by", "Refreshed", "Fields"], R.pivots.map(function (p) { return [p.part, p.source, p.records, p.by, p.when, p.fields.join(", ")]; })));
    if (R.parts.length) h += section("Parts inside the file", R.parts.length, "<p class=\"xf-hint\">An .xlsx file is a zip folder of XML files. Open one to read it, or save it.</p>" + table(["Part", "Size", "Stamped", ""], R.parts.map(function (p, i) { return [p.name, size(p.size), p.date, { html: R.texts[p.name] !== undefined ? '<button type="button" class="xf-link" data-view="' + i + '">Open</button> <button type="button" class="xf-link" data-save="' + i + '">Save</button>' : "" }]; })) + '<div class="xf-viewer" hidden><div class="xf-vhead"><b></b><button type="button" class="xf-link xf-close">Close</button></div><pre></pre></div>');
    if (R.skipped.length) h += section("Not checked", R.skipped.length, "<ul class=\"xf-plain\">" + R.skipped.map(function (s) { return "<li>" + esc(s) + "</li>"; }).join("") + "</ul>");
    h += "</div>";
    $(".xf-out").innerHTML = h;
  }
  app.addEventListener("click", function (e) {
    var t = e.target; if (!R || !t.closest || t.closest(".xf-clear")) return;
    if (t.closest(".xf-pdf")) { var d = new Date(), when = d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2) + " " + ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2); save(ExcelReport.build(R, when, logo), stem() + "-forensics-report.pdf", "application/pdf"); }
    else if (t.closest(".xf-json")) { var o = {}; Object.keys(R).forEach(function (k) { if (k !== "texts") o[k] = R[k]; }); save(JSON.stringify(o, null, 2), stem() + "-forensics.json", "application/json"); }
    else if (t.dataset.view !== undefined) { var p = R.parts[+t.dataset.view], v = $(".xf-viewer"), x = pretty(R.texts[p.name]); v.hidden = false; v.querySelector("b").textContent = p.name; v.querySelector("pre").textContent = x.length > 400000 ? x.slice(0, 400000) + "\n… (the rest is in the saved file)" : x; v.scrollIntoView({ block: "nearest" }); }
    else if (t.dataset.save !== undefined) { var q = R.parts[+t.dataset.save]; save(R.texts[q.name], stem() + "__" + q.name.replace(/[\/\[\]]+/g, "_").replace(/^_/, ""), "application/xml"); }
    else if (t.closest(".xf-close")) $(".xf-viewer").hidden = true;
  });
  $(".xf-clear").addEventListener("click", clear);
  var slot = $(".xf-slot");
  slot.querySelector("input").addEventListener("change", function () { take(this.files[0]); this.value = ""; });
  ["dragenter", "dragover"].forEach(function (n) { slot.addEventListener(n, function (e) { e.preventDefault(); slot.classList.add("is-over"); }); });
  ["dragleave", "drop"].forEach(function (n) { slot.addEventListener(n, function (e) { e.preventDefault(); slot.classList.remove("is-over"); }); });
  slot.addEventListener("drop", function (e) { take(e.dataTransfer.files[0]); });
  ["dragover", "drop"].forEach(function (n) { window.addEventListener(n, function (e) { if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0) e.preventDefault(); }); });
  $(".xf-example").addEventListener("click", async function () { if (busy) return; say("Loading the example…"); try { var r = await fetch("excel-forensics/example.xlsx"); take(new File([await r.arrayBuffer()], "example-simulated-study.xlsx")); } catch (e) { say("The example could not be loaded.", true); } });
  say("");
})();
