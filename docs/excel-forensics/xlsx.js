/* Excel Forensics: reads an .xlsx, .xlsm, .xls or .csv file in the browser and reports what a
   forensic reader would want to know: document properties, hidden parts, leftovers from
   editing, repeated runs of numbers, and columns whose numbers or formulas look unusual.
   No libraries. Loads in Node (18+) for testing: require("./xlsx.js").analyze(bytes, name). */
var ExcelForensics = (function () {
  "use strict";
  var VERSION = "1.1";
  var MAX_PART = 250e6;        // largest XML part that is unpacked, in bytes
  var MAX_CELLS = 1500000;     // cells kept in memory for the whole workbook
  var KEEP_PART = 3e6;         // parts up to this size can be opened on the page
  var KEEP_TOTAL = 40e6;       // and all of them together
  var MAX_RUN_NUMBERS = 700000;

  function u16(b, i) { return b[i] | (b[i + 1] << 8); }
  function u32(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 16777216; }
  function u64(b, i) { return u32(b, i) + u32(b, i + 4) * 4294967296; }
  function utf8(b) { return new TextDecoder("utf-8").decode(b); }
  function decode(b, label) { try { return new TextDecoder(label).decode(b); } catch (e) { return new TextDecoder("windows-1252").decode(b); } }
  // XML and text parts are UTF-8 unless they start with a UTF-16 byte order mark
  function textOf(b) { return b.length > 1 && b[0] === 0xff && b[1] === 0xfe ? decode(b, "utf-16le") : b.length > 1 && b[0] === 0xfe && b[1] === 0xff ? decode(b, "utf-16be") : utf8(b); }
  function clip(s, n) { s = String(s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; }
  function colName(c) { var s = ""; c++; while (c > 0) { var m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = (c - m - 1) / 26; } return s; }
  function colIndex(s) { var c = 0, i; for (i = 0; i < s.length; i++) c = c * 26 + s.charCodeAt(i) - 64; return c - 1; }
  function ref(r, c) { return colName(c) + (r + 1); }
  function span(col, r0, r1) { return colName(col) + (r0 + 1) + (r1 > r0 ? ":" + colName(col) + (r1 + 1) : ""); }
  function plural(n, w, ws) { return n + " " + (n === 1 ? w : ws || w + "s"); }
  function list(a, n, sep) { return a.slice(0, n).join(sep || ", ") + (a.length > n ? (sep || ", ") + "and " + (a.length - n) + " more" : ""); }
  function isTrue(v) { return v === "1" || v === "true" || v === "on"; }
  function compress(a) {       // 3, 4, 5, 9 -> "3–5, 9"
    var out = [], i, s = a[0], p = a[0];
    for (i = 1; i <= a.length; i++) { if (a[i] === p + 1) { p = a[i]; continue; } out.push(s === p ? s : s + "–" + p); s = p = a[i]; }
    return list(out, 20);
  }

  /* ---------- zip ---------- */
  async function inflate(d, cap) {
    if (typeof DecompressionStream === "undefined") throw new Error("This browser can't unpack zip files (no DecompressionStream).");
    var rd = new Blob([d]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader(), chunks = [], n = 0, x, out, p = 0;
    for (;;) { x = await rd.read(); if (x.done) break; n += x.value.length; if (n > cap) { try { await rd.cancel(); } catch (e) { /* already closed */ } throw new Error("too large"); } chunks.push(x.value); }
    if (chunks.length === 1) return chunks[0];
    out = new Uint8Array(n); chunks.forEach(function (c) { out.set(c, p); p += c.length; }); return out;
  }
  function dosDate(d, t) {
    var two = function (x) { return ("0" + x).slice(-2); };
    return (1980 + (d >> 9)) + "-" + two((d >> 5) & 15) + "-" + two(d & 31) + " " + two(t >> 11) + ":" + two((t >> 5) & 63) + ":" + two((t & 31) * 2);
  }
  function zipList(b) {
    var e = b.length - 22, lim = Math.max(0, b.length - 22 - 65536), out = [], i, p, n, size, shift = 0, end;
    while (e >= lim && u32(b, e) !== 0x06054b50) e--;
    if (e < lim) throw new Error("no zip directory");
    n = u16(b, e + 10); size = u32(b, e + 12); p = u32(b, e + 16); end = e;
    if ((n === 0xffff || size === 0xffffffff || p === 0xffffffff) && e >= 20 && u32(b, e - 20) === 0x07064b50) {      // zip64
      var q = u64(b, e - 12);
      if (q + 56 <= b.length && u32(b, q) === 0x06064b50) { n = u64(b, q + 32); size = u64(b, q + 40); p = u64(b, q + 48); end = q; }
    }
    // bytes in front of the zip move every offset by the same amount
    if ((p + 4 > b.length || u32(b, p) !== 0x02014b50) && end - size >= 0 && u32(b, end - size) === 0x02014b50) { shift = end - size - p; p = end - size; }
    for (i = 0; i < n && p + 46 <= b.length && u32(b, p) === 0x02014b50; i++) {
      var nl = u16(b, p + 28), xl = u16(b, p + 30), cl = u16(b, p + 32), flags = u16(b, p + 8);
      var o = { name: utf8(b.subarray(p + 46, p + 46 + nl)).replace(/\\/g, "/").replace(/^\/+/, ""), method: u16(b, p + 10), packed: u32(b, p + 20), size: u32(b, p + 24), at: u32(b, p + 42), date: dosDate(u16(b, p + 14), u16(b, p + 12)), locked: !!(flags & 1) };
      var x = p + 46 + nl, xe = x + xl;
      while (x + 4 <= xe) {                 // zip64 sizes sit in an extra field
        var id = u16(b, x), len = u16(b, x + 2), y = x + 4;
        if (id === 1) {
          if (o.size === 0xffffffff && y + 8 <= xe) { o.size = u64(b, y); y += 8; }
          if (o.packed === 0xffffffff && y + 8 <= xe) { o.packed = u64(b, y); y += 8; }
          if (o.at === 0xffffffff && y + 8 <= xe) { o.at = u64(b, y); }
        }
        x += 4 + len;
      }
      o.at += shift;
      if (!/\/$/.test(o.name)) out.push(o);
      p += 46 + nl + xl + cl;
    }
    if (!out.length && n) throw new Error("zip directory is damaged");
    return out;
  }
  async function zipRead(b, e, cap) {
    var p = e.at; if (p + 30 > b.length || u32(b, p) !== 0x04034b50) throw new Error("bad entry");
    if (e.locked) throw new Error("encrypted");
    var s = p + 30 + u16(b, p + 26) + u16(b, p + 28), d = b.subarray(s, s + e.packed);
    if (e.method === 0) return d;
    if (e.method !== 8) throw new Error("unknown compression");
    return inflate(d, Math.min(cap, e.size));          // a part that unpacks to more than the zip directory says is refused
  }

  /* ---------- XML: a small reader that keeps names without their prefix ---------- */
  var ENT = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
  function unesc(s) {
    if (s.indexOf("&") < 0) return s;
    return s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, function (m, k) {
      if (k[0] !== "#") return ENT[k] || m;
      var n = k[1] === "x" ? parseInt(k.slice(2), 16) : +k.slice(1);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    });
  }
  // the text between two tags: line ends become \n as in any XML reader, CDATA sections are unwrapped, entities are decoded
  function content(raw) {
    if (raw.indexOf("\r") >= 0) raw = raw.replace(/\r\n?/g, "\n");
    if (raw.indexOf("<![CDATA[") < 0) return unesc(raw);
    var out = "", p = 0, a, b;
    while ((a = raw.indexOf("<![CDATA[", p)) >= 0) { b = raw.indexOf("]]>", a); if (b < 0) b = raw.length; out += unesc(raw.slice(p, a)) + raw.slice(a + 9, b); p = b + 3; }
    return out + unesc(raw.slice(p));
  }
  // Excel writes control characters in text as _x000D_
  function unx(s) { return s.indexOf("_x") < 0 ? s : s.replace(/_x([0-9A-Fa-f]{4})_/g, function (m, h) { return String.fromCharCode(parseInt(h, 16)); }); }
  /* The readers below go through the text once. Damaged XML (a tag or a comment that is never closed, repeated thousands
     of times) must not make them search the same text again and again, so nothing here retries from a later start. */
  // every open…close stretch replaced by fn(inside). A stretch that never closes takes the rest of the text
  function spans(s, open, close, fn) {
    var i = s.indexOf(open); if (i < 0) return s;
    var out = "", p = 0, e;
    while (i >= 0) { out += s.slice(p, i); e = s.indexOf(close, i + open.length); if (e < 0) { p = s.length; break; } out += fn(s.slice(i + open.length, e)); p = e + close.length; i = s.indexOf(open, p); }
    return out + s.slice(p);
  }
  function none() { return ""; }
  // the attributes inside a start tag, read from one equals sign to the next
  function attrsInto(str, a) {
    var p = 0, e, q, n0, n1, end, ch;
    while ((e = str.indexOf("=", p)) >= 0) {
      n1 = e; while (n1 > p && str.charCodeAt(n1 - 1) <= 32) n1--;
      n0 = n1; while (n0 > p && str.charCodeAt(n0 - 1) > 32) n0--;
      q = e + 1; while (q < str.length && str.charCodeAt(q) <= 32) q++;
      ch = str[q];
      if (n0 === n1 || (ch !== "\"" && ch !== "'")) { p = e + 1; continue; }
      end = str.indexOf(ch, q + 1); if (end < 0) return;
      a[str.slice(n0, n1).replace(/^.*:/, "")] = unesc(str.slice(q + 1, end)); p = end + 1;
    }
  }
  /* fn(attributes, content, start, end) for each <tag>…</tag> or <tag/> in s, with or without a prefix. content is null for
     an empty tag. Stops when fn returns false, and at a tag that is never closed. */
  var OPEN = {};
  function each(s, tag, fn) {
    var re = OPEN[tag] || (OPEN[tag] = new RegExp("<((?:\\w+:)?)" + tag + "(?=[\\s>/])", "g")), m, a, b, close, e;
    re.lastIndex = 0;
    while ((m = re.exec(s))) {
      a = re.lastIndex; b = s.indexOf(">", a); if (b < 0) return;
      if (s.charCodeAt(b - 1) === 47) { if (fn(s.slice(a, b - 1), null, m.index, b + 1) === false) return; re.lastIndex = b + 1; continue; }
      close = "</" + m[1] + tag + ">"; e = s.indexOf(close, b + 1); if (e < 0) return;
      if (fn(s.slice(a, b), s.slice(b + 1, e), m.index, e + close.length) === false) return;
      re.lastIndex = e + close.length;
    }
  }
  function first(s, tag) { var out = null; each(s, tag, function (a, c) { out = [a, c]; return false; }); return out; }
  function xml(s) {
    var root = { n: "", a: {}, c: [], t: "" }, stack = [root], p = 0, re = /<(\/?)([^\s>\/!?]+)([^>]*?)(\/?)>/g, m;
    if (s.indexOf("\r") >= 0) s = s.replace(/\r\n?/g, "\n");
    s = spans(s, "<![CDATA[", "]]>", function (t) { return t.replace(/&/g, "&amp;").replace(/</g, "&lt;"); });
    s = spans(spans(spans(s, "<!--", "-->", none), "<?", "?>", none), "<!DOCTYPE", ">", none);
    s = s.slice(0, s.lastIndexOf(">") + 1);                 // nothing after the last > can be a tag
    while ((m = re.exec(s))) {
      var top = stack[stack.length - 1];
      if (m.index > p) top.t += unesc(s.slice(p, m.index));
      p = re.lastIndex;
      var name = m[2].replace(/^.*:/, "");
      if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
      var node = { n: name, a: {}, c: [], t: "" };
      if (m[3]) attrsInto(m[3], node.a);
      top.c.push(node); if (!m[4] && stack.length < 2000) stack.push(node);
    }
    return root;
  }
  function parse(s) { try { return s ? xml(s) : null; } catch (e) { return null; } }
  function kids(n, name) { return n ? n.c.filter(function (c) { return c.n === name; }) : []; }
  function kid(n, name) { if (!n) return null; for (var i = 0; i < n.c.length; i++) if (n.c[i].n === name) return n.c[i]; return null; }
  function find(n, name) {     // every descendant with this name, in document order
    var out = [], stack = n ? [n] : [], x, i;
    while (stack.length) { x = stack.pop(); if (x !== n && x.n === name) out.push(x); for (i = x.c.length - 1; i >= 0; i--) stack.push(x.c[i]); }
    return out;
  }
  function text(n) {            // all text under a node
    if (!n) return ""; var s = n.t, stack = n.c.slice().reverse(), x, i;
    while (stack.length) { x = stack.pop(); s += x.t; for (i = x.c.length - 1; i >= 0; i--) stack.push(x.c[i]); }
    return s;
  }
  // the text of a string item: its <t> runs, without phonetic guides (rPh) and without the white space between tags
  function runText(n) {
    if (!n) return ""; var s = "", stack = n.c.slice().reverse(), x, i;
    while (stack.length) { x = stack.pop(); if (x.n === "rPh" || x.n === "phoneticPr") continue; if (x.n === "t") { s += x.t; continue; } for (i = x.c.length - 1; i >= 0; i--) stack.push(x.c[i]); }
    return unx(s);
  }
  // the same from a raw piece of XML, for the shared strings and inline strings
  function runTextRaw(x) {
    var s = "";
    if (x.indexOf("rPh") >= 0) { var kept = "", p = 0; each(x, "rPh", function (a, c, from, to) { kept += x.slice(p, from); p = to; }); x = kept + x.slice(p); }
    each(x, "t", function (a, c) { if (c) s += content(c); });
    return unx(s);
  }
  function attr(s, name) {      // one attribute from the inside of a start tag
    var i = s.indexOf(name + "=\""), q = "\"";
    while (i > 0 && s.charCodeAt(i - 1) > 32 && s[i - 1] !== ":") i = s.indexOf(name + "=\"", i + 1);
    if (i < 0) { i = s.indexOf(name + "='"); q = "'"; while (i > 0 && s.charCodeAt(i - 1) > 32 && s[i - 1] !== ":") i = s.indexOf(name + "='", i + 1); }
    if (i < 0) {                 // spaces around the equals sign: rare, so the slower way is fine
      if (s.indexOf(" =") < 0 && s.indexOf("= ") < 0) return undefined;
      var m = new RegExp("(?:^|[\\s:])" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')").exec(s);
      return m ? (m[1] !== undefined ? m[1] : m[2]) : undefined;
    }
    var a = i + name.length + 2, e = s.indexOf(q, a);
    return e < 0 ? undefined : s.slice(a, e);
  }

  /* ---------- statistics and number text ---------- */
  function lgamma(x) { var c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5], y = x, t = x + 5.5, s = 1.000000000190015, j; t -= (x + 0.5) * Math.log(t); for (j = 0; j < 6; j++) s += c[j] / ++y; return -t + Math.log(2.5066282746310005 * s / x); }
  function chi2p(x, k) {      // upper tail of chi-square
    var a = k / 2, z = x / 2, i; if (z <= 0) return 1;
    if (z < a + 1) { var s = 1 / a, d = s, n = a; for (i = 0; i < 500; i++) { d *= z / ++n; s += d; if (Math.abs(d) < Math.abs(s) * 1e-12) break; } return 1 - s * Math.exp(-z + a * Math.log(z) - lgamma(a)); }
    var b = z + 1 - a, c = 1e300, dd = 1 / b, h = dd; for (i = 1; i < 500; i++) { var an = -i * (i - a); b += 2; dd = an * dd + b; if (Math.abs(dd) < 1e-300) dd = 1e-300; c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300; dd = 1 / dd; var del = dd * c; h *= del; if (Math.abs(del - 1) < 1e-12) break; }
    return Math.exp(-z + a * Math.log(z) - lgamma(a)) * h;
  }
  function pText(p) { return p < 1e-6 ? "p < .000001" : p < 0.001 ? "p = " + p.toExponential(1) : "p = " + p.toFixed(3).replace(/^0/, ""); }
  // 1.073725E-2 -> 0.01073725, so that decimals can be counted
  function plainNumber(raw) {
    var m = /^(-?)(\d*)\.?(\d*)[eE]([-+]?\d+)$/.exec(raw); if (!m) return raw;
    var digits = m[2] + m[3], point = m[2].length + (+m[4]);
    if (point > 40 || point < -40) return raw;
    if (point <= 0) digits = new Array(1 - point).join("0") + "0" + digits, point = 1;
    else if (point > digits.length) digits += new Array(point - digits.length + 1).join("0");
    var out = digits.slice(0, point).replace(/^0+(?=\d)/, "") + (point < digits.length ? "." + digits.slice(point).replace(/0+$/, "") : "");
    return m[1] + out.replace(/\.$/, "");
  }
  // Excel and other programs write some numbers with binary rounding noise (73.59999999999999 for 73.6). Read those as the short form
  // Programs other than Excel also write 261.0 for 261; the zeros at the end are dropped so that equal numbers read the same
  function tidy(raw) {
    var s = raw;
    if (raw.length >= 16 && raw.replace(/[-.]/g, "").replace(/^0+/, "").replace(/e.*$/i, "").length >= 16) s = String(+(+raw).toPrecision(15));
    if (s.indexOf("E") >= 0 || s.indexOf("e") >= 0) s = plainNumber(s);
    if (s.indexOf(".") >= 0 && !/e/i.test(s)) { var c = s.charCodeAt(s.length - 1); if (c === 48 || c === 46) s = s.replace(/0+$/, "").replace(/\.$/, ""); }
    if (s.charCodeAt(0) === 43) s = s.slice(1);
    return s === "-0" ? "0" : s;
  }
  function decimals(raw) { if (/e/i.test(raw)) return -1; var i = raw.indexOf("."); return i < 0 ? 0 : raw.length - i - 1; }
  function serialDate(v, d1904) { var d = new Date(Math.round((v + (d1904 ? 1462 : 0) - 25569) * 86400000)); return isNaN(d) ? String(v) : d.toISOString().replace("T", " ").replace(/\.000Z$/, "").replace(/ 00:00:00$/, ""); }
  function most(a, f) { var m = -Infinity, i; for (i = 0; i < a.length; i++) { var v = f ? f(a[i]) : a[i]; if (v > m) m = v; } return m; }
  function log2(x) { return Math.log(x) / Math.LN2; }
  function isDateFmt(id, code) {         // a format code stored in the file overrides the built-in meaning of its number
    if (code === undefined || code === null) return (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58);
    code = code.replace(/"[^"]*"|\[[^\]]*\]|\\.|_.|\*./g, "");
    return /[dmyhs]/i.test(code) && !/general/i.test(code);
  }

  /* ---------- formulas ---------- */
  // A1 references rewritten relative to the cell, so that a formula filled down a column reads the same in every row
  // whole columns (B:B) and whole rows (7:8) move with the cell too
  var REF_RE = /"[^"]*"|'[^']*'!|(\$?)([A-Z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])|(\$?)([A-Z]{1,3}):(\$?)([A-Z]{1,3})(?![A-Za-z0-9_(!$:])|(\$?)(\d+):(\$?)(\d+)(?![A-Za-z0-9_.])/g;
  function refEdit(f, cell, cols, rows) {
    return f.replace(REF_RE, function (m, d1, col, d2, row, e1, c1, e2, c2, g1, r1, g2, r2, at, all) {
      if (col === undefined && c1 === undefined && r1 === undefined) return m;
      if (at > 0 && /[A-Za-z0-9_.\]\[]/.test(all[at - 1])) return m;          // part of a name, or a column name inside a table reference
      return col !== undefined ? cell(d1, col, d2, row) : c1 !== undefined ? cols(e1, c1, e2, c2) : rows(g1, r1, g2, r2);
    });
  }
  function relative(f, r, c) {
    var C = function (d, col) { return d ? "C" + col : "C[" + (colIndex(col) - c) + "]"; }, Rw = function (d, row) { return d ? "R" + row : "R[" + (+row - 1 - r) + "]"; };
    return refEdit(f, function (d1, col, d2, row) { return C(d1, col) + Rw(d2, row); }, function (e1, c1, e2, c2) { return C(e1, c1) + ":" + C(e2, c2); }, function (g1, r1, g2, r2) { return Rw(g1, r1) + ":" + Rw(g2, r2); });
  }
  // the text of a shared formula in another cell of its group
  function shifted(f, dr, dc) {
    var bad = false, C = function (d, col) { var k = d ? colIndex(col) : colIndex(col) + dc; if (k < 0) bad = true; return d + colName(Math.max(k, 0)); }, Rw = function (d, row) { var k = d ? +row : +row + dr; if (k < 1) bad = true; return d + Math.max(k, 1); };
    return refEdit(f, function (d1, col, d2, row) { bad = false; var t = C(d1, col) + Rw(d2, row); return bad ? "#REF!" : t; }, function (e1, c1, e2, c2) { bad = false; var t = C(e1, c1) + ":" + C(e2, c2); return bad ? "#REF!" : t; }, function (g1, r1, g2, r2) { bad = false; var t = Rw(g1, r1) + ":" + Rw(g2, r2); return bad ? "#REF!" : t; });
  }
  function formulaText(c) { return c.f !== undefined && c.f !== null ? c.f : c.m ? shifted(c.m.f, c.r - c.m.r, c.c - c.m.c) : ""; }
  // typed numbers inside a relative formula. Names, functions, text and references are passed over
  var LIT_RE = /"[^"]*"|'[^']*'!|C\[-?\d+\](?:R(?:\[-?\d+\]|\d+))?|C[A-Z]{1,3}R(?:\[-?\d+\]|\d+)|R\[-?\d+\]|[A-Za-z_\\][A-Za-z0-9_.]*|(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+)/g;
  function skeleton(fr) { var lits = []; return { form: fr.replace(LIT_RE, function (m, num) { if (num === undefined) return m; lits.push(num); return "#"; }), lits: lits }; }

  /* ---------- old Excel files: the OLE container ---------- */
  function oleOpen(b) {
    var ssz = 1 << u16(b, 30), msz = 1 << u16(b, 32), dirStart = u32(b, 48), cutoff = u32(b, 56), miniStart = u32(b, 60), difStart = u32(b, 68), nDif = u32(b, 72);
    if (ssz !== 512 && ssz !== 4096) throw new Error("bad sector size");
    var maxSec = Math.floor(b.length / ssz), fatSecs = [], i, fat = [], k;
    for (i = 0; i < 109; i++) { k = u32(b, 76 + 4 * i); if (k < 0xfffffffc) fatSecs.push(k); }
    var d = difStart, guard = 0;
    while (d < 0xfffffffc && guard++ < nDif + 2 && (d + 2) * ssz <= b.length) { for (i = 0; i < ssz / 4 - 1; i++) { k = u32(b, (d + 1) * ssz + 4 * i); if (k < 0xfffffffc) fatSecs.push(k); } d = u32(b, (d + 2) * ssz - 4); }
    fatSecs.forEach(function (s) { if ((s + 2) * ssz > b.length) return; for (var j = 0; j < ssz / 4; j++) fat.push(u32(b, (s + 1) * ssz + 4 * j)); });
    function chain(start, size) {
      var parts = [], s = start, n = 0, total = 0;
      while (s < 0xfffffffc && n++ <= maxSec && (s + 1) * ssz < b.length) { parts.push(b.subarray((s + 1) * ssz, Math.min(b.length, (s + 2) * ssz))); total += ssz; if (size !== undefined && total >= size) break; s = fat[s]; if (s === undefined) break; }
      return join(parts, size);
    }
    function join(parts, size) { var n = 0, p = 0; parts.forEach(function (x) { n += x.length; }); var out = new Uint8Array(n); parts.forEach(function (x) { out.set(x, p); p += x.length; }); return size !== undefined && size < n ? out.subarray(0, size) : out; }
    var dir = chain(dirStart), entries = [], root = null;
    for (i = 0; i + 128 <= dir.length; i += 128) {
      var nl = u16(dir, i + 64), type = dir[i + 66]; if (!type || nl < 2 || nl > 64) continue;
      var e = { name: decode(dir.subarray(i, i + nl - 2), "utf-16le"), type: type, start: u32(dir, i + 116), size: u32(dir, i + 120), clsid: dir.subarray(i + 80, i + 96), created: fileTime(dir, i + 100), modified: fileTime(dir, i + 108) };
      if (type === 5) root = e; entries.push(e);
    }
    var mini = root ? chain(root.start, root.size) : new Uint8Array(0), mfat = [], mf = chain(miniStart);
    for (i = 0; i + 4 <= mf.length; i += 4) mfat.push(u32(mf, i));
    function read(e) {
      if (e.type !== 2) return new Uint8Array(0);
      if (e.size >= cutoff) return chain(e.start, e.size);
      var parts = [], s = e.start, n = 0;
      while (s < 0xfffffffc && n++ <= mfat.length && (s + 1) * msz <= mini.length) { parts.push(mini.subarray(s * msz, (s + 1) * msz)); s = mfat[s]; if (s === undefined) break; }
      return join(parts, e.size);
    }
    return { entries: entries, root: root, read: read, get: function (name) { for (var j = 0; j < entries.length; j++) if (entries[j].type === 2 && entries[j].name.toLowerCase() === name.toLowerCase()) return entries[j]; return null; } };
  }
  function fileTime(b, i) {      // 100-nanosecond steps since 1601, as text
    var v = u32(b, i) + u32(b, i + 4) * 4294967296; if (!v) return "";
    var d = new Date(v / 10000 - 11644473600000); return isNaN(d) || d.getUTCFullYear() < 1900 || d.getUTCFullYear() > 2200 ? "" : d.toISOString().replace(/\.\d+Z$/, "Z");
  }
  var CODEPAGE = { 437: "ibm866", 874: "windows-874", 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5", 1200: "utf-16le", 1250: "windows-1250", 1251: "windows-1251", 1252: "windows-1252", 1253: "windows-1253", 1254: "windows-1254", 1255: "windows-1255", 1256: "windows-1256", 1257: "windows-1257", 1258: "windows-1258", 10000: "macintosh", 20127: "utf-8", 28591: "windows-1252", 65001: "utf-8", 32768: "macintosh", 32769: "windows-1252" };
  // a property set stream (SummaryInformation or DocumentSummaryInformation): id -> value
  function propertySet(b) {
    var out = {}, sets, off, n, i, cp = 1252;
    if (b.length < 48 || u16(b, 0) !== 0xfffe) return out;
    sets = u32(b, 24); if (!sets) return out;
    off = u32(b, 44); if (off + 8 > b.length) return out;
    n = Math.min(u32(b, off + 4), 500);
    function value(p, vec) {
      if (p + 4 > b.length) return undefined;
      var t = vec === undefined ? u32(b, p) : vec, q = vec === undefined ? p + 4 : p, len;
      if (t === 2) return (u16(b, q) << 16) >> 16;
      if (t === 3) return u32(b, q) | 0;
      if (t === 11) return u16(b, q) !== 0;
      if (t === 30) { len = u32(b, q); if (q + 4 + len > b.length) return undefined; return decode(b.subarray(q + 4, q + 4 + len), CODEPAGE[cp] || "windows-1252").replace(/\0+$/, ""); }
      if (t === 31) { len = u32(b, q) * 2; if (q + 4 + len > b.length) return undefined; return decode(b.subarray(q + 4, q + 4 + len), "utf-16le").replace(/\0+$/, ""); }
      if (t === 64) { var raw = u32(b, q) + u32(b, q + 4) * 4294967296; return { time: fileTime(b, q), span: raw / 1e7 }; }
      if (t === 0x101e || t === 0x101f) {
        var k = u32(b, q), items = [], at = q + 4, j;
        for (j = 0; j < k && j < 2000 && at + 4 <= b.length; j++) { len = u32(b, at) * (t === 0x101f ? 2 : 1); items.push(decode(b.subarray(at + 4, Math.min(b.length, at + 4 + len)), t === 0x101f ? "utf-16le" : CODEPAGE[cp] || "windows-1252").replace(/\0+$/, "")); at += 4 + len; if (t === 0x101f && at % 4) at += 4 - at % 4; }
        return items;
      }
      return undefined;
    }
    for (i = 0; i < n; i++) if (u32(b, off + 8 + 8 * i) === 1) { var c = value(off + u32(b, off + 12 + 8 * i)); if (typeof c === "number") cp = c & 0xffff; }
    for (i = 0; i < n; i++) { var id = u32(b, off + 8 + 8 * i), v = value(off + u32(b, off + 12 + 8 * i)); if (v !== undefined && id > 1) out[id] = v; }
    return out;
  }

  /* ---------- old Excel files: the workbook stream (BIFF5 and BIFF8) ---------- */
  var BIFF_ERR = { 0: "#NULL!", 7: "#DIV/0!", 15: "#VALUE!", 23: "#REF!", 29: "#NAME?", 36: "#NUM!", 42: "#N/A" };
  function newSheet(name, id, state, kind) { return { name: name, sheetId: id, state: state || "visible", kind: kind || "worksheet", path: "", cells: [], hiddenRows: [], hiddenCols: [], dim: "", active: "", topLeft: "", filter: "", filtered: 0, sort: "", merged: 0, validations: 0, conditional: 0, protected: false, tables: 0, frozen: false, blanks: [], blankCount: 0, arrays: [], rules: [], links: [] }; }
  function blank(S, r, c) { S.blankCount++; if (S.blanks.length < 100000) S.blanks.push(r * 16384 + c); }
  function readBiff(w, R, ctx) {
    var dv = new DataView(w.buffer, w.byteOffset, w.byteLength), p = 0, ver = 8, cp = 1252, sst = [], used = null, bounds = [], xfs = [], fmts = {}, locked = false, i;
    function str8(q, lenBytes, end) {            // a BIFF8 string with a length of one or two bytes
      var n = lenBytes === 1 ? w[q] : u16(w, q), fl = w[q + lenBytes], a = q + lenBytes + 1, runs = 0, ext = 0, s;
      if (fl & 8) { runs = u16(w, a); a += 2; } if (fl & 4) { ext = u32(w, a); a += 4; }
      if (fl & 1) { n = Math.max(0, Math.min(n, (end - a) >> 1)); s = decode(w.subarray(a, a + 2 * n), "utf-16le"); a += 2 * n; } else { n = Math.max(0, Math.min(n, end - a)); s = latin(w, a, n); a += n; }
      return { s: s, end: a + 4 * runs + ext };
    }
    function latin(b, a, n) { var s = "", k; for (k = 0; k < n; k++) s += String.fromCharCode(b[a + k]); return s; }
    function str5(q, lenBytes, end) { var n = lenBytes === 1 ? w[q] : u16(w, q), a = q + lenBytes; n = Math.max(0, Math.min(n, end - a)); return { s: decode(w.subarray(a, a + n), CODEPAGE[cp] || "windows-1252"), end: a + n }; }
    function str(q, lenBytes, end) { return ver >= 8 ? str8(q, lenBytes, end) : str5(q, lenBytes, end); }
    function rk(q) { var v = u32(w, q), x; if (v & 2) x = (v | 0) >> 2; else { var t = new DataView(new ArrayBuffer(8)); t.setUint32(4, v & 0xfffffffc, true); x = t.getFloat64(0, true); } return v & 1 ? x / 100 : x; }
    // text that runs on through CONTINUE records. Each continued piece of text starts with its own flag byte
    function chunked(first) {
      var chunks = [first], q = first.end, ci = 0, at = first.at;
      while (q + 4 <= w.length && u16(w, q) === 0x3c) { chunks.push({ at: q + 4, end: Math.min(w.length, q + 4 + u16(w, q + 2)) }); q += 4 + u16(w, q + 2); }
      function byte() { while (ci < chunks.length && at >= chunks[ci].end) { ci++; if (ci < chunks.length) at = chunks[ci].at; } return ci < chunks.length ? w[at++] : -1; }
      function skip(n) { while (n > 0 && ci < chunks.length) { var room = chunks[ci].end - at; if (room <= 0) { ci++; if (ci < chunks.length) at = chunks[ci].at; continue; } var take = Math.min(room, n); at += take; n -= take; } }
      function string() {
        var lo = byte(), hi = byte(); if (hi < 0) return null;
        var n = lo | (hi << 8), fl = byte(), runs = 0, ext = 0, codes = [], wide = fl & 1, j;
        if (fl & 8) { runs = byte(); runs |= byte() << 8; }
        if (fl & 4) { ext = byte(); ext |= byte() << 8; ext |= byte() << 16; ext += byte() * 16777216; }
        while (n > 0 && ci < chunks.length) {
          if (at >= chunks[ci].end) { ci++; if (ci >= chunks.length) break; at = chunks[ci].at; wide = w[at++] & 1; }
          var room = chunks[ci].end - at, take = Math.min(n, wide ? room >> 1 : room);
          if (wide) for (j = 0; j < take; j++) codes.push(w[at + 2 * j] | (w[at + 2 * j + 1] << 8)); else for (j = 0; j < take; j++) codes.push(w[at + j]);
          at += wide ? 2 * take : take; n -= take;
          if (take === 0) at = chunks[ci].end;
        }
        var s = ""; for (j = 0; j < codes.length; j += 8192) s += String.fromCharCode.apply(null, codes.slice(j, j + 8192));
        skip(4 * runs + ext);
        return s;
      }
      return { string: string, skip: skip, more: function () { return ci < chunks.length; } };
    }
    function readSst(first) { var rd = chunked(first), total = u32(w, first.at + 4), k, s; rd.skip(8); for (k = 0; k < total && rd.more(); k++) { s = rd.string(); if (s === null) break; sst.push(s); } }
    function longString(d, end) { var s = chunked({ at: d, end: end }).string(); return s === null ? "" : s; }
    // workbook globals
    while (p + 4 <= w.length) {
      var id = u16(w, p), len = u16(w, p + 2), d = p + 4, end = Math.min(w.length, d + len), o;
      if (id === 0x0809) { if (len >= 2) ver = u16(w, d) >= 0x0600 ? 8 : 5; }
      else if (id === 0x2f) { locked = true; }
      else if (id === 0x42) cp = u16(w, d);
      else if (id === 0x22) ctx.date1904 = u16(w, d) === 1;
      else if (id === 0x5c && !locked) { o = ver >= 8 ? str8(d, 2, end) : str5(d, 1, end); ctx.user = o.s.replace(/\s+$/, ""); }
      else if (id === 0x85 && !locked) { o = str(d + 6, 1, end); bounds.push({ at: u32(w, d), vis: w[d + 4] & 3, type: w[d + 5], name: o.s }); }
      else if (id === 0x85) bounds.push({ at: u32(w, d), vis: 0, type: 0, name: "" });
      else if (id === 0xfc && !locked) { try { readSst({ at: d, end: end }); } catch (x) { R.skipped.push("The list of text in the workbook could not be read completely."); ctx.partial = true; } }
      else if (id === 0x41e && !locked) { o = ver >= 8 ? str8(d + 2, 2, end) : str5(d + 2, 1, end); fmts[u16(w, d)] = o.s; }
      else if (id === 0xe0 && !locked) xfs.push(u16(w, d + 2));
      else if (id === 0x18 && !locked && ver >= 8 && len >= 15) {         // a defined name
        var fl = u16(w, d), n = w[d + 3], wide = w[d + 14] & 1, nm = wide ? decode(w.subarray(d + 15, Math.min(end, d + 15 + 2 * n)), "utf-16le") : latin(w, d + 15, Math.min(n, end - d - 15));
        var BUILT = ["Consolidate_Area", "Auto_Open", "Auto_Close", "Extract", "Database", "Criteria", "Print_Area", "Print_Titles", "Recorder", "Data_Form", "Auto_Activate", "Auto_Deactivate", "Sheet_Title", "_FilterDatabase"];
        if (fl & 0x20) nm = "_xlnm." + (BUILT[nm.charCodeAt(0)] || "Builtin" + nm.charCodeAt(0));
        R.names.push({ name: nm, value: "(not read from .xls files)", hidden: !!(fl & 1), sheet: "", itab: u16(w, d + 8) });
      }
      else if (id === 0x1ae && !locked && ver >= 8 && len > 4 && u16(w, d + 2) !== 0x0401 && u16(w, d + 2) !== 0x3a01) {    // a link to another workbook
        o = str8(d + 2, 2, end); var path = o.s.replace(/^\x01\x01?/, "").replace(/\x01(.)/g, "$1:\\").replace(/\x02/g, "\\").replace(/\x03/g, "\\").replace(/\x04/g, "..\\").replace(/[\x00-\x1f]/g, "");
        if (path && path !== " ") R.links.push(clip(path, 300));
      }
      else if (id === 0x1c1 || id === 0x0d) { /* recalculation settings */ }
      else if (id === 0x0a) break;
      p = d + len;
    }
    R.workbook.biff = ver; R.workbook.codepage = cp; R.workbook.date1904 = !!ctx.date1904;
    if (locked) { R.workbook.locked = true; bounds.forEach(function (bd, k) { R.sheets.push(newSheet("Sheet " + (k + 1), k + 1, "visible", "worksheet")); }); return; }
    var dates = xfs.map(function (f) { return isDateFmt(f, fmts[f]); });
    used = new Uint8Array(sst.length);
    R.names.forEach(function (n) { if (n.itab && bounds[n.itab - 1]) n.sheet = bounds[n.itab - 1].name; delete n.itab; });
    bounds.forEach(function (bd, k) {
      var S = newSheet(bd.name, k + 1, bd.vis === 1 ? "hidden" : bd.vis === 2 ? "veryHidden" : "visible", bd.type === 0 ? "worksheet" : bd.type === 2 ? "chart" : bd.type === 1 ? "macro" : bd.type === 6 ? "module" : "other");
      R.sheets.push(S); if (bd.type !== 0 && bd.type !== 1) return;
      var q = bd.at, depth = 0, last = null, notes = 0, authors = {}, lastExp = "", pending = [], shr = {}, arr = {};
      if (q + 4 > w.length || u16(w, q) !== 0x0809) { R.skipped.push("The sheet " + bd.name + " could not be found in the file."); ctx.partial = true; return; }
      while (q + 4 <= w.length) {
        var id = u16(w, q), len = u16(w, q + 2), d = q + 4, end = Math.min(w.length, d + len), o = null, r = u16(w, d), c = u16(w, d + 2), xf = u16(w, d + 4), v, j;
        q = d + len;
        if (q > w.length) { R.skipped.push("The sheet " + clip(bd.name, 60) + " ends in the middle of a record, so its last cells may be missing."); ctx.partial = true; break; }
        if (id === 0x0809) { depth++; continue; }
        if (id === 0x0a) { if (--depth <= 0) break; continue; }
        if (depth > 1) continue;                                   // a chart placed on the sheet
        if (ctx.count >= MAX_CELLS) { S.truncated = true; break; }
        if (id === 0x203 && len >= 14) { v = dv.getFloat64(d + 6, true); o = isFinite(v) ? { r: r, c: c, s: xf, k: dates[xf] ? "d" : "n", v: v, raw: tidy(String(v)) } : { r: r, c: c, s: xf, k: "e", v: "#NUM!" }; }
        else if (id === 0x27e && len >= 10) { v = rk(d + 6); o = { r: r, c: c, s: xf, k: dates[xf] ? "d" : "n", v: v, raw: tidy(String(v)) }; }
        else if (id === 0xbd && len >= 6) { for (j = d + 4; j + 6 <= end - 2 && ctx.count < MAX_CELLS; j += 6, c++) { xf = u16(w, j); v = rk(j + 2); S.cells.push({ r: r, c: c, s: xf, k: dates[xf] ? "d" : "n", v: v, raw: tidy(String(v)) }); ctx.count++; } }
        else if (id === 0xfd && len >= 10) { j = u32(w, d + 6); if (j < used.length) used[j] = 1; o = { r: r, c: c, s: xf, k: "s", v: sst[j] === undefined ? "" : sst[j] }; }
        else if ((id === 0x204 || id === 0xd6) && len >= 8) { o = { r: r, c: c, s: xf, k: "s", v: str(d + 6, 2, end).s }; }
        else if (id === 0x205 && len >= 8) { o = w[d + 7] ? { r: r, c: c, s: xf, k: "e", v: BIFF_ERR[w[d + 6]] || "#ERR" } : { r: r, c: c, s: xf, k: "b", v: w[d + 6] === 1 }; }
        else if ((id === 0x06 || id === 0x206 || id === 0x406) && len >= 16) {
          o = { r: r, c: c, s: xf, fr: "" };
          if (u16(w, d + 12) === 0xffff) { var kind = w[d + 6]; if (kind === 0) { o.k = "s"; o.v = ""; last = o; } else if (kind === 1) { o.k = "b"; o.v = w[d + 8] === 1; } else if (kind === 2) { o.k = "e"; o.v = BIFF_ERR[w[d + 8]] || "#ERR"; } else { o.k = "s"; o.v = ""; } }
          else { v = dv.getFloat64(d + 6, true); if (isFinite(v)) { o.k = dates[xf] ? "d" : "n"; o.v = v; o.raw = tidy(String(v)); } else { o.k = "e"; o.v = "#NUM!"; } }
          var fx = ver >= 8 && id === 0x06 && len >= 22 ? biffFormula(w, d + 22, Math.min(end, d + 22 + u16(w, d + 20)), r, c) : null;
          if (fx && fx.exp) { o.f = ""; o.fr = "?"; o.exp = fx.exp; lastExp = fx.exp; pending.push(o); }
          else if (fx) { o.f = fx.text; o.fr = fx.form; } else { o.f = ""; o.fr = "?"; }
        }
        else if (id === 0x4bc && len >= 10 && lastExp) shr[lastExp] = [d + 10, Math.min(end, d + 10 + u16(w, d + 8))];      // the text of a group of formulas that share it
        else if ((id === 0x221 || id === 0x236) && lastExp) arr[lastExp] = 1;
        else if (id === 0x207 && last) { last.v = ver >= 8 ? longString(d, end) : str(d, 2, end).s; last = null; }
        else if (id === 0x201) blank(S, r, c);
        else if (id === 0xbe) { for (j = d + 4; j + 2 <= end - 2; j += 2, c++) blank(S, r, c); }
        else if (id === 0x208 && len >= 16) { if (u16(w, d + 12) & 0x20) S.hiddenRows.push(r + 1); }
        else if (id === 0x7d && len >= 10) { if (u16(w, d + 8) & 1) { var c1 = Math.min(u16(w, d + 2), 255); S.hiddenCols.push(colName(r) + (c1 !== r ? ":" + colName(c1) : "")); } }
        else if (id === 0x200 && len >= 14 && ver >= 8) { var r1 = u32(w, d + 4), cA = u16(w, d + 8), cB = u16(w, d + 10); if (r1 > u32(w, d) && cB > cA) S.dim = ref(u32(w, d), cA) + ":" + ref(r1 - 1, cB - 1); }
        else if (id === 0x1d && len >= 9) S.active = ref(u16(w, d + 1), u16(w, d + 3));
        else if (id === 0x23e && len >= 2) S.frozen = !!(u16(w, d) & 8);
        else if (id === 0x9d) S.filter = "yes";
        else if (id === 0x9b) S.filtered = 1;
        else if (id === 0x12 && len >= 2) S.protected = u16(w, d) === 1;
        else if (id === 0xe5 && len >= 2) S.merged += u16(w, d);
        else if (id === 0x1b0) S.conditional++;
        else if (id === 0x1be) S.validations++;
        else if (id === 0x1c && ver >= 8 && len >= 10) { notes++; o = str8(d + 8, 2, end); if (o.s.trim()) authors[o.s.trim()] = 1; o = null; }
        if (o) { S.cells.push(o); ctx.count++; }
      }
      pending.forEach(function (o) {
        var g = shr[o.exp], fx = g ? biffFormula(w, g[0], g[1], o.r, o.c) : null;
        if (fx && !fx.exp) { o.f = fx.text; o.fr = fx.form; } else { o.fr = (arr[o.exp] ? "array:" : "shared:") + o.exp; if (arr[o.exp]) o.arr = 1; }
        delete o.exp;
      });
      if (S.cells.some(function (o) { return o.fr === "?"; })) S.opaque = true;
      if (notes) R.comments.push({ part: "sheet " + bd.name, sheet: bd.name, authors: Object.keys(authors), n: notes, sample: [] });
    });
    sst.forEach(function (s, k) { if (!used[k] && s.trim() !== "") R.orphans.push(clip(s, 200)); });
  }
  // A BIFF8 formula as text, and in a form that is the same in every row of a filled column.
  // Only the common tokens are decoded; anything else gives null and the formula is treated as unreadable.
  var BIFF_FN = { 0: ["COUNT", -1], 1: ["IF", -1], 2: ["ISNA", 1], 3: ["ISERROR", 1], 4: ["SUM", -1], 5: ["AVERAGE", -1], 6: ["MIN", -1], 7: ["MAX", -1], 8: ["ROW", -1], 9: ["COLUMN", -1], 10: ["NA", 0], 12: ["STDEV", -1], 15: ["SIN", 1], 16: ["COS", 1], 17: ["TAN", 1], 19: ["PI", 0], 20: ["SQRT", 1], 21: ["EXP", 1], 22: ["LN", 1], 23: ["LOG10", 1], 24: ["ABS", 1], 25: ["INT", 1], 26: ["SIGN", 1], 27: ["ROUND", 2], 28: ["LOOKUP", -1], 29: ["INDEX", -1], 30: ["REPT", 2], 31: ["MID", 3], 32: ["LEN", 1], 33: ["VALUE", 1], 34: ["TRUE", 0], 35: ["FALSE", 0], 36: ["AND", -1], 37: ["OR", -1], 38: ["NOT", 1], 39: ["MOD", 2], 46: ["VAR", -1], 48: ["TEXT", 2], 63: ["RAND", 0], 64: ["MATCH", -1], 65: ["DATE", 3], 67: ["DAY", 1], 68: ["MONTH", 1], 69: ["YEAR", 1], 70: ["WEEKDAY", -1], 97: ["ATAN2", 2], 100: ["CHOOSE", -1], 101: ["HLOOKUP", -1], 102: ["VLOOKUP", -1], 105: ["ISREF", 1], 109: ["LOG", -1], 111: ["CHAR", 1], 112: ["LOWER", 1], 113: ["UPPER", 1], 115: ["LEFT", -1], 116: ["RIGHT", -1], 117: ["EXACT", 2], 118: ["TRIM", 1], 120: ["SUBSTITUTE", -1], 124: ["FIND", -1], 126: ["ISERR", 1], 127: ["ISTEXT", 1], 128: ["ISNUMBER", 1], 129: ["ISBLANK", 1], 130: ["T", 1], 131: ["N", 1], 140: ["DATEVALUE", 1], 148: ["INDIRECT", -1], 169: ["COUNTA", -1], 183: ["PRODUCT", -1], 184: ["FACT", 1], 193: ["STDEVP", -1], 194: ["VARP", -1], 197: ["TRUNC", -1], 198: ["ISLOGICAL", 1], 212: ["ROUNDUP", 2], 213: ["ROUNDDOWN", 2], 216: ["RANK", -1], 221: ["TODAY", 0], 227: ["MEDIAN", -1], 228: ["SUMPRODUCT", -1], 247: ["DB", -1], 269: ["AVEDEV", -1], 271: ["GAMMALN", 1], 285: ["FLOOR", 2], 288: ["CEILING", 2], 293: ["NORMDIST", 4], 294: ["NORMSDIST", 1], 295: ["NORMINV", 3], 296: ["NORMSINV", 1], 297: ["STANDARDIZE", 3], 303: ["SUMXMY2", 2], 307: ["CORREL", 2], 311: ["INTERCEPT", 2], 312: ["PEARSON", 2], 313: ["RSQ", 2], 315: ["SLOPE", 2], 316: ["TTEST", 4], 318: ["DEVSQ", -1], 319: ["GEOMEAN", -1], 321: ["SUMSQ", -1], 325: ["LARGE", 2], 326: ["SMALL", 2], 327: ["QUARTILE", 2], 328: ["PERCENTILE", 2], 330: ["MODE", -1], 336: ["CONCATENATE", -1], 337: ["POWER", 2], 342: ["RADIANS", 1], 343: ["DEGREES", 1], 344: ["SUBTOTAL", -1], 345: ["SUMIF", -1], 346: ["COUNTIF", 2], 347: ["COUNTBLANK", 1], 361: ["AVERAGEA", -1], 362: ["MAXA", -1], 363: ["MINA", -1] };
  var BIFF_OP = { 3: "+", 4: "-", 5: "*", 6: "/", 7: "^", 8: "&", 9: "<", 10: "<=", 11: "=", 12: ">=", 13: ">", 14: "<>" };
  function biffFormula(w, p, end, row, col) {
    var text = [], form = [], dv = null, guard = 0;
    function push(t, f) { text.push(t); form.push(f === undefined ? t : f); }
    function cellRef(r, cf, relOffsets) {          // row, column with flags -> [A1 text, relative form]
      var cRel = cf & 0x4000, rRel = cf & 0x8000, c = cf & 0xff, rr = r, cc = c;
      if (relOffsets) { if (rRel) rr = (row + ((r << 16) >> 16)) & 0xffff; if (cRel) cc = (col + ((c << 24) >> 24)) & 0xff; }
      return [(cRel ? "" : "$") + colName(cc) + (rRel ? "" : "$") + (rr + 1), (cRel ? "C[" + (cc - col) + "]" : "C" + colName(cc)) + (rRel ? "R[" + (rr - row) + "]" : "R" + (rr + 1))];
    }
    function binary(op) { if (text.length < 2) return false; var b = text.pop(), a = text.pop(), fb = form.pop(), fa = form.pop(); push(a + op + b, fa + op + fb); return true; }
    function call(name, n) { if (text.length < n) return false; var a = n ? text.splice(text.length - n, n) : [], f = n ? form.splice(form.length - n, n) : []; push(name + "(" + a.join(",") + ")", name + "(" + f.join(",") + ")"); return true; }
    while (p < end) {
      if (guard++ > 4000) return null;
      var t = w[p++], base = t >= 0x20 ? (t & 0x1f) | 0x20 : t, a, b;
      if (t >= 3 && t <= 14) { if (!binary(BIFF_OP[t])) return null; }
      else if (t === 0x12 || t === 0x13) { if (!text.length) return null; a = text.pop(); b = form.pop(); push((t === 0x12 ? "+" : "-") + a, (t === 0x12 ? "+" : "-") + b); }
      else if (t === 0x14) { if (!text.length) return null; a = text.pop(); b = form.pop(); push(a + "%", b + "%"); }
      else if (t === 0x15) { if (!text.length) return null; a = text.pop(); b = form.pop(); push("(" + a + ")", "(" + b + ")"); }
      else if (t === 0x16) push("");
      else if (t === 0x17) { var n = w[p], wide = w[p + 1] & 1, s = wide ? decode(w.subarray(p + 2, p + 2 + 2 * n), "utf-16le") : decode(w.subarray(p + 2, p + 2 + n), "windows-1252"); p += 2 + (wide ? 2 * n : n); push("\"" + s.replace(/"/g, "\"\"") + "\""); }
      else if (t === 0x19) {                         // attributes: spacing, the short form of SUM, and jumps inside IF and CHOOSE
        var at = w[p], arg = u16(w, p + 1); p += 3;
        if (at & 0x04) p += 2 * (arg + 1);
        else if (at & 0x10) { if (!call("SUM", 1)) return null; }
      }
      else if (t === 0x1c) { push(BIFF_ERR[w[p]] || "#ERR"); p += 1; }
      else if (t === 0x1d) { push(w[p] ? "TRUE" : "FALSE"); p += 1; }
      else if (t === 0x1e) { push(String(u16(w, p))); p += 2; }
      else if (t === 0x1f) { dv = dv || new DataView(w.buffer, w.byteOffset, w.byteLength); push(tidy(String(dv.getFloat64(p, true)))); p += 8; }
      else if (base === 0x21) { a = BIFF_FN[u16(w, p)]; p += 2; if (!a || a[1] < 0 || !call(a[0], a[1])) return null; }
      else if (base === 0x22) { b = w[p] & 0x7f; a = u16(w, p + 1) & 0x8000 ? null : BIFF_FN[u16(w, p + 1)]; p += 3; if (!a || !call(a[0], b)) return null; }      // the high bit marks a macro command
      else if (base === 0x24) { a = cellRef(u16(w, p), u16(w, p + 2), false); p += 4; push(a[0], a[1]); }
      else if (base === 0x25) { a = cellRef(u16(w, p), u16(w, p + 4), false); b = cellRef(u16(w, p + 2), u16(w, p + 6), false); p += 8; push(a[0] + ":" + b[0], a[1] + ":" + b[1]); }
      else if (base === 0x2c) { a = cellRef(u16(w, p), u16(w, p + 2), true); p += 4; push(a[0], a[1]); }
      else if (base === 0x2d) { a = cellRef(u16(w, p), u16(w, p + 4), true); b = cellRef(u16(w, p + 2), u16(w, p + 6), true); p += 8; push(a[0] + ":" + b[0], a[1] + ":" + b[1]); }
      else if (t === 0x01 || t === 0x02) return { exp: u16(w, p) + "," + u16(w, p + 2) };      // one of a group of formulas that share their text, or part of an array or table
      else return null;
    }
    return text.length === 1 ? { text: text[0], form: form[0] } : null;
  }

  /* ---------- .xlsx and .xlsm: reading the parts ---------- */
  function dirOf(p) { var i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i + 1); }
  function resolve(base, target) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return target;
    var p = target[0] === "/" ? target : dirOf(base) + target, out = [];
    p.replace(/\\/g, "/").split("/").forEach(function (s) { if (s === "..") out.pop(); else if (s !== "." && s !== "") out.push(s); });
    return out.join("/");
  }
  function relsPath(p) { var i = p.lastIndexOf("/"); return p.slice(0, i + 1) + "_rels/" + p.slice(i + 1) + ".rels"; }
  function cellAt(s) { var m = /^\$?([A-Z]{1,3})\$?(\d+)$/.exec(s || ""); return m ? { r: +m[2] - 1, c: colIndex(m[1]) } : null; }
  function rangeOf(s) { var p = String(s || "").split(":"), a = cellAt(p[0]), b = cellAt(p[1] || p[0]); return a && b ? { r0: Math.min(a.r, b.r), c0: Math.min(a.c, b.c), r1: Math.max(a.r, b.r), c1: Math.max(a.c, b.c) } : null; }

  // everything in a sheet except its cells: views, hidden columns, filters, rules
  function sheetHead(doc, S) {
    var root = doc && doc.c[0]; if (!root) return;
    var views = kid(root, "sheetViews"), sel = find(views, "selection")[0], sv = find(views, "sheetView")[0], pr = kid(root, "sheetPr");
    S.dim = (kid(root, "dimension") || { a: {} }).a.ref || "";
    S.active = sel ? sel.a.activeCell || "" : ""; S.topLeft = sv ? sv.a.topLeftCell || "" : "";
    S.frozen = find(views, "pane").some(function (p) { return /frozen/.test(p.a.state || ""); });
    find(kid(root, "cols"), "col").forEach(function (c) {
      var zero = c.a.width !== undefined && +c.a.width === 0;
      if ((isTrue(c.a.hidden) || zero) && +c.a.min >= 1 && +c.a.max <= 16384) S.hiddenCols.push(colName(+c.a.min - 1) + (c.a.max !== c.a.min ? ":" + colName(+c.a.max - 1) : ""));
    });
    S.merged = find(kid(root, "mergeCells"), "mergeCell").length;
    var af = kid(root, "autoFilter"), ss = find(root, "sortState")[0];
    S.filter = af ? af.a.ref || "yes" : ""; S.filtered = af ? find(af, "filterColumn").length : 0;
    if (pr && isTrue(pr.a.filterMode)) S.filtered = S.filtered || 1;
    S.sort = ss ? (ss.a.ref || "") + find(ss, "sortCondition").map(function (c) { return " by " + (c.a.ref || "") + (isTrue(c.a.descending) ? " (descending)" : ""); }).join(",") : "";
    S.protected = !!kid(root, "sheetProtection"); S.tables = find(kid(root, "tableParts"), "tablePart").length;
    S.codeName = pr ? pr.a.codeName || "" : "";
    find(root, "dataValidation").forEach(function (d) {
      var f1 = text(kid(d, "formula1")), f2 = text(kid(d, "formula2")), where = d.a.sqref || text(kid(d, "sqref"));
      S.validations++;
      if (S.rules.length < 200) S.rules.push({ kind: "validation", range: clip(where, 80), rule: clip([d.a.type || "any value", d.a.operator || "", f1, f2 ? "and " + f2 : ""].filter(Boolean).join(" "), 160), note: clip([d.a.promptTitle, d.a.prompt, d.a.errorTitle, d.a.error].filter(Boolean).join(" / "), 160) });
    });
    find(root, "conditionalFormatting").forEach(function (cf) {
      var where = cf.a.sqref || text(kid(cf, "sqref"));
      S.conditional++;
      kids(cf, "cfRule").forEach(function (r) { if (S.rules.length < 200) S.rules.push({ kind: "conditional format", range: clip(where, 80), rule: clip([r.a.type || "", r.a.operator || "", kids(r, "formula").map(text).join(" and "), r.a.text || ""].filter(Boolean).join(" "), 160), note: "" }); });
    });
    find(root, "scenario").forEach(function (s) { S.scenarios = (S.scenarios || []).concat([clip((s.a.name || "") + (s.a.user ? " (user " + s.a.user + ")" : ""), 80)]); });
    S.hyperlinks = find(kid(root, "hyperlinks"), "hyperlink").length;
  }
  var CELL_RE = /<((?:\w+:)?)(row|c)\b([^>]*?)(\/?)>/g;
  function readSheet(x, S, ctx) {
    var m = /<((?:\w+:)?)sheetData\b[^>]*?(\/?)>/.exec(x), head = x, body = "";
    if (m && m[2]) head = x.slice(0, m.index) + x.slice(m.index + m[0].length);
    else if (m) { var endTag = "</" + m[1] + "sheetData>", e = x.indexOf(endTag, m.index); body = x.slice(m.index + m[0].length, e < 0 ? x.length : e); head = x.slice(0, m.index) + (e < 0 ? "" : x.slice(e + endTag.length)); }
    sheetHead(parse(head), S);
    body = body.slice(0, body.lastIndexOf(">") + 1);
    var re = CELL_RE, row = -1, col = -1, cells = S.cells, strings = ctx.strings, used = ctx.used, dates = ctx.dates, shared = {}, mm, a, close, j, inner, o, raw, fm, t, r, i, ch;
    re.lastIndex = 0;
    while ((mm = re.exec(body))) {
      a = mm[3];
      if (mm[2] === "row") {
        r = attr(a, "r"); row = r !== undefined && +r > 0 ? +r - 1 : row + 1; col = -1;
        if (a.indexOf("hidden") >= 0 && isTrue(attr(a, "hidden"))) S.hiddenRows.push(row + 1);
        else if (a.indexOf("ht=\"0\"") >= 0 && attr(a, "ht") === "0") S.hiddenRows.push(row + 1);
        continue;
      }
      r = attr(a, "r");
      if (r !== undefined && r !== "") {          // A1 -> column and row
        var cc = 0, rr = 0;
        for (i = 0; i < r.length; i++) { ch = r.charCodeAt(i); if (ch >= 65 && ch <= 90) cc = cc * 26 + ch - 64; else if (ch >= 48 && ch <= 57) rr = rr * 10 + ch - 48; }
        if (cc > 0) col = cc - 1; else col++;
        if (rr > 0) row = rr - 1;
      } else col++;
      if (mm[4]) { blank(S, row, col); continue; }
      close = "</" + mm[1] + "c>"; j = body.indexOf(close, re.lastIndex); if (j < 0) break;
      inner = body.slice(re.lastIndex, j); re.lastIndex = j + close.length;
      t = attr(a, "t") || "n"; raw = undefined; fm = null;
      if (inner.charCodeAt(1) === 118 && inner.charCodeAt(2) === 62 && inner.indexOf("<", 3) === inner.length - 4) raw = inner.slice(3, -4);       // just <v>…</v>
      else if (inner !== "") { var vm = first(inner, "v"); if (vm && vm[1] !== null) raw = vm[1]; if (inner.indexOf("f") >= 0) { var ff = first(inner, "f"); if (ff) fm = [ff[0], ff[1]]; } }
      if (raw === undefined && !fm && t !== "inlineStr") { blank(S, row, col); continue; }
      if (ctx.count >= MAX_CELLS) { S.truncated = true; break; }
      o = { r: row, c: col, s: +(attr(a, "s") || 0) };
      if (fm) {
        var fa = fm[0] || "", ft = fm[1] ? content(fm[1]) : "", kind = fa ? attr(fa, "t") : undefined;
        if (kind === "shared") {
          var si = attr(fa, "si");
          if (ft) { o.f = ft; o.fr = relative(ft, row, col); shared[si] = o; }
          else if (shared[si]) { o.m = shared[si]; o.fr = shared[si].fr; }
          else { o.f = ""; o.fr = "?"; }
        } else {
          o.f = ft; o.fr = relative(ft, row, col);
          if (kind === "array" || kind === "dataTable") { o.arr = 1; var rf = attr(fa, "ref"); if (rf && rf.indexOf(":") > 0 && S.arrays.length < 5000) S.arrays.push(rf); }
        }
      }
      if (raw !== undefined && raw.indexOf("<") >= 0) raw = content(raw);
      if (t === "s") { i = +raw; if (i < used.length) used[i] = 1; o.k = "s"; o.v = strings[i] === undefined ? "" : strings[i]; }
      else if (t === "str") { o.k = "s"; o.v = raw === undefined ? "" : unx(content(raw)); }
      else if (t === "inlineStr") { o.k = "s"; var im = first(inner, "is"); o.v = im && im[1] ? runTextRaw(im[1]) : ""; }
      else if (t === "b") { o.k = "b"; o.v = raw === "1"; }
      else if (t === "e") { o.k = "e"; o.v = raw === undefined ? "" : unesc(raw); }
      else if (t === "d") { o.k = "d"; o.v = raw || ""; }
      else if (raw === undefined || raw === "") { o.k = "f"; o.v = ""; }               // a formula saved without its result
      else {
        if (raw.charCodeAt(0) <= 32 || raw.charCodeAt(raw.length - 1) <= 32) raw = raw.trim();
        var num = raw === "" ? NaN : +raw;
        if (num !== num || !isFinite(num)) { o.k = "s"; o.v = unesc(raw); } else { o.k = dates[o.s] ? "d" : "n"; o.v = num; o.raw = tidy(raw); }
      }
      cells.push(o); ctx.count++;
    }
    // cells inside an array formula or a data table hold results, though only the first cell carries the formula
    var boxes = S.arrays.map(rangeOf).filter(Boolean);
    if (boxes.length) cells.forEach(function (c) { if (c.fr !== undefined) return; for (var k = 0; k < boxes.length; k++) { var q = boxes[k]; if (c.r >= q.r0 && c.r <= q.r1 && c.c >= q.c0 && c.c <= q.c1) { c.fr = "array"; c.f = ""; c.arr = 2; return; } } });
  }
  function csvSheet(s) {
    var rows = [], row = [], cur = "", q = false, i, ch, cells = [], first = s.slice(0, 20000).split(/\r?\n|\r/)[0], count = function (re) { return (first.match(re) || []).length; };
    var sep = count(/\t/g) > count(/,/g) ? "\t" : count(/;/g) > count(/,/g) ? ";" : ",";
    for (i = 0; i < s.length; i++) {
      ch = s[i];
      if (q) { if (ch === "\"") { if (s[i + 1] === "\"") { cur += "\""; i++; } else q = false; } else if (cur.length < 32768) cur += ch; }
      else if (ch === "\"" && cur === "") q = true;
      else if (ch === sep) { row.push(cur); cur = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && s[i + 1] === "\n") i++; row.push(cur); rows.push(row); row = []; cur = ""; }
      else if (cur.length < 32768) cur += ch;           // more than a cell of a workbook can hold: the rest of the field is dropped
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    for (var y = 0; y < rows.length && cells.length < MAX_CELLS; y++) rows[y].forEach(function (v, x) {
      v = v.trim(); if (v === "") return;
      if (v.length < 400 && /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(v)) cells.push({ r: y, c: x, s: 0, k: "n", v: +v, raw: /e/i.test(v) ? tidy(v) : v.replace(/^\+/, "").replace(/^(-?)\./, "$10.").replace(/^(-?)0+(?=\d)/, "$1").replace(/\.$/, "") });      // zeros at the end are kept: in a text file they were written on purpose
      else cells.push({ r: y, c: x, s: 0, k: "s", v: v });
    });
    return cells;
  }

  var APP_VERSION = { "12": "Excel 2007", "14": "Excel 2010", "15": "Excel 2013", "16": "Excel 2016 or later" }, APP_VERSION_MAC = { "12": "Excel 2008 for Mac", "14": "Excel 2011 for Mac", "15": "Excel 2016 for Mac", "16": "Excel 2016 for Mac or later" };
  // creation times that Excel copies into every new blank workbook
  var TEMPLATE_TIMES = { "2006-09-16T00:00:00Z": 1, "2015-06-05T18:17:20Z": 1, "2015-06-05T18:19:34Z": 1 };

  async function readZip(b, R, ctx, add, P) {
    var entries, by = {}, kept = 0, i, e;
    try { entries = zipList(b); } catch (x) { R.file.kind = "Zip file"; R.error = "The file starts like a zip file, but its list of contents can't be read. It may be cut short or damaged."; return; }
    var twice = [];
    entries.forEach(function (e) { var k = e.name.toLowerCase(); if (!by[k]) by[k] = e; else if (twice.indexOf(e.name) < 0) twice.push(e.name); R.parts.push({ name: e.name, size: e.size, packed: e.packed, date: e.date }); });
    if (twice.length) add("flag", plural(twice.length, "part name") + " used more than once", "The zip file holds more than one part named " + list(twice, 5) + ". Programs differ in which copy they read, so the same file can show different contents in different programs. This page read the first copy of each. Excel does not write files like this.");
    async function part(name, quiet) {            // the text of one part, or null
      var e = by[String(name).toLowerCase()]; if (!e) return null;
      if (R.texts[e.name] !== undefined) return R.texts[e.name];
      if (e.size > MAX_PART) { if (!quiet) R.skipped.push(e.name + " is too large to read here (" + Math.round(e.size / 1e6) + " MB unpacked)."); return null; }
      try { return textOf(await zipRead(b, e, MAX_PART)); }
      catch (x) { var why = e.name + " could not be unpacked" + (x.message === "encrypted" ? " because it is encrypted." : x.message === "too large" ? " because it is larger than the zip file says." : "."); if (!quiet && R.skipped.indexOf(why) < 0) R.skipped.push(why); return null; }
    }
    function has(name) { return !!by[String(name).toLowerCase()]; }
    for (i = 0; i < entries.length; i++) {         // small text parts are kept so that they can be opened on the page
      e = entries[i];
      if (/\.(xml|rels|vml)$/i.test(e.name) && e.size <= KEEP_PART && kept + e.size <= KEEP_TOTAL && by[e.name.toLowerCase()] === e) { var s = await part(e.name); if (s !== null) { R.texts[e.name] = s; kept += e.size; } }
    }
    async function rels(of) {
      var d = parse(await part(of === "" ? "_rels/.rels" : relsPath(of), true)), out = [];
      find(d, "Relationship").forEach(function (r) { var ext = /external/i.test(r.a.TargetMode || ""); out.push({ id: r.a.Id, type: (r.a.Type || "").replace(/^.*\//, ""), target: ext ? r.a.Target || "" : resolve(of, r.a.Target || ""), external: ext }); });
      return out;
    }
    var top = await rels(""), wbRel = top.filter(function (r) { return r.type === "officeDocument" && !r.external; })[0], wbPath = wbRel && has(wbRel.target) ? wbRel.target : has("xl/workbook.xml") ? "xl/workbook.xml" : has("xl/workbook.bin") ? "xl/workbook.bin" : "";
    if (!wbPath) { var guess = entries.filter(function (e) { return /(^|\/)workbook\d*\.(xml|bin)$/i.test(e.name); })[0]; if (guess) wbPath = guess.name; }
    var names = entries.map(function (e) { return e.name.toLowerCase(); }), any = function (re) { return names.some(function (n) { return re.test(n); }); };
    if (!wbPath) {
      if (any(/^word\//)) { R.file.kind = "Word document"; R.error = "This is a Word document, not a spreadsheet. Add an Excel workbook (.xlsx, .xlsm or .xls) or a .csv file."; }
      else if (any(/^ppt\//)) { R.file.kind = "PowerPoint file"; R.error = "This is a PowerPoint file, not a spreadsheet. Add an Excel workbook (.xlsx, .xlsm or .xls) or a .csv file."; }
      else if (has("mimetype") || has("content.xml")) { R.file.kind = "OpenDocument file"; R.error = "This looks like an OpenDocument file (.ods). This page reads Excel workbooks and .csv files. Saving the file as .xlsx makes it readable, but that also rewrites the file's properties, so keep the original."; }
      else { R.file.kind = "Zip file"; R.error = "This zip file is not an Excel workbook. It has no workbook part inside."; }
      return;
    }
    var isBin = /\.bin$/i.test(wbPath), macro = any(/vbaproject\.bin$/);
    R.file.kind = isBin ? "Excel binary workbook (.xlsb)" : macro ? "Excel workbook with macros" : "Excel workbook";

    // document properties
    var relOf = function (t) { var r = top.filter(function (r) { return r.type === t && !r.external; })[0]; return r ? r.target : ""; };
    var corePath = relOf("core-properties") || "docProps/core.xml", appPath = relOf("extended-properties") || "docProps/app.xml", custPath = relOf("custom-properties") || "docProps/custom.xml";
    var core = (parse(await part(corePath, true)) || { c: [] }).c[0], app = (parse(await part(appPath, true)) || { c: [] }).c[0], cust = (parse(await part(custPath, true)) || { c: [] }).c[0], W = R.workbook;
    [["Author", "creator"], ["Last saved by", "lastModifiedBy"], ["Created", "created"], ["Last saved", "modified"], ["Last printed", "lastPrinted"], ["Revision", "revision"], ["Title", "title"], ["Subject", "subject"], ["Keywords", "keywords"], ["Comments", "description"], ["Category", "category"], ["Status", "contentStatus"], ["Language", "language"]].forEach(function (f) { P(f[0], text(kid(core, f[1])), corePath); });
    W.created = text(kid(core, "created")).trim(); W.modified = text(kid(core, "modified")).trim(); W.printed = text(kid(core, "lastPrinted")).trim();
    W.program = text(kid(app, "Application")).trim(); W.appVersion = text(kid(app, "AppVersion")).trim();
    var av = (/macintosh/i.test(W.program) ? APP_VERSION_MAC : APP_VERSION)[W.appVersion.split(".")[0]];
    [["Program", "Application"], ["Program version", "AppVersion"], ["Company", "Company"], ["Manager", "Manager"], ["Editing time (minutes)", "TotalTime"], ["Template", "Template"], ["Document security", "DocSecurity"], ["Link base", "HyperlinkBase"]].forEach(function (f) { var v = text(kid(app, f[1])); P(f[0], f[1] === "AppVersion" && av && /excel/i.test(W.program) ? v + " (" + av + ")" : v, appPath); });
    kids(cust, "property").forEach(function (p) { P("Custom: " + p.a.name, text(p), custPath); });
    // the sheet names Excel listed when it last saved the file
    var titles = find(kid(app, "TitlesOfParts"), "lpstr").map(text), pairs = find(kid(app, "HeadingPairs"), "variant").map(text), listed = null, at = 0;
    for (i = 0; i + 1 < pairs.length; i += 2) { var cnt = +pairs[i + 1] || 0; if (/^(worksheets|feuilles de calcul|arbeitsblätter|hojas de cálculo|fogli di lavoro|werkbladen|planilhas|folhas de cálculo)$/i.test(pairs[i].trim())) listed = titles.slice(at, at + cnt); at += cnt; }
    W.listedSheets = listed;

    if (isBin) {
      add("note", "Cell contents were not read", "This is a binary workbook (.xlsb). The page read its document properties and the list of parts, and it can't read the cells, formulas, or hidden sheets of this format. Saving the file as .xlsx makes it readable, but that also rewrites the file's properties, so keep the original.");
      return;
    }
    var wbText = await part(wbPath), wbDoc = parse(wbText), wb = wbDoc && wbDoc.c[0];
    if (!wb) { R.error = "The workbook part (" + wbPath + ") could not be read, so the sheets can't be listed."; return; }
    var wbRels = await rels(wbPath), byId = {}, relType = function (t) { var r = wbRels.filter(function (r) { return r.type === t && !r.external; })[0]; return r ? r.target : ""; };
    wbRels.forEach(function (r) { byId[r.id] = r; });
    var fv = kid(wb, "fileVersion"), pr = kid(wb, "workbookPr"), abs = find(wb, "absPath")[0], cp = kid(wb, "calcPr");
    ctx.date1904 = !!(pr && isTrue(pr.a.date1904)); W.date1904 = ctx.date1904;
    if (fv) { W.appName = fv.a.appName || ""; P("Written by", [fv.a.appName, fv.a.lastEdited && "last edited with version code " + fv.a.lastEdited, fv.a.lowestEdited && "lowest " + fv.a.lowestEdited, fv.a.rupBuild && "build " + fv.a.rupBuild].filter(Boolean).join(", "), wbPath); }
    if (abs && abs.a.url) { W.absPath = abs.a.url; P("Folder the file was saved in", abs.a.url, wbPath); add("note", "Saved folder path is stored", "The workbook records the folder it was last saved in: " + clip(abs.a.url, 200) + ". Paths often include a user name."); }
    if (ctx.date1904) P("Date system", "1904 (dates count from 1904-01-01, the old Mac setting)", wbPath);
    var wp = kid(wb, "workbookProtection"); if (wp && (isTrue(wp.a.lockStructure) || wp.a.workbookPassword || wp.a.workbookHashValue)) add("note", "Workbook structure is protected", "The workbook has structure protection set, which stops sheets from being added, removed, hidden, or shown.");
    var fs = find(wb, "fileSharing")[0]; if (fs) add("note", "File sharing settings present", "The workbook stores a read-only recommendation or a write password" + (fs.a.userName ? ", with the user name " + clip(fs.a.userName, 80) : "") + ".");
    if (find(wb, "fileRecoveryPr").some(function (f) { return isTrue(f.a.repairLoad); })) add("note", "The file was repaired", "The workbook is marked as having been repaired by Excel when it was last opened. Repairs can drop parts that Excel could not read.");
    if (cp && cp.a.calcMode === "manual") add("note", "Calculation is set to manual", "Formulas in this workbook are not recalculated automatically. The stored results can be out of date with the cells they depend on.");
    find(wb, "customWorkbookView").forEach(function (v) { P("Custom view", [v.a.name, v.a.userName && "user " + v.a.userName].filter(Boolean).join(", "), wbPath); });
    W.calc = cp ? cp.a : {}; W.activeTab = (find(wb, "workbookView")[0] || { a: {} }).a.activeTab;

    // shared strings and styles
    var strings = [], sstPath = relType("sharedStrings") || (has(dirOf(wbPath) + "sharedStrings.xml") ? dirOf(wbPath) + "sharedStrings.xml" : ""), sst = sstPath ? await part(sstPath) : null;
    if (sst) each(sst, "si", function (a, c) { strings.push(c ? runTextRaw(c) : ""); });
    sst = null;
    ctx.strings = strings; ctx.used = new Uint8Array(strings.length); ctx.dates = []; ctx.xfs = [];
    var stylePath = relType("styles") || dirOf(wbPath) + "styles.xml", st = (parse(await part(stylePath, true)) || { c: [] }).c[0];
    if (st) {
      var fm = {}; find(kid(st, "numFmts"), "numFmt").forEach(function (f) { fm[f.a.numFmtId] = f.a.formatCode; });
      kids(kid(st, "cellXfs"), "xf").forEach(function (x, k) { var id = +(x.a.numFmtId || 0); ctx.dates[k] = isDateFmt(id, fm[id]); ctx.xfs[k] = [id, +(x.a.fontId || 0), +(x.a.fillId || 0)]; });
      W.formats = ctx.xfs.length; W.fonts = kids(kid(st, "fonts"), "font").length;
    }

    // sheets
    var sheetNodes = find(kid(wb, "sheets"), "sheet"), commentSheet = {};
    for (i = 0; i < sheetNodes.length; i++) {
      var sn = sheetNodes[i], rel = byId[sn.a.id] || null, path = rel ? rel.target : "", type = rel ? rel.type.toLowerCase() : "";
      var kind = /chartsheet/.test(type) || /chartsheets\//.test(path) ? "chart" : /dialogsheet/.test(type) ? "dialog" : /macrosheet/.test(type) ? "macro" : "worksheet";
      var S = newSheet(sn.a.name || "", sn.a.sheetId, sn.a.state || "visible", kind); S.path = path; R.sheets.push(S);
      if (kind === "chart") continue;
      if (!path || !has(path)) { R.skipped.push("The sheet " + clip(S.name, 60) + " has no part in the file" + (path ? " (" + path + ")" : "") + " and was not read."); ctx.partial = true; continue; }
      if (ctx.count >= MAX_CELLS) { S.truncated = true; S.unread = true; continue; }
      var sx = await part(path); if (sx === null) { ctx.partial = true; continue; }
      try { readSheet(sx, S, ctx); } catch (x) { R.skipped.push(path + " could not be read."); ctx.partial = true; }
      sx = null;
      var srels = await rels(path), tableNotes = [];
      for (var k = 0; k < srels.length; k++) {
        var sr = srels[k];
        if (sr.external) { if (sr.type === "hyperlink" && !/^(https?|mailto|ftp|tel):/i.test(sr.target) && !/^#/.test(sr.target) && S.links.length < 50) S.links.push(clip(sr.target, 200)); continue; }
        if (/comment/i.test(sr.type)) commentSheet[sr.target.toLowerCase()] = S.name;
        else if (sr.type === "table" && k < 400) {
          var td = (parse(await part(sr.target, true)) || { c: [] }).c[0];
          if (td) { var taf = kid(td, "autoFilter"), tss = find(td, "sortState")[0], nf = taf ? find(taf, "filterColumn").length : 0; if (nf) { S.filtered += nf; if (!S.filter) S.filter = (taf.a.ref || td.a.ref || "") + " (table " + (td.a.displayName || td.a.name || "") + ")"; } if (tss && !S.sort) S.sort = (tss.a.ref || "") + find(tss, "sortCondition").map(function (c) { return " by " + (c.a.ref || "") + (isTrue(c.a.descending) ? " (descending)" : ""); }).join(","); }
        }
      }
    }
    find(kid(wb, "definedNames"), "definedName").forEach(function (d) { var own = d.a.localSheetId !== undefined && R.sheets[+d.a.localSheetId] ? R.sheets[+d.a.localSheetId].name : ""; R.names.push({ name: d.a.name || "", value: clip(text(d), 160), hidden: isTrue(d.a.hidden), sheet: own }); });
    strings.forEach(function (s, k) { if (!ctx.used[k] && s.trim() !== "" && R.orphans.length < 5000) R.orphans.push(clip(s, 200)); });
    R.workbook.orphanCount = strings.reduce(function (n, s, k) { return n + (!ctx.used[k] && s.trim() !== "" ? 1 : 0); }, 0);
    R.workbook.strings = strings.length;

    // the calculation chain
    var chainPath = relType("calcChain") || (has(dirOf(wbPath) + "calcChain.xml") ? dirOf(wbPath) + "calcChain.xml" : ""), chainText = chainPath ? await part(chainPath) : null;
    if (chainText) { try { R.chain = chainCheck(chainText, R.sheets); } catch (x) { R.skipped.push("The calculation chain could not be read."); } }

    // other parts: comments, people, pivot caches, links, change history
    var people = {};
    for (i = 0; i < entries.length; i++) if (/(^|\/)persons\/[^\/]+\.xml$/i.test(entries[i].name)) find(parse(await part(entries[i].name)), "person").forEach(function (p) { if (p.a.id) people[p.a.id] = p.a.displayName || ""; });
    for (i = 0; i < entries.length; i++) {
      var n = entries[i].name, d;
      if (/(^|\/)externalLinks\/_rels\/[^\/]+\.rels$/i.test(n)) find(parse(await part(n, true)), "Relationship").forEach(function (r) { if (r.a.Target && R.links.length < 200) R.links.push(clip(r.a.Target, 300)); });
      else if (/(^|\/)comments?(\/[^\/]+|\d*)\.xml$/i.test(n) && !/threadedcomments\//i.test(n)) {
        // a threaded comment also leaves a stand-in here for older versions of Excel; those are counted with the threaded ones
        d = parse(await part(n)); var cs = find(d, "comment").map(function (c) { return { ref: c.a.ref || "", text: runText(c) }; }).filter(function (c) { return !/^\[Threaded comment\]/.test(c.text); });
        if (cs.length) R.comments.push({ part: n, sheet: commentSheet[n.toLowerCase()] || "", authors: find(d, "author").map(text).filter(function (a) { return a.trim() && !/^tc=\{/.test(a); }), n: cs.length, sample: cs.slice(0, 3).map(function (c) { return c.ref + ": " + clip(c.text, 100); }) });
      }
      else if (/(^|\/)threadedComments\/[^\/]+\.xml$/i.test(n)) {
        d = parse(await part(n)); var tc = find(d, "threadedComment");
        var who = {}; tc.forEach(function (c) { if (people[c.a.personId]) who[people[c.a.personId]] = 1; });
        if (tc.length) R.comments.push({ part: n, sheet: commentSheet[n.toLowerCase()] || "", authors: Object.keys(who), n: tc.length, threaded: true, sample: tc.slice(0, 3).map(function (c) { return (c.a.ref || "") + " (" + [c.a.dT, people[c.a.personId]].filter(Boolean).join(", ") + "): " + clip(text(kid(c, "text")), 100); }) });
      }
      else if (/(^|\/)persons\/[^\/]+\.xml$/i.test(n)) find(parse(await part(n)), "person").forEach(function (p) { P("Person named in comments", [p.a.displayName, p.a.userId, p.a.providerId && p.a.providerId !== "None" ? "account type " + p.a.providerId : ""].filter(Boolean).join(", "), n); });
      else if (/(^|\/)pivotCacheDefinition\d*\.xml$/i.test(n)) {
        var px = await part(n); if (px === null) continue;
        var cut = px.length > 2e6 ? px.search(/<(\w+:)?cacheFields\b/) : -1;          // a long list of fields is left out
        d = (parse(cut > 0 ? px.slice(0, cut) : px) || { c: [] }).c[0]; if (!d) continue;
        var src = find(d, "worksheetSource")[0], box = src ? rangeOf(src.a.ref) : null, pv = { part: n, by: d.a.refreshedBy || "", when: d.a.refreshedDate ? serialDate(+d.a.refreshedDate, false) : "", records: d.a.recordCount || "", source: src ? [src.a.sheet, src.a.ref || src.a.name].filter(Boolean).join("!") : (find(d, "cacheSource")[0] || { a: {} }).a.type || "", fields: find(d, "cacheField").map(function (f) { return f.a.name; }).slice(0, 40) };
        if (src && src.a.sheet && !src.a.id && !R.sheets.some(function (s) { return s.name === src.a.sheet; })) pv.missing = src.a.sheet;
        if (src && src.a.id) pv.outside = true;
        if (box && pv.records !== "" && +pv.records !== box.r1 - box.r0) pv.rowsNow = box.r1 - box.r0;
        R.pivots.push(pv);
      }
    }
    try { await readRevisions(R, entries, part); } catch (x) { R.skipped.push("The change history could not be read."); }
  }

  // The change log of a shared workbook: who saved what, and when
  async function readRevisions(R, entries, part) {
    var heads = entries.filter(function (e) { return /(^|\/)revisions\/revisionHeaders\.xml$/i.test(e.name); })[0], logs = entries.filter(function (e) { return /(^|\/)revisions\/revisionLog[^\/]*\.xml$/i.test(e.name); });
    if (!heads && !logs.length) return;
    var hd = parse(await part(heads ? heads.name : "")), sheetName = function (id) { var s = R.sheets.filter(function (s) { return String(s.sheetId) === String(id); })[0]; return s ? s.name : "sheet " + id; }, rev = { saves: [], changes: [], total: 0, users: [] }, users = {}, hrels = {};
    if (heads) find(parse(await part(relsPath(heads.name), true)), "Relationship").forEach(function (r) { hrels[r.a.Id] = resolve(heads.name, r.a.Target || "").toLowerCase(); });
    var headerOf = {};
    find(hd, "header").forEach(function (h) { var o = { user: h.a.userName || "", when: h.a.dateTime || "", n: 0 }; rev.saves.push(o); if (o.user) users[o.user] = 1; if (hrels[h.a.id]) headerOf[hrels[h.a.id]] = o; });
    function cellText(n) { if (!n) return "(empty)"; var f = kid(n, "f"), v = kid(n, "v"), is = kid(n, "is"); return f ? "=" + clip(text(f), 60) : is ? "\"" + clip(runText(is), 60) + "\"" : v ? clip(text(v), 60) : "(empty)"; }
    for (var i = 0; i < logs.length; i++) {
      var d = parse(await part(logs[i].name)), h = headerOf[logs[i].name.toLowerCase()] || { user: "", when: "" }, root = d && d.c[0]; if (!root) continue;
      root.c.forEach(function (x) {
        var what = null;
        if (x.n === "rcc") { var nc = kid(x, "nc"), oc = kid(x, "oc"); what = sheetName(x.a.sId) + "!" + ((nc || oc || { a: {} }).a.r || "") + ": " + cellText(oc) + " changed to " + cellText(nc); }
        else if (x.n === "rrc") what = sheetName(x.a.sId) + ": " + ({ insertRow: "row inserted at ", deleteRow: "row deleted at ", insertCol: "column inserted at ", deleteCol: "column deleted at " }[x.a.action] || "rows or columns changed at ") + (x.a.ref || "");
        else if (x.n === "rm") what = sheetName(x.a.sheetId) + ": cells moved from " + (x.a.source || "") + " to " + (x.a.destination || "");
        else if (x.n === "ris") what = "sheet added: " + (x.a.name || "");
        else if (x.n === "rsnm") what = "sheet renamed from " + (x.a.oldName || "") + " to " + (x.a.newName || "");
        else if (x.n === "rcmt") what = sheetName(x.a.sheetId) + "!" + (x.a.cell || "") + ": comment " + (x.a.action === "delete" ? "deleted" : "added or changed") + (x.a.author ? " by " + x.a.author : "");
        if (!what) return;
        rev.total++; if (h.n !== undefined) h.n++;
        if (rev.changes.length < 500) rev.changes.push({ user: h.user, when: h.when, what: what });
      });
    }
    var un = entries.filter(function (e) { return /(^|\/)revisions\/userNames\.xml$/i.test(e.name); })[0];
    if (un) find(parse(await part(un.name)), "userInfo").forEach(function (u) { if (u.a.name) users[u.a.name] = 1; });
    rev.users = Object.keys(users); rev.parts = logs.length + (heads ? 1 : 0);
    R.revisions = rev;
  }

  /* ---------- checks on the cells ---------- */
  // one entry per column: its label, its cells in row order, and the numbers that were typed in (not computed by a formula)
  function columns(S) {
    var by = new Map(), out = [];
    S.cells.forEach(function (c) { var a = by.get(c.c); if (!a) by.set(c.c, a = []); a.push(c); });
    by.forEach(function (cells, k) {
      var sorted = true, i, head = null, firstValue = null, nums = [], freq = new Map(), nf = 0;
      for (i = 1; i < cells.length; i++) if (cells[i].r < cells[i - 1].r) { sorted = false; break; }
      if (!sorted) cells.sort(function (a, b) { return a.r - b.r; });
      // a damaged file can give one cell twice. The first copy is checked, and the report says so
      var w = 1; for (i = 1; i < cells.length; i++) { if (cells[i].r === cells[w - 1].r) { S.repeatedCells = (S.repeatedCells || 0) + 1; continue; } cells[w++] = cells[i]; }
      if (w < cells.length) cells.length = w;
      for (i = 0; i < cells.length; i++) {
        var c = cells[i];
        if (c.k === "s") { if (!head && c.v !== "" && c.fr === undefined) head = c; continue; }
        if (!firstValue) firstValue = c;
        if (c.k !== "n") continue;
        if (c.fr !== undefined) { nf++; continue; }
        nums.push(c); freq.set(c.raw, (freq.get(c.raw) || 0) + 1);
      }
      var label = head && (!firstValue || head.r < firstValue.r) ? clip(head.v, 40) : "";
      out.push({ sheet: S.name, S: S, col: k, label: label, cells: cells, nums: nums, freq: freq, computed: nf, name: S.name + "!" + colName(k) + (label ? " (" + label + ")" : "") });
    });
    return out.sort(function (a, b) { return a.col - b.col; });
  }
  function rowMap(col) { if (!col.at) { col.at = new Map(); col.cells.forEach(function (c) { col.at.set(c.r, c); }); } return col.at; }
  function stepped(v) {                  // do nine in ten steps have the same size? (an ID, a row number, a list of years)
    if (v.length < 3) return false; var d = v[1] - v[0], same = 0, i; if (d === 0) return false;
    for (i = 1; i < v.length; i++) if (Math.abs(v[i] - v[i - 1] - d) <= 1e-9 * Math.max(1, Math.abs(d))) same++;
    return same >= 0.9 * (v.length - 1);
  }
  function counter(v) {                  // whole numbers that only rise, or only fall, with no value twice: an ID that skips some numbers
    var up = true, down = true, i; if (v.length < 4) return false;
    for (i = 0; i < v.length; i++) { if (v[i] !== Math.round(v[i])) return false; if (i) { if (v[i] <= v[i - 1]) up = false; if (v[i] >= v[i - 1]) down = false; } }
    return up || down;
  }
  /* Repeated runs. A line is a column read downward or a row read across. Each stretch of a line with no gap is searched for
     runs of numbers that occur twice, exactly or after adding a constant. How surprising a repeat is depends on how common its
     values are: the page adds up, for each value, how rare it is in its own column, does the same for the steps between values
     (so that sorted columns and counting sequences score low), and compares the smaller total with the number of places where
     two runs could have matched by chance. */
  function findRuns(segs, total, R, what) {
    var L = 5, MIN = 6, out = [], seen = {}, capped = false, log2pairs = 2 * log2(Math.max(total, 2)) - 1, ids = new Map(), dids = new Map();
    function idOf(map, x) { var k = map.get(x); if (k === undefined) { k = map.size + 1; map.set(x, k); } return k; }
    // every value and every step gets a whole number, so that windows can be compared and hashed quickly
    segs.forEach(function (s) { var n = s.v.length, i; s.vi = new Int32Array(n); s.di = new Int32Array(n); for (i = 0; i < n; i++) { s.vi[i] = idOf(ids, s.v[i]); if (i) s.di[i] = idOf(dids, s.d[i]); } });
    function lively(s, i, n) {             // at least three different values, and not a sequence with even steps
      var vi = s.vi, di = s.di, a = vi[i], b = 0, k = 1, j, even = true;
      for (j = i + 1; j < i + n; j++) { if (k < 3 && vi[j] !== a && vi[j] !== b) { if (k === 1) b = vi[j]; k++; } if (j > i + 1 && di[j] !== di[i + 1]) even = false; }
      return k >= 3 && !even;
    }
    function hash(s, i, shift) { var h1 = 7, h2 = 3, j, x, a = shift ? s.di : s.vi, o = shift ? 1 : 0; for (j = 0; j < L; j++) { x = a[i + j + o]; h1 = (Math.imul(h1, 31) + x) | 0; h2 = (h2 * 1000003 + x) % 2097152; } return (h1 >>> 0) * 2097152 + h2; }
    function scan(shift) {
      var count = new Map(), map = new Map(), W = L + (shift ? 1 : 0);
      segs.forEach(function (s) { var n = s.v.length - W + 1, i, h; s.ok = new Uint8Array(Math.max(n, 0)); for (i = 0; i < n; i++) { if (!lively(s, i, W)) continue; s.ok[i] = 1; h = hash(s, i, shift); count.set(h, (count.get(h) || 0) + 1); } });
      segs.forEach(function (s, si) { var n = s.v.length - W + 1, i, h, k, a; for (i = 0; i < n; i++) { if (!s.ok[i]) continue; h = hash(s, i, shift); k = count.get(h); if (k < 2 || k > 40) continue; a = map.get(h); if (!a) map.set(h, a = []); a.push(si, i); } });        // in more than 40 places: a pattern in the layout, not a copy
      count = null;
      map.forEach(function (p) {
        if (capped) return;
        for (var a = 0; a < p.length; a += 2) for (var b = a + 2; b < p.length; b += 2) {
          var A = segs[p[a]], B = segs[p[b]], i = p[a + 1], j = p[b + 1], c = shift ? B.v[j] - A.v[i] : 0, tol = 1e-9 * Math.max(1, Math.abs(c)), q;
          if (shift && Math.abs(c) < tol) continue;                               // found by the exact search
          if (Math.abs(B.v[j + 1] - A.v[i + 1] - c) > tol) continue;              // two different windows with the same hash
          while (i > 0 && j > 0 && Math.abs(B.v[j - 1] - A.v[i - 1] - c) <= tol) { i--; j--; }
          var id = (shift ? "s" : "e") + p[a] + "," + p[b] + "," + i + "," + j; if (seen[id]) continue; seen[id] = 1;
          var n = 0; while (i + n < A.v.length && j + n < B.v.length && Math.abs(B.v[j + n] - A.v[i + n] - c) <= tol) n++;
          if (A === B && j - i < n) n = j - i;                                    // the same cells can't count twice
          if (n < MIN || !lively(A, i, n)) continue;
          var iv = 0, id2 = Math.min(A.bv[i], B.bv[j]), distinct = new Set();
          for (q = 0; q < n; q++) {            // a value that just repeats the one before it adds nothing: plateaus are cheap
            distinct.add(A.v[i + q]); if (q && A.vi[i + q] === A.vi[i + q - 1]) continue;
            iv += Math.min(A.bv[i + q], B.bv[j + q]); if (q) id2 += Math.min(A.bd[i + q], B.bd[j + q]);
          }
          var info = shift ? id2 - Math.min(A.bv[i], B.bv[j]) : Math.min(iv, id2), chance = (log2pairs - info) * Math.LOG10E * Math.LN2;       // log10 of the number of such repeats expected by chance
          if (chance > -2) continue;
          if (out.length >= 20000) { capped = true; return; }
          // does the run start at three or more places of one line, the same distance apart? (a fixed list that is gone through again and again)
          var starts = [], even = 0;
          if (A.line === B.line) { for (q = 0; q < p.length; q += 2) if (segs[p[q]].line === A.line) starts.push(segs[p[q]].pos + p[q + 1]); starts.sort(function (x, y) { return x - y; }); even = starts.length >= 3 ? starts[1] - starts[0] : 0; for (q = 2; q < starts.length && even; q++) if (starts[q] - starts[q - 1] !== even) even = 0; }
          out.push({ even: even, length: n, distinct: distinct.size, shift: shift ? +c.toPrecision(10) : 0, chance: Math.round(chance * 10) / 10, A: A, B: B, i: i, j: j, values: A.raw.slice(i, i + Math.min(n, 8)) });
        }
      });
    }
    scan(false); scan(true);
    if (capped) R.skipped.push("The search for repeated runs in " + what + " stopped after 20,000 candidates, so the list may be incomplete.");
    out.sort(function (p, q) { return p.chance - q.chance || q.length - p.length; });
    // a long run also shows up as its own shorter pieces between other pairs; keep the longest for each stretch of cells
    var keep = [];
    out.slice(0, 3000).forEach(function (r) {
      var a0 = r.A.pos + r.i, b0 = r.B.pos + r.j;
      if (!keep.some(function (k) { return k.A.line === r.A.line && k.B.line === r.B.line && a0 >= k.A.pos + k.i && a0 + r.length <= k.A.pos + k.i + k.length && b0 >= k.B.pos + k.j && b0 + r.length <= k.B.pos + k.j + k.length; })) keep.push(r);
    });
    return keep;
  }
  // cut a line of cells into stretches with no gap, with the rarity of each value and of each step
  function segments(line, cells, posOf, bitsOf, segs) {
    var s = null, i;
    for (i = 0; i < cells.length; i++) {
      var c = cells[i], pos = posOf(c);
      if (!s || pos !== s.pos + s.v.length) { s = { line: line, pos: pos, v: [], raw: [], bv: [], bd: [] }; segs.push(s); }
      s.v.push(c.v); s.raw.push(c.raw); s.bv.push(bitsOf(c)); s.bd.push(0);
    }
  }
  // how rare each step between neighbors is. Down a column a step is compared with all the steps of that column.
  // Along rows (byPos) it is compared with the steps between the same two columns, since each pair of columns has its own usual steps
  function stepBits(segs, from, byPos) {
    var all = { m: new Map(), n: 0 }, at = new Map(), i, k, s, d, g;
    function group(pos) { if (!byPos) return all; var x = at.get(pos); if (!x) at.set(pos, x = { m: new Map(), n: 0 }); return x; }
    for (k = from; k < segs.length; k++) { s = segs[k]; s.d = new Float64Array(s.v.length); for (i = 1; i < s.v.length; i++) { d = s.v[i] - s.v[i - 1]; if (d !== Math.round(d)) d = +d.toPrecision(10); s.d[i] = d; g = group(s.pos + i); g.m.set(d, (g.m.get(d) || 0) + 1); g.n++; } }
    for (k = from; k < segs.length; k++) { s = segs[k]; for (i = 1; i < s.v.length; i++) { g = group(s.pos + i); s.bd[i] = log2(g.n / g.m.get(s.d[i])); } }
  }
  function columnRuns(cols, R) {
    var segs = [], total = 0, MIN = 6;
    cols.forEach(function (c) {
      if (c.freq.size < 12 || stepped(c.nums.map(function (x) { return x.v; }))) return;       // a column of codes or small counts repeats itself by chance, and an ID or a counter repeats its steps
      var from = segs.length, n = c.nums.length;
      segments(c, c.nums, function (x) { return x.r; }, function (x) { return log2(n / c.freq.get(x.raw)); }, segs);
      stepBits(segs, from);
    });
    segs = segs.filter(function (s) { return s.v.length >= MIN; });
    segs.forEach(function (s) { total += s.v.length; });
    if (total > MAX_RUN_NUMBERS) { R.skipped.push("Repeated runs in columns were not searched because the workbook has more than " + MAX_RUN_NUMBERS.toLocaleString("en-US") + " numbers."); return []; }
    var found = findRuns(segs, total, R, "columns").map(function (r) {
      var a = r.A.line, b = r.B.line, a0 = r.A.pos + r.i, b0 = r.B.pos + r.j, n = r.length, o = { dir: "column", length: n, distinct: r.distinct, shift: r.shift, chance: r.chance, values: r.values, labels: [a.label, b.label] };
      o.where = a.sheet + "!" + span(a.col, a0, a0 + n - 1) + " and " + b.sheet + "!" + span(b.col, b0, b0 + n - 1);
      o.a = { sheet: a.sheet, col: a.col, r0: a0, r1: a0 + n - 1 }; o.b = { sheet: b.sheet, col: b.col, r0: b0, r1: b0 + n - 1 };
      // why a repeat may be expected: a whole column that was copied, two columns that agree in the same rows,
      // a block of rows whose labels repeat too, a sorted or running sequence whose steps repeat,
      // a column that is another column with rows left out, or a list that starts again at even intervals
      if (n >= 0.95 * a.nums.length || n >= 0.95 * b.nums.length) o.kind = "whole";
      else if (a0 === b0) o.kind = "aligned";
      else if (r.shift && monotone(r.A.v, r.i, n)) o.kind = "sequence";
      else {
        var lab = a.S === b.S ? labelsRepeat(cols, a, b, a0, b0, n) : "";
        if (lab) { o.kind = "layout"; o.with = lab; } else if (r.even && a === b) { o.kind = "periodic"; o.every = r.even; }
      }
      o.A = a; o.B = b;
      return o;
    });
    // one column that is another column with some rows left out, as in a filtered or cleaned copy of a sheet:
    // every number of the shorter column occurs in the longer one in the same order, and the runs cover at least half of it
    var pairs = new Map();
    found.forEach(function (o) { if (o.A === o.B) return; var k = o.A.name + "\n" + o.B.name, g = pairs.get(k); if (!g) pairs.set(k, g = { A: o.A, B: o.B, n: 0 }); g.n += o.length; });
    pairs.forEach(function (g) {
      var small = g.A.nums.length <= g.B.nums.length ? g.A.nums : g.B.nums, big = small === g.A.nums ? g.B.nums : g.A.nums, j = 0, i;
      if (g.n >= 0.5 * small.length) for (i = 0; i < big.length && j < small.length; i++) if (big[i].raw === small[j].raw) j++;
      g.subset = j === small.length;
    });
    found.forEach(function (o) { if (!o.kind && o.A !== o.B && pairs.get(o.A.name + "\n" + o.B.name).subset) o.kind = "subset"; delete o.A; delete o.B; });
    return found;
  }
  function monotone(v, i, n) { var up = true, down = true, j; for (j = i + 1; j < i + n; j++) { if (v[j] < v[j - 1]) up = false; if (v[j] > v[j - 1]) down = false; } return up || down; }
  function shiftText(c) { return c < 0 ? "the same after subtracting " + (-c) : "the same after adding " + c; }
  // does a label column (text, or a column named like an ID) repeat in step with a run in rows a0… and b0…?
  function labelsRepeat(cols, a, b, a0, b0, n) {
    for (var k = 0, seen = 0; k < cols.length && seen < 40; k++) {
      var c = cols[k]; if (c.S !== a.S || c === a || c === b) continue; seen++;
      var at = rowMap(c), q, same = 0, set = new Set(), named = /\b(id|ids|no|nr|code|subject|participant|respondent|patient|case|name|sample|item|label|key)\b/i.test(c.label);
      for (q = 0; q < n; q++) { var x = at.get(a0 + q), y = at.get(b0 + q); if (!x || !y || x.k !== y.k || x.v !== y.v || (x.k !== "s" && !named)) break; same++; set.add(x.v); }
      if (same === n && set.size >= Math.max(4, 0.5 * n)) return colName(c.col) + (c.label ? " (" + c.label + ")" : "");
    }
    return "";
  }
  /* Columns whose value is fixed by the value of another typed column on the sheet: a unit conversion, a score computed from
     another column, or a trait that is the same on every row of one person. When two rows agree in the first column they agree
     in the second as a matter of course, so the second adds nothing to how surprising a match between two rows is.
     The first column must repeat its values often enough to show the rule. Of two columns that fix each other, the left one counts. */
  function markDependent(cols) {
    var use = cols.filter(function (c) { return c.nums.length >= 20 && c.freq.size >= 2; }), fixed = new Map();
    if (use.length < 2 || use.length > 60) return;
    function fixes(X, Y) {
      var key = X.col + "," + Y.col, got = fixed.get(key); if (got !== undefined) return got;
      got = false;
      if (X.freq.size <= 0.9 * X.nums.length && X.freq.size * 1.1 + 2 >= Y.freq.size) {
        var ym = rowMap(Y), seen = new Map(), m = 0, bad = 0, both = 0, varied = 0, lim = Math.min(X.nums.length, 20000), cap = 0.02 * lim, i, x, y, v;
        if (Y.common === undefined) { Y.common = null; Y.freq.forEach(function (k, raw) { if (Y.common === null || k > Y.freq.get(Y.common)) Y.common = raw; }); }
        for (i = 0; i < lim && bad <= cap; i++) {
          x = X.nums[i]; y = ym.get(x.r); if (!y || y.k !== "n" || y.fr !== undefined) continue;
          both++; if (X.freq.get(x.raw) < 2) continue;
          m++; if (y.raw !== Y.common) varied++; v = seen.get(x.raw); if (v === undefined) seen.set(x.raw, y.raw); else if (v !== y.raw) bad++;
        }
        // a column that is nearly always one value agrees with any rule, so the rows away from that value have to follow the rule too
        got = m >= 20 && m >= 0.2 * both && bad <= 0.02 * m && varied >= 10 && bad <= 0.1 * varied;
      }
      fixed.set(key, got); return got;
    }
    use.forEach(function (Y) { Y.dep = use.some(function (X) { return X !== Y && fixes(X, Y) && !(Y.col < X.col && fixes(Y, X)); }); });
  }
  function rowRuns(S, cols, R) {
    var rows = new Map(), segs = [], total = 0, MIN = 6, n = 0;
    cols.forEach(function (c) { var m = c.nums.length; c.nums.forEach(function (x) { var a = rows.get(x.r); if (!a) rows.set(x.r, a = []); x.b = c.dep ? 0 : log2(m / c.freq.get(x.raw)); a.push(x); }); });
    rows.forEach(function (cells, r) {
      if (cells.length < 8) return;
      cells.sort(function (a, b) { return a.c - b.c; });
      segments(r, cells, function (x) { return x.c; }, function (x) { return x.b; }, segs); n++;
    });
    segs = segs.filter(function (s) { return s.v.length >= MIN; });
    if (n < 2 || !segs.length) return [];
    stepBits(segs, 0, true);
    segs.forEach(function (s) { total += s.v.length; });
    if (total > MAX_RUN_NUMBERS) { R.skipped.push("Repeated runs along the rows of " + S.name + " were not searched because the sheet has too many numbers."); return []; }
    var out = [];
    findRuns(segs, total, R, "the rows of " + S.name).forEach(function (r) {
      var ra = r.A.line, rb = r.B.line, a0 = r.A.pos + r.i, b0 = r.B.pos + r.j, n = r.length;
      if (ra === rb) return;                                                   // a pattern inside one row
      if (a0 === b0 && !r.shift && n >= 0.9 * Math.min(rows.get(ra).length, rows.get(rb).length)) return;     // whole rows: listed as identical or nearly identical rows
      out.push({ dir: "row", length: n, distinct: r.distinct, shift: r.shift, chance: r.chance, values: r.values, labels: ["", ""], where: S.name + "!" + ref(ra, a0) + ":" + ref(ra, a0 + n - 1) + " and " + S.name + "!" + ref(rb, b0) + ":" + ref(rb, b0 + n - 1), a: { sheet: S.name, row: ra, c0: a0, c1: a0 + n - 1 }, b: { sheet: S.name, row: rb, c0: b0, c1: b0 + n - 1 } });
    });
    return out;
  }
  /* Rows whose typed numbers all match another row, or all but one. Columns that count up like an ID or a row number
     are left out. A match is kept only when values that rare would be unlikely to line up by chance. Columns whose value
     is fixed by another column (see markDependent) do not add to the rarity. */
  function rowChecks(S, cols) {
    var use = cols.filter(function (c) { var v = c.nums.map(function (x) { return x.v; }); return v.length >= 4 && !stepped(v) && !counter(v); }), rows = new Map(), exact = new Map(), half = new Map(), out = { same: [], near: [], rows: 0 };
    use.forEach(function (c) { var m = c.nums.length; c.nums.forEach(function (x) { var a = rows.get(x.r); if (!a) rows.set(x.r, a = []); a.push({ c: c.col, raw: x.raw, v: x.v, b: c.dep ? 0 : log2(m / c.freq.get(x.raw)) }); }); });
    var list = []; rows.forEach(function (cells, r) { if (cells.length < 4) return; cells.sort(function (a, b) { return a.c - b.c; }); if (stepped(cells.map(function (x) { return x.v; }))) return; list.push({ r: r, cells: cells }); });
    out.rows = list.length; if (list.length < 2 || list.length > 400000) return out;
    var log2pairs = 2 * log2(list.length) - 1, key = function (cells, a, b) { var s = ""; for (var i = a; i < b; i++) s += cells[i].c + "=" + cells[i].raw + "|"; return s; };
    list.forEach(function (row) {
      var n = row.cells.length, k = key(row.cells, 0, n), g = exact.get(k); if (!g) exact.set(k, g = []); g.push(row);
      if (n >= 6) { var h = n >> 1; [key(row.cells, 0, h) + "L" + n, key(row.cells, h, n) + "R" + n].forEach(function (hk) { var q = half.get(hk); if (!q) half.set(hk, q = []); q.push(row); }); }
    });
    exact.forEach(function (g) {
      if (g.length < 2) return; var bits = 0, kinds = new Set(); g[0].cells.forEach(function (x) { bits += x.b; kinds.add(x.raw); });
      if (kinds.size < 4 || log2pairs - bits > log2(0.01)) return;
      out.same.push({ rows: g.map(function (x) { return x.r + 1; }), n: g[0].cells.length, values: g[0].cells.slice(0, 6).map(function (x) { return x.raw; }) });
    });
    var seen = {};
    half.forEach(function (g) {
      if (g.length < 2 || g.length > 60) return;
      for (var a = 0; a < g.length; a++) for (var b = a + 1; b < g.length; b++) {
        var A = g[a].cells, B = g[b].cells, diff = -1, nd = 0, bits = 0, kinds = new Set(), i;
        for (i = 0; i < A.length && nd < 2; i++) { if (A[i].c !== B[i].c) { nd = 9; break; } if (A[i].raw !== B[i].raw) { nd++; diff = i; } else { bits += Math.min(A[i].b, B[i].b); kinds.add(A[i].raw); } }
        if (nd !== 1 || kinds.size < 4 || log2pairs + log2(A.length) - bits > log2(0.01)) continue;        // any one of the columns could be the one that differs
        var id = g[a].r + "," + g[b].r; if (seen[id]) continue; seen[id] = 1;
        if (out.near.length < 2000) out.near.push({ rows: [g[a].r + 1, g[b].r + 1], n: A.length, col: colName(A[diff].c), values: [A[diff].raw, B[diff].raw] });
      }
    });
    out.same.sort(function (a, b) { return b.n * b.rows.length - a.n * a.rows.length; });
    out.near.sort(function (a, b) { return b.n - a.n || a.rows[0] - b.rows[0]; });
    return out;
  }
  /* Pairs of typed columns on one sheet where one is the other, the other plus a constant, or the other times a constant,
     in at least nine rows out of ten. The rows that break the pattern are listed. */
  function relatedColumns(S, cols, R) {
    var use = cols.filter(function (c) { return c.nums.length >= 20 && c.freq.size >= 10 && !stepped(c.nums.map(function (x) { return x.v; })); }), out = [];
    if (use.length < 2) return out;
    if (use.length > 400) { R.skipped.push("Columns of " + S.name + " were not compared with each other because the sheet has more than 400 columns of numbers."); return out; }
    function topOf(c) { if (c.top === undefined) { var best = null, bn = 0; c.freq.forEach(function (k, raw) { if (k > bn) { bn = k; best = raw; } }); c.top = bn >= 0.05 * c.nums.length ? best : null; } return c.top; }      // a value that fills a twentieth of the column or more
    function modeShare(vals) { var m = new Map(), best = null, bn = 0; vals.forEach(function (v) { var k = (m.get(v) || 0) + 1; m.set(v, k); if (k > bn) { bn = k; best = v; } }); return [best, bn]; }
    for (var a = 0; a < use.length; a++) for (var b = a + 1; b < use.length; b++) {
      var A = use[a], B = use[b], bm = rowMap(B), step = Math.max(1, Math.floor(A.nums.length / 40)), d = [], q = [], i, x, y;
      // a quick look at eight rows first: most pairs of columns have nothing in common
      var qs = Math.max(1, Math.floor(A.nums.length / 8)), sd = [], sq = [], hit = 0;
      for (i = 0; i < A.nums.length && sd.length < 8; i += qs) { x = A.nums[i]; y = bm.get(x.r); if (y && y.k === "n" && y.fr === undefined) { sd.push(+(y.v - x.v).toPrecision(10)); sq.push(x.v !== 0 ? +(y.v / x.v).toPrecision(10) : NaN); } }
      if (sd.length < 6) { if (B.nums.length < 20) continue; } else {
        for (i = 1; i < sd.length; i++) if (sd[i] === sd[0] || sd[i] === sd[1]) hit++;
        if (hit < 4) { hit = 0; for (i = 1; i < sq.length; i++) if (sq[i] === sq[0] || sq[i] === sq[1]) hit++; if (hit < 4) continue; }
      }
      for (i = 0; i < A.nums.length; i += step) { x = A.nums[i]; y = bm.get(x.r); if (y && y.k === "n" && y.fr === undefined) { d.push(+(y.v - x.v).toPrecision(10)); q.push(x.v !== 0 ? +(y.v / x.v).toPrecision(10) : NaN); } }
      if (d.length < 10) continue;
      var md = modeShare(d), mq = modeShare(q.filter(function (v) { return v === v; })), kind = md[1] >= 0.7 * d.length ? "plus" : mq[1] >= 0.7 * d.length && mq[0] !== 1 && mq[0] !== 0 ? "times" : "";
      if (!kind) continue;
      var all = [], rowsOf = [], distinct = new Set(), topA = topOf(A), topB = topOf(B);
      A.nums.forEach(function (x) { var y = bm.get(x.r); if (y && y.k === "n" && y.fr === undefined && x.raw !== topA && y.raw !== topB) { all.push(kind === "plus" ? +(y.v - x.v).toPrecision(10) : x.v !== 0 ? +(y.v / x.v).toPrecision(10) : NaN); rowsOf.push(x.r); distinct.add(x.v); } });
      var mode = modeShare(all), n = all.length;
      if (n < 20 || mode[1] < 0.9 * n || distinct.size < 10 || mode[0] !== mode[0]) continue;
      if (kind === "times" && (mode[0] === 1 || mode[0] === 0)) continue;
      var breaks = []; all.forEach(function (v, k) { if (v !== mode[0]) breaks.push(rowsOf[k] + 1); });
      out.push({ sheet: S.name, a: colName(A.col), b: colName(B.col), labels: [A.label, B.label], kind: kind === "times" ? "times" : mode[0] === 0 ? "equal" : "plus", k: mode[0], n: n, same: mode[1], breaks: breaks.slice(0, 200) });
    }
    return out;
  }
  // "Sheet: 12 cells in rows 5, 19, 32 of columns C to H"
  function bySheet(found) {
    var by = new Map();
    found.forEach(function (o) { var g = by.get(o.sheet); if (!g) by.set(o.sheet, g = { rows: new Set(), cols: [], n: 0 }); g.cols.push(o.col); o.styled.forEach(function (r) { g.rows.add(+r.replace(/^[A-Z]+/, "")); g.n++; }); });
    var out = []; by.forEach(function (g, sheet) { var cols = g.cols.slice().sort(function (a, b) { return colIndex(a) - colIndex(b); }); out.push(sheet + ": " + plural(g.n, "cell") + " in " + (g.rows.size === 1 ? "row " : "rows ") + compress(Array.from(g.rows).sort(function (a, b) { return a - b; })) + " of " + (cols.length === 1 ? "column " + cols[0] : cols.length === 2 ? "columns " + cols.join(" and ") : plural(cols.length, "column") + " from " + cols[0] + " to " + cols[cols.length - 1])); });
    return out;
  }
  function describeRelated(p) {
    var a = p.sheet + "!" + p.a + (p.labels[0] ? " (" + p.labels[0] + ")" : ""), b = p.sheet + "!" + p.b + (p.labels[1] ? " (" + p.labels[1] + ")" : "");
    return b + (p.kind === "equal" ? " equals " + a : p.kind === "plus" ? " equals " + a + (p.k < 0 ? " minus " + (-p.k) : " plus " + p.k) : " equals " + a + " times " + p.k) + " in " + p.same + " of " + p.n + " rows" + (p.breaks.length ? " (not in " + plural(p.breaks.length, "row") + ": " + compress(p.breaks) + ")" : "");
  }

  // checks on one column of typed numbers
  function columnChecks(col, ctx) {
    var nums = col.nums, n = nums.length, out = { name: col.name, sheet: col.sheet, col: colName(col.col), n: n, computed: col.computed }, i;
    if (n < 20) return null;
    var dec = nums.map(function (c) { var d = decimals(c.raw); return d < 0 || c.raw.replace(/[-.]/g, "").replace(/^0+/, "").length > 14 ? 99 : d; }), count = {}, mode = 0, top = null, second = 0;
    dec.forEach(function (d) { count[d] = (count[d] || 0) + 1; });
    var fine = dec.filter(function (d) { return d < 99; }), dmax = fine.length ? most(fine) : 0;
    Object.keys(count).forEach(function (d) { if (count[d] > (count[mode] || 0)) mode = +d; });
    col.freq.forEach(function (k, raw) { if (top === null || k > col.freq.get(top)) top = raw; });
    col.freq.forEach(function (k, raw) { if (raw !== top && k > second) second = k; });
    out.distinct = col.freq.size; out.decimals = dmax; out.long = count[99] || 0; out.min = -most(nums, function (c) { return -c.v; }); out.max = most(nums, function (c) { return c.v; });
    out.top = top; out.topCount = col.freq.get(top); out.topShare = out.topCount / n;
    /* Last recorded digit. Stored numbers drop trailing zeros, so 12.30 can't be told from 12.3 written with one decimal.
       For a column with decimals the test therefore uses only the values that show the column's full number of decimals,
       and only the digits 1 to 9. A column of whole numbers is tested on all ten digits. Each different value counts once. Left out: columns where one value
       fills a tenth of the cells (a floor or ceiling would decide the result), columns where two digits take nine tenths
       of the values (rounded to 5 or 10, or coded), and columns named like an ID, a code, or a year. */
    if (fine.length >= 100 && fine.length >= 0.95 * n && dmax <= 4 && (dmax > 0 || out.max - out.min >= 50) && out.distinct >= 30 && out.topShare < 0.1 && !/\b(id|ids|code|zip|postal|postcode|phone|year)\b/i.test(col.label)) {
      // a text file keeps final zeros only when its writer pads them, and then every value shows the same number of decimals
      var obs = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], m = 0, x2 = 0, from = dmax > 0 && !(col.S.padded && count[dmax] === fine.length) ? 1 : 0, cells = 10 - from;
      var once = new Set();              // each different value counts once, so that a value repeated on several rows is not counted several times
      nums.forEach(function (c, k) { var dg = c.raw.charCodeAt(c.raw.length - 1) - 48; if (dec[k] !== dmax || dg < from || once.has(c.raw)) return; once.add(c.raw); obs[dg]++; m++; });
      var sorted = obs.slice(from).sort(function (a, b) { return b - a; });
      if (m >= 100 && m >= 0.5 * out.distinct && sorted[0] + sorted[1] < 0.9 * m) {
        for (i = from; i < 10; i++) x2 += Math.pow(obs[i] - m / cells, 2) / (m / cells);
        if (from) obs[0] = null;
        out.digits = obs; out.digitP = chi2p(x2, cells - 1); out.digitN = m;
      }
    }
    // a few cells with more decimals than the rest
    if (mode < 99 && count[mode] >= 0.8 * n) {
      var odd = nums.filter(function (c, k) { return dec[k] > mode && (dec[k] === 99 || dec[k] > mode + 1); });
      if (odd.length && odd.length <= Math.max(1, 0.05 * n) && odd.length <= 20) { out.usualDecimals = mode; out.precision = odd.map(function (c) { return ref(c.r, c.c) + " = " + clip(c.raw, 22); }); }
    }
    // one value with decimals that is far more common than any other, away from the ends of the range.
    // A whole number, a floor or a ceiling repeated often is ordinary
    if (out.topShare >= 0.1 && out.distinct >= 20 && out.topCount >= 8 && out.topCount >= 5 * second && +top !== out.min && +top !== out.max && top.indexOf(".") >= 0) out.filled = top;
    // fill, font or number format that differs from the rest of the column
    if (ctx.xfs && ctx.xfs.length) {
      var st = new Map(), ms = null, key = function (c) { var x = ctx.xfs[c.s]; return x ? x.join(",") : "0,0,0"; };
      nums.forEach(function (c) { var k = key(c); st.set(k, (st.get(k) || 0) + 1); }); st.forEach(function (v, k) { if (ms === null || v > st.get(ms)) ms = k; });
      if (st.get(ms) >= 0.9 * n && st.get(ms) < n) { var mine = ms.split(","), diff = {}; out.styled = nums.filter(function (c) { return key(c) !== ms; }).map(function (c) { var x = key(c).split(","); if (x[2] !== mine[2]) diff.fill = 1; if (x[1] !== mine[1]) diff.font = 1; if (x[0] !== mine[0]) diff["number format"] = 1; return ref(c.r, c.c); }); out.styledHow = Object.keys(diff); }
    }
    var asText = col.cells.filter(function (c) { return c.k === "s" && c.fr === undefined && c.r > nums[0].r && /^\s*-?(0|[1-9]\d*)(\.\d+)?\s*$/.test(c.v); });         // codes such as 007 or +47 are meant to be text
    if (asText.length && asText.length <= 0.2 * n) out.text = asText.map(function (c) { return ref(c.r, c.c) + " = \"" + clip(c.v, 14) + "\""; });
    return out;
  }
  /* Formulas in one column. A column that was filled down has the same formula in every row once references are written
     relative to the cell. The check looks for typed numbers inside such a column and for formulas that differ from the rest.
     Formulas that give text, totals that refer to their own column, and the first and last formula of the column are left alone. */
  function formulaChecks(col) {
    var body = col.cells.filter(function (c) { return (c.k === "n" || c.k === "f" || c.k === "e") && (c.fr !== undefined || c.k === "n"); }), withF = body.filter(function (c) { return c.fr !== undefined; }), out = null;
    if (withF.length < 10) return null;
    var forms = new Map(), main = null, known = 0;
    withF.forEach(function (c) { if (c.fr === "?" || c.fr === "array") return; known++; forms.set(c.fr, (forms.get(c.fr) || 0) + 1); });
    forms.forEach(function (k, f) { if (main === null || k > forms.get(main)) main = f; });
    var filled = known >= 0.9 * withF.length ? main !== null && forms.get(main) >= 0.7 * withF.length : withF.length >= 0.9 * body.length;       // unreadable formulas: go by how much of the column they fill
    if (!filled) return null;
    var inMain = known >= 0.9 * withF.length ? withF.filter(function (c) { return c.fr === main; }) : withF, first = inMain[0].r, last = inMain[inMain.length - 1].r;
    var typed = body.filter(function (c) { return c.fr === undefined && c.r > first && c.r < last; });
    if (typed.length && typed.length <= Math.max(2, 0.1 * body.length)) { out = out || {}; out.typed = typed.map(function (c) { return ref(c.r, c.c) + " = " + clip(c.raw, 18); }); out.formulas = withF.length; }
    if (known >= 0.9 * withF.length && forms.get(main) < known) {
      var off = withF.filter(function (c, k) { return c.fr !== main && c.fr !== "?" && c.fr !== "array" && k > 0 && k < withF.length - 1 && !/C\[0\]R/.test(c.fr); });
      if (off.length) { out = out || {}; out.offCells = off; out.usualCell = inMain.filter(function (c) { return formulaText(c) !== ""; })[0] || inMain[0]; out.formulas = withF.length; out.share = forms.get(main) / known; }
    }
    if (out) { out.name = col.name; out.sheet = col.sheet; }
    return out;
  }
  function showFormula(c) { var t = formulaText(c); return ref(c.r, c.c) + (t ? ": =" + clip(t, 60) : ""); }
  /* A typed number inside a formula, where the same formula elsewhere on the sheet has no such number or a different one.
     =E47-D47+4 among many =E2-D2, or =B9*1.3 among many =B2*1.2. */
  function constantCheck(S) {
    var forms = new Map(), skel = new Map(), out = [], cells = S.cells.filter(function (c) { return c.fr !== undefined && c.fr !== "?" && c.fr !== "array" && c.fr !== "" && (c.k === "n" || c.k === "f" || c.k === "e") && c.fr.length < 400; });
    if (cells.length < 9 || cells.length > 400000) return out;
    cells.forEach(function (c) { forms.set(c.fr, (forms.get(c.fr) || 0) + 1); });
    var done = new Set();
    cells.forEach(function (c) {
      var n = forms.get(c.fr); if (n > 2 || !/\d/.test(c.fr)) return;
      // the same formula with one number taken off the end or the front
      var tries = [], m;
      if ((m = /^(.*[^-+*\/^(,<>=&])([-+*\/])(\d+\.?\d*|\.\d+)$/.exec(c.fr))) tries.push([m[1], m[2] + m[3], "end"]);
      if ((m = /^(\d+\.?\d*|\.\d+)([+*])(.+)$/.exec(c.fr))) tries.push([m[3], m[1] + m[2], "front"]);
      if ((m = /^\((.+)\)([-+*\/])(\d+\.?\d*|\.\d+)$/.exec(c.fr))) tries.push([m[1], m[2] + m[3], "end"]);
      for (var k = 0; k < tries.length; k++) { var base = forms.get(tries[k][0]) || 0; if (base >= 8) { out.push({ cell: c, kind: "added", number: tries[k][1], where: tries[k][2], others: base }); done.add(c); return; } }
    });
    // the same formula with a different number in it
    cells.forEach(function (c) { if (!/\d/.test(c.fr)) return; var s = skeleton(c.fr); if (!s.lits.length) return; var g = skel.get(s.form); if (!g) skel.set(s.form, g = new Map()); var k = s.lits.join(" "), a = g.get(k); if (!a) g.set(k, a = []); a.push(c); });
    skel.forEach(function (g) {
      if (g.size < 2) return; var total = 0, top = null; g.forEach(function (a, k) { total += a.length; if (top === null || a.length > g.get(top).length) top = k; });
      if (total < 9 || g.get(top).length < 0.8 * total || g.get(top).length < 8) return;
      g.forEach(function (a, k) { if (k === top || a.length > 2) return; a.forEach(function (c) { if (!done.has(c) && !/C\[0\]R\[/.test(c.fr)) out.push({ cell: c, kind: "different", number: k, usual: top, others: g.get(top).length }); }); });
    });
    return out;
  }
  /* The calculation chain lists formula cells in the order Excel works through them. New formulas go to the front, and a
     column that was filled keeps its cells in row order, so a filled column shows up as one or more unbroken stretches of
     rows. A cell that is cut and pasted keeps its place in the chain. Rows that were moved therefore sit inside a stretch
     they don't belong to: the rows listed just before and just after them are next to each other on the sheet. */
  function chainCheck(x, sheets) {
    var by = new Map(), out = [], cur = null, re = /<(?:\w+:)?c\b([^>]*?)\/?>/g, m, formulaRows = {};
    function rowsOf(id, col) {            // row -> formula, for the formula cells of one column
      if (!formulaRows[id]) { var S = sheets.filter(function (s) { return String(s.sheetId) === String(id); })[0], map = new Map(); if (S) S.cells.forEach(function (c) { if (c.fr !== undefined) { var a = map.get(c.c); if (!a) map.set(c.c, a = new Map()); a.set(c.r + 1, c.fr); } }); formulaRows[id] = { S: S, map: map }; }
      return formulaRows[id].map.get(col);
    }
    while ((m = re.exec(x))) {
      var i = attr(m[1], "i"), r = attr(m[1], "r"); if (i !== undefined) cur = i; if (!r || cur === null) continue;
      var q = /^([A-Z]+)(\d+)$/.exec(r); if (!q) continue;
      var k = cur + "!" + q[1], a = by.get(k); if (!a) by.set(k, a = []); a.push(+q[2]);
    }
    by.forEach(function (rows, k) {
      var id = k.split("!")[0], col = k.split("!")[1], live = rowsOf(id, colIndex(col)), seen = new Set(), list = [], forms = new Map(), main = null;
      if (!live) return;
      // only the cells that hold the column's usual formula count: the check is about a column that was filled down.
      // Entries for cells that no longer hold a formula, and repeats, are dropped
      live.forEach(function (f) { forms.set(f, (forms.get(f) || 0) + 1); }); forms.forEach(function (n, f) { if (main === null || n > forms.get(main)) main = f; });
      rows.forEach(function (r) { if (live.get(r) === main && !seen.has(r)) { seen.add(r); list.push(r); } });
      var n = list.length; if (n < 12) return;
      // unbroken stretches: rows that go up one at a time, or down one at a time
      var runs = [], s = 0, dir = 0, j;
      for (j = 1; j <= n; j++) { var step = j < n ? list[j] - list[j - 1] : 0; if (j < n && (step === 1 || step === -1) && (dir === 0 || dir === step)) { dir = step; continue; } runs.push({ s: s, e: j - 1, dir: dir, len: j - s }); s = j; dir = 0; }
      var odd = [];
      for (j = 0; j + 2 < runs.length; j++) {
        var P = runs[j]; if (P.len < 3 || !P.dir) continue;
        for (var t = j + 2, mid = 0; t < runs.length && t <= j + 7; t++) {
          mid += runs[t - 1].len; if (mid > 50 || mid > 0.25 * n) break;
          var N = runs[t];
          if (N.len >= 3 && N.dir === P.dir && list[N.s] - list[P.e] === P.dir) { odd.push({ rows: list.slice(P.e + 1, N.s), between: [list[P.e], list[N.s]] }); j = t - 1; break; }
        }
      }
      if (!odd.length) return;
      var S = formulaRows[id].S;
      out.push({ sheet: S ? S.name : "sheet " + id, col: col, n: n, order: runs.filter(function (r) { return r.dir > 0; }).length >= runs.filter(function (r) { return r.dir < 0; }).length ? "top to bottom" : "bottom to top", groups: odd.map(function (g) { return { rows: g.rows.slice().sort(function (a, b) { return a - b; }), between: g.between }; }), rows: [].concat.apply([], odd.map(function (g) { return g.rows.map(function (r) { return { row: r, between: g.between }; }); })) });
    });
    return out;
  }
  // the block of cells that hold something, and cells that sit far away from the rest
  function layoutCheck(S) {
    var c = S.cells, n = c.length, i, r0 = Infinity, r1 = -1, c0 = Infinity, c1 = -1;
    if (!n) return;
    for (i = 0; i < n; i++) { if (c[i].r < r0) r0 = c[i].r; if (c[i].r > r1) r1 = c[i].r; if (c[i].c < c0) c0 = c[i].c; if (c[i].c > c1) c1 = c[i].c; }
    S.used = ref(r0, c0) + ":" + ref(r1, c1);
    // formatted but empty cells past the last row or column that holds anything
    var past = 0, pr = -1, pc = -1;
    S.blanks.forEach(function (k) { var r = Math.floor(k / 16384), cc = k % 16384; if (r > r1 || cc > c1) { past++; if (r > r1 && r > pr) pr = r; if (cc > c1 && cc > pc) pc = cc; } });
    if (past) S.beyond = { cells: past, row: pr >= 0 ? pr + 1 : 0, col: pc >= 0 ? colName(pc) : "", more: S.blankCount > S.blanks.length };
    // far from the rest: a gap of 20 or more empty rows, or 10 or more empty columns, with at most a handful of cells on the far side
    function split(key, gap) {
      var count = new Map(), keys, groups = [], g = null;
      for (i = 0; i < n; i++) count.set(c[i][key], (count.get(c[i][key]) || 0) + 1);
      keys = Array.from(count.keys()).sort(function (a, b) { return a - b; });
      keys.forEach(function (k) { if (!g || k - g.to > gap) { g = { from: k, to: k, n: 0 }; groups.push(g); } g.to = k; g.n += count.get(k); });
      return groups;
    }
    var stray = [], mark = function (groups, key) {
      if (groups.length < 2) return; var main = groups.reduce(function (a, b) { return b.n > a.n ? b : a; });
      groups.forEach(function (g) { if (g !== main && g.n <= 5 && main.n >= 20 * g.n) for (i = 0; i < n; i++) if (c[i][key] >= g.from && c[i][key] <= g.to && stray.indexOf(c[i]) < 0) stray.push(c[i]); });
    };
    if (n >= 40) { var gr = split("r", 20), gc = split("c", 10); if (gr.length <= 40) mark(gr, "r"); if (gc.length <= 40) mark(gc, "c"); }
    if (stray.length && stray.length <= 12) S.stray = stray.map(function (x) { var t = formulaText(x); return ref(x.r, x.c) + " = " + (x.fr !== undefined && t ? "=" + clip(t, 30) : x.k === "s" ? "\"" + clip(x.v, 30) + "\"" : clip(x.raw !== undefined ? x.raw : x.v, 30)); });
  }

  /* ---------- the whole file ---------- */
  async function sha256(b) { try { var c = (typeof crypto !== "undefined" && crypto.subtle) ? crypto : require("crypto").webcrypto; var h = new Uint8Array(await c.subtle.digest("SHA-256", b)); return Array.prototype.map.call(h, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); } catch (e) { return ""; } }
  function readOle(b, R, ctx, add, P) {
    var ole, W = R.workbook;
    try { ole = oleOpen(b); } catch (e) { R.file.kind = "Old Office file"; R.error = "This file starts like an old Office file (.xls), but its structure can't be read. It may be cut short or damaged."; return; }
    ole.entries.forEach(function (e) { if (e.type === 2) R.parts.push({ name: e.name.replace(/[\x00-\x1f]/g, ""), size: e.size, packed: e.size, date: "" }); });
    if (ole.get("EncryptedPackage")) { R.file.kind = "Password-protected workbook"; R.error = "This workbook is encrypted with a password, so nothing inside it can be read here. Open it in Excel with the password and save a copy without one. That rewrites the file's properties, so keep the original."; return; }
    var wbE = ole.get("Workbook") || ole.get("Book");
    if (!wbE) { var other = ole.get("WordDocument") ? "a Word document" : ole.get("PowerPoint Document") ? "a PowerPoint file" : "an old Office file with no workbook inside"; R.file.kind = "Old Office file"; R.error = "This is " + other + ", not a spreadsheet. Add an Excel workbook (.xlsx, .xlsm or .xls) or a .csv file."; return; }
    var si = ole.get("\u0005SummaryInformation"), ds = ole.get("\u0005DocumentSummaryInformation"), s1 = {}, s2 = {};
    try { if (si) s1 = propertySet(ole.read(si)); } catch (e) { /* damaged properties */ }
    try { if (ds) s2 = propertySet(ole.read(ds)); } catch (e) { /* damaged properties */ }
    var t = function (v) { return v && v.time !== undefined ? v.time : typeof v === "string" ? v : v === undefined ? "" : String(v); };
    [["Author", 4], ["Last saved by", 8], ["Created", 12], ["Last saved", 13], ["Last printed", 11], ["Revision", 9], ["Title", 2], ["Subject", 3], ["Keywords", 5], ["Comments", 6], ["Template", 7], ["Program", 18]].forEach(function (f) { P(f[0], t(s1[f[1]]), "SummaryInformation"); });
    if (s1[10] && s1[10].span >= 60) P("Editing time (minutes)", Math.round(s1[10].span / 60), "SummaryInformation");
    [["Category", 2], ["Manager", 14], ["Company", 15]].forEach(function (f) { P(f[0], t(s2[f[1]]), "DocumentSummaryInformation"); });
    W.created = t(s1[12]); W.modified = t(s1[13]); W.program = t(s1[18]);
    if (ole.root && ole.root.modified) P("Container last changed", ole.root.modified, "root entry");
    if (ole.entries.some(function (e) { return /^_VBA_PROJECT/i.test(e.name) || e.name === "VBA"; })) add("note", "Macros present", "The workbook contains a VBA project. This page does not read macro code.");
    readBiff(ole.read(wbE), R, ctx);
    R.file.kind = W.biff >= 8 ? "Excel 97-2003 workbook (.xls)" : "Excel 5.0/95 workbook (.xls)";
    if (ctx.user) P("User name of the last save", ctx.user, "workbook stream");
    if (ctx.date1904) P("Date system", "1904 (dates count from 1904-01-01, the old Mac setting)", "workbook stream");
    if (W.locked) add("note", "Cell contents were not read", "The workbook is encrypted, so only its document properties could be read. Open it in Excel with the password and save a copy without one. That rewrites the file's properties, so keep the original.");
    else add("info", "Old Excel format", "This is the binary .xls format. The page reads its properties, sheets, values, and hidden parts." + (R.sheets.some(function (s) { return s.opaque; }) ? " Some formulas use features this page does not decode, so those are shown without their text and are not compared with their neighbors." : "") + " The calculation chain, the text of comments, and the definitions of names are not read from .xls files.");
  }
  async function analyze(buf, name, opts) {
    var b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var R = { version: VERSION, file: { name: name || "", bytes: b.length, sha256: await sha256(b), kind: "" }, parts: [], texts: {}, props: [], workbook: {}, sheets: [], findings: [], runs: [], rows: [], near: [], related: [], columns: [], formulas: [], chain: [], orphans: [], names: [], links: [], comments: [], pivots: [], rules: [], revisions: null, skipped: [] };
    var ctx = { count: 0, date1904: false, xfs: null };
    function add(level, title, detail) { R.findings.push({ level: level, title: title, detail: detail || "" }); }
    function P(label, value, from) { if (value !== undefined && value !== null && String(value).trim() !== "") R.props.push([label, clip(value, 300), from]); }
    var isZip = b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5), isOle = b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0;
    if (!isZip && !isOle && b.length > 100) { for (var z = b.length - 22, zl = Math.max(0, b.length - 66000); z >= zl; z--) if (b[z] === 0x50 && b[z + 1] === 0x4b && b[z + 2] === 5 && b[z + 3] === 6) { isZip = true; break; } }      // a zip with other bytes in front of it
    try {
      if (isZip) await readZip(b, R, ctx, add, P);
      else if (isOle) readOle(b, R, ctx, add, P);
      else if (b[0] === 0x09 && (b[1] === 0 || b[1] === 2 || b[1] === 4 || b[1] === 8) && b[3] === 0 && b.length > 8) { R.file.kind = "Very old Excel file"; R.error = "This is a worksheet from Excel 4.0 or earlier, which this page can't read. Opening it in a spreadsheet program and saving it as .xlsx makes it readable, but that also rewrites the file's properties, so keep the original."; }
      else {
        var bom16 = b.length > 1 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)), odd = 0, k, s;
        if (!bom16) for (k = 0; k < Math.min(b.length, 4000); k++) if (b[k] === 0 || (b[k] < 9) || (b[k] > 13 && b[k] < 32 && b[k] !== 27)) odd++;
        if (odd > 4 || !b.length) { R.file.kind = "Unknown"; R.error = b.length ? "This doesn't look like a spreadsheet. Add an Excel workbook (.xlsx, .xlsm or .xls) or a .csv file." : "The file is empty."; }
        else if (b.length > 200e6) { R.file.kind = "Text file"; R.error = "This text file is too large to read here (" + Math.round(b.length / 1e6) + " MB)."; }
        else {
          if (bom16) s = textOf(b); else { try { s = new TextDecoder("utf-8", { fatal: true }).decode(b); } catch (e) { s = decode(b, "windows-1252"); R.file.encoding = "not UTF-8, read as Windows-1252"; } }
          var start = s.slice(0, 2000).replace(/^\s+/, "");
          if (/^<\?mso-application|urn:schemas-microsoft-com:office:spreadsheet/.test(start)) { R.file.kind = "Excel 2003 XML spreadsheet"; R.error = "This is an Excel 2003 XML spreadsheet, which this page can't read. Saving it as .xlsx makes it readable, but that also rewrites the file's properties, so keep the original."; }
          else if (/^<(!doctype html|html|table|meta|head|body|style)\b/i.test(start)) { R.file.kind = "Web page"; R.error = "This file is a web page (HTML), even if its name ends in .xls. Some systems export tables this way. This page can't read it. Saving it as .xlsx makes it readable."; }
          else if (start[0] === "<") { R.file.kind = "XML file"; R.error = "This is an XML file, not a spreadsheet this page can read. Add an Excel workbook (.xlsx, .xlsm or .xls) or a .csv file."; }
          else if (/^ID;P/.test(start)) { R.file.kind = "SYLK file"; R.error = "This is a SYLK file, an old text format for spreadsheets, which this page can't read."; }
          else {
            R.file.kind = "Delimited text (CSV)"; var S0 = newSheet(name || "CSV", 1, "visible", "worksheet"); S0.cells = csvSheet(s); S0.padded = true; R.sheets.push(S0); ctx.count = S0.cells.length;
            if (S0.cells.length >= MAX_CELLS) R.skipped.push("Only the first " + MAX_CELLS.toLocaleString("en-US") + " filled cells of the file were read.");
            add("info", "Plain text file", "A CSV file holds only the values. It has no document properties, formulas, hidden sheets, or editing leftovers, so only the checks on the numbers apply." + (R.file.encoding ? " The text is " + R.file.encoding + "." : ""));
          }
        }
      }
    } catch (e) { R.error = "The file could not be read. It may be damaged, or it may use a feature this page does not know."; R.detail = String(e && e.message || e); }
    if (R.error) { R.sheets = []; return R; }
    if (R.sheets.some(function (s) { return s.truncated; }) && R.file.kind !== "Delimited text (CSV)") R.skipped.push("The workbook has more than " + MAX_CELLS.toLocaleString("en-US") + " filled cells. Cells after that number were not read, so the checks on numbers and formulas cover only part of the workbook.");
    report(R, ctx, add, opts || {});
    return R;
  }

  function report(R, ctx, add, opts) {
    var W = R.workbook, has = function (re) { return R.parts.filter(function (p) { return re.test(p.name); }); };
    // properties that don't fit together
    var tc = Date.parse(W.created || ""), tm = Date.parse(W.modified || "");
    if (tc === tc && tm === tm && tm < tc - 60000) add("info", "Last saved before it was created", "The properties give " + W.created + " as the creation time and " + W.modified + " as the last save. This happens when one of the two times was written in local time and the other was not, when a file is built from a template or a copy, and when a computer's clock was off.");
    if (TEMPLATE_TIMES[W.created] && /excel/i.test(W.program || "")) add("info", "Creation time is a built-in value", W.created + " is the creation time Excel puts in every new blank workbook of some versions. It is not the time this workbook was started.");
    if (/excel/i.test(W.program || "") && W.appName && W.appName !== "xl") add("note", "Two programs are named", "The document properties give the program as " + clip(W.program, 60) + ", and the workbook part says it was written by " + clip(W.appName, 40) + ". A file made in one program and saved in another can keep some of the first program's properties.");
    if (W.listedSheets && W.listedSheets.length) {
      var now = R.sheets.filter(function (s) { return s.kind === "worksheet" && s.state !== "veryHidden"; }).map(function (s) { return s.name; }), then = W.listedSheets, gone = then.filter(function (n) { return now.indexOf(n) < 0; }), fresh = now.filter(function (n) { return then.indexOf(n) < 0; });
      if (!R.sheets.length) add("info", "Sheets named in the properties", list(then.map(function (n) { return clip(n, 40); }), 30) + ".");
      else if (gone.length || fresh.length) add("note", "Sheet list in the properties differs from the workbook", "When Excel saves a workbook it writes the names of its worksheets into the document properties. Here that list is " + list(then.map(function (n) { return clip(n, 40); }), 12) + ", and the worksheets in the workbook are " + list(now.map(function (n) { return clip(n, 40); }), 12) + (R.sheets.some(function (s) { return s.kind === "worksheet" && s.state === "veryHidden"; }) ? " (very hidden sheets are not part of Excel's list and are left out here)" : "") + ". A difference usually means that a program other than Excel changed the sheets after the list was written, or wrote the list itself.");
    }
    // sheets
    var hidden = R.sheets.filter(function (s) { return s.state !== "visible"; }), allCols = [], total = { cells: 0 };
    R.sheets.forEach(function (S) {
      var c = S.cells || [], st = { cells: c.length, numbers: 0, dates: 0, text: 0, errors: 0, formulas: 0, rows: 0, cols: 0 }, errs = [], i, x;
      for (i = 0; i < c.length; i++) { x = c[i]; if (x.k === "n") st.numbers++; else if (x.k === "d") st.dates++; else if (x.k === "s") st.text++; else if (x.k === "e") { st.errors++; if (errs.length < 8) errs.push(ref(x.r, x.c) + " " + x.v); } if (x.fr !== undefined) st.formulas++; if (x.r >= st.rows) st.rows = x.r + 1; if (x.c >= st.cols) st.cols = x.c + 1; }
      S.stats = st; total.cells += c.length;
      layoutCheck(S);
      if (S.hiddenRows.length) add("note", plural(S.hiddenRows.length, "hidden row") + " in " + clip(S.name, 60), (S.hiddenRows.length === 1 ? "Row " : "Rows ") + compress(S.hiddenRows) + (S.filtered ? ". The sheet has a filter set" + (S.filter && S.filter !== "yes" ? " on " + S.filter : "") + ", which hides rows that don't match." : "."));
      if (S.hiddenCols.length) add("note", "Hidden columns in " + clip(S.name, 60), "Columns " + list(S.hiddenCols, 20) + ".");
      if (st.errors) add("info", plural(st.errors, "error value") + " in " + clip(S.name, 60), errs.join(", ") + (st.errors > errs.length ? ", and " + (st.errors - errs.length) + " more" : "") + ".");
      if (S.sort) add("info", "Sort order recorded in " + clip(S.name, 60), "The sheet was last sorted on " + clip(S.sort, 200) + ".");
      if (S.kind === "macro") add("note", "Excel 4.0 macro sheet: " + clip(S.name, 60), "This sheet holds macros in the old Excel 4.0 macro language. This page lists its cells and does not interpret them.");
      if (S.stray) add("note", plural(S.stray.length, "cell") + " far from the rest in " + clip(S.name, 60), "These cells sit apart from the main block of the sheet, past a wide gap of empty rows or columns: " + S.stray.join(", ") + ". Notes, side calculations, and leftovers are often kept out of view this way.");
      if (S.beyond) add("info", "Empty formatted cells past the data in " + clip(S.name, 60), plural(S.beyond.cells, "cell") + (S.beyond.more ? " or more" : "") + " with formatting and no content lie outside the filled range " + S.used + ", reaching " + [S.beyond.row ? "row " + S.beyond.row : "", S.beyond.col ? "column " + S.beyond.col : ""].filter(Boolean).join(" and ") + ". This is left when contents are cleared, and also when formatting is applied to a larger area than the data.");
      if (S.links && S.links.length) add("note", plural(S.links.length, "hyperlink") + " to local files in " + clip(S.name, 60), list(S.links, 5) + ". File paths can name folders and users.");
      if (S.scenarios) add("info", plural(S.scenarios.length, "scenario") + " in " + clip(S.name, 60), list(S.scenarios, 8) + ".");
      if (S.rules) S.rules.forEach(function (r) { if (R.rules.length < 400) R.rules.push({ sheet: S.name, kind: r.kind, range: r.range, rule: r.rule, note: r.note }); });
    });
    if (hidden.length) add(hidden.some(function (s) { return s.state === "veryHidden" || (s.stats && s.stats.cells) || s.kind !== "worksheet"; }) ? "flag" : "note", plural(hidden.length, "hidden sheet"), list(hidden.map(function (s) { return clip(s.name, 60) + (s.state === "veryHidden" ? " (very hidden: it can't be shown from Excel's menus)" : "") + (s.kind === "worksheet" ? s.stats && s.stats.cells ? " with " + plural(s.stats.cells, "filled cell") : " (empty)" : ""); }), 12) + ".");
    var nv = 0, nc = 0; R.sheets.forEach(function (S) { nv += S.validations || 0; nc += S.conditional || 0; });
    if (nv || nc) add("info", "Validation and conditional formatting rules", [nv ? plural(nv, "data validation rule") : "", nc ? plural(nc, "conditional format") : ""].filter(Boolean).join(" and ") + ". Validation rules show which values a cell was meant to accept. Conditional formats can color or hide values. The rules are listed under Everything that was read.");

    // leftovers and extras
    var orphans = W.orphanCount || R.orphans.length;
    // text used only on a sheet that was not read would look unused
    if (ctx.partial || R.sheets.some(function (s) { return s.truncated || s.unread; })) { if (orphans) R.skipped.push("Text stored but not used by any cell is not reported, because not every sheet was read in full."); orphans = 0; R.orphans = []; W.orphanCount = 0; }
    if (orphans) add("note", plural(orphans, "piece") + " of text stored but not shown in any cell", "The workbook's list of text holds entries that no cell uses. They can be left from cells that were deleted or overwritten, and some programs that write Excel files leave such entries as a matter of course. The file does not show which. Examples: " + R.orphans.slice(0, 6).map(function (s) { return "\"" + clip(s, 50) + "\""; }).join(", ") + (orphans > 6 ? ", and " + (orphans - 6) + " more" : "") + ".");
    if (R.links.length) add("note", plural(R.links.length, "link") + " to other files", "The workbook refers to: " + list(R.links, 5) + ". Paths can name folders and users, and the workbook keeps a copy of the values it last read.");
    var hn = R.names.filter(function (n) { return n.hidden && !/^_xlnm\.|^_xlfn\.|^_xlpm\.|^_xleta\./.test(n.name); }), bad = R.names.filter(function (n) { return /#REF!/.test(n.value); });
    if (hn.length) add("note", plural(hn.length, "hidden defined name"), list(hn.map(function (n) { return clip(n.name, 60) + " = " + clip(n.value, 80); }), 8, "; ") + ".");
    if (bad.length) add("info", plural(bad.length, "defined name") + " pointing at deleted cells", list(bad.map(function (n) { return clip(n.name, 60) + " = " + clip(n.value, 80); }), 8, "; ") + ".");
    var nComments = 0, authors = {}; R.comments.forEach(function (c) { nComments += c.n; c.authors.forEach(function (a) { authors[a] = 1; }); });
    if (R.comments.length) add("info", plural(nComments, "comment"), (Object.keys(authors).length ? "Authors: " + list(Object.keys(authors).map(function (a) { return clip(a, 60); }), 10) + ". " : "") + list([].concat.apply([], R.comments.map(function (c) { return c.sample.map(function (s) { return (c.sheet ? c.sheet + "!" : "") + s; }); })), 4, " | "));
    R.pivots.slice(0, 20).forEach(function (p) {
      add("note", "Pivot table cache", "A pivot table keeps its own copy of its source data" + (p.source ? " (" + clip(p.source, 80) + ")" : "") + (p.records ? ", " + p.records + " records" : "") + (p.by ? ", last refreshed by " + clip(p.by, 60) : "") + (p.when ? " on " + p.when : "") + ". The copy can hold rows that were later changed or deleted in the sheet." + (p.missing ? " The source sheet, " + clip(p.missing, 60) + ", is not in this workbook." : "") + (p.outside ? " The source is in another file." : "") + (p.rowsNow !== undefined ? " The source range named in the cache covers " + plural(p.rowsNow, "row") + " below its header row, which is not the number of records." : "") + " Part: " + p.part + ".");
    });
    if (R.pivots.length > 20) add("note", "More pivot table caches", (R.pivots.length - 20) + " more pivot caches are listed under Everything that was read.");
    if (has(/vbaProject\.bin$/i).length) add("note", "Macros present", "The workbook contains a VBA project (" + has(/vbaProject\.bin$/i)[0].name + "). This page does not read macro code.");
    if (R.revisions) {
      var rv = R.revisions;
      add("flag", "Change history present", "The workbook holds a shared-workbook change log with " + plural(rv.saves.length, "saved session") + " and " + plural(rv.total, "recorded change") + (rv.users.length ? ", by " + list(rv.users.map(function (u) { return clip(u, 40); }), 6) : "") + ". The log can list earlier values of cells, with user names and times." + (rv.changes.length ? " First entries: " + list(rv.changes.map(function (c) { return clip(c.what, 90) + (c.when ? " (" + c.when + (c.user ? ", " + clip(c.user, 30) : "") + ")" : ""); }), 3, "; ") + "." : ""));
    }
    if (has(/(^|\/)embeddings\//i).length) add("info", plural(has(/(^|\/)embeddings\//i).length, "embedded file"), list(has(/(^|\/)embeddings\//i).map(function (p) { return p.name; }), 6) + ".");
    if (has(/(^|\/)connections\.xml$/i).length || has(/(^|\/)queryTables\//i).length) add("note", "Data connections present", "The workbook defines connections to outside data (connections.xml or query tables), which can name servers, files, and queries.");
    if (has(/^customXml\//i).length) add("info", "Custom XML parts", has(/^customXml\//i).length + " parts under customXml, often added by SharePoint or other document systems.");
    var stamps = {}; R.parts.forEach(function (p) { if (p.date) stamps[p.date] = 1; }); W.stamps = Object.keys(stamps).sort();
    if (W.stamps.length) add("info", "Zip timestamps", W.stamps.length === 1 && /^1980-01-01|^1980-00-00/.test(W.stamps[0]) ? "Every part is stamped " + W.stamps[0] + ", which is what Excel writes. The stamps carry no information here." : "The parts inside the file are stamped " + (W.stamps.length > 3 ? "from " + W.stamps[0] + " to " + W.stamps[W.stamps.length - 1] : W.stamps.join(", ")) + ". Excel stamps every part 1980-01-01, so other stamps suggest that another program wrote or repacked the file. They come from the clock of the computer that did so and say nothing about when the data were entered.");

    // numbers
    R.sheets.forEach(function (S) { if (S.cells && S.cells.length) { S.cols = columns(S); allCols = allCols.concat(S.cols); if (S.repeatedCells) R.skipped.push("The sheet " + clip(S.name, 60) + " gives a value to the same cell more than once, in " + plural(S.repeatedCells, "place") + ". Only the first value of each such cell was checked."); } });
    var colRuns = columnRuns(allCols, R), rowRunsAll = [];
    R.sheets.forEach(function (S) {
      if (!S.cols) return;
      markDependent(S.cols); if (opts.keepCells) S.dependent = S.cols.filter(function (c) { return c.dep; }).map(function (c) { return c.name; });
      var rr = rowRuns(S, S.cols, R); if (rr.length) { var many = rr.length > Math.max(20, 0.02 * S.stats.rows); rowRunsAll = rowRunsAll.concat(rr.slice(0, 100)); add(many ? "info" : "note", plural(rr.length, "repeated run") + " along the rows of " + clip(S.name, 60), "The same numbers appear side by side in two different rows. The least likely by chance is " + rr[0].length + " numbers" + (rr[0].shift ? ", " + shiftText(rr[0].shift) : "") + ": " + rr[0].where + " (" + rr[0].values.join(", ") + (rr[0].length > rr[0].values.length ? ", …" : "") + ")." + (many ? " There are many of these, which is usual when one person or unit takes several rows." : " This is expected when one person or unit takes several rows, and when rows share set values.")); }
      var rc = rowChecks(S, S.cols);
      if (rc.same.length) { var inRows = rc.same.reduce(function (a, g) { return a + g.rows.length; }, 0), lots = inRows > Math.max(10, 0.05 * rc.rows); R.rows.push({ sheet: S.name, groups: rc.same.slice(0, 200), total: rc.same.length }); add(lots ? "info" : "note", plural(rc.same.length, "set") + " of identical rows in " + clip(S.name, 60), "Rows whose numbers all match another row, where a match by chance would be unlikely. Results of formulas are not compared. The largest: rows " + list(rc.same[0].rows, 10) + " (" + rc.same[0].values.join(", ") + (rc.same[0].n > 6 ? ", …" : "") + ")." + (lots ? " Many rows are involved, which points to the layout of the sheet." : " Columns that count up like an ID are ignored.")); }
      if (rc.near.length) { var lots2 = rc.near.length > Math.max(10, 0.02 * rc.rows); R.near.push({ sheet: S.name, pairs: rc.near.slice(0, 200), total: rc.near.length }); add(lots2 ? "info" : "note", plural(rc.near.length, "pair") + " of rows that differ in one number in " + clip(S.name, 60), "Two rows match in every number except one. Results of formulas are not compared. For example, rows " + rc.near[0].rows.join(" and ") + " match in " + (rc.near[0].n - 1) + " numbers and differ in column " + rc.near[0].col + " (" + rc.near[0].values.join(" and ") + ")." + (lots2 ? " There are many such pairs, which is usual when one person or unit takes several rows." : " This is expected when one person or unit takes several rows.")); }
      relatedColumns(S, S.cols, R).forEach(function (p) { if (R.related.length < 300) R.related.push(p); });
    });
    // a whole-column match on one sheet is reported once, as a pair of related columns
    colRuns = colRuns.filter(function (r) { return !(r.a.sheet === r.b.sheet && r.a.r0 === r.b.r0 && R.related.some(function (p) { return p.sheet === r.a.sheet && ((p.a === colName(r.a.col) && p.b === colName(r.b.col)) || (p.b === colName(r.a.col) && p.a === colName(r.b.col))); })); });
    W.runCount = colRuns.length; R.runs = colRuns.slice(0, 200).concat(rowRunsAll.slice(0, 100));
    if (colRuns.length) {
      var kindCount = function (k) { return colRuns.filter(function (r) { return r.kind === k; }).length; }, some = function (k, one, many) { return k ? " " + (colRuns.length === 1 ? "It " + one : k === colRuns.length ? "All of them " + many : k === 1 ? "One " + one : k + " " + many) : ""; };
      var strong = colRuns.filter(function (r) { return !r.kind && r.chance <= -6 && r.length >= 8 && r.distinct >= 5; }), top = strong[0] || colRuns.filter(function (r) { return !r.kind; })[0] || colRuns[0], whole = kindCount("whole"), lay = kindCount("layout"), ali = kindCount("aligned"), seq = kindCount("sequence"), sub = kindCount("subset"), per = kindCount("periodic");
      add(strong.length ? "flag" : "note", plural(colRuns.length, "repeated run") + " of numbers", "The same numbers appear in a row in two places. " + (top === colRuns[0] ? "The least likely by chance" : "The first to look at") + " is " + top.length + " numbers" + (top.shift ? ", " + shiftText(top.shift) : "") + ": " + top.where + " (" + top.values.join(", ") + (top.length > top.values.length ? ", …" : "") + ")." + some(whole, "covers a whole column, which is what a copied column looks like.", "cover a whole column, which is what a copied column looks like.") + some(ali, "is in the same rows of two columns, which is common when two columns record related things.", "are in the same rows of two columns, which is common when two columns record related things.") + some(lay, "repeats together with the labels in a nearby column, which is what a repeated block of rows looks like.", "repeat together with the labels in a nearby column, which is what a repeated block of rows looks like.") + some(seq, "is a rising or falling sequence that repeats its steps, as counters and sorted codes do.", "are rising or falling sequences that repeat their steps, as counters and sorted codes do.") + some(sub, "is in a column that equals another column once some rows are left out, which is what a filtered or cleaned copy of a sheet looks like.", "are in columns that equal another column once some rows are left out, which is what a filtered or cleaned copy of a sheet looks like.") + some(per, "starts again at even intervals down its column, which is what a fixed list of conditions or items looks like.", "start again at even intervals down their column, which is what a fixed list of conditions or items looks like.") + " Repeats are expected in some layouts, such as one participant on several rows, or a column copied to another sheet on purpose.");
    }
    if (R.related.length) add("note", plural(R.related.length, "pair") + " of columns that match", "Columns of plain numbers (no formulas) where one equals the other, or the other plus or times a constant, in at least nine rows out of ten: " + list(R.related.map(describeRelated), 4, "; ") + ". Rows that hold a column's most common value are left out of the count. Copies, unit changes, and repeated measures that did not change are ordinary reasons. Rows that break the pattern show where the two columns part.");

    // columns of typed numbers
    var checked = [], tested = 0;
    allCols.forEach(function (c) { var o = columnChecks(c, ctx); if (o) { checked.push(o); if (o.digitP !== undefined) tested++; } });
    var derived = {}; R.related.forEach(function (p) { if (p.kind !== "equal") derived[p.sheet + "!" + p.b] = 1; });       // a column that is another column times or plus a constant is computed, not measured
    var uneven = checked.filter(function (o) { return o.digitP !== undefined && o.digitP < 0.001 / Math.max(1, tested) && !derived[o.sheet + "!" + o.col]; }), prec = checked.filter(function (o) { return o.precision; }), filled = checked.filter(function (o) { return o.filled !== undefined; }), styled = checked.filter(function (o) { return o.styled; }), asText = checked.filter(function (o) { return o.text; });
    checked.forEach(function (o) {
      o.notes = [];
      if (uneven.indexOf(o) >= 0) o.notes.push("Last digits are uneven (" + pText(o.digitP) + ").");
      if (o.precision) o.notes.push(plural(o.precision.length, "cell") + " with more decimals than the usual " + o.usualDecimals + ": " + list(o.precision, 8) + ".");
      if (o.filled !== undefined) o.notes.push("One value, " + o.filled + ", fills " + Math.round(100 * o.topShare) + "% of the cells.");
      if (o.styled) o.notes.push(plural(o.styled.length, "cell") + " with a different " + (o.styledHow.join(" and ") || "format") + ": " + list(o.styled, 12) + ".");
      if (o.text) o.notes.push(plural(o.text.length, "number") + " stored as text: " + list(o.text, 8) + ".");
    });
    if (uneven.length) add("note", "Uneven last digits in " + plural(uneven.length, "column"), list(uneven.map(function (o) { return o.name + ": " + pText(o.digitP) + ", " + o.digitN + " different values, digits " + (o.digits[0] === null ? "1" : "0") + " to 9 occur " + o.digits.filter(function (d) { return d !== null; }).join(", ") + " times"; }), 4, "; ") + ". Measured values usually end in each digit about equally often. Rounding, a habit of reading an instrument to the nearest 5 or 10, prices, and values computed from other numbers all give uneven digits for ordinary reasons." + (uneven.some(function (o) { return o.digits[0] === null; }) ? " A workbook does not store a final 0 after the decimal point, and many programs leave it out of text files too, so for columns with decimals only the digits 1 to 9 are compared." : "") + (tested > 1 ? " The threshold allows for the " + tested + " columns that were tested." : ""));
    if (prec.length) add("note", "Cells with more decimals than the rest of their column", list(prec.map(function (o) { return o.name + ", usually " + plural(o.usualDecimals, "decimal") + ": " + list(o.precision, 6); }), 5, "; ") + ". A value with extra decimals was often pasted or computed rather than typed like its neighbors.");
    if (filled.length) add("note", "One value repeated far more than any other", list(filled.map(function (o) { return o.name + ": " + o.filled + " in " + o.topCount + " of " + o.n + " cells"; }), 6, "; ") + ". A default entry, a code for a missing value, and a filled-in average all look like this.");
    if (styled.length) { var cellsS = [].concat.apply([], styled.map(function (o) { return o.styled.map(function (r) { return o.sheet + "!" + r; }); })), how = {}; styled.forEach(function (o) { o.styledHow.forEach(function (h) { how[h] = 1; }); }); add("note", plural(cellsS.length, "cell") + " formatted differently from the rest of " + (cellsS.length === 1 ? "its column" : styled.length === 1 ? "their column" : "their columns"), (cellsS.length <= 10 ? cellsS.join(", ") : list(bySheet(styled), 4, "; ")) + ". The difference is in the " + (Object.keys(how).join(", ") || "format") + ". Someone may have marked these cells, or they may have been pasted from elsewhere."); }
    if (asText.length) add("note", "Numbers stored as text", list(asText.map(function (o) { return o.name + ": " + list(o.text, 6); }), 5, "; ") + ". Formulas and most statistics skip these cells. They often come from pasting or from typing an apostrophe first.");
    W.columnCount = checked.length; R.columns = checked.slice(0, 1500).map(function (o) { return { name: o.name, n: o.n, computed: o.computed, distinct: o.distinct, min: o.min, max: o.max, decimals: o.decimals, long: o.long, digits: o.digits, digitP: o.digitP, notes: o.notes }; });
    if (checked.length > 1500) R.skipped.push("The table of columns lists the first 1,500 of " + checked.length + " columns of numbers. All of them were checked.");

    // formulas
    var fc = [], consts = [], reported = new Set();
    allCols.forEach(function (c) { var o = formulaChecks(c); if (o) fc.push(o); });
    R.sheets.forEach(function (S) { if (S.cells && S.cells.length) constantCheck(S).forEach(function (x) { x.sheet = S.name; consts.push(x); reported.add(x.cell); }); });
    var typedCols = fc.filter(function (o) { return o.typed; });
    if (typedCols.length) add(typedCols.some(function (o) { return o.formulas >= 20; }) ? "flag" : "note", "Plain numbers among formulas", list(typedCols.map(function (o) { return o.name + ": " + plural(o.typed.length, "plain number") + " among " + o.formulas + " formulas (" + list(o.typed, 8) + ")"; }), 6, "; ") + ". A plain number is a cell that holds a number and no formula. Inside a column of formulas it does not change when its inputs change. It can be a correction, a pasted value, or a formula that was overwritten. The file does not show which.");
    if (consts.length) {
      var added = consts.filter(function (x) { return x.kind === "added"; });
      add(added.length ? "flag" : "note", plural(consts.length, "formula") + " with a number that the same formula elsewhere does not have", list(consts.map(function (x) { return x.sheet + "!" + showFormula(x.cell) + (x.kind === "added" ? " is the formula of " + x.others + " other cells with " + x.number + " added at the " + x.where : " has " + x.number + " where " + x.others + " cells with the same formula have " + x.usual); }), 6, "; ") + ". A constant that is in only one copy of a formula shifts or scales that one result. It can be a deliberate adjustment for a special case.");
    }
    var unlike = [];
    fc.forEach(function (o) { if (!o.offCells) return; var off = o.offCells.filter(function (c) { return !reported.has(c); }); if (off.length) unlike.push({ name: o.name, formulas: o.formulas, off: off.map(showFormula), usual: showFormula(o.usualCell), few: off.length <= Math.max(2, 0.05 * o.formulas) }); });
    if (unlike.length) add(unlike.some(function (o) { return o.few && o.formulas >= 20; }) ? "flag" : "note", "Formulas unlike the rest of their column", list(unlike.map(function (o) { return o.name + ": " + o.off.length + " of " + o.formulas + " formulas " + (o.off.length === 1 ? "differs" : "differ") + " from the usual form (" + o.usual + "): " + list(o.off, 5, "; "); }), 5, ". ") + ". A formula can differ for good reasons, such as a subtotal or a special case. Totals that refer to their own column are not counted, and neither are the first and last formula of a column.");
    R.formulas = typedCols.map(function (o) { return { column: o.name, kind: "plain numbers among " + o.formulas + " formulas", cells: o.typed.slice(0, 100) }; }).concat(consts.slice(0, 200).map(function (x) { return { column: x.sheet + "!" + colName(x.cell.c), kind: x.kind === "added" ? "number added to a formula used in " + x.others + " other cells" : "different number from " + x.others + " cells with the same formula (" + x.usual + ")", cells: [showFormula(x.cell)] }; })).concat(unlike.map(function (o) { return { column: o.name, kind: "unlike the usual form (" + o.usual + ")", cells: o.off.slice(0, 100) }; }));
    R.chain.forEach(function (c) {
      add("flag", "Formulas out of sequence in " + clip(c.sheet, 60) + "!" + c.col, "Excel's calculation chain lists this column's " + c.n + " formulas in row order, except for " + list(c.groups.map(function (g) { return (g.rows.length > 1 ? "rows " : "row ") + compress(g.rows) + ", listed between rows " + g.between.join(" and "); }), 6, "; ") + ". A cell that is cut and pasted keeps its old place in the chain, so moving rows after their formulas were entered leaves this pattern. Excel also reorders the chain itself when it recalculates, and other edits can change it. The order is a reason to look at these rows. It does not show that they were moved, or why.");
    });
    if (R.sheets.length && !total.cells && !R.findings.some(function (f) { return /not read/.test(f.title); })) add("info", "No filled cells", R.sheets.some(function (s) { return s.kind === "chart"; }) && !R.sheets.some(function (s) { return s.kind !== "chart"; }) ? "The workbook holds only chart sheets, so there are no cells to check. The numbers behind a chart are stored inside the chart parts, which this page does not read." : "None of the sheets has a filled cell, so the checks on numbers and formulas had nothing to read.");
    var order = { flag: 0, note: 1, info: 2 }; R.findings.forEach(function (f, i) { f.i = i; }); R.findings.sort(function (a, b) { return order[a.level] - order[b.level] || a.i - b.i; }); R.findings.forEach(function (f) { delete f.i; });
    R.sheets.forEach(function (S) { if (!opts.keepCells) delete S.cells; delete S.cols; delete S.blanks; delete S.arrays; delete S.rules; });      // keepCells is for tests
  }
  return { analyze: analyze, version: VERSION, _shifted: shifted };
})();
if (typeof module !== "undefined") module.exports = ExcelForensics;
// When the page loads this file as a worker, it reads the file off the main thread so that the page stays usable
if (typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope) {
  self.onmessage = function (e) {
    ExcelForensics.analyze(e.data.bytes, e.data.name).then(function (R) { self.postMessage({ report: R }); }, function (x) { self.postMessage({ failed: String(x && x.message || x) }); });
  };
}
