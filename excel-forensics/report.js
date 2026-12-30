/* Excel Forensics: writes the findings as a plain PDF (text only, standard fonts, no libraries),
   so that a report can be filed and read the same way anywhere. */
var ExcelReport = (function () {
  "use strict";
  var W = 612, H = 792, M = 54, HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
  var MAP = { "\u2026": "...", "\u2013": "-", "\u2014": "-", "\u2018": "'", "\u2019": "'", "\u201c": "\"", "\u201d": "\"", "\u00d7": "x", "\u2264": "<=", "\u2265": ">=", "\u2212": "-", "\u00a0": " ", "\t": " " };
  function plain(s) { return String(s).replace(/[^\x20-\x7e\xa1-\xff]/g, function (c) { return MAP[c] !== undefined ? MAP[c] : (c === "\n" || c === "\r") ? " " : "?"; }); }
  function width(s, size, font) { if (font === "F3") return s.length * 0.6 * size; var w = 0, i, c; for (i = 0; i < s.length; i++) { c = s.charCodeAt(i) - 32; w += c >= 0 && c < 95 ? HELV[c] : 556; } return w * size / 1000 * (font === "F2" ? 1.07 : 1); }
  function wrap(s, size, font, max) {
    var out = [], line = "", words = plain(s).split(" "), i, w;
    for (i = 0; i < words.length; i++) {
      w = words[i];
      while (width(w, size, font) > max) { var k = w.length; while (k > 1 && width(line + (line ? " " : "") + w.slice(0, k), size, font) > max) k--; if (line && k <= 1) { out.push(line); line = ""; continue; } out.push(line + (line ? " " : "") + w.slice(0, k)); line = ""; w = w.slice(k); }
      if (width(line + (line ? " " : "") + w, size, font) > max) { out.push(line); line = w; } else line += (line ? " " : "") + w;
    }
    if (line || !out.length) out.push(line); return out;
  }
  function Doc(footer, logo) {
    var pages = [[]], y = H - M;
    function page() { pages.push([]); y = H - M; }
    function need(h) { if (y - h < M + 18) page(); }
    function put(s, x, size, font, gray) { pages[pages.length - 1].push("BT /" + font + " " + size + " Tf " + (gray || 0) + " g " + x.toFixed(1) + " " + y.toFixed(1) + " Td (" + s.replace(/[\\()]/g, "\\$&") + ") Tj ET"); }
    var D = {
      gap: function (h) { y -= h; },
      text: function (s, o) { o = o || {}; var size = o.size || 10, font = o.font || "F1", x = M + (o.indent || 0), lead = size * 1.38, lines = wrap(s, size, font, W - M - x); lines.forEach(function (l, i) { need(lead); y -= lead; put(l, x + (i && o.hang ? o.hang : 0), size, font, o.gray); }); if (o.after !== 0) y -= o.after === undefined ? 4 : o.after; },
      h1: function (s) { need(60); y -= 8; D.text(s, { size: 20, font: "F2", after: 6 }); },
      h2: function (s) { need(70); y -= 12; D.text(s, { size: 13, font: "F2", after: 2 }); pages[pages.length - 1].push("0.6 G 0.5 w " + M + " " + (y - 1).toFixed(1) + " m " + (W - M) + " " + (y - 1).toFixed(1) + " l S"); y -= 7; },
      pair: function (k, v) { var kw = 150, lines = wrap(v, 9.5, "F1", W - 2 * M - kw - (logo && pages.length === 1 && y > H - M - 110 ? 96 : 0)), lead = 13; need(lead); lines.forEach(function (l, i) { need(lead); y -= lead; if (!i) put(plain(k), M, 9.5, "F2", 0.25); put(l, M + kw, 9.5, "F1"); }); y -= 2; },
      mono: function (s) { wrap(s, 8, "F3", W - 2 * M).forEach(function (l) { need(10.5); y -= 10.5; put(l, M, 8, "F3"); }); },
      bytes: function () {
        var enc = function (s) { var b = new Uint8Array(s.length), i; for (i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; }, objs = [], n = pages.length, kidsRef = [], i;
        objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
        objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"; objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"; objs[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>";
        var first = 6; if (logo) { var raw = ""; for (i = 0; i < logo.bytes.length; i++) raw += String.fromCharCode(logo.bytes[i]); objs[6] = "<< /Type /XObject /Subtype /Image /Width " + logo.w + " /Height " + logo.h + " /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length " + raw.length + " >>\nstream\n" + raw + "\nendstream"; first = 7; }
        for (i = 0; i < n; i++) {
          var foot = "BT /F1 8 Tf 0.4 g " + M + " 34 Td (" + plain(footer).replace(/[\\()]/g, "\\$&") + ") Tj ET BT /F1 8 Tf 0.4 g " + (W - M - 60) + " 34 Td (Page " + (i + 1) + " of " + n + ") Tj ET", lw = 78, body = pages[i].join("\n") + "\n" + foot + (logo && !i ? "\nq " + lw + " 0 0 " + (lw * logo.h / logo.w).toFixed(1) + " " + (W - M - lw) + " " + (H - M - lw * logo.h / logo.w + 14).toFixed(1) + " cm /Im1 Do Q" : "");
          objs[first + 2 * i] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + W + " " + H + "] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >>" + (logo ? " /XObject << /Im1 6 0 R >>" : "") + " >> /Contents " + (first + 1 + 2 * i) + " 0 R >>";
          objs[first + 1 + 2 * i] = "<< /Length " + body.length + " >>\nstream\n" + body + "\nendstream"; kidsRef.push((first + 2 * i) + " 0 R");
        }
        objs[2] = "<< /Type /Pages /Kids [" + kidsRef.join(" ") + "] /Count " + n + " >>";
        var out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", off = [], k;
        for (k = 1; k < objs.length; k++) { off[k] = out.length; out += k + " 0 obj\n" + objs[k] + "\nendobj\n"; }
        var x = out.length; out += "xref\n0 " + objs.length + "\n0000000000 65535 f \n"; for (k = 1; k < objs.length; k++) out += ("0000000000" + off[k]).slice(-10) + " 00000 n \n";
        out += "trailer\n<< /Size " + objs.length + " /Root 1 0 R >>\nstartxref\n" + x + "\n%%EOF\n";
        return enc(out);
      }
    };
    return D;
  }
  function size(n) { return n > 1048576 ? (n / 1048576).toFixed(2) + " MB" : n > 1024 ? (n / 1024).toFixed(1) + " KB" : n + " bytes"; }
  // logo: { bytes: a grayscale JPEG, w, h }, drawn at the top right of the first page
  function build(R, when, logo) {
    var D = Doc("Excel Forensics \xb7 Matthew B. Jan\xe9 \xb7 " + R.file.name + (R.file.sha256 ? " \xb7 SHA-256 " + R.file.sha256.slice(0, 12) + "..." : ""), logo), TAG = { flag: "FLAG", note: "NOTE", info: "INFO" }, n;
    D.h1("Excel forensics report");
    D.text("Excel Forensics by Matthew B. Jan\xe9 \xb7 matthewbjane.com/excel-forensics.html", { size: 9.5, gray: 0.3, after: 10 });
    D.pair("File", R.file.name); D.pair("Type", R.file.kind); D.pair("Size", size(R.file.bytes) + " (" + R.file.bytes + " bytes)"); if (R.file.sha256) D.pair("SHA-256", R.file.sha256);
    D.pair("Report made", when + " (Excel Forensics version " + R.version + ")");
    D.gap(4);
    D.text("This report lists what the file contains and what looks unusual in it. It was produced by fixed, automatic checks and has not been reviewed by a person. Nothing here shows why a feature is present. Repeated values, typed-over formulas, hidden sheets, and leftovers from editing all have ordinary explanations, so each item is a place to look and a question to ask. The SHA-256 value identifies the exact file that was read.", { size: 9.5, gray: 0.25 });
    D.text("Disclaimer. This report is provided as is, for information only, with no warranty of accuracy or completeness. It is not a finding of error or misconduct. Matthew B. Jan\xe9 takes no responsibility for any decision or action taken on the basis of this report or of the tool that produced it. Anyone relying on it should check the results independently.", { size: 9.5, font: "F2", gray: 0.15 });
    D.h2("Findings");
    if (!R.findings.length) D.text("None of the checks found anything to report.");
    R.findings.forEach(function (f) { D.text("[" + TAG[f.level] + "]  " + f.title, { font: "F2", size: 10, after: 0 }); if (f.detail) D.text(f.detail, { size: 9.5, indent: 14, after: 6 }); else D.gap(6); });
    D.text("FLAG: worth checking first. NOTE: unusual, often innocent. INFO: recorded for completeness.", { size: 8.5, gray: 0.4 });
    if (R.props.length) { D.h2("Document properties"); R.props.forEach(function (p) { D.pair(p[0], p[1]); }); D.text("Properties are plain text stored in the file. Any program can write them, and times come from the clock of the computer that saved the file.", { size: 8.5, gray: 0.4 }); }
    D.h2("Sheets");
    R.sheets.forEach(function (S) { var s = S.stats || {}; D.text(S.name + (S.state !== "visible" ? "  (" + (S.state === "veryHidden" ? "very hidden" : "hidden") + ")" : ""), { font: "F2", size: 10, after: 0 });
      D.text([s.rows + " rows by " + s.cols + " columns", s.numbers + " numbers", s.text + " text cells", s.formulas + " formulas", s.dates ? s.dates + " dates" : "", s.errors ? s.errors + " errors" : "", S.dim ? "stated range " + S.dim : "", S.active ? "selected cell " + S.active : "", S.filter ? "filter on " + S.filter : "", S.sort ? "sorted " + S.sort : "", S.merged ? S.merged + " merged ranges" : "", S.validations ? S.validations + " validation rules" : "", S.conditional ? S.conditional + " conditional formats" : "", S.protected ? "protected" : "", S.hiddenRows && S.hiddenRows.length ? S.hiddenRows.length + " hidden rows" : "", S.hiddenCols && S.hiddenCols.length ? "hidden columns " + S.hiddenCols.join(", ") : ""].filter(Boolean).join("; ") + ".", { size: 9.5, indent: 14, after: 5 }); });
    if (R.names.length) { D.h2("Defined names"); R.names.slice(0, 60).forEach(function (x) { D.pair(x.name + (x.hidden ? " (hidden)" : ""), x.value); }); }
    if (R.runs.length) {
      D.h2("Repeated runs of numbers"); D.text("Runs of six or more numbers in a row that appear twice, in the same column or in two columns. Constant runs, counting sequences, and runs with fewer than three different values are left out. " + (R.runs.length > 40 ? "The 40 highest ranked of " + R.runs.length + " are listed." : ""), { size: 9.5, gray: 0.25 });
      R.runs.slice(0, 40).forEach(function (r, i) { D.text((i + 1) + ". " + r.length + " numbers" + (r.shift ? ", the same after adding " + r.shift : "") + ": " + r.where + (r.labels[0] || r.labels[1] ? "  (" + [r.labels[0], r.labels[1]].filter(function (l, k, a) { return l && a.indexOf(l) === k; }).join(" / ") + ")" : ""), { size: 9.5, after: 0 }); D.mono("   " + r.values.join(", ") + (r.length > r.values.length ? ", ..." : "")); D.gap(4); });
    }
    if (R.rows.length) { D.h2("Identical rows"); R.rows.forEach(function (g) { D.text(g.sheet, { font: "F2", size: 10, after: 0 }); g.groups.slice(0, 30).forEach(function (x) { D.text("Rows " + x.rows.join(", ") + ": " + x.values.join(", ") + (x.n > 6 ? ", ..." : "") + " (" + x.n + " numbers each)", { size: 9.5, indent: 14, after: 1 }); }); D.gap(4); }); }
    if (R.columns.length) {
      D.h2("Columns of numbers"); D.text("Every column with at least 20 numbers. The last-digit test compares the final recorded digit with an even spread; it applies to measured values and not to counts, rounded scores, or computed numbers.", { size: 9.5, gray: 0.25 });
      R.columns.forEach(function (c) { D.text(c.name, { font: "F2", size: 9.5, after: 0 }); if (c.distinct !== undefined) D.text(c.n + " numbers, " + c.distinct + " different, from " + c.min + " to " + c.max + ", up to " + c.decimals + " decimals" + (c.long ? ", " + c.long + " with long binary fractions" : "") + (c.digitP !== undefined ? "; last digits " + c.digits.join(" ") + " (0 to 9), p = " + (c.digitP < 0.001 ? c.digitP.toExponential(1) : c.digitP.toFixed(3)) : "") + ".", { size: 9, indent: 14, after: c.notes.length ? 0 : 4 }); c.notes.forEach(function (t, i) { D.text(t, { size: 9, indent: 14, after: i === c.notes.length - 1 ? 4 : 0 }); }); });
    }
    if (R.chain.length) { D.h2("Calculation chain"); D.text("Excel keeps a list of formula cells in the order it works through them. The order mostly follows the order in which formulas were entered, so a row that was moved after its formula was written can sit out of sequence. Recalculation and edits to formulas can also reorder the list.", { size: 9.5, gray: 0.25 }); R.chain.forEach(function (c) { D.text(c.sheet + "!" + c.col + ": " + c.n + " formulas, listed " + c.order + ". Out of sequence: " + c.rows.map(function (x) { return "row " + x.row + " (between " + x.between.join(" and ") + ")"; }).join(", ") + ".", { size: 9.5 }); }); }
    if (R.orphans.length) { D.h2("Text stored but not used by any cell"); R.orphans.slice(0, 80).forEach(function (s) { D.mono("  " + s); }); if (R.orphans.length > 80) D.text("and " + (R.orphans.length - 80) + " more.", { size: 9 }); }
    if (R.links.length) { D.h2("Links to other files"); R.links.forEach(function (l) { D.mono("  " + l); }); }
    if (R.parts.length) { D.h2("Parts inside the file"); R.parts.forEach(function (p) { D.mono((p.date + "  " + ("          " + p.size).slice(-10) + "  " + p.name)); }); }
    if (R.skipped.length) { D.h2("Not checked"); R.skipped.forEach(function (s) { D.text(s, { size: 9.5 }); }); }
    return D.bytes();
  }
  return { build: build };
})();
if (typeof module !== "undefined") module.exports = ExcelReport;
