/* A small animated GIF writer. One palette for the whole animation, and pixels
   that did not change since the last frame are transparent, which keeps files small.
   GifWriter(w, h, samples): samples are RGBA arrays used to pick the palette. */
function GifWriter(w, h, samples) {
  "use strict";
  var out = [], prev = null, pal = palette(samples), cache = new Int16Array(1 << 18).fill(-1), CLEAR = 255;
  function u16(v) { out.push(v & 255, v >> 8 & 255); }
  function str(s) { for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i)); }

  function palette(list) {
    // grays get even steps of their own (flat areas must stay flat); the rest is median cut
    var px = [], gray = 0, all = 0;
    list.forEach(function (d) {
      var step = 4 * Math.max(1, Math.floor(d.length / 4 / 12000));
      for (var i = 0; i < d.length; i += step) {
        all++;
        if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) < 8) gray++;
        else px.push([d[i], d[i + 1], d[i + 2]]);
      }
    });
    var nc = px.length ? Math.max(24, Math.min(200, Math.round(255 * Math.sqrt(1 - gray / all)))) : 0, ng = 255 - nc, P = [], boxes = px.length ? [px] : [], i;
    for (i = 0; i < ng; i++) { var g = Math.round(i * 255 / (ng - 1)); P.push([g, g, g]); }
    while (boxes.length && boxes.length < nc) {
      var bi = -1, bs = 0, bc = 0;
      boxes.forEach(function (b, k) {
        if (b.length < 2) return;
        for (var c = 0; c < 3; c++) {
          var lo = 255, hi = 0;
          for (var q = 0; q < b.length; q++) { if (b[q][c] < lo) lo = b[q][c]; if (b[q][c] > hi) hi = b[q][c]; }
          var s = (hi - lo) * Math.sqrt(b.length);
          if (s > bs) { bs = s; bi = k; bc = c; }
        }
      });
      if (bi < 0) break;
      var B = boxes[bi].sort(function (p, q) { return p[bc] - q[bc]; }), m = B.length >> 1;
      boxes.splice(bi, 1, B.slice(0, m), B.slice(m));
    }
    boxes.forEach(function (b) {
      var s = [0, 0, 0]; b.forEach(function (p) { s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; });
      P.push(s.map(function (v) { return Math.round(v / b.length); }));
    });
    while (P.length < 256) P.push([0, 0, 0]);
    return { c: P, ng: ng };
  }
  function index(r, g, b) {
    if (Math.max(r, g, b) - Math.min(r, g, b) < 8) return Math.round((r + g + b) / 3 * (pal.ng - 1) / 255);
    var k = (r >> 2) << 12 | (g >> 2) << 6 | (b >> 2);
    if (cache[k] >= 0) return cache[k];
    var best = 0, bd = 1e9;
    for (var i = 0; i < 255; i++) {
      var c = pal.c[i], d = (c[0] - r) * (c[0] - r) * 0.8 + (c[1] - g) * (c[1] - g) + (c[2] - b) * (c[2] - b) * 0.6;
      if (d < bd) { bd = d; best = i; }
    }
    return (cache[k] = best);
  }
  function lzw(px) {
    var buf = [], cur = 0, bits = 0, size = 9, next = 258, table = new Int16Array(4096 * 256).fill(-1), i;
    function emit(c) { cur |= c << bits; bits += size; while (bits >= 8) { buf.push(cur & 255); cur >>>= 8; bits -= 8; } }
    emit(256);
    var p = px[0];
    for (i = 1; i < px.length; i++) {
      var k = p << 8 | px[i];
      if (table[k] >= 0) { p = table[k]; continue; }
      emit(p);
      if (next < 4096) { table[k] = next++; if (next - 1 === 1 << size && size < 12) size++; }
      else { emit(256); table.fill(-1); next = 258; size = 9; }
      p = px[i];
    }
    emit(p); emit(257); if (bits) buf.push(cur & 255);
    out.push(8);
    for (i = 0; i < buf.length; i += 255) { var n = Math.min(255, buf.length - i); out.push(n); for (var j = 0; j < n; j++) out.push(buf[i + j]); }
    out.push(0);
  }

  str("GIF89a"); u16(w); u16(h); out.push(0xf7, 0, 0);
  pal.c.forEach(function (c) { out.push(c[0], c[1], c[2]); });
  out.push(0x21, 0xff, 11); str("NETSCAPE2.0"); out.push(3, 1, 0, 0, 0);

  return {
    add: function (rgba, ms) {
      var n = w * h, ix = new Uint8Array(n), px = new Uint8Array(n);
      for (var i = 0, j = 0; i < n; i++, j += 4) { ix[i] = index(rgba[j], rgba[j + 1], rgba[j + 2]); px[i] = prev && prev[i] === ix[i] ? CLEAR : ix[i]; }
      prev = ix;
      out.push(0x21, 0xf9, 4, 0x05); u16(Math.round(ms / 10)); out.push(CLEAR, 0);
      out.push(0x2c); u16(0); u16(0); u16(w); u16(h); out.push(0);
      lzw(px);
    },
    end: function () { out.push(0x3b); return new Uint8Array(out); }
  };
}
