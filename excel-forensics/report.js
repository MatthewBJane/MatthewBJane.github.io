/* Excel Forensics: writes the findings as a plain PDF (text only, standard fonts, no libraries),
   so that a report can be filed and read the same way anywhere. */
var ExcelReport = (function () {
  "use strict";
  var W = 612, H = 792, M = 54, HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
  // the widths of Helvetica-Bold, for the same characters
  var HELVB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
  /* The standard PDF fonts cover the Windows-1252 set: English and Western European letters and common signs.
     Other text is handled in this order: characters of that set are kept, letters with accents outside it lose
     the accent, Cyrillic and Greek are written in Latin letters, a few signs get a plain spelling, and anything
     else becomes a question mark. The report says so when this happened. */
  var CP1252 = { "\u20ac": 0x80, "\u201a": 0x82, "\u0192": 0x83, "\u201e": 0x84, "\u2026": 0x85, "\u2020": 0x86, "\u2021": 0x87, "\u02c6": 0x88, "\u2030": 0x89, "\u0160": 0x8a, "\u2039": 0x8b, "\u0152": 0x8c, "\u017d": 0x8e, "\u2018": 0x91, "\u2019": 0x92, "\u201c": 0x93, "\u201d": 0x94, "\u2022": 0x95, "\u2013": 0x96, "\u2014": 0x97, "\u02dc": 0x98, "\u2122": 0x99, "\u0161": 0x9a, "\u203a": 0x9b, "\u0153": 0x9c, "\u017e": 0x9e, "\u0178": 0x9f };
  var SIGNS = { "\u2264": "<=", "\u2265": ">=", "\u2260": "!=", "\u2212": "-", "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2015": "-", "\u2192": "->", "\u2190": "<-", "\u2194": "<->", "\u21d2": "=>", "\u2248": "~", "\u221e": "infinity", "\u221a": "sqrt", "\u2211": "sum", "\u00a0": " ", "\u2009": " ", "\u200a": " ", "\u202f": " ", "\u2002": " ", "\u2003": " ", "\u3000": " ", "\u200b": "", "\u200c": "", "\u200d": "", "\ufeff": "", "\u2032": "'", "\u2033": "\"", "\u2044": "/", "\u2215": "/", "\u2217": "*", "\u22c5": "\u00b7", "\u2713": "x", "\u2714": "x", "\u0142": "l", "\u0141": "L", "\u0111": "d", "\u0110": "D", "\u0131": "i", "\u0127": "h", "\u0126": "H", "\u014b": "n", "\u0167": "t", "\u0138": "k", "\u01dd": "e", "\u0259": "e" };
  var CYR = "a,b,v,g,d,e,zh,z,i,y,k,l,m,n,o,p,r,s,t,u,f,kh,ts,ch,sh,shch,,y,,e,yu,ya".split(","), CYR2 = { "\u0451": "e", "\u0454": "ye", "\u0456": "i", "\u0457": "yi", "\u0491": "g", "\u0401": "E", "\u0404": "Ye", "\u0406": "I", "\u0407": "Yi", "\u0490": "G" };
  var GREEK = "alpha,beta,gamma,delta,epsilon,zeta,eta,theta,iota,kappa,lambda,mu,nu,xi,omicron,pi,rho,sigma,sigma,tau,upsilon,phi,chi,psi,omega".split(","), GRL = "a,v,g,d,e,z,i,th,i,k,l,m,n,x,o,p,r,s,s,t,y,f,ch,ps,o".split(",");
  function cap(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }
  function printer() {
    var st = { lost: 0, respelled: 0 };
    function one(ch) {               // one character -> text in the PDF's character set, or null
      var c = ch.codePointAt(0);
      if (c === 9 || c === 10 || c === 13) return " ";
      if (c < 32 || (c >= 0x7f && c <= 0x9f)) return "";
      if (c < 0x7f || (c >= 0xa0 && c <= 0xff)) return ch;
      if (CP1252[ch] !== undefined) return String.fromCharCode(CP1252[ch]);
      if (SIGNS[ch] !== undefined) return SIGNS[ch];
      if (c >= 0xff01 && c <= 0xff5e) return String.fromCharCode(c - 0xfee0);            // full-width forms
      if (c >= 0x430 && c <= 0x44f) { st.respelled++; return CYR[c - 0x430]; }
      if (c >= 0x410 && c <= 0x42f) { st.respelled++; return cap(CYR[c - 0x410]); }
      if (CYR2[ch] !== undefined) { st.respelled++; return CYR2[ch]; }
      return null;
    }
    function plain(s) {
      s = String(s); if (/^[\x20-\x7e]*$/.test(s)) return s;
      var out = "";
      // Greek letters with accents lose the accent first, so that they are spelled like the rest
      if (s.normalize) s = s.replace(/[\u0386-\u0390\u03aa-\u03b0\u03ca-\u03ce\u1f00-\u1fff]/g, function (ch) { var d = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, ""); if (d && d !== ch) st.respelled++; return d || ch; });
      // a Greek letter on its own is a symbol and gets its name; Greek words are spelled out letter by letter
      s = s.replace(/[\u0391-\u03a9\u03b1-\u03c9]+/g, function (run) {
        var names = run.length <= 2, t = "";
        for (var i = 0; i < run.length; i++) { var c = run.charCodeAt(i), up = c < 0x3b1, k = c - (up ? 0x391 : 0x3b1); if (!up && k === 11 && names) { t += "\u00b5"; continue; } var w = (names ? GREEK : GRL)[k] || "?"; t += up ? cap(w) : w; }
        st.respelled += run.length; return t;
      });
      Array.from(s).forEach(function (ch) {
        var t = one(ch);
        if (t === null && ch.normalize) {           // try the letter without its accent, or the plain form of a special shape
          var d = ch.normalize("NFKD").replace(/[\u0300-\u036f]/g, ""), ok = d !== ch && d !== "", parts = "";
          if (ok) Array.from(d).forEach(function (x) { var y = one(x); if (y === null) ok = false; else parts += y; });
          if (ok) { t = parts; st.respelled++; }
        }
        if (t === null) { st.lost++; t = "?"; }
        out += t;
      });
      return out;
    }
    return { plain: plain, stats: st };
  }
  var ACCENT = "AAAAAAACEEEEIIIIDNOOOOOxOUUUUYPsaaaaaaaceeeeiiiidnooooo/ouuuuypy";
  function charWidth(c, bold) { var T = bold ? HELVB : HELV; if (c >= 32 && c < 127) return T[c - 32]; if (c >= 0xc0 && c <= 0xff) return T[ACCENT.charCodeAt(c - 0xc0) - 32]; if (c === 0x85 || c === 0x97 || c === 0x99 || c === 0x8c || c === 0x89) return 1000; if (c === 0x91 || c === 0x92) return bold ? 278 : 222; if (c === 0x93 || c === 0x94) return bold ? 500 : 333; return bold ? 611 : 556; }
  function width(s, size, font) { if (font === "F3") return s.length * 0.6 * size; var w = 0, i, bold = font === "F2"; for (i = 0; i < s.length; i++) w += charWidth(s.charCodeAt(i), bold); return w * size / 1000; }
  // s must already be in the PDF's character set
  function wrap(s, size, font, max) {
    var out = [], line = "", lw = 0, words = s.split(" "), space = width(" ", size, font), i, w, ww;
    for (i = 0; i < words.length; i++) {
      w = words[i]; ww = width(w, size, font);
      if (line !== "" && lw + space + ww <= max) { line += " " + w; lw += space + ww; continue; }
      if (line === "" && ww <= max) { line = w; lw = ww; continue; }
      if (line !== "") { out.push(line); line = ""; lw = 0; }
      if (ww <= max) { line = w; lw = ww; continue; }
      // a word longer than the line: cut it into pieces that fit
      var piece = "", pw = 0, k, cw;
      for (k = 0; k < w.length; k++) { cw = width(w[k], size, font); if (pw + cw > max && piece) { out.push(piece); piece = ""; pw = 0; } piece += w[k]; pw += cw; }
      line = piece; lw = pw;
    }
    if (line || !out.length) out.push(line); return out;
  }
  function Doc(footer, logo, P) {
    var pages = [[]], y = H - M;
    function page() { pages.push([]); y = H - M; }
    function need(h) { if (y - h < M + 18) page(); }
    function put(s, x, size, font, gray) { pages[pages.length - 1].push("BT /" + font + " " + size + " Tf " + (gray || 0) + " g " + x.toFixed(1) + " " + y.toFixed(1) + " Td (" + s.replace(/[\\()]/g, "\\$&") + ") Tj ET"); }
    // room is kept clear for the logo at the top right of the first page
    function room(x) { return W - M - x - (logo && pages.length === 1 && y > H - M - 96 ? 92 : 0); }
    var D = {
      gap: function (h) { y -= h; },
      text: function (s, o) {
        o = o || {}; var size = o.size || 10, font = o.font || "F1", x = M + (o.indent || 0), lead = size * 1.38, rest = P(s), lines, guard = 0;
        for (;;) {
          need(lead); var full = W - M - x, r = room(x); lines = wrap(rest, size, font, r);
          if (r === full || guard++ > 40) { lines.forEach(function (l) { need(lead); y -= lead; put(l, x, size, font, o.gray); }); break; }
          y -= lead; put(lines[0], x, size, font, o.gray);                 // beside the logo: one line at a time, since the room changes below it
          if (lines.length === 1) break; rest = lines.slice(1).join(" ");
        }
        if (o.after !== 0) y -= o.after === undefined ? 4 : o.after;
      },
      h1: function (s) { need(60); y -= 8; D.text(s, { size: 20, font: "F2", after: 6 }); },
      h2: function (s) { need(70); y -= 12; D.text(s, { size: 13, font: "F2", after: 2 }); pages[pages.length - 1].push("0.6 G 0.5 w " + M + " " + (y - 1).toFixed(1) + " m " + (W - M) + " " + (y - 1).toFixed(1) + " l S"); y -= 7; },
      pair: function (k, v) { var kw = 150, lead = 13, key = wrap(P(k), 9.5, "F2", kw - 8), lines = wrap(P(v), 9.5, "F1", room(M + kw)), n = Math.max(key.length, lines.length), i; need(lead); for (i = 0; i < n; i++) { need(lead); y -= lead; if (key[i]) put(key[i], M, 9.5, "F2", 0.25); if (lines[i]) put(lines[i], M + kw, 9.5, "F1"); } y -= 2; },
      mono: function (s) { wrap(P(s), 8, "F3", W - 2 * M).forEach(function (l) { need(10.5); y -= 10.5; put(l, M, 8, "F3"); }); },
      bytes: function () {
        var enc = function (s) { var b = new Uint8Array(s.length), i; for (i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; }, objs = [], n = pages.length, kidsRef = [], i;
        objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
        objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"; objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"; objs[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>";
        var first = 6; if (logo) { var raw = "", CH = 8192; for (i = 0; i < logo.bytes.length; i += CH) raw += String.fromCharCode.apply(null, logo.bytes.subarray(i, i + CH)); objs[6] = "<< /Type /XObject /Subtype /Image /Width " + logo.w + " /Height " + logo.h + " /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length " + raw.length + " >>\nstream\n" + raw + "\nendstream"; first = 7; }
        var foot = P(footer).replace(/[\\()]/g, "\\$&");
        for (i = 0; i < n; i++) {
          var tail = "BT /F1 8 Tf 0.4 g " + M + " 34 Td (" + foot + ") Tj ET BT /F1 8 Tf 0.4 g " + (W - M - 60) + " 34 Td (Page " + (i + 1) + " of " + n + ") Tj ET", lw = 78, body = pages[i].join("\n") + "\n" + tail + (logo && !i ? "\nq " + lw + " 0 0 " + (lw * logo.h / logo.w).toFixed(1) + " " + (W - M - lw) + " " + (H - M - lw * logo.h / logo.w + 14).toFixed(1) + " cm /Im1 Do Q" : "");
          objs[first + 2 * i] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + W + " " + H + "] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >>" + (logo ? " /XObject << /Im1 6 0 R >>" : "") + " >> /Contents " + (first + 1 + 2 * i) + " 0 R >>";
          objs[first + 1 + 2 * i] = "<< /Length " + body.length + " >>\nstream\n" + body + "\nendstream"; kidsRef.push((first + 2 * i) + " 0 R");
        }
        objs[2] = "<< /Type /Pages /Kids [" + kidsRef.join(" ") + "] /Count " + n + " >>";
        var parts = ["%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"], at = parts[0].length, off = [], k, piece;
        for (k = 1; k < objs.length; k++) { off[k] = at; piece = k + " 0 obj\n" + objs[k] + "\nendobj\n"; parts.push(piece); at += piece.length; }
        var x = "xref\n0 " + objs.length + "\n0000000000 65535 f \n"; for (k = 1; k < objs.length; k++) x += ("0000000000" + off[k]).slice(-10) + " 00000 n \n";
        parts.push(x + "trailer\n<< /Size " + objs.length + " /Root 1 0 R >>\nstartxref\n" + at + "\n%%EOF\n");
        var total = 0, out, p = 0; parts.forEach(function (s) { total += s.length; }); out = new Uint8Array(total);
        parts.forEach(function (s) { out.set(enc(s), p); p += s.length; });
        return out;
      }
    };
    return D;
  }
  function size(n) { return n > 1048576 ? (n / 1048576).toFixed(2) + " MB" : n > 1024 ? (n / 1024).toFixed(1) + " KB" : n + " bytes"; }
  function cut(s, n) { s = String(s === undefined || s === null ? "" : s); return s.length > n ? s.slice(0, n) + "…" : s; }
  function many(n, w) { n = n || 0; return n + " " + w + (n === 1 ? "" : "s"); }
  function pval(p) { return p < 0.001 ? p.toExponential(1) : p.toFixed(3); }
  // logo: { bytes: a grayscale JPEG, w, h }, drawn at the top right of the first page
  function build(R, when, logo) {
    var pr = printer(), P = pr.plain, name = cut(R.file.name || "file", 200);
    // the footer has to end before the page number, so a long or wide file name is cut until it fits
    var foot = function (n) { return "Excel Forensics \xb7 Matthew B. Jan\xe9 \xb7 " + cut(name, n) + (R.file.sha256 ? " \xb7 SHA-256 " + R.file.sha256.slice(0, 12) + "..." : ""); }, fn = 48;
    var measure = printer().plain;             // a printer of its own, so that measuring does not add to the count of respelled characters
    while (fn > 8 && width(measure(foot(fn)), 8, "F1") > W - 2 * M - 76) fn -= 4;
    var D = Doc(foot(fn), logo, P), TAG = { flag: "CHECK FIRST", note: "UNUSUAL", info: "FOR THE RECORD" };
    // a list with a ceiling: what is left out is counted, never dropped in silence
    function each(items, max, fn, what) { items.slice(0, max).forEach(fn); if (items.length > max) D.text("and " + (items.length - max) + " more " + what + ", left out here to keep the report short. The page and the JSON download show more.", { size: 9, gray: 0.35 }); }
    D.h1("Excel forensics report");
    D.text("Excel Forensics by Matthew B. Jan\xe9 \xb7 matthewbjane.com/excel-forensics.html", { size: 9.5, gray: 0.3, after: 10 });
    D.pair("File", name); D.pair("Type", R.file.kind); D.pair("Size", size(R.file.bytes) + " (" + R.file.bytes + " bytes)"); if (R.file.sha256) D.pair("SHA-256", R.file.sha256);
    D.pair("Report made", when + " (Excel Forensics version " + R.version + ")");
    D.gap(4);
    D.text("This report lists what the file contains and what looks unusual in it. It was produced by fixed, automatic checks and has not been reviewed by a person. Nothing here shows why a feature is present. Repeated values, numbers in place of formulas, hidden sheets, and leftovers from editing all have ordinary explanations, so each item is a place to look and a question to ask. The SHA-256 value identifies the exact file that was read.", { size: 9.5, gray: 0.25 });
    D.text("Disclaimer. This report is provided as is, for information only, with no warranty of accuracy or completeness. It is not a finding of error or misconduct. Matthew B. Jan\xe9 takes no responsibility for any decision or action taken on the basis of this report or of the tool that produced it. Anyone relying on it should check the results independently.", { size: 9.5, font: "F2", gray: 0.15 });
    if (R.error) { D.h2("The file could not be read"); D.text(R.error); return D.bytes(); }
    D.h2("Findings");
    if (!R.findings.length) D.text("None of the checks found anything to report.");
    each(R.findings, 300, function (f) { D.text("[" + TAG[f.level] + "]  " + cut(f.title, 300), { font: "F2", size: 10, after: 0 }); if (f.detail) D.text(cut(f.detail, 2400), { size: 9.5, indent: 14, after: 6 }); else D.gap(6); }, "findings");
    D.text("CHECK FIRST: worth checking first. UNUSUAL: unusual, often with an ordinary explanation. FOR THE RECORD: recorded for completeness.", { size: 8.5, gray: 0.4 });
    if (R.props.length) { D.h2("Document properties"); each(R.props, 150, function (p) { D.pair(cut(p[0], 80), cut(p[1], 600)); }, "properties"); D.text("Properties are plain text stored in the file. Any program can write them, and times come from the clock of the computer that saved the file.", { size: 8.5, gray: 0.4 }); }
    D.h2("Sheets");
    if (!R.sheets.length) D.text("No sheets were read.", { size: 9.5 });
    each(R.sheets, 150, function (S, i) {
      var s = S.stats || {}, kind = S.kind && S.kind !== "worksheet" ? { chart: "chart sheet", macro: "Excel 4.0 macro sheet", dialog: "dialog sheet", module: "code module" }[S.kind] || S.kind : "";
      D.text((i + 1) + ". " + cut(S.name, 120) + (S.state !== "visible" ? "  (" + (S.state === "veryHidden" ? "very hidden" : "hidden") + ")" : "") + (kind ? "  (" + kind + ")" : ""), { font: "F2", size: 10, after: 0 });
      D.text([S.kind === "chart" ? "" : many(s.rows, "row") + " by " + many(s.cols, "column"), S.kind === "chart" ? "" : many(s.numbers, "number"), S.kind === "chart" ? "" : many(s.text, "text cell"), S.kind === "chart" ? "" : many(s.formulas, "formula"), s.dates ? many(s.dates, "date") : "", s.errors ? many(s.errors, "error") : "", S.dim ? "stated range " + S.dim : "", S.used && S.used !== (S.dim.indexOf(":") < 0 ? S.dim + ":" + S.dim : S.dim) ? "filled range " + S.used : "", S.active ? "selected cell " + S.active : "", S.filter ? "filter on " + cut(S.filter, 60) : "", S.sort ? "sorted " + cut(S.sort, 80) : "", S.merged ? many(S.merged, "merged range") : "", S.validations ? many(S.validations, "validation rule") : "", S.conditional ? many(S.conditional, "conditional format") : "", S.protected ? "protected" : "", S.hiddenRows && S.hiddenRows.length ? many(S.hiddenRows.length, "hidden row") : "", S.hiddenCols && S.hiddenCols.length ? "hidden columns " + cut(S.hiddenCols.join(", "), 80) : "", S.truncated ? "not read in full" : ""].filter(Boolean).join("; ").replace(/^$/, "no cells") + ".", { size: 9.5, indent: 14, after: 5 });
    }, "sheets");
    if (R.names.length) { D.h2("Defined names"); each(R.names, 60, function (x) { D.pair(cut(x.name, 60) + (x.hidden ? " (hidden)" : ""), cut(x.value, 200) + (x.sheet ? "  (only on " + cut(x.sheet, 40) + ")" : "")); }, "names"); }
    if (R.runs.length) {
      D.h2("Repeated runs of numbers"); D.text("Runs of six or more numbers in a row that appear twice, down a column or across a row. Results of formulas are not searched. Runs that are constant, that count up in even steps, or that hold fewer than three different values are left out, and so are repeats that values this common would produce by chance. The last figure on each line is a rough estimate of how many such repeats chance alone would give, as a power of ten. It treats the values in a column as unrelated to each other.", { size: 9.5, gray: 0.25 });
      each(R.runs, 40, function (r, i) { var why = { whole: "whole column", aligned: "same rows of two columns", layout: "labels repeat too" + (r.with ? ", column " + r.with : ""), sequence: "rising or falling sequence", subset: "column matches another with rows left out", periodic: "starts again every " + r.every + " rows" }[r.kind] || (r.dir === "row" ? "across a row" : ""); D.text((i + 1) + ". " + r.length + " numbers" + (r.shift ? ", the same after " + (r.shift < 0 ? "subtracting " + (-r.shift) : "adding " + r.shift) : "") + ": " + cut(r.where, 200) + (r.labels && (r.labels[0] || r.labels[1]) ? "  (" + [r.labels[0], r.labels[1]].filter(function (l, k, a) { return l && a.indexOf(l) === k; }).join(" / ") + ")" : "") + (why ? "  [" + why + "]" : "") + (r.chance !== undefined ? "  10^" + r.chance : ""), { size: 9.5, after: 0 }); D.mono("   " + r.values.join(", ") + (r.length > r.values.length ? ", ..." : "")); D.gap(4); }, "runs");
    }
    if (R.related && R.related.length) { D.h2("Columns that match"); D.text("Columns of plain numbers (no formulas) on one sheet where one equals the other, or the other plus or times a constant, in at least nine rows out of ten.", { size: 9.5, gray: 0.25 }); each(R.related, 60, function (p) { D.text(cut(p.sheet, 60) + "!" + p.b + (p.labels[1] ? " (" + cut(p.labels[1], 40) + ")" : "") + (p.kind === "equal" ? " equals " : p.kind === "plus" ? " equals " + (p.k < 0 ? -p.k + " less than " : p.k + " more than ") : " equals " + p.k + " times ") + p.a + (p.labels[0] ? " (" + cut(p.labels[0], 40) + ")" : "") + " in " + p.same + " of " + p.n + " rows" + (p.breaks.length ? ". Not in rows " + cut(p.breaks.join(", "), 300) : "") + ".", { size: 9.5, after: 2 }); }, "pairs"); }
    if (R.rows.length) { D.h2("Identical rows"); R.rows.slice(0, 40).forEach(function (g) { D.text(cut(g.sheet, 120), { font: "F2", size: 10, after: 0 }); each(g.groups, 30, function (x) { D.text("Rows " + cut(x.rows.join(", "), 300) + ": " + x.values.join(", ") + (x.n > 6 ? ", ..." : "") + " (" + x.n + " numbers each)", { size: 9.5, indent: 14, after: 1 }); }, "sets"); D.gap(4); }); }
    if (R.near && R.near.length) { D.h2("Rows that differ in one number"); R.near.slice(0, 40).forEach(function (g) { D.text(cut(g.sheet, 120), { font: "F2", size: 10, after: 0 }); each(g.pairs, 30, function (x) { D.text("Rows " + x.rows.join(" and ") + " match in " + (x.n - 1) + " numbers and differ in column " + x.col + " (" + x.values.join(" and ") + ")", { size: 9.5, indent: 14, after: 1 }); }, "pairs"); D.gap(4); }); }
    if (R.formulas && R.formulas.length) { D.h2("Formulas"); each(R.formulas, 80, function (f) { D.text(cut(f.column, 120) + ": " + f.kind, { font: "F2", size: 9.5, after: 0 }); D.text(cut(f.cells.join("; "), 1500), { size: 9, indent: 14, after: 4 }); }, "entries"); }
    if (R.columns.length) {
      var noted = R.columns.filter(function (c) { return c.notes && c.notes.length; }), quiet = R.columns.filter(function (c) { return !c.notes || !c.notes.length; });
      D.h2("Columns of numbers"); D.text("Columns with at least 20 plain numbers (cells that hold a number and no formula), those with a note first. The last-digit test compares the final recorded digit with an even spread. It applies to measured values and not to counts, rounded scores, or computed numbers. For columns with decimals it covers the digits 1 to 9, because a final 0 is not stored.", { size: 9.5, gray: 0.25 });
      each(noted.concat(quiet), 120, function (c) { D.text(cut(c.name, 160), { font: "F2", size: 9.5, after: 0 }); D.text(many(c.n, "plain number") + (c.computed ? " (and " + c.computed + " computed)" : "") + ", " + c.distinct + " different, from " + c.min + " to " + c.max + ", up to " + many(c.decimals, "decimal") + (c.long ? ", " + c.long + " with long binary fractions" : "") + (c.digitP !== undefined && c.digits ? "; last digits " + c.digits.map(function (d) { return d === null ? "-" : d; }).join(" ") + " (0 to 9), p = " + pval(c.digitP) : "") + ".", { size: 9, indent: 14, after: c.notes && c.notes.length ? 0 : 4 }); (c.notes || []).forEach(function (t, i) { D.text(cut(t, 700), { size: 9, indent: 14, after: i === c.notes.length - 1 ? 4 : 0 }); }); }, "columns");
    }
    if (R.chain.length) { D.h2("Calculation chain"); D.text("Excel keeps a list of formula cells in the order it works through them. A column that was filled down appears in that list in row order. Cells that are cut and pasted keep their old place in the list, so rows that were moved can sit out of sequence. Excel also reorders the list itself when it recalculates, and other edits can change it, so the order alone does not show that rows were moved.", { size: 9.5, gray: 0.25 }); each(R.chain, 60, function (c) { D.text(cut(c.sheet, 80) + "!" + c.col + ": " + c.n + " formulas, listed " + c.order + ". Out of sequence: " + cut((c.groups || []).map(function (g) { return (g.rows.length > 1 ? "rows " : "row ") + g.rows.join(", ") + " (between " + g.between.join(" and ") + ")"; }).join("; "), 900) + ".", { size: 9.5 }); }, "columns"); }
    if (R.revisions) {
      D.h2("Change history"); D.text(R.revisions.saves.length + " saved sessions, " + R.revisions.total + " recorded changes" + (R.revisions.users.length ? ", users: " + cut(R.revisions.users.join(", "), 300) : "") + ".", { size: 9.5 });
      each(R.revisions.saves, 40, function (s) { D.text((s.when || "no time") + "  " + cut(s.user || "no name", 60) + "  " + (s.n || 0) + " changes", { size: 9, indent: 14, after: 0 }); }, "sessions"); D.gap(4);
      each(R.revisions.changes, 80, function (c) { D.text((c.when ? c.when + "  " : "") + (c.user ? cut(c.user, 40) + "  " : "") + cut(c.what, 300), { size: 9, indent: 14, after: 1 }); }, "changes");
    }
    if (R.rules && R.rules.length) { D.h2("Validation and conditional formatting rules"); each(R.rules, 80, function (r) { D.text(cut(r.sheet, 60) + "!" + cut(r.range, 80) + "  " + r.kind + ": " + cut(r.rule, 200) + (r.note ? "  (" + cut(r.note, 160) + ")" : ""), { size: 9, after: 1 }); }, "rules"); }
    if (R.comments.length) { D.h2("Comments"); each(R.comments, 60, function (c) { D.text((c.sheet ? cut(c.sheet, 60) + ": " : "") + c.n + (c.threaded ? " threaded" : "") + " comments" + (c.authors.length ? ", authors " + cut(c.authors.join(", "), 200) : "") + (c.sample.length ? ". " + cut(c.sample.join(" | "), 500) : "") + "  [" + cut(c.part, 80) + "]", { size: 9, after: 2 }); }, "comment parts"); }
    if (R.pivots.length) { D.h2("Pivot table caches"); each(R.pivots, 40, function (p) { D.text(cut(p.part, 80) + ": source " + cut(p.source || "not given", 100) + (p.records ? ", " + p.records + " records" : "") + (p.by ? ", refreshed by " + cut(p.by, 60) : "") + (p.when ? " on " + p.when : "") + (p.missing ? ", source sheet not in this workbook" : "") + (p.fields && p.fields.length ? ". Fields: " + cut(p.fields.join(", "), 400) : "") + ".", { size: 9, after: 2 }); }, "caches"); }
    if (R.orphans.length) { D.h2("Text stored but not used by any cell"); each(R.orphans, 80, function (s) { D.mono("  " + cut(s, 300)); }, "pieces of text"); }
    if (R.links.length) { D.h2("Links to other files"); each(R.links, 80, function (l) { D.mono("  " + cut(l, 300)); }, "links"); }
    if (R.parts.length) { D.h2("Parts inside the file"); each(R.parts, 250, function (p) { D.mono(((p.date || "                   ") + "  " + ("          " + p.size).slice(-10) + "  " + cut(p.name, 200))); }, "parts"); }
    if (R.skipped.length) { D.h2("Not checked"); each(R.skipped, 60, function (s) { D.text(cut(s, 500), { size: 9.5 }); }, "notes"); }
    if (pr.stats.lost || pr.stats.respelled) {
      D.h2("Characters in this report");
      D.text("This report uses the standard PDF fonts, which print English and Western European text. " + (pr.stats.respelled ? "Letters outside that set were respelled where a plain form exists: accents were dropped, Cyrillic and Greek words were written in Latin letters, and single Greek letters were written as their names. " : "") + (pr.stats.lost ? pr.stats.lost + " characters in other scripts or symbols could not be printed and appear as question marks. " : "") + "The page and the JSON download show all text exactly as it is stored.", { size: 9.5 });
    }
    return D.bytes();
  }
  return { build: build };
})();
if (typeof module !== "undefined") module.exports = ExcelReport;
