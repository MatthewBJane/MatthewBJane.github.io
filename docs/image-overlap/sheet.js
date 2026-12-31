/* Image Forensics Suite: one finding written as a plain PDF (standard fonts, JPEG pictures, no libraries),
   so that it can be filed and read the same way anywhere. */
var FindingSheet = (function () {
  "use strict";
  var W = 612, H = 792, M = 54, HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
  var MAP = { "\u2026": "...", "\u2013": "-", "\u2014": "-", "\u2018": "'", "\u2019": "'", "\u201c": "\"", "\u201d": "\"", "\u00d7": "x", "\u2264": "<=", "\u2265": ">=", "\u2212": "-", "\u00a0": " ", "\t": " " };
  function plain(s) { return String(s).replace(/[^\x20-\x7e\xa1-\xff]/g, function (c) { return MAP[c] !== undefined ? MAP[c] : (c === "\n" || c === "\r") ? " " : "?"; }); }
  function width(s, size, bold) { var w = 0, i, c; for (i = 0; i < s.length; i++) { c = s.charCodeAt(i) - 32; w += c >= 0 && c < 95 ? HELV[c] : 556; } return w * size / 1000 * (bold ? 1.08 : 1); }
  function wrap(s, size, bold, max) {
    var out = [], line = "", words = plain(s).split(" "), i, w, k;
    for (i = 0; i < words.length; i++) {
      w = words[i];
      while (width(w, size, bold) > max) { k = w.length; while (k > 1 && width(w.slice(0, k), size, bold) > max) k--; if (line) { out.push(line); line = ""; } out.push(w.slice(0, k)); w = w.slice(k); }
      if (width(line + (line ? " " : "") + w, size, bold) > max) { out.push(line); line = w; } else line += (line ? " " : "") + w;
    }
    if (line || !out.length) out.push(line); return out;
  }
  function latin(b) { var s = "", i; for (i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; }
  /* S: { title, byline, footer, logo: {bytes,w,h} (gray JPEG), blocks: [ {h}, {p, bold, small, gray}, {pair:[k,v]}, {img:{bytes,w,h}, note} ] } */
  function build(S) {
    var pages = [[]], y = H - M, imgs = [], logoW = 78;
    function page() { pages.push([]); y = H - M; }
    function need(h) { if (y - h < M + 18) page(); }
    function put(s, x, size, font, gray) { pages[pages.length - 1].push("BT /" + font + " " + size + " Tf " + (gray || 0) + " g " + x.toFixed(1) + " " + y.toFixed(1) + " Td (" + s.replace(/[\\()]/g, "\\$&") + ") Tj ET"); }
    function text(s, o) { o = o || {}; var size = o.size || 10, lead = size * 1.38, narrow = S.logo && pages.length === 1 && y > H - M - 100 ? logoW + 16 : 0; wrap(s, size, o.bold, W - 2 * M - narrow).forEach(function (l) { need(lead); y -= lead; put(l, M, size, o.bold ? "F2" : "F1", o.gray); }); y -= o.after === undefined ? 4 : o.after; }
    y -= 8; text(S.title, { size: 20, bold: true, after: 6 }); text(S.byline, { size: 9.5, gray: 0.3, after: 10 });
    S.blocks.forEach(function (b) {
      if (b.h) { need(60); y -= 12; text(b.h, { size: 13, bold: true, after: 2 }); pages[pages.length - 1].push("0.6 G 0.5 w " + M + " " + (y - 1).toFixed(1) + " m " + (W - M) + " " + (y - 1).toFixed(1) + " l S"); y -= 7; }
      else if (b.pair) { var kw = 150, narrow = S.logo && pages.length === 1 && y > H - M - 100 ? logoW + 16 : 0, lines = wrap(b.pair[1], 9.5, false, W - 2 * M - kw - narrow); lines.forEach(function (l, i) { need(13); y -= 13; if (!i) put(plain(b.pair[0]), M, 9.5, "F2", 0.25); put(l, M + kw, 9.5, "F1"); }); y -= 2; }
      else if (b.img) { var iw = W - 2 * M, ih = iw * b.img.h / b.img.w, top = 300; if (ih > top) { iw *= top / ih; ih = top; } need(ih + 26); if (b.note) text(b.note, { size: 9.5, bold: true, after: 3 }); y -= ih; imgs.push(b.img); pages[pages.length - 1].push("q " + iw.toFixed(1) + " 0 0 " + ih.toFixed(1) + " " + M + " " + y.toFixed(1) + " cm /Im" + imgs.length + " Do Q"); y -= 12; }
      else text(b.p, { size: b.small ? 8.5 : 9.5, bold: b.bold, gray: b.gray });
    });
    var objs = [], n = pages.length, kids = [], i, first, res = "";
    objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
    objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"; objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
    function image(im, space) { var raw = latin(im.bytes); objs.push("<< /Type /XObject /Subtype /Image /Width " + im.w + " /Height " + im.h + " /ColorSpace /" + space + " /BitsPerComponent 8 /Filter /DCTDecode /Length " + raw.length + " >>\nstream\n" + raw + "\nendstream"); return objs.length - 1; }
    objs.length = 5; if (S.logo) res += " /Logo " + image(S.logo, "DeviceGray") + " 0 R"; imgs.forEach(function (im, k) { res += " /Im" + (k + 1) + " " + image(im, "DeviceRGB") + " 0 R"; });
    first = objs.length;
    for (i = 0; i < n; i++) {
      var body = pages[i].join("\n") + "\nBT /F1 8 Tf 0.4 g " + M + " 34 Td (" + plain(S.footer).replace(/[\\()]/g, "\\$&") + ") Tj ET BT /F1 8 Tf 0.4 g " + (W - M - 60) + " 34 Td (Page " + (i + 1) + " of " + n + ") Tj ET" + (S.logo && !i ? "\nq " + logoW + " 0 0 " + (logoW * S.logo.h / S.logo.w).toFixed(1) + " " + (W - M - logoW) + " " + (H - M - logoW * S.logo.h / S.logo.w + 14).toFixed(1) + " cm /Logo Do Q" : "");
      objs[first + 2 * i] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + W + " " + H + "] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject <<" + res + " >> >> /Contents " + (first + 1 + 2 * i) + " 0 R >>";
      objs[first + 1 + 2 * i] = "<< /Length " + body.length + " >>\nstream\n" + body + "\nendstream"; kids.push((first + 2 * i) + " 0 R");
    }
    objs[2] = "<< /Type /Pages /Kids [" + kids.join(" ") + "] /Count " + n + " >>";
    var out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", off = [], k;
    for (k = 1; k < objs.length; k++) { off[k] = out.length; out += k + " 0 obj\n" + objs[k] + "\nendobj\n"; }
    var x = out.length; out += "xref\n0 " + objs.length + "\n0000000000 65535 f \n"; for (k = 1; k < objs.length; k++) out += ("0000000000" + off[k]).slice(-10) + " 00000 n \n";
    out += "trailer\n<< /Size " + objs.length + " /Root 1 0 R >>\nstartxref\n" + x + "\n%%EOF\n";
    var bytes = new Uint8Array(out.length); for (i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255; return bytes;
  }
  return { build: build };
})();
if (typeof module !== "undefined") module.exports = FindingSheet;
