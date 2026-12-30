/* Excel Forensics: reads an .xlsx, .xlsm or .csv file in the browser and reports what a
   forensic reader would want to know: document properties, hidden parts, leftovers from
   editing, repeated runs of numbers, and columns whose numbers or formulas look unusual.
   No libraries. Loads in Node (18+) for testing: require("./xlsx.js").analyze(bytes, name). */
var ExcelForensics = (function () {
  "use strict";
  var VERSION = "1.0";
  function u16(b, i) { return b[i] | (b[i + 1] << 8); }
  function u32(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 16777216; }
  function utf8(b) { return new TextDecoder("utf-8").decode(b); }
  function clip(s, n) { s = String(s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; }
  function colName(c) { var s = ""; c++; while (c > 0) { var m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = (c - m - 1) / 26; } return s; }
  function colIndex(s) { var c = 0, i; for (i = 0; i < s.length; i++) c = c * 26 + s.charCodeAt(i) - 64; return c - 1; }
  function ref(r, c) { return colName(c) + (r + 1); }
  function span(col, r0, r1) { return colName(col) + (r0 + 1) + (r1 > r0 ? ":" + colName(col) + (r1 + 1) : ""); }
  function plural(n, w) { return n + " " + w + (n === 1 ? "" : "s"); }

  /* ---------- zip ---------- */
  async function inflate(b) {
    var s = new Blob([b]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  function zipList(b) {
    var e = b.length - 22, out = [], i, p, n;
    while (e >= 0 && u32(b, e) !== 0x06054b50) e--;
    if (e < 0) throw new Error("not a zip");
    n = u16(b, e + 10); p = u32(b, e + 16);
    for (i = 0; i < n && u32(b, p) === 0x02014b50; i++) {
      var nl = u16(b, p + 28), xl = u16(b, p + 30), cl = u16(b, p + 32), t = u16(b, p + 12), d = u16(b, p + 14);
      out.push({ name: utf8(b.subarray(p + 46, p + 46 + nl)), method: u16(b, p + 10), packed: u32(b, p + 20), size: u32(b, p + 24), at: u32(b, p + 42),
        date: (1980 + (d >> 9)) + "-" + ("0" + ((d >> 5) & 15)).slice(-2) + "-" + ("0" + (d & 31)).slice(-2) + " " + ("0" + (t >> 11)).slice(-2) + ":" + ("0" + ((t >> 5) & 63)).slice(-2) + ":" + ("0" + ((t & 31) * 2)).slice(-2) });
      p += 46 + nl + xl + cl;
    }
    return out;
  }
  async function zipRead(b, e) {
    var p = e.at, d = b.subarray(p + 30 + u16(b, p + 26) + u16(b, p + 28)); d = d.subarray(0, e.packed);
    return e.method === 0 ? d : inflate(d);
  }

  /* ---------- XML: a small reader that keeps names without their prefix ---------- */
  var ENT = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
  function unesc(s) { return s.indexOf("&") < 0 ? s : s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, function (m, k) { return k[0] === "#" ? String.fromCodePoint(k[1] === "x" ? parseInt(k.slice(2), 16) : +k.slice(1)) : ENT[k] || m; }); }
  function xml(s) {
    var root = { n: "", a: {}, c: [], t: "" }, stack = [root], p = 0, re = /<(\/?)([^\s>\/!?]+)([^>]*?)(\/?)>/g, m, at = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g, q;
    s = s.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/g, "");
    while ((m = re.exec(s))) {
      var top = stack[stack.length - 1];
      if (m.index > p) top.t += unesc(s.slice(p, m.index));
      p = re.lastIndex;
      var name = m[2].replace(/^.*:/, "");
      if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
      var node = { n: name, a: {}, c: [], t: "" }; at.lastIndex = 0;
      while ((q = at.exec(m[3]))) node.a[q[1].replace(/^.*:/, "")] = unesc(q[3] !== undefined ? q[3] : q[4]);
      top.c.push(node); if (!m[4]) stack.push(node);
    }
    return root;
  }
  function kids(n, name) { return n ? n.c.filter(function (c) { return c.n === name; }) : []; }
  function kid(n, name) { if (!n) return null; for (var i = 0; i < n.c.length; i++) if (n.c[i].n === name) return n.c[i]; return null; }
  function find(n, name, out) { out = out || []; if (!n) return out; n.c.forEach(function (c) { if (c.n === name) out.push(c); find(c, name, out); }); return out; }
  function text(n) { if (!n) return ""; var s = n.t; n.c.forEach(function (c) { if (c.n !== "rPh" && c.n !== "phoneticPr") s += text(c); }); return s; }

  /* ---------- statistics ---------- */
  function lgamma(x) { var c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5], y = x, t = x + 5.5, s = 1.000000000190015, j; t -= (x + 0.5) * Math.log(t); for (j = 0; j < 6; j++) s += c[j] / ++y; return -t + Math.log(2.5066282746310005 * s / x); }
  function chi2p(x, k) {      // upper tail of chi-square
    var a = k / 2, z = x / 2, i; if (z <= 0) return 1;
    if (z < a + 1) { var s = 1 / a, d = s, n = a; for (i = 0; i < 500; i++) { d *= z / ++n; s += d; if (Math.abs(d) < Math.abs(s) * 1e-12) break; } return 1 - s * Math.exp(-z + a * Math.log(z) - lgamma(a)); }
    var b = z + 1 - a, c = 1e300, dd = 1 / b, h = dd; for (i = 1; i < 500; i++) { var an = -i * (i - a); b += 2; dd = an * dd + b; if (Math.abs(dd) < 1e-300) dd = 1e-300; c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300; dd = 1 / dd; var del = dd * c; h *= del; if (Math.abs(del - 1) < 1e-12) break; }
    return Math.exp(-z + a * Math.log(z) - lgamma(a)) * h;
  }
  function pText(p) { return p < 1e-6 ? "p < .000001" : p < 0.001 ? "p = " + p.toExponential(1) : "p = " + p.toFixed(3).replace(/^0/, ""); }
  // Excel and other programs write some numbers with binary rounding noise (73.59999999999999 for 73.6). Read those as the short form
  function tidy(raw) { if (raw.replace(/[-.]/g, "").replace(/^0+/, "").replace(/e.*$/i, "").length < 16) return raw; var s = String(+(+raw).toPrecision(15)); return /e/i.test(s) ? raw : s; }
  function decimals(raw) { if (/e/i.test(raw)) return -1; var i = raw.indexOf("."); return i < 0 ? 0 : raw.length - i - 1; }
  function serialDate(v, d1904) { var d = new Date(Math.round((v + (d1904 ? 1462 : 0) - 25569) * 86400000)); return isNaN(d) ? String(v) : d.toISOString().replace("T", " ").replace(/\.000Z$/, "").replace(/ 00:00:00$/, ""); }
  function most(a, f) { var m = -Infinity, i; for (i = 0; i < a.length; i++) { var v = f ? f(a[i]) : a[i]; if (v > m) m = v; } return m; }

  /* ---------- reading the workbook ---------- */
  function isDateFmt(id, code) {
    if ((id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)) return true;
    if (!code) return false; code = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""); return /[dmyhs]/i.test(code) && !/general/i.test(code);
  }
  // A1 references rewritten relative to the cell, so that a formula filled down a column reads the same in every row
  function relative(f, r, c) {
    return f.replace(/"[^"]*"|'[^']*'!|(\$?)([A-Z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/g, function (m, d1, col, d2, row, at, all) {
      if (!col) return m; if (at > 0 && /[A-Za-z0-9_.]/.test(all[at - 1])) return m;
      return (d1 ? "C" + col : "C[" + (colIndex(col) - c) + "]") + (d2 ? "R" + row : "R[" + (+row - 1 - r) + "]");
    });
  }
  function readSheet(doc, S, strings, styles, used) {
    var root = doc.c[0], data = kid(root, "sheetData"), cells = [], shared = {};
    S.dim = (kid(root, "dimension") || { a: {} }).a.ref || "";
    var view = find(kid(root, "sheetViews"), "selection")[0], sv = find(kid(root, "sheetViews"), "sheetView")[0];
    S.active = view ? view.a.activeCell || "" : ""; S.topLeft = sv ? sv.a.topLeftCell || "" : ""; S.frozen = find(kid(root, "sheetViews"), "pane").some(function (p) { return /frozen/.test(p.a.state || ""); });
    S.hiddenCols = []; find(kid(root, "cols"), "col").forEach(function (c) { if (c.a.hidden === "1" || c.a.hidden === "true") S.hiddenCols.push(colName(+c.a.min - 1) + (c.a.max !== c.a.min ? ":" + colName(+c.a.max - 1) : "")); });
    S.hiddenRows = []; S.merged = find(kid(root, "mergeCells"), "mergeCell").length;
    var af = kid(root, "autoFilter"), ss = find(root, "sortState")[0]; S.filter = af ? af.a.ref || "yes" : ""; S.filtered = af ? find(af, "filterColumn").length : 0;
    S.sort = ss ? (ss.a.ref || "") + find(ss, "sortCondition").map(function (c) { return " by " + (c.a.ref || "") + (c.a.descending === "1" ? " (descending)" : ""); }).join(",") : "";
    S.validations = find(kid(root, "dataValidations"), "dataValidation").length; S.conditional = kids(root, "conditionalFormatting").length;
    S.protected = !!kid(root, "sheetProtection"); S.tables = find(kid(root, "tableParts"), "tablePart").length;
    kids(data, "row").forEach(function (row) {
      var r = +row.a.r - 1; if (row.a.hidden === "1" || row.a.hidden === "true") S.hiddenRows.push(r + 1);
      row.c.forEach(function (c, k) {
        if (c.n !== "c") return;
        var m = /^([A-Z]+)(\d+)$/.exec(c.a.r || ""), col = m ? colIndex(m[1]) : k, rr = m ? +m[2] - 1 : r, t = c.a.t || "n", v = kid(c, "v"), f = kid(c, "f"), o = { r: rr, c: col, s: +(c.a.s || 0) };
        var raw = v ? text(v) : t === "inlineStr" ? text(kid(c, "is")) : "";
        if (f) { var ft = text(f); if (f.a.t === "shared" && f.a.si !== undefined) { if (ft) shared[f.a.si] = relative(ft, rr, col); o.f = ft || "(shared)"; o.fr = shared[f.a.si] || ""; } else { o.f = ft; o.fr = relative(ft, rr, col); } if (f.a.t === "array") o.arr = 1; }
        if (!v && t !== "inlineStr" && !f) return;                       // a formatted but empty cell
        if (t === "s") { var i = +raw; used[i] = 1; o.k = "s"; o.v = strings[i] === undefined ? "" : strings[i]; }
        else if (t === "str" || t === "inlineStr") { o.k = "s"; o.v = raw; }
        else if (t === "b") { o.k = "b"; o.v = raw === "1"; }
        else if (t === "e") { o.k = "e"; o.v = raw; }
        else if (raw === "") { o.k = f ? "f" : "s"; o.v = ""; }               // a formula saved without its result
        else { o.k = styles.date[o.s] ? "d" : "n"; o.v = +raw; o.raw = tidy(raw); }
        cells.push(o);
      });
    });
    S.cells = cells;
  }
  function csvSheet(s) {
    var rows = [], row = [], cur = "", q = false, i, ch, cells = [], sep = (s.split("\n")[0].match(/\t/g) || []).length > (s.split("\n")[0].match(/,/g) || []).length ? "\t" : (s.split("\n")[0].match(/;/g) || []).length > (s.split("\n")[0].match(/,/g) || []).length ? ";" : ",";
    for (i = 0; i < s.length; i++) { ch = s[i]; if (q) { if (ch === "\"") { if (s[i + 1] === "\"") { cur += "\""; i++; } else q = false; } else cur += ch; } else if (ch === "\"") q = true; else if (ch === sep) { row.push(cur); cur = ""; } else if (ch === "\n" || ch === "\r") { if (ch === "\r" && s[i + 1] === "\n") i++; row.push(cur); rows.push(row); row = []; cur = ""; } else cur += ch; }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    rows.forEach(function (r, y) { r.forEach(function (v, x) { v = v.trim(); if (v === "") return; if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(v)) cells.push({ r: y, c: x, s: 0, k: "n", v: +v, raw: v.replace(/^\+/, "") }); else cells.push({ r: y, c: x, s: 0, k: "s", v: v }); }); });
    return cells;
  }

  /* ---------- checks on the cells ---------- */
  // one entry per column: its label and its numbers, in row order
  function columns(S) {
    var by = {}, out = [];
    S.cells.forEach(function (c) { (by[c.c] = by[c.c] || []).push(c); });
    Object.keys(by).forEach(function (k) {
      var list = by[k].sort(function (a, b) { return a.r - b.r; }), head = list.filter(function (c) { return c.k === "s" && c.v !== ""; })[0], nums = list.filter(function (c) { return c.k === "n"; });
      var label = head && (!nums.length || head.r < nums[0].r) ? clip(head.v, 40) : "";
      out.push({ sheet: S.name, col: +k, label: label, cells: list, nums: nums, name: S.name + "!" + colName(+k) + (label ? " (" + label + ")" : "") });
    });
    return out.sort(function (a, b) { return a.col - b.col; });
  }
  function interesting(v, i, n) {        // not constant, not a plain count like 1, 2, 3, and not just two values taking turns
    var set = {}, k = 0, j, d0 = v[i + 1] - v[i], arith = true;
    for (j = i; j < i + n; j++) { if (!set[v[j]]) { set[v[j]] = 1; k++; } if (j > i && Math.abs(v[j] - v[j - 1] - d0) > 1e-9 * Math.max(1, Math.abs(d0))) arith = false; }
    return k >= 3 && !arith;
  }
  function runs(cols, R) {
    var L = 5, MIN = 6, segs = [], map = {}, seen = {}, out = [], total = 0, capped = false;
    cols.forEach(function (c, ci) {       // pieces with no empty row inside
      var set = {}, k = 0, s = null, q; for (q = 0; q < c.nums.length && k < 12; q++) if (!set[c.nums[q].raw]) { set[c.nums[q].raw] = 1; k++; }
      if (k < 12) return;                    // a column of codes or small counts repeats itself by chance
      c.nums.forEach(function (x) { if (!s || x.r !== s.r1 + 1) { s = { col: ci, r0: x.r, r1: x.r, v: [], raw: [] }; segs.push(s); } s.r1 = x.r; s.v.push(x.v); s.raw.push(x.raw); });
    });
    segs = segs.filter(function (s) { return s.v.length >= MIN; });
    segs.forEach(function (s) { total += s.v.length; });
    if (total > 600000) { R.skipped.push("Repeated runs were not searched because the workbook has more than 600,000 numbers."); return out; }
    function scan(shifted) {
      map = {};
      segs.forEach(function (s, si) {
        var v = s.v, n = v.length - L + (shifted ? 0 : 1), i, j, key;
        for (i = 0; i < n; i++) {
          if (!interesting(v, i, L + (shifted ? 1 : 0))) continue;
          key = ""; for (j = 0; j < L; j++) key += (shifted ? +(v[i + j + 1] - v[i + j]).toPrecision(10) : v[i + j]) + "|";
          (map[key] = map[key] || []).push(si, i);
        }
      });
      Object.keys(map).forEach(function (key) {
        var p = map[key], a, b; if (p.length < 4 || p.length > 80 || capped) return;        // in more than 40 places: a pattern in the layout, not a copy
        for (a = 0; a < p.length; a += 2) for (b = a + 2; b < p.length; b += 2) {
          var A = segs[p[a]], B = segs[p[b]], i = p[a + 1], j = p[b + 1], c = shifted ? B.v[j] - A.v[i] : 0, tol = 1e-9 * Math.max(1, Math.abs(c));
          if (shifted && Math.abs(c) < tol) continue;                               // found by the exact search
          while (i > 0 && j > 0 && Math.abs(B.v[j - 1] - A.v[i - 1] - c) <= tol) { i--; j--; }
          var id = (shifted ? "s" : "e") + p[a] + "," + p[b] + "," + i + "," + j; if (seen[id]) continue; seen[id] = 1;
          var n = 0; while (i + n < A.v.length && j + n < B.v.length && Math.abs(B.v[j + n] - A.v[i + n] - c) <= tol) n++;
          if (A === B && j - i < n) n = j - i;                                      // the same cells can't count twice
          if (n < MIN || !interesting(A.v, i, n)) continue;
          var distinct = {}, k = 0, q; for (q = 0; q < n; q++) if (!distinct[A.v[i + q]]) { distinct[A.v[i + q]] = 1; k++; }
          if (out.length >= 20000) { capped = true; return; }
          out.push({ length: n, distinct: k, shift: shifted ? +c.toPrecision(10) : 0, a: { col: cols[A.col], r0: A.r0 + i, r1: A.r0 + i + n - 1 }, b: { col: cols[B.col], r0: B.r0 + j, r1: B.r0 + j + n - 1 }, values: A.raw.slice(i, i + Math.min(n, 8)) });
        }
      });
    }
    scan(false); scan(true);
    out.sort(function (p, q) { return q.length * Math.min(q.distinct, 12) - p.length * Math.min(p.distinct, 12); });
    // a long run also shows up as its own shorter pieces between other pairs; keep the longest for each stretch of cells
    if (capped) R.skipped.push("The search for repeated runs stopped after 20,000 candidates, so the list may be incomplete.");
    var keep = []; out.slice(0, 3000).forEach(function (r) { if (!keep.some(function (k) { return k.a.col === r.a.col && k.b.col === r.b.col && r.a.r0 >= k.a.r0 && r.a.r1 <= k.a.r1 && r.b.r0 >= k.b.r0 && r.b.r1 <= k.b.r1; })) keep.push(r); });
    return keep;
  }
  function dupRows(S) {
    var by = {}, keys = {}, out = [], id = {}, cols = {};
    // a column that counts up in even steps is an ID or a row number, and would make every row different
    S.cells.forEach(function (c) { if (c.k === "n") (cols[c.c] = cols[c.c] || []).push(c); });
    Object.keys(cols).forEach(function (k) { var v = cols[k].sort(function (a, b) { return a.r - b.r; }), d = v.length > 2 ? v[1].v - v[0].v : 0, same = 0, i; for (i = 1; i < v.length; i++) if (v[i].v - v[i - 1].v === d) same++; if (d !== 0 && same >= 0.9 * (v.length - 1)) id[k] = 1; });
    S.cells.forEach(function (c) { if (c.k === "n" && !id[c.c]) (by[c.r] = by[c.r] || []).push(c.c + "=" + c.raw); });
    Object.keys(by).forEach(function (r) { var v = by[r]; if (v.length < 4) return; var set = {}; v.forEach(function (x) { set[x.split("=")[1]] = 1; }); if (Object.keys(set).length < 4) return; var k = v.join("|"); (keys[k] = keys[k] || []).push(+r + 1); });
    Object.keys(keys).forEach(function (k) { if (keys[k].length > 1) out.push({ rows: keys[k], n: k.split("|").length, values: k.split("|").slice(0, 6).map(function (x) { return x.split("=")[1]; }) }); });
    return out.sort(function (a, b) { return b.n * b.rows.length - a.n * a.rows.length; });
  }
  function columnChecks(col, R) {
    var nums = col.nums, n = nums.length, out = { name: col.name, n: n, notes: [] }, i;
    formulaChecks(col, out);
    if (n < 20) return out.notes.length ? out : null;
    var dec = nums.map(function (c) { var d = decimals(c.raw); return d < 0 || c.raw.replace(/[-.]/g, "").replace(/^0+/, "").length > 14 ? 99 : d; }), count = {}, mode = 0, set = {}, top = null;
    dec.forEach(function (d) { count[d] = (count[d] || 0) + 1; }); nums.forEach(function (c) { set[c.raw] = (set[c.raw] || 0) + 1; });
    var fine = dec.filter(function (d) { return d < 99; }), dmax = fine.length ? most(fine) : 0;
    Object.keys(count).forEach(function (d) { if (count[d] > (count[mode] || 0)) mode = +d; });
    Object.keys(set).forEach(function (k) { if (!top || set[k] > set[top]) top = k; });
    out.distinct = Object.keys(set).length; out.decimals = dmax; out.long = count[99] || 0; out.min = -most(nums, function (c) { return -c.v; }); out.max = most(nums, function (c) { return c.v; });
    out.top = top; out.topShare = set[top] / n;
    // last recorded digit. Stored numbers drop trailing zeros, so every value is read at the column's own number of decimals
    if (fine.length >= 100 && fine.length >= 0.95 * n && dmax <= 4 && (dmax > 0 || out.max - out.min >= 50) && out.distinct >= 30) {
      var obs = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], m = 0, x2 = 0;
      nums.forEach(function (c, k) { if (dec[k] === 99) return; var s = c.raw.replace("-", ""), p = s.indexOf("."), digits = p < 0 ? s + new Array(dmax + 1).join("0") : s.slice(0, p) + (s.slice(p + 1) + "0000").slice(0, dmax); obs[+digits[digits.length - 1]]++; m++; });
      for (i = 0; i < 10; i++) x2 += Math.pow(obs[i] - m / 10, 2) / (m / 10);
      out.digits = obs; out.digitP = chi2p(x2, 9); out.digitN = m;
      if (out.digitP < 0.001) out.notes.push("Last digits are uneven (" + pText(out.digitP) + ", " + m + " values): " + obs.map(function (o, d) { return d + ": " + o; }).join(", ") + ".");
    }
    // a few cells with more decimals than the rest
    if (mode < 99 && count[mode] >= 0.8 * n) {
      var odd = nums.filter(function (c, k) { return dec[k] > mode && (dec[k] === 99 || dec[k] > mode + 1); });
      if (odd.length && odd.length <= 0.1 * n) { out.precision = odd.map(function (c) { return ref(c.r, c.c) + " = " + clip(c.raw, 22); }); out.notes.push(plural(odd.length, "cell") + " with more decimals than the usual " + mode + ": " + out.precision.slice(0, 8).join(", ") + (odd.length > 8 ? ", …" : "") + "."); }
    }
    if (out.topShare >= 0.2 && out.distinct >= 10) out.notes.push("One value, " + top + ", fills " + Math.round(100 * out.topShare) + "% of the cells.");
    // formatting that differs from the rest of the column
    var st = {}, ms = null; nums.forEach(function (c) { st[c.s] = (st[c.s] || 0) + 1; }); Object.keys(st).forEach(function (k) { if (ms === null || st[k] > st[ms]) ms = k; });
    if (st[ms] >= 0.9 * n && st[ms] < n) { var fo = nums.filter(function (c) { return String(c.s) !== String(ms); }); out.styled = fo.map(function (c) { return ref(c.r, c.c); }); out.notes.push(plural(fo.length, "cell") + " formatted differently from the rest: " + out.styled.slice(0, 12).join(", ") + (fo.length > 12 ? ", …" : "") + "."); }
    var asText = col.cells.filter(function (c) { return c.k === "s" && nums.length && c.r > nums[0].r && /^\s*[-+]?(\d+\.?\d*|\.\d+)\s*$/.test(c.v); });
    if (asText.length) { out.text = asText.map(function (c) { return ref(c.r, c.c) + " = \"" + clip(c.v, 14) + "\""; }); out.notes.push(plural(asText.length, "number") + " stored as text: " + out.text.slice(0, 8).join(", ") + (asText.length > 8 ? ", …" : "") + "."); }
    return out;
  }
  function formulaChecks(col, out) {
    // formulas and typed numbers in one column
    var body = col.cells.filter(function (c) { return c.f || c.k === "n" || c.k === "e" || c.k === "d"; }), withF = body.filter(function (c) { return c.f; });
    if (withF.length >= 10) {
      var first = withF[0].r, last = withF[withF.length - 1].r, typed = body.filter(function (c) { return !c.f && c.r > first && c.r < last; });
      if (typed.length && withF.length >= 0.7 * body.length) { out.typed = typed.map(function (c) { return ref(c.r, c.c) + " = " + clip(c.raw || c.v, 18); }); out.notes.push(plural(typed.length, "typed number") + " among " + withF.length + " formulas: " + out.typed.slice(0, 8).join(", ") + (typed.length > 8 ? ", …" : "") + "."); }
      var forms = {}, main = null; withF.forEach(function (c) { if (c.fr) forms[c.fr] = (forms[c.fr] || 0) + 1; }); Object.keys(forms).forEach(function (k) { if (!main || forms[k] > forms[main]) main = k; });
      if (main && forms[main] >= 0.7 * withF.length && forms[main] < withF.length) { var off = withF.filter(function (c) { return c.fr && c.fr !== main; }); if (off.length) { out.formulas = off.map(function (c) { return ref(c.r, c.c) + ": =" + clip(c.f, 60); }); out.usual = withF.filter(function (c) { return c.fr === main && c.f !== "(shared)"; })[0]; out.usual = out.usual ? ref(out.usual.r, out.usual.c) + ": =" + clip(out.usual.f, 60) : ""; out.notes.push(plural(off.length, "formula") + " unlike the rest of the column" + (out.usual ? " (usual form, " + out.usual + ")" : "") + ": " + out.formulas.slice(0, 5).join("; ") + (off.length > 5 ? "; …" : "") + "."); } }
    }
  }
  // The calculation chain lists formula cells in the order Excel worked through them, which mostly follows the order
  // the formulas were entered. In a column filled top to bottom the rows rise steadily; a row that was moved keeps its old place.
  function chainCheck(chain, sheets) {
    var by = {}, out = [], cur = null;
    find(chain, "c").forEach(function (c, pos) { if (c.a.i !== undefined) cur = c.a.i; var m = /^([A-Z]+)(\d+)$/.exec(c.a.r || ""); if (!m) return; var k = cur + "!" + m[1]; (by[k] = by[k] || []).push({ row: +m[2], pos: pos }); });
    Object.keys(by).forEach(function (k) {
      var list = by[k], n = list.length; if (n < 10) return;
      var up = lis(list.map(function (x) { return x.row; })), down = lis(list.map(function (x) { return -x.row; })), best = up.length >= down.length ? up : down;
      if (best.length < 0.8 * n || best.length === n) return;
      var inSet = {}; best.forEach(function (i) { inSet[i] = 1; });
      var odd = list.filter(function (x, i) { return !inSet[i]; }), id = k.split("!")[0], S = sheets.filter(function (s) { return String(s.sheetId) === id; })[0] || sheets[+id - 1];
      out.push({ sheet: S ? S.name : "sheet " + id, col: k.split("!")[1], n: n, order: up.length >= down.length ? "top to bottom" : "bottom to top", rows: odd.map(function (x) { var i = list.indexOf(x), before = i > 0 ? list[i - 1].row : null, after = i < n - 1 ? list[i + 1].row : null; return { row: x.row, between: [before, after] }; }) });
    });
    return out;
  }
  function lis(a) {          // indices of a longest strictly increasing subsequence
    var tails = [], prev = new Array(a.length), i, lo, hi, mid;
    for (i = 0; i < a.length; i++) { lo = 0; hi = tails.length; while (lo < hi) { mid = (lo + hi) >> 1; if (a[tails[mid]] < a[i]) lo = mid + 1; else hi = mid; } prev[i] = lo ? tails[lo - 1] : -1; tails[lo] = i; }
    var out = [], k = tails.length ? tails[tails.length - 1] : -1; while (k >= 0) { out.unshift(k); k = prev[k]; } return out;
  }

  /* ---------- the whole file ---------- */
  async function sha256(b) { try { var c = (typeof crypto !== "undefined" && crypto.subtle) ? crypto : require("crypto").webcrypto; var h = new Uint8Array(await c.subtle.digest("SHA-256", b)); return Array.prototype.map.call(h, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); } catch (e) { return ""; } }
  async function analyze(buf, name) {
    var b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var R = { version: VERSION, file: { name: name || "", bytes: b.length, sha256: await sha256(b), kind: "" }, parts: [], texts: {}, props: [], workbook: {}, sheets: [], findings: [], runs: [], rows: [], columns: [], chain: [], orphans: [], names: [], links: [], comments: [], pivots: [], skipped: [] };
    function add(level, title, detail) { R.findings.push({ level: level, title: title, detail: detail || "" }); }
    var isZip = b[0] === 0x50 && b[1] === 0x4b, strings = [], used = {}, styles = { date: {} }, date1904 = false;
    if (!isZip) {
      if (b[0] === 0xd0 && b[1] === 0xcf) { R.file.kind = "Old Excel format (.xls)"; R.error = "This is the old binary Excel format (.xls), which this page can't read. Opening it in Excel and saving it as .xlsx makes it readable, but that also rewrites the file's properties, so keep the original."; return R; }
      var odd = 0, k; for (k = 0; k < Math.min(b.length, 4000); k++) if (b[k] === 0 || (b[k] < 9) || (b[k] > 13 && b[k] < 32)) odd++;
      if (odd > 4 || !b.length) { R.file.kind = "Unknown"; R.error = "This doesn't look like a spreadsheet. Add an .xlsx or .xlsm workbook, or a .csv file."; return R; }
      R.file.kind = "Delimited text (CSV)"; var S0 = { name: name || "CSV", state: "visible", sheetId: 1, hiddenRows: [], hiddenCols: [] }; S0.cells = csvSheet(utf8(b)); R.sheets.push(S0);
      add("info", "Plain text file", "A CSV file holds only the values. It has no document properties, formulas, hidden sheets, or editing leftovers, so only the checks on the numbers apply.");
    } else {
      var list; try { list = zipList(b); } catch (e) { R.error = "The file could not be opened as an Excel workbook."; return R; }
      var files = {}, i;
      for (i = 0; i < list.length; i++) { var e = list[i]; R.parts.push({ name: e.name, size: e.size, packed: e.packed, date: e.date }); if (/\.(xml|rels|vml)$/i.test(e.name) && e.size < 60e6) { try { files[e.name] = utf8(await zipRead(b, e)); } catch (x) { R.skipped.push(e.name + " could not be unpacked."); } } }
      Object.keys(files).forEach(function (k) { if (files[k].length < 3e6) R.texts[k] = files[k]; });
      if (!files["xl/workbook.xml"]) { R.file.kind = list.some(function (e) { return e.name === "mimetype"; }) ? "OpenDocument or other zip file" : "Zip file"; R.error = "This zip file is not an Excel workbook (it has no xl/workbook.xml). Encrypted workbooks and .ods files can't be read here."; return R; }
      R.file.kind = list.some(function (e) { return /vbaProject\.bin$/.test(e.name); }) ? "Excel workbook with macros" : "Excel workbook";
      function P(label, value, from) { if (value !== undefined && value !== null && String(value).trim() !== "") R.props.push([label, clip(value, 300), from]); }
      // document properties
      var core = files["docProps/core.xml"] && xml(files["docProps/core.xml"]).c[0], app = files["docProps/app.xml"] && xml(files["docProps/app.xml"]).c[0], cust = files["docProps/custom.xml"] && xml(files["docProps/custom.xml"]).c[0];
      [["Author", "creator"], ["Last saved by", "lastModifiedBy"], ["Created", "created"], ["Last saved", "modified"], ["Last printed", "lastPrinted"], ["Revision", "revision"], ["Title", "title"], ["Subject", "subject"], ["Keywords", "keywords"], ["Comments", "description"], ["Category", "category"], ["Status", "contentStatus"]].forEach(function (f) { P(f[0], text(kid(core, f[1])), "docProps/core.xml"); });
      [["Program", "Application"], ["Program version", "AppVersion"], ["Company", "Company"], ["Manager", "Manager"], ["Editing time (minutes)", "TotalTime"], ["Template", "Template"], ["Document security", "DocSecurity"], ["Link base", "HyperlinkBase"]].forEach(function (f) { P(f[0], text(kid(app, f[1])), "docProps/app.xml"); });
      kids(cust, "property").forEach(function (p) { P("Custom: " + p.a.name, text(p), "docProps/custom.xml"); });
      // workbook
      var wb = xml(files["xl/workbook.xml"]).c[0], rels = {}, fv = kid(wb, "fileVersion"), pr = kid(wb, "workbookPr"), abs = find(wb, "absPath")[0], W = R.workbook;
      find(files["xl/_rels/workbook.xml.rels"] ? xml(files["xl/_rels/workbook.xml.rels"]) : null, "Relationship").forEach(function (r) { rels[r.a.Id] = r.a.Target; });
      date1904 = !!(pr && (pr.a.date1904 === "1" || pr.a.date1904 === "true")); W.date1904 = date1904;
      if (fv) { P("Written by", [fv.a.appName, fv.a.lastEdited && "last edited with version code " + fv.a.lastEdited, fv.a.lowestEdited && "lowest " + fv.a.lowestEdited, fv.a.rupBuild && "build " + fv.a.rupBuild].filter(Boolean).join(", "), "xl/workbook.xml"); }
      if (abs) { W.absPath = abs.a.url; P("Folder the file was saved in", abs.a.url, "xl/workbook.xml"); add("note", "Saved folder path is stored", "The workbook records the folder it was last saved in: " + clip(abs.a.url, 200) + ". Paths often include a user name."); }
      var wp = kid(wb, "workbookProtection"); if (wp && (wp.a.lockStructure === "1" || wp.a.lockStructure === "true" || wp.a.workbookPassword || wp.a.workbookHashValue)) add("note", "Workbook structure is protected", "The workbook has structure protection set.");
      if (find(wb, "fileSharing").length) add("note", "File sharing settings present", "The workbook stores a read-only recommendation or a write password, with the user name " + clip((find(wb, "fileSharing")[0].a.userName || "not given"), 80) + ".");
      W.calc = (kid(wb, "calcPr") || { a: {} }).a; W.activeTab = (find(wb, "workbookView")[0] || { a: {} }).a.activeTab;
      find(kid(wb, "definedNames"), "definedName").forEach(function (d) { R.names.push({ name: d.a.name, value: clip(text(d), 120), hidden: d.a.hidden === "1", sheet: d.a.localSheetId }); });
      // shared strings and styles
      if (files["xl/sharedStrings.xml"]) kids(xml(files["xl/sharedStrings.xml"]).c[0], "si").forEach(function (si) { strings.push(text(si)); });
      if (files["xl/styles.xml"]) { var st = xml(files["xl/styles.xml"]).c[0], fm = {}; find(kid(st, "numFmts"), "numFmt").forEach(function (f) { fm[f.a.numFmtId] = f.a.formatCode; }); kids(kid(st, "cellXfs"), "xf").forEach(function (x, k) { var id = +(x.a.numFmtId || 0); styles.date[k] = isDateFmt(id, fm[id]); }); W.formats = kids(kid(st, "cellXfs"), "xf").length; W.fonts = kids(kid(st, "fonts"), "font").length; }
      // sheets
      find(kid(wb, "sheets"), "sheet").forEach(function (s, k) {
        var target = rels[s.a.id] || "", path = target ? (target[0] === "/" ? target.slice(1) : "xl/" + target) : "", S = { name: s.a.name, sheetId: s.a.sheetId, state: s.a.state || "visible", path: path, cells: [], hiddenRows: [], hiddenCols: [], kind: /chartsheets/.test(path) ? "chart" : "worksheet" };
        if (files[path] && S.kind === "worksheet") { try { readSheet(xml(files[path]), S, strings, styles, used); } catch (x) { R.skipped.push(path + " could not be read."); } } else if (S.kind === "worksheet" && path) R.skipped.push(path + " is too large or missing and was not read.");
        R.sheets.push(S);
      });
      // leftovers and extras
      strings.forEach(function (s, k) { if (!used[k] && s.trim() !== "") R.orphans.push(clip(s, 200)); });
      if (files["xl/calcChain.xml"]) R.chain = chainCheck(xml(files["xl/calcChain.xml"]), R.sheets);
      Object.keys(files).forEach(function (k) {
        var d;
        if (/^xl\/externalLinks\/_rels\/.*\.rels$/.test(k)) find(xml(files[k]), "Relationship").forEach(function (r) { R.links.push(clip(r.a.Target || "", 300)); });
        else if (/^xl\/comments?(\/[^\/]+|\d*)\.xml$/i.test(k)) { d = xml(files[k]); R.comments.push({ part: k, authors: find(d, "author").map(text).filter(Boolean), n: find(d, "comment").length, sample: find(d, "comment").slice(0, 3).map(function (c) { return (c.a.ref || "") + ": " + clip(text(c), 100); }) }); }
        else if (/^xl\/threadedComments\//.test(k)) { d = xml(files[k]); R.comments.push({ part: k, authors: [], n: find(d, "threadedComment").length, sample: find(d, "threadedComment").slice(0, 3).map(function (c) { return (c.a.ref || "") + " (" + (c.a.dT || "") + "): " + clip(text(c), 100); }) }); }
        else if (/^xl\/persons\//.test(k)) find(xml(files[k]), "person").forEach(function (p) { P("Person named in comments", [p.a.displayName, p.a.userId].filter(Boolean).join(", "), k); });
        else if (/^xl\/pivotCache\/pivotCacheDefinition\d*\.xml$/.test(k)) { d = xml(files[k]).c[0]; var src = find(d, "worksheetSource")[0]; R.pivots.push({ part: k, by: d.a.refreshedBy || "", when: d.a.refreshedDate ? serialDate(+d.a.refreshedDate, false) : "", records: d.a.recordCount || "", source: src ? [src.a.sheet, src.a.ref || src.a.name].filter(Boolean).join("!") : "", fields: find(d, "cacheField").map(function (f) { return f.a.name; }).slice(0, 40) }); }
      });
    }

    /* findings */
    var hidden = R.sheets.filter(function (s) { return s.state !== "visible"; });
    if (hidden.length) add("flag", plural(hidden.length, "hidden sheet"), hidden.map(function (s) { return s.name + (s.state === "veryHidden" ? " (very hidden: it can't be shown from Excel's menus)" : ""); }).join(", ") + ".");
    R.sheets.forEach(function (S) {
      var c = S.cells || [], count = function (k) { return c.filter(function (x) { return x.k === k; }).length; };
      S.stats = { cells: c.length, numbers: count("n"), dates: count("d"), text: count("s"), errors: count("e"), formulas: c.filter(function (x) { return x.f; }).length, rows: c.length ? most(c, function (x) { return x.r; }) + 1 : 0, cols: c.length ? most(c, function (x) { return x.c; }) + 1 : 0 };
      if (S.hiddenRows.length) add("note", plural(S.hiddenRows.length, "hidden row") + " in " + S.name, "Rows " + compress(S.hiddenRows) + (S.filter ? ". The sheet has a filter on " + S.filter + ", which hides rows that don't match." : "."));
      if (S.hiddenCols.length) add("note", "Hidden columns in " + S.name, "Columns " + S.hiddenCols.join(", ") + ".");
      if (S.stats.errors) add("info", plural(S.stats.errors, "error value") + " in " + S.name, c.filter(function (x) { return x.k === "e"; }).slice(0, 8).map(function (x) { return ref(x.r, x.c) + " " + x.v; }).join(", ") + ".");
      if (S.sort) add("info", "Sort order recorded in " + S.name, "The sheet was last sorted on " + S.sort + ".");
    });
    if (R.orphans.length) add("note", plural(R.orphans.length, "piece") + " of text stored but not shown in any cell", "The workbook's list of text still holds entries that no cell uses. These are usually left from cells that were deleted or overwritten. Some programs that write Excel files also leave them. Examples: " + R.orphans.slice(0, 6).map(function (s) { return "\"" + clip(s, 50) + "\""; }).join(", ") + (R.orphans.length > 6 ? ", …" : "") + ".");
    if (R.links.length) add("note", plural(R.links.length, "link") + " to other files", "The workbook refers to: " + R.links.slice(0, 5).join(", ") + (R.links.length > 5 ? ", …" : "") + ". Paths can name folders and users, and the workbook keeps a copy of the values it last read.");
    var hn = R.names.filter(function (n) { return n.hidden && !/^_xlnm\.|^_xlfn\.|^_xlpm\./.test(n.name); }), bad = R.names.filter(function (n) { return /#REF!/.test(n.value); });
    if (hn.length) add("note", plural(hn.length, "hidden defined name"), hn.slice(0, 8).map(function (n) { return n.name + " = " + n.value; }).join("; ") + ".");
    if (bad.length) add("info", plural(bad.length, "defined name") + " pointing at deleted cells", bad.slice(0, 8).map(function (n) { return n.name + " = " + n.value; }).join("; ") + ".");
    R.comments.forEach(function (c) { if (c.n) add("info", plural(c.n, "comment") + " (" + c.part + ")", (c.authors.length ? "Authors: " + c.authors.join(", ") + ". " : "") + c.sample.join(" | ")); });
    R.pivots.forEach(function (p) { add("note", "Pivot table cache", "A pivot table keeps its own copy of its source data" + (p.source ? " (" + p.source + ")" : "") + (p.records ? ", " + p.records + " records" : "") + (p.by ? ", last refreshed by " + p.by : "") + (p.when ? " on " + p.when : "") + ". The copy can hold rows that were later changed or deleted in the sheet. Part: " + p.part + "."); });
    var has = function (re) { return R.parts.filter(function (p) { return re.test(p.name); }); };
    if (has(/vbaProject\.bin$/).length) add("note", "Macros present", "The workbook contains a VBA project (xl/vbaProject.bin). This page does not read macro code.");
    if (has(/^xl\/revisions\//).length) add("flag", "Change history present", "The workbook holds a shared-workbook change log (" + has(/^xl\/revisions\//).length + " parts under xl/revisions). It can list earlier values of cells, with user names and times. Open those parts below.");
    if (has(/^xl\/embeddings\//).length) add("info", plural(has(/^xl\/embeddings\//).length, "embedded file"), has(/^xl\/embeddings\//).map(function (p) { return p.name; }).slice(0, 6).join(", ") + ".");
    if (has(/^xl\/connections\.xml$/).length || has(/^xl\/queryTables\//).length) add("note", "Data connections present", "The workbook defines connections to outside data (xl/connections.xml or query tables), which can name servers, files, and queries.");
    if (has(/^customXml\//).length) add("info", "Custom XML parts", has(/^customXml\//).length + " parts under customXml, often added by SharePoint or other document systems.");
    var stamps = {}; R.parts.forEach(function (p) { stamps[p.date] = 1; }); R.workbook.stamps = Object.keys(stamps).sort();
    if (R.parts.length) add("info", "Zip timestamps", R.workbook.stamps.length === 1 && /^1980-01-01|^1980-00-00/.test(R.workbook.stamps[0]) ? "Every part is stamped " + R.workbook.stamps[0] + ", which is what Excel writes. The stamps carry no information here." : "The parts inside the file are stamped " + (R.workbook.stamps.length > 3 ? "from " + R.workbook.stamps[0] + " to " + R.workbook.stamps[R.workbook.stamps.length - 1] : R.workbook.stamps.join(", ")) + ". Excel itself writes 1980-01-01, so other stamps suggest the file was written or repacked by another program, and give that program's clock time.");

    var cols = []; R.sheets.forEach(function (S) { if (S.cells && S.cells.length) cols = cols.concat(columns(S)); });
    R.runs = runs(cols, R).slice(0, 200);
    R.runs.forEach(function (r) { r.where = r.a.col.sheet + "!" + span(r.a.col.col, r.a.r0, r.a.r1) + " and " + r.b.col.sheet + "!" + span(r.b.col.col, r.b.r0, r.b.r1); r.labels = [r.a.col.label, r.b.col.label]; r.a = { sheet: r.a.col.sheet, col: r.a.col.col, r0: r.a.r0, r1: r.a.r1 }; r.b = { sheet: r.b.col.sheet, col: r.b.col.col, r0: r.b.r0, r1: r.b.r1 }; });
    if (R.runs.length) { var top = R.runs[0]; add(top.length >= 10 ? "flag" : "note", plural(R.runs.length, "repeated run") + " of numbers", "The longest is " + top.length + " numbers in a row" + (top.shift ? ", the same after adding " + top.shift : "") + ": " + top.where + " (" + top.values.join(", ") + (top.length > top.values.length ? ", …" : "") + "). Repeats are expected in some layouts, such as one participant on several rows, or a column copied to another sheet on purpose."); }
    R.sheets.forEach(function (S) { if (!S.cells) return; var d = dupRows(S); if (d.length) { R.rows.push({ sheet: S.name, groups: d.slice(0, 100) }); add("note", plural(d.length, "set") + " of identical rows in " + S.name, "Rows whose numbers all match another row (four or more different numbers each). The largest: rows " + d[0].rows.slice(0, 10).join(", ") + " (" + d[0].values.join(", ") + (d[0].n > 6 ? ", …" : "") + ")."); } });
    cols.forEach(function (c) { var o = columnChecks(c, R); if (o) R.columns.push(o); });
    var noted = R.columns.filter(function (c) { return c.notes.length; });
    noted.forEach(function (c) { add(c.typed || c.formulas ? "flag" : "note", "Column " + c.name, c.notes.join(" ")); });
    R.chain.forEach(function (c) { add("flag", "Formulas out of sequence in " + c.sheet + "!" + c.col, "Excel's calculation chain runs " + c.order + " through this column's " + c.n + " formulas, except for row" + (c.rows.length > 1 ? "s " : " ") + c.rows.slice(0, 12).map(function (x) { return x.row + " (listed between rows " + x.between.join(" and ") + ")"; }).join(", ") + (c.rows.length > 12 ? ", …" : "") + ". A row can end up out of sequence when it was moved, or when its formula was entered later than its neighbors'."); });
    var order = { flag: 0, note: 1, info: 2 }; R.findings.sort(function (a, b) { return order[a.level] - order[b.level]; });
    R.sheets.forEach(function (S) { delete S.cells; });
    return R;
  }
  function compress(a) { var out = [], i, s = a[0], p = a[0]; for (i = 1; i <= a.length; i++) { if (a[i] === p + 1) { p = a[i]; continue; } out.push(s === p ? s : s + "–" + p); s = p = a[i]; } return out.slice(0, 20).join(", ") + (out.length > 20 ? ", …" : ""); }
  return { analyze: analyze, version: VERSION };
})();
if (typeof module !== "undefined") module.exports = ExcelForensics;
