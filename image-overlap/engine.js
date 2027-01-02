/* Image Forensics Suite: the matching engine (no dependencies).
   OverlapEngine() is self-contained, so overlap.js can turn it into a Web Worker
   from its source text, and Node can load it for tests.

   1. SIFT keypoints and descriptors (Lowe, 2004) with RootSIFT scaling.
      A mirrored descriptor is a reordering of the original one, so flipped
      copies are searched without processing a flipped image.
   2. Each keypoint match proposes a position, rotation and scale. The proposal
      that the most other matches agree with is refined to a full affine map.
   3. The pixels decide: the map is refined on brightness directly, and the
      region is wherever the two pieces are locally correlated. */
function OverlapEngine() {
  "use strict";

  /* ---------- image helpers (gray = {w, h, d: Float32Array, 0..255}) ---------- */
  function toGray(img) {
    var n = img.width * img.height, d = new Float32Array(n), p = img.data;
    for (var i = 0, j = 0; i < n; i++, j += 4) d[i] = (p[j] + p[j + 1] + p[j + 2]) / 3;   // equal weights: blue stains would vanish in luminance
    return { w: img.width, h: img.height, d: d, rgb: p };
  }
  /* Printed marks: letters, lines, frames, label boxes, and the page itself.
     They are pure black, white, or a pure color, with an edge only a pixel or two wide.
     Cells and blot bands fade out more slowly. Returns 1 near such edges and on even paper. */
  function ink(g) {
    if (g.ink) return g.ink;
    var w = g.w, h = g.h, n = w * h, p = g.rgb, d = g.d, hot = new Uint8Array(n), out = new Uint8Array(n), i, x, y, k;
    // colored lettering and plot lines are filled with one color; a stained cell keeps changing toward its middle
    function flat(q, r) { return r >= 0 && r < n * 4 && Math.abs(p[q] - p[r]) < 10 && Math.abs(p[q + 1] - p[r + 1]) < 10 && Math.abs(p[q + 2] - p[r + 2]) < 10; }
    function pure(j) { var a = p[j], b = p[j + 1], c = p[j + 2]; return (a > 232 || a < 24) && (b > 232 || b < 24) && (c > 232 || c < 24); }
    for (y = 3; y < h - 3; y++) for (x = 3; x < w - 3; x++) {
      i = y * w + x; if (!pure(i * 4)) continue;
      var v = d[i], j = i * 4;
      for (k = 0; k < 4; k++) {
        var o = [2, -2, 2 * w, -2 * w][k], q = (i + o) * 4;
        // the far side of the edge is print too: pure, or a gray. A stained cell on white paper is neither
        if (Math.max(Math.abs(p[q] - p[j]), Math.abs(p[q + 1] - p[j + 1]), Math.abs(p[q + 2] - p[j + 2])) > 85 && (pure(q) || Math.max(p[q], p[q + 1], p[q + 2]) - Math.min(p[q], p[q + 1], p[q + 2]) < 40 || flat(q, (i + o + o / 2) * 4))) { hot[i] = 1; break; }
      }
      if (!hot[i] && v > 247 && Math.abs(v - d[i + 1]) + Math.abs(v - d[i + w]) + Math.abs(v - d[i + 2]) + Math.abs(v - d[i + 2 * w]) < 1.5) hot[i] = 1;
    }
    var R = 3;                      // grow by a few pixels, rows then columns
    for (y = 0; y < h; y++) for (x = 0, k = 0; x < w + R; x++) { if (x < w && hot[y * w + x]) k = 2 * R + 1; if (k > 0) { if (x >= R) out[y * w + x - R] = 1; k--; } }
    var two = new Uint8Array(n);
    for (x = 0; x < w; x++) for (y = 0, k = 0; y < h + R; y++) { if (y < h && out[y * w + x]) k = 2 * R + 1; if (k > 0) { if (y >= R) two[(y - R) * w + x] = 1; k--; } }
    return (g.ink = two);
  }
  function blur(g, sigma) {
    if (sigma < 0.3) return g;
    var r = Math.ceil(sigma * 3.5), k = new Float32Array(2 * r + 1), s = 0, i, x, y;
    for (i = -r; i <= r; i++) s += (k[i + r] = Math.exp(-i * i / (2 * sigma * sigma)));
    for (i = 0; i < k.length; i++) k[i] /= s;
    var w = g.w, h = g.h, src = g.d, tmp = new Float32Array(w * h), out = new Float32Array(w * h), v, row;
    for (y = 0; y < h; y++) {
      row = y * w;
      for (x = 0; x < w; x++) {
        v = 0;
        if (x >= r && x < w - r) for (i = -r; i <= r; i++) v += k[i + r] * src[row + x + i];
        else for (i = -r; i <= r; i++) v += k[i + r] * src[row + Math.min(w - 1, Math.max(0, x + i))];
        tmp[row + x] = v;
      }
    }
    for (y = 0; y < h; y++) {
      row = y * w;
      for (i = -r; i <= r; i++) {
        var o = Math.min(h - 1, Math.max(0, y + i)) * w, kk = k[i + r];
        for (x = 0; x < w; x++) out[row + x] += kk * tmp[o + x];
      }
    }
    return { w: w, h: h, d: out, mask: g.mask };
  }
  function shrink(g, w, h) {        // color pixels at a smaller size (nearest is enough for finding print)
    var o = new Uint8ClampedArray(w * h * 4);
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) { var i = ((y + 0.5) * g.h / h | 0) * g.w + ((x + 0.5) * g.w / w | 0), j = (y * w + x) * 4; o[j] = g.rgb[i * 4]; o[j + 1] = g.rgb[i * 4 + 1]; o[j + 2] = g.rgb[i * 4 + 2]; o[j + 3] = 255; }
    return o;
  }
  function resize(g, w, h) {
    var out = new Float32Array(w * h), fx = g.w / w, fy = g.h / h;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      out[y * w + x] = sample(g, Math.min(g.w - 1.001, Math.max(0, (x + 0.5) * fx - 0.5)), Math.min(g.h - 1.001, Math.max(0, (y + 0.5) * fy - 0.5)));
    }
    return { w: w, h: h, d: out };
  }
  function sample(g, x, y) {
    var x0 = x | 0, y0 = y | 0, a = x - x0, b = y - y0, i = y0 * g.w + x0, d = g.d;
    return (1 - b) * ((1 - a) * d[i] + a * d[i + 1]) + b * ((1 - a) * d[i + g.w] + a * d[i + g.w + 1]);
  }

  /* ---------- picture panels ----------
     In a journal figure, everything on the white page that is not reachable from the
     edge is a panel, a letter, or a plot. Panels are the large solid ones.
     Returns a mask (1 = search here), or null when the whole image is one picture. */
  function panels(g, any) {
    var w = g.w, h = g.h, n = w * h, bg = new Uint8Array(n), q = new Int32Array(n), a = 0, b = 0, i, x, y, WH = 244;
    function push(j) { if (!bg[j] && g.d[j] >= WH) { bg[j] = 1; q[b++] = j; } }
    for (x = 0; x < w; x++) { push(x); push(n - 1 - x); }
    for (y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    if (b < 0.25 * (w + h)) return null;
    while (a < b) { i = q[a++]; x = i % w; if (x) push(i - 1); if (x < w - 1) push(i + 1); if (i >= w) push(i - w); if (i < n - w) push(i + w); }
    var seen = new Uint8Array(n), mask = new Uint8Array(n), kept = 0, boxes = [], least = Math.max(16, Math.min(w, h) * 0.02);
    for (var s = 0; s < n; s++) {
      if (bg[s] || seen[s]) continue;
      a = 0; b = 0; q[b++] = s; seen[s] = 1;
      var x0 = w, x1 = 0, y0 = h, y1 = 0;
      while (a < b) {
        i = q[a++]; x = i % w; y = (i / w) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x && !bg[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; q[b++] = i - 1; }
        if (x < w - 1 && !bg[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; q[b++] = i + 1; }
        if (y && !bg[i - w] && !seen[i - w]) { seen[i - w] = 1; q[b++] = i - w; }
        if (y < h - 1 && !bg[i + w] && !seen[i + w]) { seen[i + w] = 1; q[b++] = i + w; }
      }
      var bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (Math.min(bw, bh) < least || Math.max(bw, bh) < 3 * least || b < 0.55 * bw * bh) continue;
      // solid bars (one flat shade) and small legends (printed on even white) are not pictures
      var hist = new Float64Array(34), top = 0, white = 0, core = 0, e = 4, eh = 4 * w;
      for (i = 0; i < b; i++) {
        var c = q[i], v = g.d[c]; 
        if (c % w < e || c % w >= w - e || c < eh || c >= n - eh || bg[c - e] || bg[c + e] || bg[c - eh] || bg[c + eh]) continue;   // blurred rim
        core++; hist[1 + Math.min(31, v >> 3)]++;
        if (v > 252 && Math.abs(v - g.d[c + 1]) + Math.abs(v - g.d[c + w]) + Math.abs(v - g.d[c + 2]) + Math.abs(v - g.d[c + 2 * w]) < 1.5) white++;    // even paper; a blot has grain
      }
      for (i = 1; i < 33; i++) top = Math.max(top, hist[i - 1] + hist[i] + hist[i + 1]);
      if (top > 0.975 * core || (white > 0.08 * core && Math.min(bw, bh) < 0.09 * Math.min(w, h))) continue;
      for (i = 0; i < b; i++) mask[q[i]] = 1;
      kept += b; boxes.push([x0, y0, x1 + 1, y1 + 1]);
    }
    mask.boxes = boxes; mask.kept = kept / n;
    return any || kept > 0.02 * n ? mask : null;
  }

  /* ---------- SIFT ---------- */
  var S = 3, SIG0 = 1.6;
  function sift(gray, cap, mask) {
    return features(gray, cap, 0.006, mask);
  }
  function features(gray, cap, contrast, mask) {
    // sx, sy: working pixels per original pixel
    var sx = 1, sy = 1, base = gray, assumed = 0.5;
    if (Math.max(gray.w, gray.h) < 700) { base = resize(gray, gray.w * 2, gray.h * 2); sx = sy = 2; assumed = 1; }
    base = blur(base, Math.sqrt(SIG0 * SIG0 - assumed * assumed));
    var kps = [], oct = 0, scale = 1, i, k = Math.pow(2, 1 / S);
    while (Math.min(base.w, base.h) >= 20 && oct < 7) {
      var G = [base], D = [];
      for (i = 1; i < S + 3; i++) {
        var prev = SIG0 * Math.pow(k, i - 1);
        G.push(blur(G[i - 1], prev * Math.sqrt(k * k - 1)));
        var d = new Float32Array(base.w * base.h), a = G[i].d, b = G[i - 1].d;
        for (var q = 0; q < d.length; q++) d[q] = a[q] - b[q];
        D.push(d);
      }
      extrema(G, D, scale, kps, contrast);
      var nx = base.w >> 1, ny = base.h >> 1, half = new Float32Array(nx * ny), g2 = G[S];
      for (var y = 0; y < ny; y++) for (var x = 0; x < nx; x++) half[y * nx + x] = g2.d[2 * y * g2.w + 2 * x];
      base = { w: nx, h: ny, d: half };
      scale *= 2; oct++;
    }
    if (mask) kps = kps.filter(function (p) {
      var x = Math.round((p.x + 0.5) / sx - 0.5), y = Math.round((p.y + 0.5) / sy - 0.5), e = 3;
      return x >= e && y >= e && x < gray.w - e && y < gray.h - e && mask[y * gray.w + x] && mask[y * gray.w + x - e] && mask[y * gray.w + x + e] && mask[(y - e) * gray.w + x] && mask[(y + e) * gray.w + x];
    });
    // keep the strongest, spread over the image so one busy panel can't use them all
    if (kps.length > cap) {
      var W = gray.w * sx, H = gray.h * sy, T = 12, bins = {};
      kps.sort(function (p, q) { return q.c - p.c; });
      kps.forEach(function (p) {
        var key = Math.floor(p.x / W * T) + "_" + Math.floor(p.y / H * T);
        p.rank = (bins[key] = (bins[key] || 0) + 1);
      });
      kps.sort(function (p, q) { return p.rank - q.rank; });
      kps.length = cap;
    }
    var n = kps.length, F = { n: n, x: new Float32Array(n), y: new Float32Array(n), s: new Float32Array(n), t: new Float32Array(n), d: new Float32Array(n * 128) };
    for (i = 0; i < n; i++) {
      var p = kps[i];
      descriptor(p, F.d, i * 128);
      // pixel centers: an octave pixel u sits at u * scale of the working image
      F.x[i] = (p.x + 0.5) / sx - 0.5; F.y[i] = (p.y + 0.5) / sy - 0.5;
      F.s[i] = p.s / sx; F.t[i] = p.t;
      p.g = null;
    }
    return F;
  }
  function extrema(G, D, scale, out, contrast) {
    var w = G[0].w, h = G[0].h, thr = contrast / S * 255, B = 6, l, x, y;
    for (l = 1; l <= S; l++) {
      var c = D[l], lo = D[l - 1], hi = D[l + 1];
      for (y = B; y < h - B; y++) for (x = B; x < w - B; x++) {
        var i = y * w + x, v = c[i];
        if (v < thr * 0.8 && v > -thr * 0.8) continue;
        if (!isExt(v, c, lo, hi, i, w)) continue;
        var dx = (c[i + 1] - c[i - 1]) / 2, dy = (c[i + w] - c[i - w]) / 2;
        var dxx = c[i + 1] + c[i - 1] - 2 * v, dyy = c[i + w] + c[i - w] - 2 * v;
        var dxy = (c[i + w + 1] - c[i + w - 1] - c[i - w + 1] + c[i - w - 1]) / 4;
        var tr = dxx + dyy, det = dxx * dyy - dxy * dxy;
        if (det <= 0 || tr * tr / det > 12.1) continue;                       // edges
        var ox = -(dyy * dx - dxy * dy) / det, oy = -(dxx * dy - dxy * dx) / det;
        if (Math.abs(ox) > 1 || Math.abs(oy) > 1) continue;
        var ds = (hi[i] - lo[i]) / 2, dss = hi[i] + lo[i] - 2 * v;
        var os = dss ? Math.max(-0.5, Math.min(0.5, -ds / dss)) : 0;
        var con = Math.abs(v + 0.5 * (dx * ox + dy * oy + ds * os));
        if (con < thr) continue;
        var sig = SIG0 * Math.pow(2, (l + os) / S), ang = orientations(G[l], x, y, sig);
        for (var a = 0; a < ang.length; a++) out.push({ x: (x + ox) * scale, y: (y + oy) * scale, s: sig * scale, t: ang[a], c: con, g: G[l], ux: x + ox, uy: y + oy, us: sig });
      }
    }
  }
  function isExt(v, c, lo, hi, i, w) {
    var dy, dx, j;
    if (v > 0) {
      for (dy = -w; dy <= w; dy += w) for (dx = -1; dx <= 1; dx++) { j = i + dy + dx; if (lo[j] >= v || hi[j] >= v || (j !== i && c[j] >= v)) return false; }
    } else {
      for (dy = -w; dy <= w; dy += w) for (dx = -1; dx <= 1; dx++) { j = i + dy + dx; if (lo[j] <= v || hi[j] <= v || (j !== i && c[j] <= v)) return false; }
    }
    return true;
  }
  function orientations(g, x, y, sig) {
    var H = new Float32Array(36), s = 1.5 * sig, r = Math.round(3 * s), w = g.w, d = g.d, i, j, t;
    for (j = -r; j <= r; j++) for (i = -r; i <= r; i++) {
      var px = x + i, py = y + j;
      if (px < 1 || py < 1 || px >= w - 1 || py >= g.h - 1) continue;
      var q = py * w + px, gx = d[q + 1] - d[q - 1], gy = d[q + w] - d[q - w];
      var bin = Math.round(Math.atan2(gy, gx) / (2 * Math.PI) * 36 + 36) % 36;
      H[bin] += Math.sqrt(gx * gx + gy * gy) * Math.exp(-(i * i + j * j) / (2 * s * s));
    }
    for (t = 0; t < 2; t++) {
      var P = H.slice();
      for (i = 0; i < 36; i++) H[i] = (P[(i + 35) % 36] + 2 * P[i] + P[(i + 1) % 36]) / 4;
    }
    var m = 0, out = [];
    for (i = 0; i < 36; i++) m = Math.max(m, H[i]);
    for (i = 0; i < 36; i++) {
      var a = H[(i + 35) % 36], b = H[i], c = H[(i + 1) % 36];
      if (b >= 0.8 * m && b > a && b > c) out.push([b, (i + 0.5 * (a - c) / (a - 2 * b + c)) / 36 * 2 * Math.PI]);
    }
    out.sort(function (p, q) { return q[0] - p[0]; });
    return out.slice(0, 2).map(function (p) { return p[1]; });
  }
  function descriptor(p, out, at) {
    var g = p.g, w = g.w, d = g.d, ct = Math.cos(p.t), st = Math.sin(p.t), hw = 3 * p.us;
    var r = Math.min(Math.round(hw * Math.SQRT2 * 2.5), Math.max(g.w, g.h)), x0 = Math.round(p.ux), y0 = Math.round(p.uy), i, j;
    for (j = Math.max(-r, 1 - y0); j <= r && y0 + j < g.h - 1; j++) for (i = Math.max(-r, 1 - x0); i <= r && x0 + i < w - 1; i++) {
      var rx = x0 + i - p.ux, ry = y0 + j - p.uy;
      var u = (ct * rx + st * ry) / hw, v = (-st * rx + ct * ry) / hw, cb = u + 1.5, rb = v + 1.5;
      if (cb <= -1 || cb >= 4 || rb <= -1 || rb >= 4) continue;
      var q = (y0 + j) * w + x0 + i, gx = d[q + 1] - d[q - 1], gy = d[q + w] - d[q - w];
      var mag = Math.sqrt(gx * gx + gy * gy) * Math.exp(-(u * u + v * v) / 8);
      var ob = (Math.atan2(gy, gx) - p.t) / (2 * Math.PI) * 8; ob = ((ob % 8) + 8) % 8;
      var c0 = Math.floor(cb), r0 = Math.floor(rb), o0 = Math.floor(ob), fc = cb - c0, fr = rb - r0, fo = ob - o0;
      for (var a = 0; a < 2; a++) {
        var R = r0 + a; if (R < 0 || R > 3) continue;
        var mr = mag * (a ? fr : 1 - fr);
        for (var b = 0; b < 2; b++) {
          var C = c0 + b; if (C < 0 || C > 3) continue;
          var mc = mr * (b ? fc : 1 - fc), k = at + (R * 4 + C) * 8;
          out[k + (o0 & 7)] += mc * (1 - fo); out[k + ((o0 + 1) & 7)] += mc * fo;
        }
      }
    }
    var s = 0, z;
    for (z = 0; z < 128; z++) s += out[at + z] * out[at + z];
    s = Math.sqrt(s) || 1;
    var l1 = 0;
    for (z = 0; z < 128; z++) l1 += (out[at + z] = Math.min(0.2, out[at + z] / s));
    for (z = 0; z < 128; z++) out[at + z] = Math.sqrt(out[at + z] / (l1 || 1));   // RootSIFT
  }
  // the same features as they would be in a left-right mirrored image (x -> -x)
  function mirror(F) {
    var M = { n: F.n, x: new Float32Array(F.n), y: F.y, s: F.s, t: new Float32Array(F.n), d: new Float32Array(F.d.length) };
    for (var i = 0; i < F.n; i++) {
      M.x[i] = -F.x[i]; M.t[i] = Math.PI - F.t[i];
      for (var r = 0; r < 4; r++) for (var c = 0; c < 4; c++) for (var o = 0; o < 8; o++)
        M.d[i * 128 + (r * 4 + c) * 8 + o] = F.d[i * 128 + ((3 - r) * 4 + c) * 8 + ((8 - o) & 7)];
    }
    return M;
  }

  /* ---------- matching: nearest neighbors, with a ratio test that allows several copies ---------- */
  function match(A, B, self, flip, out) {
    var K = 4, bd = new Float32Array(K), bi = new Int32Array(K), a = A.d, b = B.d, i, j, z, k;
    for (i = 0; i < A.n; i++) {
      bd.fill(0.59); bi.fill(-1);      // nothing farther than 0.4 / 0.68 can change the outcome below, so the search can stop early
      var ia = i * 128, ax = A.x[i], ay = A.y[i], near = self ? Math.max(16, 3 * A.s[i]) : 0; near *= near;
      for (j = 0; j < B.n; j++) {
        var jb = j * 128, s = 0, e, lim = bd[K - 1];
        if (self) { var ex = (flip ? -B.x[j] : B.x[j]) - ax, ey = B.y[j] - ay; if (ex * ex + ey * ey < near) continue; }
        for (z = 0; z < 128 && s < lim; z += 16) {
          for (k = z; k < z + 16; k += 4) {
            e = a[ia + k] - b[jb + k]; s += e * e; e = a[ia + k + 1] - b[jb + k + 1]; s += e * e;
            e = a[ia + k + 2] - b[jb + k + 2]; s += e * e; e = a[ia + k + 3] - b[jb + k + 3]; s += e * e;
          }
        }
        if (s >= lim) continue;
        for (k = K - 1; k > 0 && bd[k - 1] > s; k--) { bd[k] = bd[k - 1]; bi[k] = bi[k - 1]; }
        bd[k] = s; bi[k] = j;
      }
      for (k = 0; k < K - 1; k++) {
        if (bi[k] < 0 || bd[k] > 0.4) break;
        // next neighbor that is somewhere else (one spot can hold two keypoints)
        var nx = k + 1;
        while (nx < K && bi[nx] >= 0 && Math.abs(B.x[bi[nx]] - B.x[bi[k]]) + Math.abs(B.y[bi[nx]] - B.y[bi[k]]) < 6) nx++;
        if (nx >= K || bd[k] < 0.68 * bd[nx]) {
          for (z = 0; z <= k; z++) out.push(pair(A, i, B, bi[z], flip));
          break;
        }
      }
    }
  }
  function pair(A, i, B, j, flip) {
    // similarity A -> B (B possibly mirrored), then undo the mirror
    var sc = B.s[j] / A.s[i], th = B.t[j] - A.t[i], c = sc * Math.cos(th), s = sc * Math.sin(th), m = flip ? -1 : 1;
    var bx = m * B.x[j], by = B.y[j], ax = A.x[i], ay = A.y[i], T = [m * c, -m * s, 0, s, c, 0];
    T[2] = bx - T[0] * ax - T[1] * ay; T[5] = by - T[3] * ax - T[4] * ay;
    return { ax: ax, ay: ay, bx: bx, by: by, r: Math.max(A.s[i], B.s[j]), flip: flip, T: T, used: false };
  }

  /* ---------- affine maps: [a b c d e f], x' = ax + by + c, y' = dx + ey + f ---------- */
  function invert(T) {
    var D = T[0] * T[4] - T[1] * T[3], a = T[4] / D, b = -T[1] / D, d = -T[3] / D, e = T[0] / D;
    return [a, b, -(a * T[2] + b * T[5]), d, e, -(d * T[2] + e * T[5])];
  }
  function singular(T) {
    var a = T[0], b = T[1], c = T[3], d = T[4], p = Math.hypot(a + d, c - b) / 2, q = Math.hypot(a - d, c + b) / 2;
    return [p + q, Math.abs(p - q)];
  }
  function sane(T) { var s = singular(T); return s[1] > 0.12 && s[0] < 8 && s[0] / s[1] < 3.5; }
  function solve(M, n) {            // Gaussian elimination on an n x (n+1) row-major array
    for (var c = 0; c < n; c++) {
      var p = c, r, k;
      for (r = c + 1; r < n; r++) if (Math.abs(M[r * (n + 1) + c]) > Math.abs(M[p * (n + 1) + c])) p = r;
      if (Math.abs(M[p * (n + 1) + c]) < 1e-9) return null;
      if (p !== c) for (k = 0; k <= n; k++) { var t = M[c * (n + 1) + k]; M[c * (n + 1) + k] = M[p * (n + 1) + k]; M[p * (n + 1) + k] = t; }
      for (r = 0; r < n; r++) if (r !== c) {
        var f = M[r * (n + 1) + c] / M[c * (n + 1) + c];
        if (f) for (k = c; k <= n; k++) M[r * (n + 1) + k] -= f * M[c * (n + 1) + k];
      }
    }
    var x = []; for (c = 0; c < n; c++) x.push(M[c * (n + 1) + n] / M[c * (n + 1) + c]);
    return x;
  }
  function fitAffine(ms) {
    var mx = 0, my = 0, n = ms.length, i, m;
    for (i = 0; i < n; i++) { mx += ms[i].ax / n; my += ms[i].ay / n; }
    var M1 = new Float64Array(12), M2 = new Float64Array(12);
    for (i = 0; i < n; i++) {
      m = ms[i]; var v = [m.ax - mx, m.ay - my, 1];
      for (var r = 0; r < 3; r++) {
        for (var c = 0; c < 3; c++) { M1[r * 4 + c] += v[r] * v[c]; M2[r * 4 + c] += v[r] * v[c]; }
        M1[r * 4 + 3] += v[r] * m.bx; M2[r * 4 + 3] += v[r] * m.by;
      }
    }
    var p = solve(M1, 3), q = solve(M2, 3);
    if (!p || !q) return null;
    return [p[0], p[1], p[2] - p[0] * mx - p[1] * my, q[0], q[1], q[2] - q[0] * mx - q[1] * my];
  }
  function err(T, m) { return Math.hypot(T[0] * m.ax + T[1] * m.ay + T[2] - m.bx, T[3] * m.ax + T[4] * m.ay + T[5] - m.by); }
  function spots(ms) {              // distinct positions among matches
    var seen = {}; ms.forEach(function (m) { seen[Math.round(m.ax / 4) + "_" + Math.round(m.ay / 4)] = 1; });
    return Object.keys(seen).length;
  }

  function votes(ms, h) {
    var T = h.T, n = 0, sc = Math.max(1, singular(T)[0]);
    for (var i = 0; i < ms.length; i++) {
      var m = ms[i];
      if (m.used || m.flip !== h.flip) continue;
      var dx = m.ax - h.ax, dy = m.ay - h.ay, tol = Math.min(22, 4 + 0.12 * Math.sqrt(dx * dx + dy * dy)) * sc;
      var ex = T[0] * m.ax + T[1] * m.ay + T[2] - m.bx, ey = T[3] * m.ax + T[4] * m.ay + T[5] - m.by;
      if (ex * ex + ey * ey < tol * tol) n++;
    }
    return n;
  }
  function refineMatches(ms, h) {
    var T = h.T, sc = Math.max(1, singular(T)[0]);
    var inl = ms.filter(function (m) {
      return !m.used && m.flip === h.flip && err(T, m) < Math.min(22, 4 + 0.12 * Math.hypot(m.ax - h.ax, m.ay - h.ay)) * sc;
    });
    [12, 8, 5, 4, 3.5, 3.5].forEach(function (tol) {
      if (inl.length < 4) return;
      var N = fitAffine(inl);
      if (!N || !sane(N)) { inl = []; return; }
      T = N; sc = Math.max(1, singular(T)[0]);
      inl = ms.filter(function (m) { return !m.used && m.flip === h.flip && err(T, m) < tol * sc; });
    });
    return inl.length >= 4 ? { T: T, inl: inl } : null;
  }

  /* ---------- pixels ---------- */
  // Warp B into A's frame over a box. ok = 0 where B has no pixel.
  function warp(B, T, x0, y0, w, h) {
    var d = new Float32Array(w * h), ok = new Uint8Array(w * h);
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var X = T[0] * (x + x0) + T[1] * (y + y0) + T[2], Y = T[3] * (x + x0) + T[4] * (y + y0) + T[5];
      if (X >= 0 && Y >= 0 && X < B.w - 1 && Y < B.h - 1) { d[y * w + x] = sample(B, X, Y); ok[y * w + x] = 1; }
    }
    return { d: d, ok: ok };
  }
  // Region where A and warped B are locally correlated, grown from the matched points.
  function region(A, B, T, inl) {
    var seen = {};                       // each window is measured once, then read at several thresholds
    var R = regionAt(A, B, T, inl, 0.92, 7, seen);
    if (!R || R.n < 60) R = regionAt(A, B, T, inl, 0.78, 7, seen);
    // mostly disagreement inside the outline: it has spilled into neighboring panels
    if (R && R.agree < 0.65) { var t = regionAt(A, B, T, inl, 0.92, 2, seen); if (t && t.n >= 60 && t.agree > R.agree) R = t; }
    return R;
  }
  function regionAt(A, B, T, inl, cut, gap, seen) {
    var x0 = 1e9, y0 = 1e9, x1 = 0, y1 = 0, pad = 60;
    inl.forEach(function (m) { x0 = Math.min(x0, m.ax); y0 = Math.min(y0, m.ay); x1 = Math.max(x1, m.ax); y1 = Math.max(y1, m.ay); });
    for (;;) {
      var a = Math.max(0, Math.floor(x0 - pad)), b = Math.max(0, Math.floor(y0 - pad)), c = Math.min(A.w, Math.ceil(x1 + pad)), d = Math.min(A.h, Math.ceil(y1 + pad));
      var key = [a, b, c, d].join(), G = seen[key] || (seen[key] = measure(A, B, T, a, b, c - a, d - b)), R = regionIn(G, inl, cut, gap);
      if (!R) return null;
      var q = R.box, hit = (a > 0 && q[0] < a + 30) || (b > 0 && q[1] < b + 30) || (c < A.w && q[2] > c - 30) || (d < A.h && q[3] > d - 30);
      if (!hit) return R;
      pad = pad * 2.5 + 60;
    }
  }
  // Local correlation of A with warped B, on a grid of 3-pixel cells.
  function measure(A0, B, T, ox, oy, w, h) {
    var ST = 3, gw = Math.floor(w / ST), gh = Math.floor(h / ST), I = [0, 1, 2, 3, 4, 5].map(function () { return new Float64Array((gw + 1) * (gh + 1)); }), row = new Float64Array(6), cell = new Float64Array(6 * gw), k, x, y, gx, gy;
    var W = { d: new Float32Array(w * h), ok: new Uint8Array(w * h) }, A = { w: w, h: h, d: new Float32Array(w * h) };
    for (y = 0; y < h; y++) A.d.set(A0.d.subarray((y + oy) * A0.w + ox, (y + oy) * A0.w + ox + w), y * w);
    for (gy = 0; gy < gh; gy++) {
      cell.fill(0);
      for (y = gy * ST; y < gy * ST + ST; y++) for (x = 0; x < gw * ST; x++) {
        var X = T[0] * (x + ox) + T[1] * (y + oy) + T[2], Y = T[3] * (x + ox) + T[4] * (y + oy) + T[5];
        if (!(X >= 0 && Y >= 0 && X < B.w - 1 && Y < B.h - 1)) continue;
        var i = y * w + x, a = A.d[i], b = sample(B, X, Y), c = ((x / ST) | 0) * 6; W.d[i] = b; W.ok[i] = 1;
        cell[c]++; cell[c + 1] += a; cell[c + 2] += b; cell[c + 3] += a * a; cell[c + 4] += b * b; cell[c + 5] += a * b;
      }
      row.fill(0);
      for (gx = 0; gx < gw; gx++) for (k = 0; k < 6; k++) { row[k] += cell[gx * 6 + k]; I[k][(gy + 1) * (gw + 1) + gx + 1] = I[k][gy * (gw + 1) + gx + 1] + row[k]; }
    }
    var zn = new Float32Array(gw * gh), busy = new Uint8Array(gw * gh), R = 3, s = new Float64Array(6), full = 9 * (2 * R + 1) * (2 * R + 1);
    for (gy = 0; gy < gh; gy++) for (gx = 0; gx < gw; gx++) {
      var cx = gx * ST + 1, cy = gy * ST + 1;
      if (!W.ok[cy * w + cx]) continue;
      if (A0.mask && !A0.mask[(cy + oy) * A0.w + cx + ox]) continue;
      if (B.mask) { var U = cx + ox, V = cy + oy; if (!B.mask[Math.round(T[3] * U + T[4] * V + T[5]) * B.w + Math.round(T[0] * U + T[1] * V + T[2])]) continue; }
      var xa = Math.max(0, gx - R), xb = Math.min(gw, gx + R + 1), ya = Math.max(0, gy - R) * (gw + 1), yb = Math.min(gh, gy + R + 1) * (gw + 1);
      for (k = 0; k < 6; k++) s[k] = I[k][yb + xb] - I[k][ya + xb] - I[k][yb + xa] + I[k][ya + xa];
      if (s[0] < 0.25 * full) continue;
      var va = s[3] / s[0] - s[1] * s[1] / s[0] / s[0], vb = s[4] / s[0] - s[2] * s[2] / s[0] / s[0], co = s[5] / s[0] - s[1] * s[2] / s[0] / s[0];
      if (va > 9 || vb > 9) busy[gy * gw + gx] = 1;
      if (va > 2 && vb > 2 && co > 0) zn[gy * gw + gx] = co / Math.sqrt(va * vb);
    }
    return { A: A, W: W, zn: zn, busy: busy, gw: gw, gh: gh, w: w, h: h, ox: ox, oy: oy, full: A0.w };
  }
  function regionIn(G, inl, cut, gap) {
    var A = G.A, W = G.W, gw = G.gw, gh = G.gh, w = G.w, h = G.h, ox = G.ox, oy = G.oy, busy = G.busy, ST = 3, k, gx, gy, pass = new Uint8Array(gw * gh);
    for (k = 0; k < pass.length; k++) if (G.zn[k] > cut) pass[k] = 1;
    // components, linked across gaps of up to `gap` grid steps
    var lab = new Int32Array(gw * gh), best = null, L = 0;
    inl.forEach(function (m) {
      var sx = Math.min(gw - 1, Math.max(0, Math.round((m.ax - ox) / ST))), sy = Math.min(gh - 1, Math.max(0, Math.round((m.ay - oy) / ST)));
      var at = sy * gw + sx;
      if (!pass[at] || lab[at]) return;
      L++; lab[at] = L;
      var q = [at], C = { n: 0, x0: 1e9, y0: 1e9, x1: -1, y1: -1, pts: q };
      for (var z = 0; z < q.length; z++) {
        var X = q[z] % gw, Y = (q[z] / gw) | 0; C.n++;
        if (X < C.x0) C.x0 = X; if (X > C.x1) C.x1 = X; if (Y < C.y0) C.y0 = Y; if (Y > C.y1) C.y1 = Y;
        // interior points only need their neighbors; edge points look across the gap
        var edge = !(X && Y && X < gw - 1 && Y < gh - 1 && pass[q[z] - 1] && pass[q[z] + 1] && pass[q[z] - gw] && pass[q[z] + gw]), g = edge ? gap : 1;
        for (var v = Math.max(0, Y - g); v <= Math.min(gh - 1, Y + g); v++) for (var u = Math.max(0, X - g); u <= Math.min(gw - 1, X + g); u++) {
          var o = v * gw + u; if (pass[o] && !lab[o]) { lab[o] = L; q.push(o); }
        }
      }
      if (!best || C.n > best.n) best = C;
    });
    if (!best) return null;
    var sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, N = best.pts.length, pts = new Int32Array(N);
    best.pts.forEach(function (g, z) {
      var p = (((g / gw) | 0) * ST + 1) * w + (g % gw) * ST + 1, a = A.d[p], b = W.d[p]; pts[z] = p;
      sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
    });
    // inside the outline of the region, how much of what could agree does agree?
    var row = {}, col = {}, inR = new Uint8Array(gw * gh), could = 0, does = 0, hist = new Float64Array(32), tot = 0;
    best.pts.forEach(function (g) {
      var X = g % gw, Y = (g / gw) | 0; inR[g] = 1;
      row[Y] = row[Y] ? [Math.min(row[Y][0], X), Math.max(row[Y][1], X)] : [X, X]; col[X] = col[X] ? [Math.min(col[X][0], Y), Math.max(col[X][1], Y)] : [Y, Y];
    });
    for (gy = best.y0; gy <= best.y1; gy++) for (gx = best.x0; gx <= best.x1; gx++) {
      if (!row[gy] || !col[gx] || gx < row[gy][0] || gx > row[gy][1] || gy < col[gx][0] || gy > col[gx][1]) continue;
      var o2 = gy * gw + gx; tot++; hist[Math.min(31, Math.max(0, A.d[(gy * ST + 1) * w + gx * ST + 1] / 8 | 0))]++;
      if (busy[o2]) { could++; if (inR[o2] || pass[o2]) does++; }
    }
    // text and line art: nearly every pixel is one of two shades
    var pk = 0; for (k = 0; k < 32; k++) if (hist[k] > hist[pk]) pk = k;
    var one = 0, two = 0;
    for (k = 0; k < 32; k++) { if (Math.abs(k - pk) <= 1) one += hist[k]; }
    for (k = 0; k < 31; k++) if (Math.abs(k - pk) > 4 && Math.abs(k + 1 - pk) > 4) two = Math.max(two, hist[k] + hist[k + 1]);
    var cv = sab / N - sa * sb / N / N, sda = Math.sqrt(Math.max(1e-9, saa / N - sa * sa / N / N)), sdb = Math.sqrt(Math.max(1e-9, sbb / N - sb * sb / N / N));
    return {
      n: N, area: N * ST * ST, r: cv / sda / sdb, sd: sda, agree: could ? does / could : 1, one: one / tot, two: two / tot,
      pts: pts.map(function (p) { return ((p / w | 0) + oy) * G.full + p % w + ox; }),
      gain: sda / sdb, bias: sa / N - sda / sdb * sb / N,
      box: [ox + best.x0 * ST, oy + best.y0 * ST, ox + Math.min(w, (best.x1 + 1) * ST), oy + Math.min(h, (best.y1 + 1) * ST)]
    };
  }
  // Gauss-Newton on brightness: gain * B(T x) + bias = A(x)
  function align(A, B, T, pts, iters) {
    var step = Math.max(1, Math.floor(pts.length / 15000)), w = A.w, gain = 1, bias = 0, last = Infinity, bestT = T, cx = 0, cy = 0, n = 0, i;
    for (i = 0; i < pts.length; i += step) { cx += pts[i] % w; cy += (pts[i] / w) | 0; n++; }
    cx /= n; cy /= n;
    T = T.slice();
    for (var it = 0; it < iters; it++) {
      var M = new Float64Array(72), J = new Float64Array(8), sse = 0, m = 0;
      for (i = 0; i < pts.length; i += step) {
        var x = pts[i] % w, y = (pts[i] / w) | 0, X = T[0] * x + T[1] * y + T[2], Y = T[3] * x + T[4] * y + T[5];
        if (X < 1 || Y < 1 || X >= B.w - 2 || Y >= B.h - 2) continue;
        var b = sample(B, X, Y), gx = gain * (sample(B, X + 0.5, Y) - sample(B, X - 0.5, Y)), gy = gain * (sample(B, X, Y + 0.5) - sample(B, X, Y - 0.5));
        var e = A.d[pts[i]] - gain * b - bias, u = (x - cx) / 50, v = (y - cy) / 50;
        J[0] = gx * u; J[1] = gx * v; J[2] = gx; J[3] = gy * u; J[4] = gy * v; J[5] = gy; J[6] = b / 100; J[7] = 1;
        for (var r = 0; r < 8; r++) { for (var c = r; c < 8; c++) M[r * 9 + c] += J[r] * J[c]; M[r * 9 + 8] += J[r] * e; }
        sse += e * e; m++;
      }
      if (m < 60) return bestT;
      if (it > 1) { if (sse / m > last * 1.02) return bestT; if (sse / m > last * 0.9995) return T; }
      if (it > 0) { last = sse / m; bestT = T.slice(); }
      for (r = 0; r < 8; r++) { for (c = 0; c < r; c++) M[r * 9 + c] = M[c * 9 + r]; M[r * 9 + r] *= 1.0001; }
      var p = solve(M, 8);
      if (!p) return bestT;
      gain += p[6] / 100; bias += p[7];
      if (it === 0) continue;                    // brightness first, then shape
      var a = p[0] / 50, bb = p[1] / 50, d = p[3] / 50, ee = p[4] / 50;
      T[0] += a; T[1] += bb; T[2] += p[2] - a * cx - bb * cy; T[3] += d; T[4] += ee; T[5] += p[5] - d * cx - ee * cy;
      if (!sane(T)) return bestT;
    }
    return bestT;
  }
  // blur both to the resolution of the coarser one, so that only content differs
  function soft(g, sigma) {
    var k = sigma < 2 ? Math.round(sigma * 4) / 4 : Math.round(sigma * 2) / 2; g.soft = g.soft || {};      // a few fixed strengths, so that they can be reused
    if (!g.soft[k]) { if (Object.keys(g.soft).length > 9) g.soft = {}; g.soft[k] = blur(g, k); }
    return g.soft[k];
  }
  // cheap look before the full comparison: do the patches around the matched points agree?
  function plausible(A, B, T, inl) {
    var L = levels(A, B, T, 1.6), a = L[0], b = L[1], good = {}, R = 10;
    inl.forEach(function (m) {
      var key = Math.round(m.ax / 6) + "_" + Math.round(m.ay / 6);
      if (good[key] !== undefined) return;
      var n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (var y = -R; y <= R; y += 2) for (var x = -R; x <= R; x += 2) {
        var u = Math.round(m.ax) + x, v = Math.round(m.ay) + y, X = T[0] * u + T[1] * v + T[2], Y = T[3] * u + T[4] * v + T[5];
        if (u < 0 || v < 0 || u >= a.w || v >= a.h || X < 0 || Y < 0 || X >= b.w - 1 || Y >= b.h - 1) continue;
        var p = a.d[v * a.w + u], q = sample(b, X, Y); n++; sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q;
      }
      var va = saa / n - sa * sa / n / n, vb = sbb / n - sb * sb / n / n;
      good[key] = n > 40 && va > 1 && vb > 1 && sab / n - sa * sb / n / n > 0.7 * Math.sqrt(va * vb) ? 1 : 0;
    });
    var k = Object.keys(good), t = 0; k.forEach(function (q) { t += good[q]; });
    return t >= 3 && t >= 0.4 * k.length;
  }
  function levels(A, B, T, sig) {
    var s = Math.sqrt(Math.abs(T[0] * T[4] - T[1] * T[3])), up = s > 1 ? s : 1, dn = s < 1 ? 1 / s : 1;
    return [soft(A, sig * dn), soft(B, sig * up)];
  }

  function describe(T) {
    var det = T[0] * T[4] - T[1] * T[3], s = singular(T), flip = det < 0, best = null;
    function rot(a, b, c, d) { return Math.atan2(c - b, a + d) * 180 / Math.PI; }
    if (!flip) best = { flip: "", angle: rot(T[0], T[1], T[3], T[4]) };
    else {
      var h = rot(-T[0], T[1], -T[3], T[4]), v = rot(T[0], -T[1], T[3], -T[4]);
      best = Math.abs(h) <= Math.abs(v) + 1e-6 ? { flip: "horizontal", angle: h } : { flip: "vertical", angle: v };
    }
    best.scale = Math.sqrt(Math.abs(det)); best.stretch = s[0] / s[1];
    return best;
  }

  /* ---------- the search ---------- */
  function squash(g, ax, f) {       // features of B compressed along one axis, in B's own coordinates
    var pre = blur(g, 0.5 / f), w = ax ? g.w : Math.round(g.w * f), h = ax ? Math.round(g.h * f) : g.h;
    return { img: resize(pre, w, h), fx: g.w / w, fy: g.h / h };
  }
  function accept(ms, A, B, single, found, minVotes) {
    var fails = 0;
    ms.forEach(function (m) { m.v = -1; });
    while (found.length < 24 && fails < 35) {
      var best = null;
      // votes only fall as matches are used up, so old counts are upper bounds
      ms.sort(function (p, q) { return (q.v < 0 ? 1e9 : q.v) - (p.v < 0 ? 1e9 : p.v); });
      for (var i = 0; i < ms.length; i++) {
        var m = ms[i];
        if (m.used || m.dead) continue;
        if (best && m.v >= 0 && m.v <= best.v) break;
        if (!sane(m.T)) { m.dead = true; continue; }
        m.v = votes(ms, m);
        if (!best || m.v > best.v) best = m;
      }
      if (!best || best.v < minVotes) return;
      var got = test(ms, best, A, B, single);
      if (!got) { best.dead = true; fails++; continue; }
      // retire every match this map explains, in both directions
      var Ti = invert(got.T), sc = Math.max(1, singular(got.T)[0]), bx = got.box, hit = 0;
      ms.forEach(function (q) {
        function inBox(x, y) { return x > bx[0] - 12 && x < bx[2] + 12 && y > bx[1] - 12 && y < bx[3] + 12; }
        var fwd = inBox(q.ax, q.ay) && err(got.T, q) < 8 * sc;
        var X = Ti[0] * q.ax + Ti[1] * q.ay + Ti[2], Y = Ti[3] * q.ax + Ti[4] * q.ay + Ti[5];
        var back = single && inBox(q.bx, q.by) && Math.hypot(X - q.bx, Y - q.by) < 8 * Math.max(1, 1 / singular(got.T)[1]);
        if (fwd || back) { if (!q.used) hit++; q.used = true; }
      });
      if (!hit) best.dead = true;
      if (!found.some(function (f) { return same(f, got, single); })) found.push(got); else fails++;
    }
  }
  function overlap(p, q) {
    var ix = Math.min(p[2], q[2]) - Math.max(p[0], q[0]), iy = Math.min(p[3], q[3]) - Math.max(p[1], q[1]);
    if (ix <= 0 || iy <= 0) return 0;
    return ix * iy / Math.min((p[2] - p[0]) * (p[3] - p[1]), (q[2] - q[0]) * (q[3] - q[1]));
  }
  function mapBox(T, b) {
    var xs = [], ys = [];
    [[0, 1], [2, 1], [2, 3], [0, 3]].forEach(function (c) { var x = b[c[0]], y = b[c[1]]; xs.push(T[0] * x + T[1] * y + T[2]); ys.push(T[3] * x + T[4] * y + T[5]); });
    return [Math.min.apply(0, xs), Math.min.apply(0, ys), Math.max.apply(0, xs), Math.max.apply(0, ys)];
  }
  function same(f, g, single) {
    var a = overlap(f.box, g.box) > 0.6 && overlap(mapBox(f.T, f.box), mapBox(g.T, g.box)) > 0.6;
    var b = single && overlap(f.box, mapBox(g.T, g.box)) > 0.6 && overlap(mapBox(f.T, f.box), g.box) > 0.6;
    return a || b;
  }
  function test(ms, h, A, B, single) {
    var f = refineMatches(ms, h);
    if (!f || spots(f.inl) < 4) return null;
    if (!plausible(A, B, f.T, f.inl)) return null;
    var T = f.T, L = levels(A, B, T, 2.2), R = region(L[0], L[1], T, f.inl);
    if (!R || R.n < 25) return null;
    T = align(L[0], L[1], T, R.pts, 15);
    L = levels(A, B, T, 1);
    R = region(L[0], L[1], T, f.inl);
    if (!R || R.n < 25) return null;
    T = align(L[0], L[1], T, R.pts, 25);
    R = region(L[0], L[1], T, f.inl);
    if (!R || R.n < 40 || R.r < 0.92 || R.sd < 2) return null;
    var inside = f.inl.filter(function (m) { return m.ax >= R.box[0] - 6 && m.ax <= R.box[2] + 6 && m.ay >= R.box[1] - 6 && m.ay <= R.box[3] + 6; });
    var pt = spots(inside), size = Math.sqrt(Math.abs(T[0] * T[4] - T[1] * T[3]));
    if (pt < 4) return null;
    if (pt < 25 && R.r < 0.965) return null;
    if (pt < 10 && (R.r < 0.985 || size > 2.5 || size < 0.4)) return null;    // weaker evidence needs more points
    if (single && overlap(R.box, mapBox(T, R.box)) > 0.5) return null;       // a piece matched to itself (symmetry)
    return { T: T, box: R.box, area: R.area, r: R.r, gain: R.gain, bias: R.bias, points: inside.length, how: describe(T), agree: R.agree, one: R.one, two: R.two };
  }

  /* ---------- splices: straight seams where two pieces were joined ----------
     At a seam, neighboring pixels jump more than they do anywhere nearby, in row after
     row, along one straight line. Drawn lines and panel edges jump too, but one side of
     them (or the line itself) is a single flat color, and that is how they are told apart. */
  function splices(g, boxes) {
    var mask = panels(g), list = mask ? mask.boxes : [[0, 0, g.w, g.h]], out = [], K = ink(g);
    if (boxes && boxes.length) {          // boxed areas, cut to the panels they touch
      var cut = [];
      boxes.forEach(function (b) { list.forEach(function (p) {
        var c = [Math.max(b[0], p[0]) | 0, Math.max(b[1], p[1]) | 0, Math.min(b[2], p[2]) | 0, Math.min(b[3], p[3]) | 0];
        if (c[2] - c[0] > 30 && c[3] - c[1] > 14) cut.push(c.concat([p]));
      }); });
      list = cut;
    }
    list.forEach(function (b) {
      if (b[2] - b[0] < 30 || b[3] - b[1] < 14) return;
      var pale = 0, all = 0;             // mostly blank paper: a plot, not a photo
      for (var y = b[1]; y < b[3]; y += 3) for (var x = b[0]; x < b[2]; x += 3) { all++; if (g.d[y * g.w + x] > 240) pale++; }
      if (pale > 0.72 * all) return;
      // vertical seams join lanes. Horizontal ones nearly always turn out to be band or panel
      // edges, so they are checked only in areas someone has boxed.
      (boxes && boxes.length ? [0, 1] : [0]).forEach(function (turned) { seams(g, K, b, turned, out); });
    });
    out.sort(function (p, q) { return q.score - p.score; });
    // lanes are joined over the full height of a blot; shorter lines are usually edges in the picture
    if (!(boxes && boxes.length)) out = out.filter(function (s) { return s.full >= 0.62 && s.strength >= 0.42 && !laneGap(g, s); });
    var keep = [];                       // one seam can show up in neighboring columns
    out.forEach(function (s) {
      if (!keep.some(function (k) { return k.turned === s.turned && Math.abs(k.at - s.at) < 8 && Math.min(k.to, s.to) - Math.max(k.from, s.from) > 0.2 * Math.min(k.to - k.from, s.to - s.from); })) keep.push(s);
    });
    return keep;
  }
  /* The empty strip between two lanes, or between the last lane and the edge of the blot, is not a seam.
     Seen across the line, it is a light, even stripe 7 to 40 pixels wide. The lane beside it is darker and changes
     from top to bottom (bands, smear). On its far side there is either another lane behind an edge about as soft
     as this one, or the edge of the panel, or nothing but empty membrane. A splice has no such stripe: the picture
     carries on, at a different level. */
  function laneGap(g, m) {
    var T = m.turned, a = Math.round(m.from), b = Math.round(m.to), at = Math.round(m.at), R = 50, mean = [], sd = [], d, k, y, n = b - a;
    var lim = T ? g.h : g.w, box = m.box, lo = box ? (T ? box[1] : box[0]) : 0, hi = box ? (T ? box[3] : box[2]) : lim;
    if (n < 8) return false;
    for (d = -R; d <= R; d++) {
      var x = at + d, s1 = 0, s2 = 0;
      if (x < 0 || x >= lim) { mean.push(NaN); sd.push(NaN); continue; }
      for (y = a; y < b; y++) { var v = T ? g.d[x * g.w + y] : g.d[y * g.w + x]; s1 += v; s2 += v * v; }
      mean.push(s1 / n); sd.push(Math.sqrt(Math.max(0, s2 / n - s1 * s1 / n / n)));
    }
    function M(d) { return mean[d + R]; } function S(d) { return sd[d + R]; }
    function mid(f, from, to) { var q = []; for (var i = from; i <= to; i++) { var v = f(i); if (v === v) q.push(v); } q.sort(function (u, v) { return u - v; }); return q.length ? q[q.length >> 1] : NaN; }
    var left = mid(M, -9, -3), right = mid(M, 3, 9); if (left !== left || right !== right) return false;
    var dir = right > left ? 1 : -1;                                   // the light side
    function Ml(i) { return M(dir * i); } function Sl(i) { return S(dir * i); }
    var tone = -1; for (k = 3; k <= 16; k++) if (Ml(k) > tone) tone = Ml(k);
    var dark = mid(function (i) { return Ml(-i); }, 3, 9), step = tone - dark; if (!(step >= 12)) return false;
    // a soft edge takes a few pixels to reach the light level: the stripe starts there
    var st = 0; while (st < 16 && !(Ml(st) > tone - 0.15 * step)) st++;
    var even = mid(Sl, st, st + 4), rough = mid(function (i) { return Sl(-i); }, 3, 9);
    // A lane's own edge is soft: no single pixel takes more than a quarter of the step. With an even strip on its light side, that is a lane edge.
    var total = Math.abs(mid(M, 6, 12) - mid(M, -12, -6)), jump = 0; for (k = -5; k < 5; k++) jump = Math.max(jump, Math.abs(M(k + 1) - M(k)));
    var soft = jump < 0.25 * Math.max(total, 4), softish = jump < 0.35 * Math.max(total, step), plain = even <= 8 && even < 0.4 * rough;
    if (soft && even <= 10 && even < 0.5 * rough) return true;
    function ramp(f, from, to, top, drop) { var c = 0; for (var i = from; i <= to; i++) { var v = f(i); if (v < top - 0.2 * drop && v > top - 0.8 * drop) c++; } return c; }
    var near = ramp(function (i) { return Ml(-i); }, -st - 2, 12, tone, step);
    for (k = st + 2; k <= 46; k++) { if (!(Ml(k) === Ml(k))) break; if (Ml(k) < tone - 0.5 * step) break; }
    var edge = dir > 0 ? hi - at : at - lo;                            // how far the panel goes on the light side
    if (k > 46 || !(Ml(k) === Ml(k))) {
      if (!plain) return false;
      if (edge <= 46) return mid(Sl, st, Math.max(st + 1, Math.min(40, edge - 4))) <= 8;        // light and even all the way to the panel's edge
      var flat = mid(Sl, st, st + 30); return flat <= 5 && flat < 0.25 * rough;                 // a lane beside empty membrane
    }
    var w = k - st; if (w < 7) return false;
    var far = Infinity; for (k = st + w; k <= Math.min(R, st + w + 8); k++) if (Ml(k) < far) far = Ml(k);
    var back = tone - far, beyond = mid(Sl, st + w + 3, Math.min(R, st + w + 9));
    if (softish && back >= 0.7 * step) return true;                       // a light stripe with a soft edge and a darker lane on each side
    if (!plain) return false;
    if (edge <= st + w + 6) return true;                               // the stripe ends at the panel's frame
    if (!(back >= 0.7 * step) || !(even < 0.4 * beyond)) return false;
    var other = ramp(Ml, st, Math.min(R, st + w + 8), tone, back);
    return other <= 2.5 * near + 1 && near <= 2.5 * other + 1;
  }
  function seams(g, K, b, turned, out) {
    var W = turned ? b[3] - b[1] : b[2] - b[0], H = turned ? b[2] - b[0] : b[3] - b[1], x, y, k;
    var I = new Float32Array(W * H), N = new Uint8Array(W * H);
    for (y = 0; y < H; y++) for (x = 0; x < W; x++) { k = turned ? (b[1] + x) * g.w + b[0] + y : (b[1] + y) * g.w + b[0] + x; I[y * W + x] = g.d[k]; N[y * W + x] = K[k]; }
    function look(f) {
      if (W < 24 || H < 12) return;
      [0, 1, 2].forEach(function (level) { scan(I, N, W, H, level, function (x, y0, y1, score) {
        out.push({ turned: turned, at: (turned ? b[1] : b[0]) + x * f, from: (turned ? b[0] : b[1]) + y0 * f, to: (turned ? b[0] : b[1]) + y1 * f, score: score * Math.sqrt(f), strength: score / (y1 - y0), full: (y1 - y0) / H, zoom: f, box: b.slice(0, 4) });
      }); });
    }
    look(1);
    // A panel that was enlarged has soft edges everywhere. Shrink it until neighboring
    // steps stop resembling each other, which is about its original resolution.
    var f = 1;
    while (f < 5 && W / f > 50 && H / f > 22 && smooth(I, N, W, H) > 0.4) {
      f++;
      var w = Math.floor((turned ? b[3] - b[1] : b[2] - b[0]) / f), h = Math.floor((turned ? b[2] - b[0] : b[3] - b[1]) / f), J = new Float32Array(w * h), M = new Uint8Array(w * h);
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
        var v = 0, m = 0;
        for (var q = 0; q < f; q++) for (k = 0; k < f; k++) { var u = turned ? (b[1] + x * f + k) * g.w + b[0] + y * f + q : (b[1] + y * f + q) * g.w + b[0] + x * f + k; v += g.d[u]; m |= K[u]; }
        J[y * w + x] = v / f / f; M[y * w + x] = m;
      }
      I = J; N = M; W = w; H = h;
    }
    if (f > 1) look(f);
  }
  // correlation between one step and the next, along rows
  function smooth(I, N, W, H) {
    var a = 0, b = 0;
    for (var y = 0; y < H; y += 2) for (var x = 1; x < W - 2; x++) {
      var i = y * W + x; if (N[i] || N[i + 1] || N[i - 1]) continue;
      var p = I[i] - I[i - 1], q = I[i + 1] - I[i]; if (Math.abs(p) + Math.abs(q) > 40) continue;
      a += p * q; b += (p * p + q * q) / 2;
    }
    return b ? a / b : 0;
  }
  function scan(I, N, W, H, h, emit) {
    var x, y, k, m = Math.max(4, Math.min(24, Math.round(0.03 * W))), U = new Float32Array(W * H), V = new Float32Array(W * H), E = new Float32Array(W), D = new Float32Array(W), P = new Float64Array(W + 1), R = 18;
    // h = 0, 1: one pixel against the next. h = 2: averages of four pixels, for grainy images
    var wide = h === 2, near = wide ? 9 : 3 + 2 * h, Q = new Float64Array(W + 1), reach = wide ? 5 : 3 + h; if (wide) h = 0;
    for (y = 0; y < H; y++) {
      var o = y * W; E.fill(0); D.fill(0);
      if (wide) {
        for (x = 0; x < W; x++) Q[x + 1] = Q[x] + I[o + x];
        for (x = 8; x < W - 8; x++) E[x] = Math.abs(D[x] = (Q[x + 4] - 2 * Q[x] + Q[x - 4]) / 4 - (Q[x] - 2 * Q[x - 4] + Q[x - 8] + Q[x + 8] - 2 * Q[x + 4] + Q[x]) / 8);
      } else
      for (x = 2 + 3 * h; x < W - 1 - 3 * h; x++)
        E[x] = Math.abs(D[x] = I[o + x + h] - I[o + x - 1 - h] - (I[o + x - 1 - h] - I[o + x - 2 - 3 * h] + I[o + x + 1 + 3 * h] - I[o + x + h]) / 2);
      for (x = 0; x < W; x++) P[x + 1] = P[x] + E[x];
      for (x = m; x < W - m; x++) {
        for (k = -reach; k < reach; k++) if (N[o + Math.min(W - 1, Math.max(0, x + k))]) break;
        if (k < reach) { U[o + x] = V[o + x] = NaN; continue; }          // print says nothing either way
        var l0 = Math.max(0, x - R), l1 = Math.max(0, x - near), r0 = Math.min(W, x + near + 1), r1 = Math.min(W, x + R + 1);
        var base = (P[l1] - P[l0] + P[r1] - P[r0]) / Math.max(1, l1 - l0 + r1 - r0);
        U[o + x] = Math.max(-0.8, Math.min(1.5, E[x] / (base + 0.8) - 1.6)); V[o + x] = Math.max(-2, Math.min(2, D[x] / (base + 0.8)));
      }
    }
    // three readings: big jumps of any kind, then steps that go the same way in every row
    (wide ? [1, -1] : [0, 1, -1]).forEach(function (sign) {
      function gain(i) { return sign ? Math.max(-1.6, sign * V[i] - 0.8) : U[i]; }
      var S = new Float32Array(W), A = new Int32Array(W), Z = new Int32Array(W), ref = [];
      for (x = m; x < W - m; x++) {
        var c = 0, st = 0, gap = 0;
        for (y = 0; y < H; y++) {
          var v = gain(y * W + x);
          if (v !== v) { if (++gap > 0.25 * H) { c = 0; } continue; }
          gap = 0; if (c <= 0) { c = 0; st = y; } c += v; if (c > S[x]) { S[x] = c; A[x] = st; Z[x] = y + 1; }
        }
        ref.push(S[x]);
      }
      ref.sort(function (p, q) { return p - q; });
      var med = ref[ref.length >> 1], hi = ref[Math.floor(ref.length * 0.9)];
      for (x = m; x < W - m; x++) {
        var len = Z[x] - A[x], s = S[x];
        if (s < 24 || len < Math.max(18, 0.3 * H) || (len < 60 && len < 0.7 * H) || s < 3 * hi || s < med + 9) continue;
        for (k = -3; k <= 3; k++) if (S[x + k] > s || (k < 0 && S[x + k] === s)) break;
        if (k <= 3) continue;
        // the evidence must hold all the way along, in the blank background too. Band and
        // cell edges line up only where there are bands and cells.
        var parts = Math.max(5, Math.min(12, Math.floor(len / 7))), good = 0, seen = 0, clear = 0;
        for (k = 0; k < parts; k++) {
          var t = 0, n = 0;
          for (y = A[x] + Math.floor(len * k / parts); y < A[x] + Math.floor(len * (k + 1) / parts); y++) { v = gain(y * W + x); if (v === v) { t += v; n++; } }
          clear += n; if (n > 2) { seen++; if (t / n > (sign ? -0.1 : -0.15)) good++; }
        }
        if (clear < 0.55 * len || seen < 0.5 * parts || good < 0.88 * seen || s < 0.33 * clear) continue;
        // JPEG blocks and enlarged pixels: steps like this one that repeat at even spacing
        var grid = 0, gn = 0; for (k = -4; k <= 4; k++) if (k && x + 8 * k >= m && x + 8 * k < W - m) { grid += S[x + 8 * k]; gn++; }
        if (gn && s < 2.5 * grid / gn) continue;
        if (!crisp(I, N, W, x, h, A[x], Z[x], wide)) continue;
        if (sign && !cliff(I, W, x, h, A[x], Z[x])) continue;
        if (border(I, W, H, x, A[x], Z[x]) || drawn(I, W, x, A[x], Z[x])) continue;
        emit(x, A[x], Z[x], s);
      }
    });
  }
  // computer-drawn shapes have perfectly even fills; photographs and film never do
  function drawn(I, W, x, y0, y1) {
    var even = [0, 0], n = 0;
    for (var y = y0; y < y1 - 1; y++) { n++; [-5, 4].forEach(function (k, q) { var i = y * W + Math.min(W - 3, Math.max(2, x + k)); if (Math.abs(I[i] - I[i + 1]) + Math.abs(I[i] - I[i + W]) < 0.8) even[q]++; }); }
    return Math.max(even[0], even[1]) > 0.75 * n;
  }
  // the jump must be confined to the line: the edge of a band or lane ramps over several pixels
  function crisp(I, N, W, x, h, y0, y1, wide) {
    var G = [], k, y;
    for (k = -10; k <= 10; k++) {
      var s = 0, n = 0, X = x + k; if (X < 1 || X >= W) { G.push(null); continue; }
      for (y = y0; y < y1; y++) { var i = y * W + X; if (!N[i] && !N[i - 1]) { s += Math.abs(I[i] - I[i - 1]); n++; } }
      G.push(n > 4 ? s / n : null);
    }
    function top(a, b) { var m = 0; for (var q = a; q <= b; q++) if (G[q + 10] !== null) m = Math.max(m, G[q + 10]); return m; }
    var far = G.slice(0, 5).concat(G.slice(16)).filter(function (v) { return v !== null; }).sort(function (p, q) { return p - q; });
    if (far.length < 4) return true;
    var floor = far[far.length >> 1], peak = top(-h, h) - floor, side = Math.max(top(-4 - h, -2 - h), top(2 + h, 4 + h)) - floor;
    if (far[far.length - 1] - floor > 0.6 * peak) return false;            // others just like it close by
    return peak > (wide ? 0.05 : 0.25) * (floor + 0.5) && side < 0.45 * peak;
  }
  // a true step: all of the change happens at the line, with level ground on both sides
  // (the edge of a band ramps up over several pixels; a scan line comes back down)
  function cliff(I, W, x, h, y0, y1) {
    var m = [], k, y, n = y1 - y0;
    for (k = -9 - h; k <= 8 + h; k++) { var s = 0, X = Math.min(W - 1, Math.max(0, x + k)); for (y = y0; y < y1; y++) s += I[y * W + X]; m.push(s / n); }
    var c = 9 + h, a = m[c - 1 - h], b = m[c + h], step = b - a, L = 0, R = 0, wob = 0;
    for (k = 1; k <= 7; k++) { L += m[c - 1 - h - k] / 7; R += m[c + h + k] / 7; }
    for (k = 1; k <= 7; k++) wob = Math.max(wob, Math.abs(m[c - 1 - h - k] - L), Math.abs(m[c + h + k] - R));
    var all = R - L;
    return all * step > 0 && step / all > 0.65 && step / all < 1.4 && wob < 0.4 * Math.abs(step);
  }
  // a drawn line, a frame, or the edge of a flat area?
  function border(I, W, H, x, y0, y1) {
    var n = y1 - y0, k, y, dark = new Int32Array(16), light = new Int32Array(16), flatL = 0, flatR = 0, pale = 0;
    for (y = y0; y < y1; y++) {
      var o = y * W, L = 0, R = 0;
      for (k = 0; k < 4; k++) { L += I[o + Math.max(0, x - 9 - k)] / 4; R += I[o + Math.min(W - 1, x + 8 + k)] / 4; }
      var lo = Math.min(L, R), hi = Math.max(L, R);
      for (k = -8; k < 8; k++) { var v = I[o + Math.min(W - 1, Math.max(0, x + k))]; if (v < lo - 7) dark[k + 8]++; else if (v > hi + 7) light[k + 8]++; }
    }
    for (k = 0; k < 16; k++) if (Math.max(dark[k], light[k]) > 0.55 * n) return true;
    // spread along the seam, in the columns beside it
    function flat(a, z) {
      var c = 0;
      for (var q = a; q < z; q++) {
        var s = 0, ss = 0, X = Math.min(W - 1, Math.max(0, x + q));
        for (y = y0; y < y1; y++) { var v = I[y * W + X]; s += v; ss += v * v; }
        var sd = Math.sqrt(Math.max(0, ss / n - s * s / n / n));
        if (sd < 1.3 || (s / n > 238 && sd < 8) || s / n < 4) c++;
      }
      return c >= (z - a) * 0.6;
    }
    return flat(-10, -2) || flat(2, 10) || flat(-5, -2) || flat(2, 5);
  }

  /* ---------- one boxed area against an image, by direct comparison ----------
     Blots have too little texture for keypoints. Here the boxed piece itself is slid
     over the other image in every quarter turn, flipped or not, at three sizes. */
  /* ---------- whole panels compared directly ----------
     Keypoints need corners and spots to hold on to. A small or soft panel has few, and the same field shown twice, or two
     fields that overlap, can slip through. So every pair of panels is also compared as pictures: each is reduced to a
     thumbnail 64 pixels wide, its slow shading is removed, and the two are cross-correlated at every offset with an FFT,
     as they are and with one of them flipped or turned upside down. A clear peak is then checked at full size, and kept
     only when the fine detail agrees as well as the overall tones. */
  var Direct = (function () {
    var TW = 64;
    function fft(re, im, n, inv) {           // in place, length n (a power of two), step 1
      var i, j, k, m, t;
      for (i = 1, j = 0; i < n; i++) { for (k = n >> 1; j & k; k >>= 1) j ^= k; j ^= k; if (i < j) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (m = 2; m <= n; m <<= 1) {
        var a = (inv ? 2 : -2) * Math.PI / m, wr = Math.cos(a), wi = Math.sin(a);
        for (i = 0; i < n; i += m) { var cr = 1, ci = 0; for (j = 0; j < m / 2; j++) { var p = i + j, q = p + m / 2, xr = re[q] * cr - im[q] * ci, xi = re[q] * ci + im[q] * cr; re[q] = re[p] - xr; im[q] = im[p] - xi; re[p] += xr; im[p] += xi; t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } }
      }
    }
    function fft2(re, im, W, H, inv) {
      var y, x, r = new Float64Array(Math.max(W, H)), c = new Float64Array(Math.max(W, H));
      for (y = 0; y < H; y++) { for (x = 0; x < W; x++) { r[x] = re[y * W + x]; c[x] = im[y * W + x]; } fft(r, c, W, inv); for (x = 0; x < W; x++) { re[y * W + x] = r[x]; im[y * W + x] = c[x]; } }
      for (x = 0; x < W; x++) { for (y = 0; y < H; y++) { r[y] = re[y * W + x]; c[y] = im[y * W + x]; } fft(r, c, H, inv); for (y = 0; y < H; y++) { re[y * W + x] = r[y]; im[y * W + x] = c[y]; } }
    }
    // the panel at 64 pixels wide, slow shading removed, mean 0 and spread 1; null when it is too even to compare
    function thumb(g) {
      if (g.thumb !== undefined) return g.thumb;
      var x0 = 0, y0 = 0, x1 = g.w, y1 = g.h, x, y;
      if (g.mask) { x0 = g.w; y0 = g.h; x1 = 0; y1 = 0; for (y = 0; y < g.h; y += 2) for (x = 0; x < g.w; x += 2) if (g.mask[y * g.w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } x1++; y1++; }
      var bw = x1 - x0, bh = y1 - y0; if (bw < 24 || bh < 24) return (g.thumb = null);
      var w = TW, h = Math.max(8, Math.min(128, Math.round(TW * bh / bw))), t = new Float32Array(w * h), c = new Float32Array(w * h), fx = bw / w, fy = bh / h, i;
      for (y = 0; y < bh; y++) for (x = 0; x < bw; x++) { i = Math.min(h - 1, y / fy | 0) * w + Math.min(w - 1, x / fx | 0); t[i] += g.d[(y0 + y) * g.w + x0 + x]; c[i]++; }
      for (i = 0; i < w * h; i++) t[i] /= Math.max(1, c[i]);
      var z = new Float32Array(w * h), m = 0, v = 0;
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) { var s = 0, k = 0; for (var dy = -3; dy <= 3; dy++) for (var dx = -3; dx <= 3; dx++) { var X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < w && Y < h) { s += t[Y * w + X]; k++; } } z[y * w + x] = t[y * w + x] - s / k; }
      for (i = 0; i < w * h; i++) m += z[i] / (w * h); for (i = 0; i < w * h; i++) { z[i] -= m; v += z[i] * z[i] / (w * h); }
      if (v < 6) return (g.thumb = null);
      v = Math.sqrt(v); for (i = 0; i < w * h; i++) z[i] /= v;
      return (g.thumb = { z: z, w: w, h: h, x0: x0, y0: y0, fx: fx, fy: fy, sp: {} });
    }
    function turned(t, o) {                  // o: 0 as is, 1 left-right, 2 top-bottom, 3 both
      if (!o) return t; t.v = t.v || {}; if (t.v[o]) return t.v[o];
      var z = new Float32Array(t.z.length), w = t.w, h = t.h;
      for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) z[y * w + x] = t.z[(o & 2 ? h - 1 - y : y) * w + (o & 1 ? w - 1 - x : x)];
      return (t.v[o] = { z: z, w: w, h: h, sp: {} });
    }
    function spec(t, H) {
      if (t.sp[H]) return t.sp[H];
      var W = 2 * TW, re = new Float64Array(W * H), im = new Float64Array(W * H);
      for (var y = 0; y < t.h; y++) for (var x = 0; x < t.w; x++) re[y * W + x] = t.z[y * t.w + x];
      fft2(re, im, W, H, false); return (t.sp[H] = { re: re, im: im });
    }
    // correlation of two thumbnails at one offset, over the part where they overlap
    function ncc(a, b, dx, dy) {
      var x0 = Math.max(0, dx), x1 = Math.min(a.w, b.w + dx), y0 = Math.max(0, dy), y1 = Math.min(a.h, b.h + dy), n = (x1 - x0) * (y1 - y0);
      if (x1 - x0 < 16 || y1 - y0 < 6 || n < 0.3 * Math.min(a.w * a.h, b.w * b.h)) return null;
      var sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (var y = y0; y < y1; y++) for (var x = x0; x < x1; x++) { var u = a.z[y * a.w + x], v = b.z[(y - dy) * b.w + x - dx]; sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v; }
      var va = saa / n - sa * sa / n / n, vb = sbb / n - sb * sb / n / n; if (va < 0.15 || vb < 0.15) return null;
      return { r: (sab / n - sa * sb / n / n) / Math.sqrt(va * vb), box: [x0, y0, x1, y1] };
    }
    // candidate maps from panel A to panel B, best first: [{ T, box (in A), r }]
    function look(A, B) {
      var a = thumb(A), b0 = thumb(B), out = []; if (!a || !b0) return out;
      var W = 2 * TW, H = a.h + b0.h <= 128 ? 128 : 256, SA = spec(a, H);
      for (var o = 0; o < 4; o++) {
        var b = turned(b0, o), SB = spec(b, H), re = new Float64Array(W * H), im = new Float64Array(W * H), i;
        for (i = 0; i < W * H; i++) { re[i] = SA.re[i] * SB.re[i] + SA.im[i] * SB.im[i]; im[i] = SA.im[i] * SB.re[i] - SA.re[i] * SB.im[i]; }
        fft2(re, im, W, H, true);
        var top = [];
        for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
          var dx = x < W / 2 ? x : x - W, dy = y < H / 2 ? y : y - H, ox = Math.min(a.w, b.w + dx) - Math.max(0, dx), oy = Math.min(a.h, b.h + dy) - Math.max(0, dy);
          if (ox < 16 || oy < 6) continue;
          var v = re[y * W + x] / (W * H) / (ox * oy); if (v < 0.35) continue;
          top.push([v, dx, dy]);
        }
        top.sort(function (p, q) { return q[0] - p[0]; });
        top.slice(0, 3).forEach(function (t) {
          var c = ncc(a, b, t[1], t[2]); if (!c || c.r < 0.55) return;
          // thumbnail offsets -> pixels: a point (x, y) of A's thumbnail lies at (x - dx, y - dy) of B's, turned as o says
          var sx = (o & 1 ? -1 : 1) * b0.fx / a.fx, sy = (o & 2 ? -1 : 1) * b0.fy / a.fy;
          var tx = b0.x0 + (o & 1 ? (b0.w - 1 + t[1] + 0.5) : (-t[1] + 0.5)) * b0.fx - 0.5 - sx * (a.x0 - 0.5 + 0 * a.fx) - sx * 0.5 * a.fx + sx * 0.5 * a.fx;
          var ty = b0.y0 + (o & 2 ? (b0.h - 1 + t[2] + 0.5) : (-t[2] + 0.5)) * b0.fy - 0.5 - sy * (a.y0 - 0.5);
          tx = b0.x0 + (o & 1 ? (b0.w + t[1]) : -t[1]) * b0.fx - sx * a.x0; ty = b0.y0 + (o & 2 ? (b0.h + t[2]) : -t[2]) * b0.fy - sy * a.y0;
          out.push({ r: c.r, T: [sx, 0, tx, 0, sy, ty], box: [a.x0 + c.box[0] * a.fx, a.y0 + c.box[1] * a.fy, a.x0 + c.box[2] * a.fx, a.y0 + c.box[3] * a.fy] });
        });
      }
      out.sort(function (p, q) { return q.r - p.r; });
      return out.slice(0, 3);
    }
    return { look: look };
  })();
  // check a direct candidate at full size: line it up, then require both the tones and the fine detail to agree
  function direct(A, B, found) {
    Direct.look(A, B).forEach(function (c) {
      if (found.length) return;
      var box = c.box.map(Math.round), bw = box[2] - box[0], bh = box[3] - box[1]; if (bw < 24 || bh < 24) return;
      var pts = [], step = Math.max(1, Math.floor(Math.sqrt(bw * bh / 6000))), i, j;
      for (j = box[1]; j < box[3]; j += step) for (i = box[0]; i < box[2]; i += step) if (i >= 0 && j >= 0 && i < A.w && j < A.h && (!A.mask || A.mask[j * A.w + i])) pts.push(j * A.w + i);
      if (pts.length < 200) return;
      var T = align(soft(A, 2.2), soft(B, 2.2), c.T, pts, 20); T = align(soft(A, 1), soft(B, 1), T, pts, 25);
      var sg = singular(T); if (sg[0] / sg[1] > 1.6 || sg[0] > 3 || sg[1] < 0.33) return;
      var a1 = soft(A, 1), b1 = soft(B, 1), a4 = soft(A, 4), b4 = soft(B, 4), n = 0, S = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      pts.forEach(function (p) {
        var x = p % A.w, y = (p / A.w) | 0, X = T[0] * x + T[1] * y + T[2], Y = T[3] * x + T[4] * y + T[5];
        if (X < 0 || Y < 0 || X >= B.w - 1 || Y >= B.h - 1) return;
        var u = a1.d[p], v = sample(b1, X, Y), hu = u - a4.d[p], hv = v - sample(b4, X, Y);
        n++; S[0] += u; S[1] += v; S[2] += u * u; S[3] += v * v; S[4] += u * v; S[5] += hu; S[6] += hv; S[7] += hu * hu; S[8] += hv * hv; S[9] += hu * hv;
      });
      if (n < 0.7 * pts.length) return;
      var va = S[2] / n - S[0] * S[0] / n / n, vb = S[3] / n - S[1] * S[1] / n / n, r = (S[4] / n - S[0] * S[1] / n / n) / Math.sqrt(Math.max(1e-9, va * vb));
      var ha = S[7] / n - S[5] * S[5] / n / n, hb = S[8] / n - S[6] * S[6] / n / n, fine = (S[9] / n - S[5] * S[6] / n / n) / Math.sqrt(Math.max(1e-9, ha * hb));
      if (r < DIRECT.r || fine < DIRECT.fine || ha < DIRECT.detail || hb < DIRECT.detail) return;
      var gain = Math.sqrt(va / Math.max(1e-9, vb));
      found.push({ T: T, box: box, area: bw * bh, r: r, fine: fine, gain: gain, bias: S[0] / n - gain * S[1] / n, points: 0, how: describe(T), direct: true, agree: 1, one: 0, two: 0 });
    });
  }
  var DIRECT = { r: 0.93, fine: 0.6, detail: 4 };
  function hunt(A, box, B, self, found) {
    var bw = box[2] - box[0], bh = box[3] - box[1], cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
    if (bw < 10 || bh < 10) return;
    var f = Math.min(1, Math.max(12 / Math.min(bw, bh), 640 / Math.max(B.w, B.h) * 0.8)); if (B.w * B.h * f * f > 450000) f = Math.sqrt(450000 / B.w / B.h);
    var a = soft(A, 0.55 / f), b = f < 1 ? resize(soft(B, 0.55 / f), Math.round(B.w * f), Math.round(B.h * f)) : B, fx = b.w / B.w, fy = b.h / B.h;
    // sample points across the piece
    var nx = Math.max(4, Math.min(22, Math.round(Math.sqrt(150 * bw / bh)))), ny = Math.max(4, Math.min(22, Math.round(150 / nx))), P = [], i, j;
    for (j = 0; j < ny; j++) for (i = 0; i < nx; i++) { var u = (i + 0.5) / nx - 0.5, v = (j + 0.5) / ny - 0.5; P.push([u * bw, v * bh, sample(a, Math.min(A.w - 1.01, cx + u * bw), Math.min(A.h - 1.01, cy + v * bh))]); }
    var n = P.length, ma = 0, va = 0; P.forEach(function (p) { ma += p[2] / n; }); P.forEach(function (p) { p[2] -= ma; va += p[2] * p[2]; });
    if (va / n < 2) return;
    var peaks = [], off = new Int32Array(n), val = new Float32Array(n);
    [1, 0.8, 1.25].forEach(function (z) { for (var q = 0; q < 8; q++) {
      var t = (q & 3) * Math.PI / 2, c = Math.round(Math.cos(t)) * z, s = Math.round(Math.sin(t)) * z, m = q > 3 ? -1 : 1, M = [c * m, -s, 0, s * m, c, 0];
      var hw = 0, hh = 0;
      P.forEach(function (p, k) { var X = Math.round((M[0] * p[0] + M[1] * p[1]) * fx), Y = Math.round((M[3] * p[0] + M[4] * p[1]) * fy); hw = Math.max(hw, Math.abs(X)); hh = Math.max(hh, Math.abs(Y)); off[k] = Y * b.w + X; val[k] = p[2]; });
      var w = b.w, d = b.d, map = new Float32Array(w * b.h);
      for (var y = hh; y < b.h - hh; y++) for (var x = hw; x < w - hw; x++) {
        var at = y * w + x, sb = 0, ss = 0, ab = 0;
        if (B.mask && !B.mask[Math.min(B.h - 1, y / fy | 0) * B.w + Math.min(B.w - 1, x / fx | 0)]) continue;
        for (var k = 0; k < n; k++) { var e = d[at + off[k]]; sb += e; ss += e * e; ab += e * val[k]; }
        var vb = ss - sb * sb / n;
        if (vb > n && ab > 0) map[at] = ab / Math.sqrt(vb * va);
      }
      for (y = Math.max(1, hh); y < b.h - Math.max(1, hh); y++) for (x = Math.max(1, hw); x < w - Math.max(1, hw); x++) {
        var o = y * w + x, h = map[o];
        if (h < 0.7 || h < map[o - 1] || h <= map[o + 1] || h < map[o - w] || h <= map[o + w]) continue;
        var X0 = x / fx, Y0 = y / fy;
        if (self && Math.abs(X0 - cx) < 0.4 * bw && Math.abs(Y0 - cy) < 0.4 * bh) continue;
        peaks.push({ v: h, T: [M[0], M[1], X0 - M[0] * cx - M[1] * cy, M[3], M[4], Y0 - M[3] * cx - M[4] * cy] });
      }
    } });
    peaks.sort(function (p, q) { return q.v - p.v; });
    var pts = [], step = Math.max(1, Math.floor(Math.sqrt(bw * bh / 6000))), tried = 0, got = [];
    for (j = Math.ceil(box[1]); j < box[3]; j += step) for (i = Math.ceil(box[0]); i < box[2]; i += step) if (i < A.w && j < A.h) pts.push(j * A.w + i);
    function score(L, T) {
      var n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      pts.forEach(function (p) {
        var x = p % A.w, y = (p / A.w) | 0, X = T[0] * x + T[1] * y + T[2], Y = T[3] * x + T[4] * y + T[5];
        if (X < 0 || Y < 0 || X >= B.w - 1 || Y >= B.h - 1) return;
        var u = L[0].d[p], v = sample(L[1], X, Y); n++; sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v;
      });
      if (n < 0.75 * pts.length) return null;
      var sda = Math.sqrt(Math.max(1e-9, saa / n - sa * sa / n / n)), sdb = Math.sqrt(Math.max(1e-9, sbb / n - sb * sb / n / n));
      return { r: (sab / n - sa * sb / n / n) / sda / sdb, gain: sda / sdb, bias: sa / n - sda / sdb * sb / n };
    }
    for (i = 0; i < peaks.length && tried < 45; i++) {
      var T = peaks[i].T, near = mapBox(T, box);
      if (got.some(function (g) { return overlap(near, g.at) > 0.7; })) continue;
      tried++;
      T = align(soft(A, 2.2), soft(B, 2.2), T, pts, 20);
      T = align(soft(A, 1), soft(B, 1), T, pts, 25);
      var Q = score([soft(A, 1), soft(B, 1)], T), sg = singular(T);
      if (!Q || sg[0] / sg[1] > 1.8 || sg[0] > 2 || sg[1] < 0.5) continue;
      if (self && overlap(box, mapBox(T, box)) > 0.35) continue;
      got.push({ at: mapBox(T, box), T: T, box: box.slice(), area: bw * bh, r: Q.r, gain: Q.gain, bias: Q.bias, points: 0, how: describe(T), boxed: true });
    }
    got.sort(function (p, q) { return q.r - p.r; });
    got.slice(0, 6).forEach(function (m) { if (m.r > 0.93) found.push(m); });
  }

  /* ---------- shared backgrounds ----------
     Two blots made from one empty film have the same faint grain, even when the bands and
     the overall brightness differ. Bands, letters, and lines are removed, the grain that is
     left is evened out, and the two are cross-correlated at every offset with an FFT. The best
     offset is scored against the spread of all the others (z). A match has to
     stand far above that spread, and to fit at one offset only. */
  var Grain = (function () {

    function blur(d,w,h,s){var r=Math.ceil(3*s),k=[],t=0,i,x,y;for(i=-r;i<=r;i++){k.push(Math.exp(-i*i/2/s/s));t+=k[i+r]}k=k.map(function(v){return v/t});var a=new Float32Array(w*h),b=new Float32Array(w*h),v;
      for(y=0;y<h;y++)for(x=0;x<w;x++){v=0;for(i=-r;i<=r;i++)v+=k[i+r]*d[y*w+Math.min(w-1,Math.max(0,x+i))];a[y*w+x]=v}
      for(y=0;y<h;y++)for(i=-r;i<=r;i++){var o=Math.min(h-1,Math.max(0,y+i))*w,q=k[i+r];for(x=0;x<w;x++)b[y*w+x]+=q*a[o+x]}return b}
    // background only: flatten, and drop bands, letters, lines, and dead-flat areas
    function flatten(g,fine,wide,floor){
      fine=fine||0.8;wide=wide||7;floor=floor===undefined?0.35:floor;
      var w=g.w,h=g.h,n=w*h,d=g.d,i,x,y;
      var s1=blur(d,w,h,1.5),g2=new Float32Array(n);
      for(i=0;i<n;i++){x=i%w;y=(i/w)|0;var gx=s1[y*w+Math.min(w-1,x+1)]-s1[y*w+Math.max(0,x-1)],gy=s1[Math.min(h-1,y+1)*w+x]-s1[Math.max(0,y-1)*w+x];g2[i]=Math.sqrt(gx*gx+gy*gy)}
      // edge strength limit: relative to what is typical in the image, never below 6 levels
      var srt=Float32Array.from(g2.filter(function(v,k){return k%7===0&&v>0.4})).sort(),lim=Math.max(6,Math.min(16,4.5*(srt[srt.length>>1]||0))),bad=new Uint8Array(n);
      for(i=0;i<n;i++)if(g2[i]>lim)bad[i]=1;
      bad=grow(bad,w,h,4);
      // enclosed band interiors and flat white or black: no usable grain
      var m=new Float32Array(n),v=new Float32Array(n);for(i=0;i<n;i++){m[i]=bad[i]?0:1;v[i]=bad[i]?0:d[i]}
      function norm(a,sig,M){var p=blur(a,w,h,sig),q=blur(M,w,h,sig);for(var i=0;i<n;i++)p[i]=q[i]>0.05?p[i]/q[i]:0;return p}
      var lo=norm(v,wide,m),hi=norm(v,fine,m),z=new Float32Array(n);
      for(i=0;i<n;i++)z[i]=m[i]?hi[i]-lo[i]:0;
      var e=new Float32Array(n);for(i=0;i<n;i++)e[i]=z[i]*z[i];e=norm(e,wide*1.4,m);
      var N=0;for(i=0;i<n;i++){var sd=Math.sqrt(e[i]);if(m[i]&&sd>floor&&d[i]<250&&d[i]>3){z[i]=Math.max(-3,Math.min(3,z[i]/sd));N++}else{z[i]=0;m[i]=0}}
      return{w:w,h:h,z:z,m:m,n:N,d:d}}
    function grow(a,w,h,r){var b=new Uint8Array(w*h),c=new Uint8Array(w*h),x,y,k;
      for(y=0;y<h;y++)for(k=0,x=0;x<w+r;x++){if(x<w&&a[y*w+x])k=2*r+1;if(k>0){if(x>=r)b[y*w+x-r]=1;k--}}
      for(x=0;x<w;x++)for(k=0,y=0;y<h+r;y++){if(y<h&&b[y*w+x])k=2*r+1;if(k>0){if(y>=r)c[(y-r)*w+x]=1;k--}}return c}
    function fft1(re,im,n,off,st,inv,C){var i,j,k,m,t;for(i=1,j=0;i<n;i++){for(k=n>>1;j&k;k>>=1)j^=k;j^=k;if(i<j){var a=off+i*st,b=off+j*st;t=re[a];re[a]=re[b];re[b]=t;t=im[a];im[a]=im[b];im[b]=t}}
      for(m=2;m<=n;m<<=1){var half=m>>1,step=C.n/m;for(i=0;i<n;i+=m)for(k=0;k<half;k++){var c=C.c[k*step],s=inv?C.s[k*step]:-C.s[k*step],p=off+(i+k)*st,q=p+half*st,xr=re[q]*c-im[q]*s,xi=re[q]*s+im[q]*c;re[q]=re[p]-xr;im[q]=im[p]-xi;re[p]+=xr;im[p]+=xi}}}
    function tab(n){var c=new Float64Array(n/2),s=new Float64Array(n/2);for(var i=0;i<n/2;i++){c[i]=Math.cos(2*Math.PI*i/n);s[i]=Math.sin(2*Math.PI*i/n)}return{n:n,c:c,s:s}}
    function fft2(F,inv){var y,x,W=F.W,H=F.H,cw=F.cw,ch=F.ch,tr=new Float64Array(H),ti=new Float64Array(H);for(y=0;y<H;y++)fft1(F.re,F.im,W,y*W,1,inv,cw);
      for(x=0;x<W;x++){for(y=0;y<H;y++){tr[y]=F.re[y*W+x];ti[y]=F.im[y*W+x]}fft1(tr,ti,H,0,1,inv,ch);for(y=0;y<H;y++){F.re[y*W+x]=tr[y];F.im[y*W+x]=ti[y]}}return F}
    var T={};function mk(W,H){T[W]=T[W]||tab(W);T[H]=T[H]||tab(H);return{W:W,H:H,re:new Float64Array(W*H),im:new Float64Array(W*H),cw:T[W],ch:T[H]}}
    // z and mask packed in one complex transform
    function spec(b,W,H){var F=mk(W,H);for(var y=0;y<b.h;y++)for(var x=0;x<b.w;x++){F.re[y*W+x]=b.z[y*b.w+x];F.im[y*W+x]=b.m[y*b.w+x]}return fft2(F,false)}
    function corr(A,B){ // returns cc (real part) for z*z and count for m*m
      var W=A.W,H=A.H,P=mk(W,H),y,x;
      for(y=0;y<H;y++)for(x=0;x<W;x++){var i=y*W+x,j=((H-y)%H)*W+(W-x)%W;
        function un(F,q){var a=(F.re[i]+F.re[j])/2,b=(F.im[i]-F.im[j])/2,c=(F.im[i]+F.im[j])/2,d=-(F.re[i]-F.re[j])/2;return q?[c,d]:[a,b]}
        var az=un(A,0),bz=un(B,0),am=un(A,1),bm=un(B,1);
        // conj(A)*B : peak at shift s where B(x+s)=A(x)
        var zr=az[0]*bz[0]+az[1]*bz[1],zi=az[0]*bz[1]-az[1]*bz[0],mr=am[0]*bm[0]+am[1]*bm[1],mi=am[0]*bm[1]-am[1]*bm[0];
        P.re[i]=zr-mi;P.im[i]=zi+mr}
      fft2(P,true);var k=1/(W*H);for(i=0;i<P.re.length;i++){P.re[i]*=k;P.im[i]*=k}return P}
    function shrink(g,w,h){ // area-correct resize
      var s=Math.max(g.w/w,g.h/h),d=s>1.05?blur(g.d,g.w,g.h,0.45*s):g.d,o=new Float32Array(w*h),fx=g.w/w,fy=g.h/h;
      for(var y=0;y<h;y++)for(var x=0;x<w;x++){var X=Math.min(g.w-1.001,Math.max(0,(x+.5)*fx-.5)),Y=Math.min(g.h-1.001,Math.max(0,(y+.5)*fy-.5)),a=X|0,b=Y|0,p=X-a,q=Y-b,i=b*g.w+a;o[y*w+x]=(1-q)*((1-p)*d[i]+p*d[i+1])+q*((1-p)*d[i+g.w]+p*d[i+g.w+1])}
      return{w:w,h:h,d:o}}
    function pow2(n){var p=32;while(p<n)p*=2;return p}
    function flip(b,fx,fy){var z=new Float32Array(b.z.length),d=new Float32Array(b.z.length),m=new Float32Array(b.z.length),w=b.w,h=b.h;for(var y=0;y<h;y++)for(var x=0;x<w;x++){var i=y*w+x,j=(fy?h-1-y:y)*w+(fx?w-1-x:x);z[i]=b.z[j];m[i]=b.m[j];d[i]=b.d[j]}return{w:w,h:h,z:z,m:m,n:b.n,d:d}}
    // best shifts, each scored against the spread of all other shifts
    function peaks(P,A,B,self,top,floor){
      var W=P.W,H=P.H,least=Math.max(700,0.2*Math.min(A.n,B.n)),v=[],n=P.re.length,Z=new Float32Array(n),i,s=0,c=0;
      for(i=0;i<n;i++)if(P.im[i]>least){Z[i]=P.re[i]/Math.sqrt(P.im[i]);if((i%5)===0)v.push(Math.abs(Z[i]))}
      if(v.length<200)return[];v.sort(function(a,b){return a-b});var sd=v[v.length>>1]*1.4826,out=[];
      for(i=0;i<n;i++){if(Z[i]<(floor||5)*sd)continue;var x=i%W,y=(i/W)|0,ok=true;for(var dy=-1;dy<=1&&ok;dy++)for(var dx=-1;dx<=1;dx++){var q=((y+dy+H)%H)*W+(x+dx+W)%W;if(Z[q]>Z[i]){ok=false;break}}
        if(!ok)continue;
        // a real copy fits in one place; streaks and frames fit just as well a few pixels further along
        for(var dd=5;dd<=11&&ok;dd+=3)[[dd,0],[-dd,0],[0,dd],[0,-dd]].forEach(function(o){if(Z[((y+o[1]+H)%H)*W+(x+o[0]+W)%W]>0.6*Z[i])ok=false});
        if(!ok)continue;var sx=x>W/2?x-W:x,sy=y>H/2?y-H:y;if(self&&(sy<0||(sy===0&&sx<0)||Math.abs(sx)+Math.abs(sy)<24))continue;out.push({sx:sx,sy:sy,z:Z[i]/sd,r:P.re[i]/P.im[i],n:P.im[i]})}
      return out.sort(function(a,b){return b.z-a.z}).slice(0,top||3)}

    function pick(g, max) {              // working copy
      var k = Math.min(1, max / Math.max(g.w, g.h)); return k < 1 ? shrink(g, Math.round(g.w * k), Math.round(g.h * k)) : g;
    }
    function fit(a, b, top, self, floor) { var W = pow2(Math.max(a.w, b.w) * 1.02), H = pow2(Math.max(a.h, b.h) * 1.02); return peaks(corr(sp(a, W, H), sp(b, W, H)), a, b, self, top || 1, floor); }
    function sp(a, W, H) { var k = W + "x" + H; a.sp = a.sp || {}; return a.sp[k] || (a.sp[k] = spec(a, W, H)); }
    // different file sizes: coarse search on the blotches, then finer steps on the grain
    function ratio(A, B, known) {
      var best = null, k, f = Math.min(1, 120 / Math.min(A.w, A.h), 240 / Math.max(A.w, A.h)), a = flatten(shrink(A, Math.round(A.w * f), Math.round(A.h * f)), 0.9, 7, 0.2), C = [];
      function at(k) { var w = Math.round(B.w * k * f), h = Math.round(B.h * k * f); if (Math.min(w, h) < 40 || Math.max(w, h) > 500) return; var b = flatten(shrink(B, w, h), 0.9, 7, 0.2), p = fit(a, b); if (p[0]) C.push({ k: k, z: p[0].z }); }
      if (known) C = known.map(function (k) { return { k: k, z: 99 }; });
      else { for (k = 0.3; k < 3.4; k *= 1.03) at(k); C.sort(function (p, q) { return q.z - p.z; }); C = C.filter(function (c) { return c.z > 5.5; }).slice(0, 3); }
      C.forEach(function (c) {
        [-0.012, -0.006, 0, 0.006, 0.012].forEach(function (e) {
          var k = c.k * (1 + (known ? e / 3 : e)), s = Math.min(1, 1 / k), b, aa;      // bring the larger one down to the smaller
          b = flatten(shrink(B, Math.round(B.w * k * s), Math.round(B.h * k * s)), 0.8, 7, 0.2); aa = s < 1 ? flatten(shrink(A, Math.round(A.w * s), Math.round(A.h * s)), 0.8, 7, 0.2) : (A.flat || (A.flat = flatten(A, 0.8, 7, 0.2)));
          var p = fit(aa, b)[0]; if (p && (!best || p.z > best.p.z)) best = { p: p, a: aa, b: b, k: k };
        });
      });
      return best;
    }
    function tidy(on, w, h) {            // majority vote, twice, so the outline has no crumbs
      for (var k = 0; k < 2; k++) { var o = on.slice(); for (var y = 1; y < h - 1; y++) for (var x = 1; x < w - 1; x++) { var i = y * w + x, c = on[i - w - 1] + on[i - w] + on[i - w + 1] + on[i - 1] + on[i + 1] + on[i + w - 1] + on[i + w] + on[i + w + 1]; o[i] = c + on[i] > 4 ? 1 : 0; } on = o; }
      return on;
    }
    // Blank margins carry compression noise that agrees when two figures share a template. Keep only the
    // main tone of the shared area, which is the film, and drop crumbs.
    function film(a, b, w) {
      var c = w.cells, n = c.on.length, t = new Float32Array(n), h = new Float32Array(64), i, x, y, k, lab = new Int32Array(n), P = new Float32Array(n), M = new Float32Array(n);
      for (y = 0; y < c.h * c.st; y++) for (x = 0; x < c.w * c.st; x++) { i = ((y / c.st) | 0) * c.w + ((x / c.st) | 0); var X = x + w.sx, Y = y + w.sy, p = y * a.w + x, q = Y * b.w + X; if (X < 0 || Y < 0 || X >= b.w || Y >= b.h || !a.m[p] || !b.m[q]) continue; t[i] += a.d[p]; M[i]++; P[i] += a.z[p] * b.z[q]; }
      for (i = 0; i < n; i++) { if (M[i]) t[i] /= M[i]; if (c.on[i] && M[i] > 5) h[Math.min(63, t[i] >> 2)] += Math.max(0, P[i]); }
      var top = 0, best = -1; for (k = 0; k < 64; k++) { var v = 0; for (i = -4; i <= 4; i++) v += h[k + i] || 0; if (v > best) { best = v; top = k * 4 + 2; } }
      var can = 0, hit = 0, most = 0, rs = 0, rn = 0, box = [1e9, 1e9, -1, -1], keep = new Uint8Array(n), near = function (i) { return M[i] > 5 && Math.abs(t[i] - top) < 32; };
      for (i = 0; i < n; i++) {                // connected pieces of at least 15 cells
        if (near(i)) can++;
        if (!c.on[i] || lab[i] || (M[i] > 5 && !near(i))) continue;
        var st = [i], all = []; lab[i] = 1;
        while (st.length) { var j = st.pop(); all.push(j); [j - 1, j + 1, j - c.w, j + c.w].forEach(function (u) { if (u >= 0 && u < n && c.on[u] && !lab[u] && (M[u] <= 5 || near(u))) { lab[u] = 1; st.push(u); } }); }
        var was = hit; if (all.length >= 15) all.forEach(function (u) { keep[u] = 1; if (near(u)) { hit++; rs += P[u]; rn += M[u]; } x = (u % c.w) * c.st; y = ((u / c.w) | 0) * c.st; box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x + c.st), Math.max(box[3], y + c.st)]; });
        most = Math.max(most, hit - was);        // the largest single piece
      }
      var hug = widen(M.map(function (v) { return v < 8 ? 1 : 0; }), c.w, c.h, 2), deep = 0, kept = 0; for (i = 0; i < n; i++) if (keep[i] && M[i] > 5) { kept++; if (!hug[i]) deep++; }
      if (rn < 600 || hit < 40) return null;
      return { hit: hit, most: most, deep: deep / (kept || 1), sx: w.sx, sy: w.sy, box: box, share: hit / can, r: rs / rn, cells: { on: keep, w: c.w, h: c.h, st: c.st } };
    }
    // black and white points for each piece, taken from the shared background, so the grain fills the range in both
    function levels(a, b, w) {
      var p = [], q = [], c = w.cells;
      for (var y = 0; y < c.h * c.st; y++) for (var x = 0; x < c.w * c.st; x++) { if (!c.on[((y / c.st) | 0) * c.w + ((x / c.st) | 0)]) continue; var X = x + w.sx, Y = y + w.sy, i = y * a.w + x, j = Y * b.w + X; if (X < 0 || Y < 0 || X >= b.w || Y >= b.h || !a.m[i] || !b.m[j]) continue; p.push(a.d[i]); q.push(b.d[j]); }
      return [p, q].map(function (v) { if (v.length < 50) return [0, 255]; v.sort(function (s, t) { return s - t; }); var lo = v[Math.floor(v.length * 0.02)], hi = v[Math.floor(v.length * 0.98)], c = (lo + hi) / 2, h = Math.max(2.5, (hi - lo) * 0.6); return [c - h, c + h]; });
    }
    // where the grain agrees at one offset: a box, the share of comparable background, and r
    function where(a, b, p) {
      var opts = [[p.sx, p.sy]], W = pow2(Math.max(a.w, b.w) * 1.02), H = pow2(Math.max(a.h, b.h) * 1.02), best = null;
      [p.sx, p.sx - W, p.sx + W].forEach(function (sx) { [p.sy, p.sy - H, p.sy + H].forEach(function (sy) {
        var st = 4, gw = Math.floor(a.w / st), gh = Math.floor(a.h / st), P = new Float32Array(gw * gh), M = new Float32Array(gw * gh), x, y, tot = 0, sum = 0;
        if (Math.abs(sx) >= Math.max(a.w, b.w) || Math.abs(sy) >= Math.max(a.h, b.h)) return;
        for (y = 0; y < gh * st; y++) for (x = 0; x < gw * st; x++) { var X = x + sx, Y = y + sy; if (X < 0 || Y < 0 || X >= b.w || Y >= b.h) continue; var i = y * a.w + x, j = Y * b.w + X; if (!a.m[i] || !b.m[j]) continue; var g = ((y / st) | 0) * gw + ((x / st) | 0); P[g] += a.z[i] * b.z[j]; M[g]++; tot++; sum += a.z[i] * b.z[j]; }
        if (!tot || (best && best.sum > sum)) return;
        var Q = blur(P, gw, gh, 2.2), N = blur(M, gw, gh, 2.2), box = [1e9, 1e9, -1, -1], hit = 0, can = 0, rs = 0, rn = 0, on = new Uint8Array(gw * gh);
        for (i = 0; i < Q.length; i++) if (N[i] > 5) { can++; if (Q[i] / N[i] > 0.3) on[i] = 1; }
        for (y = 1; y < gh - 1; y++) for (x = 1; x < gw - 1; x++) { i = y * gw + x; if (!on[i]) continue; var c = on[i - 1] + on[i + 1] + on[i - gw] + on[i + gw]; if (c < 3) continue; hit++; rs += P[i]; rn += M[i]; box = [Math.min(box[0], x * st), Math.min(box[1], y * st), Math.max(box[2], x * st + st), Math.max(box[3], y * st + st)]; }
        best = { cells: { on: tidy(on, gw, gh), w: gw, h: gh, st: st }, sum: sum, sx: sx, sy: sy, box: box[2] < 0 ? null : box, share: can ? hit / can : 0, r: rn ? rs / rn : sum / tot };
      }); });
      return best;
    }
    return { flatten: flatten, fit: fit, levels: levels, film: film, flip: flip, ratio: ratio, where: where, pick: pick };
  })();
  function backgrounds(job, say) {
    var N = job.pics.length, boxes = job.boxes || [], known = {}, tries = {}, out = [], P = job.pics.map(function (p, i) {
      say("Reading the background of picture " + (i + 1) + " of " + N);
      var g = Grain.pick(toGray(p), 1000); g.rgb = null; g.flat = Grain.flatten(g, 0.8, 7, 0.2);
      var mine = boxes.filter(function (b) { return b.pic === i; }), F = g.flat, k = g.w / p.width, probe = F;
      if (mine.length) {
        probe = { w: F.w, h: F.h, z: new Float32Array(F.z.length), m: new Float32Array(F.m.length), n: 0, d: F.d };
        for (var q = 0; q < F.z.length; q++) { var x = (q % F.w) / k, y = ((q / F.w) | 0) / k; if (mine.some(function (b) { b = b.box; return x > b[0] && x < b[2] && y > b[1] && y < b[3]; })) { probe.z[q] = F.z[q]; probe.m[q] = F.m[q]; probe.n += F.m[q]; } }
      }
      return { g: g, f: F, probe: probe, boxed: mine.length > 0, k: k };
    });
    // a blot is often a narrow strip in a wide picture. Sizes are compared on the strip alone, or too little grain is left after shrinking
    function crop(Q) {
      if (Q.crop) return Q.crop; var F = Q.f, x0 = F.w, y0 = F.h, x1 = 0, y1 = 0, x, y;
      for (y = 0; y < F.h; y++) for (x = 0; x < F.w; x++) if (F.m[y * F.w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      x0 = Math.max(0, x0 - 6); y0 = Math.max(0, y0 - 6); x1 = Math.min(F.w, x1 + 7); y1 = Math.min(F.h, y1 + 7);
      var w = x1 - x0, h = y1 - y0; if (w < 30 || h < 30 || w * h > 0.7 * F.w * F.h) return (Q.crop = { w: Q.g.w, h: Q.g.h, d: Q.g.d, ox: 0, oy: 0 });
      var d = new Float32Array(w * h); for (y = 0; y < h; y++) for (x = 0; x < w; x++) d[y * w + x] = Q.g.d[(y + y0) * F.w + x + x0];
      return (Q.crop = { w: w, h: h, d: d, ox: x0, oy: y0 });
    }
    // how much of a match is still there a few pixels away (0 = none, 1 = all of it)
    function lone(a, b, w) {
      var most = 0; [[8, 0], [-8, 0], [0, 8], [0, -8], [16, 16], [-16, 8], [11, -5], [-6, 13]].forEach(function (d) {
        var v = Grain.where(a, b, { sx: w.sx + d[0], sy: w.sy + d[1] }); v = v && v.box && Grain.film(a, b, v); if (v) most = Math.max(most, v.hit / w.hit);
      });
      return most;
    }
    var todo = [], i, j;
    for (i = 0; i < N; i++) for (j = 0; j < N; j++) if (boxes.length ? P[i].boxed && (i !== j || true) && !(P[j].boxed && j < i) : j >= i) todo.push([i, j]);
    // Trying every size takes a few seconds per pair of pictures. With many pictures, only the pairs most likely to be one
    // image at two sizes are tried: those whose blot areas have the closest proportions.
    var sizable = {}, unsized = 0, MOST = 12;
    (function () {
      var c = []; todo.forEach(function (t, n) { var A = P[t[0]], B = P[t[1]]; if (t[0] === t[1] || A.boxed) return; if (Math.abs(A.g.w / B.g.w - 1) <= 0.02 && Math.abs(A.g.h / B.g.h - 1) <= 0.02) return; var a = crop(A), b = crop(B); c.push([Math.abs(Math.log(a.w / a.h * b.h / b.w)), n]); });
      c.sort(function (p, q) { return p[0] - q[0]; }).forEach(function (v, k) { if (k < MOST || boxes.length) sizable[v[1]] = 1; });
    })();
    todo.forEach(function (t, n) {
      if (n % 4 === 0) say("Comparing backgrounds" + (todo.length > 1 ? " (" + (n + 1) + " of " + todo.length + ")" : ""));
      var A = P[t[0]], B = P[t[1]], self = t[0] === t[1], best = null, a = A.probe, b = B.f, k = 1, fx = 0, fy = 0;
      if (a.n < 700 || b.n < 700) return;
      function use(p, bb, x, y, bar) { if (p && p.z > bar && (!best || p.z > best.p.z)) best = { p: p, a: a, b: bb, k: 1, fx: x, fy: y }; }
      use(Grain.fit(a, b, 1, self)[0], b, 0, 0, self ? 8.5 : 7.5);
      if (!best) [[1, 0], [0, 1], [1, 1]].forEach(function (f) {
        b.flips = b.flips || {}; var key = f.join(""), F = b.flips[key] || (b.flips[key] = Grain.flip(b, f[0], f[1]));
        if (N > 12) return;              // many pictures: skip mirrored backgrounds
        use(Grain.fit(a, F, 1, false)[0], F, f[0], f[1], 9);
      });
      var differ = Math.abs(A.g.w / B.g.w - 1) > 0.02 || Math.abs(A.g.h / B.g.h - 1) > 0.02;
      if (!best && !self && differ && !A.boxed && !sizable[n]) unsized++;
      if (!best && !self && differ && !A.boxed && sizable[n]) {
        var key = [A.g.w, A.g.h, B.g.w, B.g.h].join(), R = null;
        // on the blot strips alone first, then on the whole pictures
        var full = { w: A.g.w, h: A.g.h, d: A.g.d, ox: 0, oy: 0 }, fullB = { w: B.g.w, h: B.g.h, d: B.g.d, ox: 0, oy: 0 }, go = [[crop(A), crop(B), ""]];
        if ((go[0][0].w !== A.g.w || go[0][0].h !== A.g.h || go[0][1].w !== B.g.w || go[0][1].h !== B.g.h) && N <= 4) go.push([full, fullB, "f"]);
        go.some(function (v) {
          var kk = key + v[2], ca = v[0], cb = v[1];
          if (known[kk]) R = Grain.ratio(ca, cb, known[kk]);
          if (!(R && R.p.z > 8.5) && (tries[kk] = (tries[kk] || 0) + 1) <= (N > 8 ? 2 : 6)) { say("Trying different sizes" + (todo.length > 1 ? " (" + (n + 1) + " of " + todo.length + ")" : "")); R = Grain.ratio(ca, cb); }
          if (R && R.p.z > 9) { best = { p: R.p, a: R.a, b: R.b, k: R.k, fx: 0, fy: 0, scaled: true, ca: ca, cb: cb }; known[kk] = [R.k]; return true; }
        });
      }
      var w = null;
      // A small cloned patch barely moves the whole-image score, but inside the patch the grain agrees almost
      // perfectly. Try the weaker offsets too, and keep one whose patch is solid and doesn't show up at
      // nearby offsets, as compression patterns do. Among so many offsets, a few scattered specks always
      // agree by chance, so one solid piece has to hold at least 90 cells (about 38 x 38 pixels).
      if (!best && self && !A.boxed) Grain.fit(a, b, 6, true, 4).some(function (p) {
        var v = Grain.where(a, b, p); if (!v || !v.box) return false;
        v = Grain.film(a, b, v); if (!v || v.deep < 0.45 || v.r < 0.55 || v.hit < 55 || v.most < 90 || lone(a, b, v) > 0.3) return false;
        best = { p: p, a: a, b: b, k: 1, fx: 0, fy: 0 }; w = v; return true;
      });
      if (!best) return;
      if (!w) {
        w = Grain.where(best.a, best.b, best.p); if (!w || !w.box) return;
        w = Grain.film(best.a, best.b, w); if (!w || (self && w.deep < 0.45)) return;     // ripples along panel edges repeat too
        // two figures laid out alike: the rims of their panels line up and agree, and little else does
        if (!self && w.deep < 0.45 && w.share < 0.25) return;
      }
      var lv = Grain.levels(best.a, best.b, w);
      // nearly solid gray, such as bars in a plot: only if the match is tied to this one offset
      if (Math.min(lv[0][1] - lv[0][0], lv[1][1] - lv[1][0]) < 5.5 && (!self || lone(best.a, best.b, w) > 0.3)) return;
      // A canvas -> A working -> offset (and mirror) -> B working -> B canvas
      // working pixels per canvas pixel, and where the working piece starts on the canvas (it can be a crop)
      var ka = best.a.w / job.pics[t[0]].width, la = best.a.h / job.pics[t[0]].height, kb = best.b.w / job.pics[t[1]].width, lb = best.b.h / job.pics[t[1]].height, oa = [0, 0], ob = [0, 0];
      if (best.ca) { ka = best.a.w / best.ca.w * A.k; la = best.a.h / best.ca.h * A.k; kb = best.b.w / best.cb.w * B.k; lb = best.b.h / best.cb.h * B.k; oa = [best.ca.ox / A.k, best.ca.oy / A.k]; ob = [best.cb.ox / B.k, best.cb.oy / B.k]; }
      var T = best.fx ? [-ka / kb, 0, (best.b.w - w.sx) / kb, 0, 0, 0] : [ka / kb, 0, w.sx / kb, 0, 0, 0];
      T[4] = best.fy ? -la / lb : la / lb; T[5] = best.fy ? (best.b.h - w.sy) / lb : w.sy / lb;
      T[2] += ob[0] - T[0] * oa[0]; T[5] += ob[1] - T[4] * oa[1];
      var ca = tint(job.pics[t[0]], w.cells, ka, la, null, oa), cb = tint(job.pics[t[1]], w.cells, ka, la, T, oa);
      // colored or dark, in one figure: usually the channels of one microscope field
      var field = self ? Math.max(ca.c, cb.c) > 12 || Math.min(ca.v, cb.v) < 60 : Math.hypot(ca.r - cb.r, ca.b - cb.b) > 14;
      out.push({ kind: field ? "field" : "background", a: t[0], b: t[1], T: T, box: [oa[0] + w.box[0] / ka, oa[1] + w.box[1] / la, oa[0] + w.box[2] / ka, oa[1] + w.box[3] / la], z: best.p.z, r: w.r, share: w.share, how: describe(T), gain: 1, bias: 0, la: lv[0], lb: lv[1], cells: { on: w.cells.on, w: w.cells.w, h: w.cells.h, sx: w.cells.st / ka, sy: w.cells.st / la, x: oa[0], y: oa[1] }, area: 0 });
      say(null, tree(out, N));
    });
    return { matches: tree(out, N), blank: P.filter(function (p) { return p.f.n < 0.03 * p.f.z.length || p.f.n < 700; }).length, unsized: unsized };
  }
  // mean brightness and color of the shared cells
  function tint(p, c, ka, la, T, o) {
    var v = 0, k = 0, r = 0, b = 0, n = 0;
    for (var i = 0; i < c.on.length; i++) { if (!c.on[i]) continue; var x = o[0] + (i % c.w + 0.5) * c.st / ka, y = o[1] + (((i / c.w) | 0) + 0.5) * c.st / la; if (T) { var q = T[0] * x + T[1] * y + T[2]; y = T[3] * x + T[4] * y + T[5]; x = q; } x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= p.width || y >= p.height) continue; var o = (y * p.width + x) * 4, d = p.data, m = (d[o] + d[o + 1] + d[o + 2]) / 3; v += m; k += Math.max(d[o], d[o + 1], d[o + 2]) - Math.min(d[o], d[o + 1], d[o + 2]); r += d[o] - m; b += d[o + 2] - m; n++; }
    n = n || 1; return { v: v / n, c: k / n, r: r / n, b: b / n };
  }
  // ten blots with one background make 45 pairs; keep only enough links to connect each group
  function tree(list, N) {
    var g = [], keep = [], i; for (i = 0; i < N; i++) g.push(i);
    list.slice().sort(function (p, q) { return q.z - p.z; }).forEach(function (m) { if (m.a === m.b) { keep.push(m); return; } var x = g[m.a], y = g[m.b]; if (x === y) return; for (i = 0; i < N; i++) if (g[i] === y) g[i] = x; keep.push(m); });
    keep.forEach(function (m) { m.group = []; for (i = 0; i < N; i++) if (g[i] === g[m.a]) m.group.push(i); });
    return keep.sort(function (p, q) { return q.group.length - p.group.length || p.group[0] - q.group[0] || q.z - p.z; });
  }

  /* ---------- painted areas ----------
     Film and membranes always have some grain. A box or brush of solid color has none, so every
     pixel in it holds exactly the same value. Heavy compression also makes flat blocks, but their
     values differ from block to block, so only large areas of one exact value count, and only when
     background of about the same tone, with grain, lies beside them. */
  function painted(p, only) {
    var w = p.width, h = p.height, n = w * h, d = p.data, g = new Uint8Array(n), flat = new Uint8Array(n), rng = new Uint8Array(n), i, x, y, k, ch;
    for (i = 0; i < n; i++) g[i] = Math.round((d[4 * i] + d[4 * i + 1] + d[4 * i + 2]) / 3);
    // range of the values in a 5 x 5 window, largest of the three channels
    var a = new Uint8Array(n), b = new Uint8Array(n);
    for (ch = 0; ch < 3; ch++) {
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) { var lo = 255, hi = 0; for (k = Math.max(0, x - 2); k <= Math.min(w - 1, x + 2); k++) { var v = d[4 * (y * w + k) + ch]; if (v < lo) lo = v; if (v > hi) hi = v; } a[y * w + x] = lo; b[y * w + x] = hi; }
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) { lo = 255; hi = 0; for (k = Math.max(0, y - 2); k <= Math.min(h - 1, y + 2); k++) { var j = k * w + x; if (a[j] < lo) lo = a[j]; if (b[j] > hi) hi = b[j]; } i = y * w + x; if (hi - lo > rng[i]) rng[i] = hi - lo; }
    }
    var ok = only && new Uint8Array(n); if (only) only.forEach(function (q) { for (y = Math.max(0, q[1] | 0); y < Math.min(h, q[3]); y++) for (x = Math.max(0, q[0] | 0); x < Math.min(w, q[2]); x++) ok[y * w + x] = 1; });
    for (i = 0; i < n; i++) flat[i] = rng[i] === 0 && g[i] > 25 && g[i] < 246 && (!ok || ok[i]) ? 1 : 0;
    // grain well away from strong edges, where compression ripples can pass for grain
    var edge = new Uint8Array(n); for (i = 0; i < n; i++) edge[i] = rng[i] > 26 ? 1 : 0; edge = widen(edge, w, h, 11);
    var grain = new Uint8Array(n); for (i = 0; i < n; i++) grain[i] = !edge[i] && rng[i] >= 2 ? 1 : 0;
    var loose = opened(grain, w, h, 4), firm = Math.min(w, h) < 450 ? loose : opened(grain, w, h, 6);           // a clean step leaves only a thin line of changing pixels
    var film = 0; for (i = 0; i < n; i++) if (loose[i] && g[i] > 25 && g[i] < 246) film++;
    // connected flat areas; each holds one value
    var seen = new Uint8Array(n), stack = new Int32Array(n), parts = [];
    for (i = 0; i < n; i++) {
      if (!flat[i] || seen[i]) continue;
      var top = 0, list = [], c = [w, h, 0, 0], at; stack[top++] = i; seen[i] = 1;
      while (top) { at = stack[--top]; list.push(at); x = at % w; y = (at / w) | 0; if (x < c[0]) c[0] = x; if (y < c[1]) c[1] = y; if (x > c[2]) c[2] = x; if (y > c[3]) c[3] = y;
        if (x && flat[at - 1] && !seen[at - 1]) { seen[at - 1] = 1; stack[top++] = at - 1; } if (x < w - 1 && flat[at + 1] && !seen[at + 1]) { seen[at + 1] = 1; stack[top++] = at + 1; }
        if (y && flat[at - w] && !seen[at - w]) { seen[at - w] = 1; stack[top++] = at - w; } if (y < h - 1 && flat[at + w] && !seen[at + w]) { seen[at + w] = 1; stack[top++] = at + w; } }
      if (list.length < 60) continue;
      var o = 4 * i; parts.push({ list: list, box: c, tone: g[i], key: d[o] * 65536 + d[o + 1] * 256 + d[o + 2], thick: Math.min(c[2] - c[0], c[3] - c[1]) });
    }
    var tones = {}; parts.forEach(function (q) { (tones[q.key] = tones[q.key] || []).push(q); });
    var out = [];
    Object.keys(tones).forEach(function (key) {
      var L = tones[key], area = 0, big = 0, t = L[0].tone; L.forEach(function (q) { area += q.list.length; if (q.thick >= 14) big = Math.max(big, q.list.length); });
      if (big < 350 || area < Math.max(600, 0.0012 * n)) return;
      // neighborhood of the flat areas: how much of it is grainy background of about this tone?
      var m = new Uint8Array(n), near, same = 0, sq = 0, s = 0, all = 0, blocks = 0, kinds = {}; L.forEach(function (q) { if (q.list.length >= 150) q.list.forEach(function (u) { m[u] = 1; }); });
      var core = opened(m, w, h, 6), solid = 0; for (i = 0; i < n; i++) solid += core[i]; near = widen(m, w, h, 6); var rim = 0, m1 = widen(m, w, h, 3); for (i = 0; i < n; i++) if (m1[i] && !m[i]) rim++; rim /= 3;
      for (i = 0; i < n; i++) { if (!loose[i] || Math.abs(g[i] - t) > 8 || g[i] > 246) continue; all++; if (near[i] && firm[i]) { same++; s += g[i]; sq += g[i] * g[i]; } }
      // other exact values of the same tone: many of them means compression, not paint
      parts.forEach(function (q) { if (q.key !== +key && Math.abs(q.tone - t) <= 8) { blocks += q.list.length; kinds[q.key] = (kinds[q.key] || 0) + q.list.length; } });
      var sd = same > 50 ? Math.sqrt(Math.max(0, sq / same - Math.pow(s / same, 2))) : 0;
      var soft = softBands(g, m, w, h, t, d);
      out.push({ film: all / (film || 1), bands: soft, tone: t, key: +key, area: area, big: big, same: same, solid: solid, rim: rim, all: all, blocks: blocks, kinds: Object.keys(kinds).filter(function (k) { return kinds[k] > 0.12 * area; }).length, sd: sd, mask: m });
    });
    // when someone boxes an area, a large flat fill is enough
    out = out.filter(function (q) { var r = q.key >> 16, u = (q.key >> 8) & 255, b = q.key & 255; return Math.max(r, u, b) - Math.min(r, u, b) <= 14 && q.tone > 30 && q.tone < 241 && q.solid >= 0.6 * q.area && q.kinds < 3 && q.blocks < 1.6 * q.area && (only || (film < 400 || q.film >= 0.18) && (q.same >= 60 && q.same >= 0.23 * q.rim || q.bands > 0)); });
    if (!out.length) return null;
    out.sort(function (p, q) { return q.area - p.area; });
    // the 5 x 5 window trims two pixels all around; put them back where the value is exactly the same
    var all = new Uint8Array(n), box = [w, h, 0, 0], total = 0, wide;
    out.forEach(function (q) { wide = widen(q.mask, w, h, 2); for (i = 0; i < n; i++) if (wide[i] && d[4 * i] * 65536 + d[4 * i + 1] * 256 + d[4 * i + 2] === q.key) all[i] = 1; });
    for (i = 0; i < n; i++) if (all[i]) { total++; x = i % w; y = (i / w) | 0; if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (x >= box[2]) box[2] = x + 1; if (y >= box[3]) box[3] = y + 1; }
    return { kind: "paint", mask: all, w: w, h: h, box: box, share: total / n, area: total, tones: out.map(function (q) { return q.tone; }), sd: out[0].same > 60 ? out[0].sd : 0 };
  }
  /* ---------- blacked-out areas in a dark field ----------
     The background of a fluorescence image is dim but rarely pure black, and it has grain. When someone
     draws a shape around the cells and fills the rest with black, the grain stops at a sharp edge and
     everything past it is exactly zero. A background that was clipped to black by the camera or by a
     contrast setting fades into the zeros instead: the pixels beside them are scattered zeros and ones.
     So the edge of each large pure-black area is walked in 8-pixel steps, and a step counts when the
     ground just outside is already at its full dim level, stays level farther out, and holds almost no
     zeros. Edges of a rectangle (panels on a black page, a rotated or padded picture), of a circle
     (the field stop of a microscope), and of compression blocks are ordinary, so the area needs
     enough steps that fit none of these. */
  function blackout(p, only) {
    var w = p.width, h = p.height, n = w * h, d = p.data, v = new Uint8Array(n), i, x, y, k, zeros = 0;
    for (i = 0; i < n; i++) { v[i] = Math.max(d[4 * i], d[4 * i + 1], d[4 * i + 2]); if (!v[i]) zeros++; }
    if (zeros < 0.004 * n || w < 60 || h < 60) return null;
    if (only) { var ok = new Uint8Array(n); only.forEach(function (q) { for (y = Math.max(0, q[1] | 0); y < Math.min(h, q[3]); y++) for (x = Math.max(0, q[0] | 0); x < Math.min(w, q[2]); x++) ok[y * w + x] = 1; }); }
    // large connected areas of exact black
    var lab = new Int32Array(n), stack = new Int32Array(n), comps = [], least = Math.max(1200, 0.003 * n);
    for (i = 0; i < n; i++) {
      if (v[i] || lab[i] || (only && !ok[i])) continue;
      var top = 0, id = comps.length + 1, c = { n: 0, x0: w, y0: h, x1: 0, y1: 0 }, at; stack[top++] = i; lab[i] = id;
      while (top) { at = stack[--top]; c.n++; x = at % w; y = (at / w) | 0; if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        if (x && !v[at - 1] && !lab[at - 1] && (!only || ok[at - 1])) { lab[at - 1] = id; stack[top++] = at - 1; } if (x < w - 1 && !v[at + 1] && !lab[at + 1] && (!only || ok[at + 1])) { lab[at + 1] = id; stack[top++] = at + 1; }
        if (y && !v[at - w] && !lab[at - w] && (!only || ok[at - w])) { lab[at - w] = id; stack[top++] = at - w; } if (y < h - 1 && !v[at + w] && !lab[at + w] && (!only || ok[at + w])) { lab[at + w] = id; stack[top++] = at + w; } }
      c.big = c.n >= least && Math.min(c.x1 - c.x0, c.y1 - c.y0) >= 16; comps.push(c);
    }
    if (!comps.some(function (c) { return c.big; })) return null;
    var M = new Uint8Array(n); for (i = 0; i < n; i++) if (lab[i] && comps[lab[i] - 1].big) M[i] = 1;
    var d1 = widen(M, w, h, 1), d2 = widen(M, w, h, 2), d4 = widen(M, w, h, 5), d7 = widen(M, w, h, 8), d11 = widen(M, w, h, 13);
    // per 8 x 8 block: the edge pixels in it, and the ground at three distances from the edge
    var B = 8, bw = Math.ceil(w / B), bh = Math.ceil(h / B), nb = bw * bh, E = new Float64Array(nb * 7), L = new Int32Array(nb), G = new Float64Array(nb * 8);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      i = y * w + x; var b = ((y / B) | 0) * bw + ((x / B) | 0), val = v[i];
      if (M[i]) { if (x && y && x < w - 1 && y < h - 1 && !(M[i - 1] && M[i + 1] && M[i - w] && M[i + w])) { k = b * 7; E[k]++; E[k + 1] += x; E[k + 2] += y; E[k + 3] += x * x; E[k + 4] += y * y; E[k + 5] += x * y; L[b] = lab[i]; if (run(i, 1, w) || run(i, w, 1)) E[k + 6]++; } continue; }
      k = b * 8;
      if (d1[i]) { G[k]++; G[k + 1] += val; }                                   // touching the edge
      else if (d4[i] && !d2[i]) { G[k + 2]++; G[k + 3] += val; G[k + 4] += val * val; if (!val) G[k + 5]++; }   // 3 to 5 pixels out
      else if (d11[i] && !d7[i]) { G[k + 6]++; G[k + 7] += val; }                // 9 to 13 pixels out
    }
    // is this edge pixel part of a run of five along a row or a column? (o: step along the run, t: step across it)
    function run(i, o, t) {
      if (o === 1 ? (i % w < 2 || i % w > w - 3) : (i < 2 * w || i >= n - 2 * w)) return false;
      for (var side = -1; side <= 1; side += 2) { for (var e = -2; e <= 2; e++) { var j = i + e * o; if (!M[j] || M[j + side * t]) break; } if (e > 2) return true; }
      return false;
    }
    var S = new Float64Array(8), per = comps.map(function () { return { edge: 0, low: 0, px: 0, axis: 0, step: [], lvl: 0, sd: 0 }; });
    for (var by = 0; by < bh; by++) for (var bx = 0; bx < bw; bx++) {
      b = by * bw + bx; if (E[b * 7] < 5) continue;
      S.fill(0); for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) { var X = bx + dx, Y = by + dy; if (X < 0 || Y < 0 || X >= bw || Y >= bh) continue; for (k = 0; k < 8; k++) S[k] += G[(Y * bw + X) * 8 + k]; }
      if (S[2] < 16 || S[0] < 4) continue;
      var q = per[L[b] - 1], m0 = S[1] / S[0], m1 = S[3] / S[2], sd = Math.sqrt(Math.max(0, S[4] / S[2] - m1 * m1)), zf = S[5] / S[2], m2 = S[6] >= 10 ? S[7] / S[6] : m1; if (m1 <= 48) q.edge++;      // edges against something bright, such as a cell or a dividing line, say nothing either way
      // a clear step up to grainy ground, or a very low but perfectly clean one (compression can level a dim background to one or two values)
      var clear = m1 >= 2.5 && m1 <= 48 && zf <= 0.12 && sd >= 0.35 && sd <= 0.6 * m1 + 2 && m0 >= 0.5 * m1 && m2 <= 1.3 * m1 + 1.5 && m2 >= 0.6 * m1;
      var low = !clear && m1 >= 0.95 && m1 < 2.5 && zf <= 0.02 && sd <= 0.6 && m0 >= 0.8 && m2 <= m1 + 0.8 && m2 >= m1 - 0.3;
      if (!clear && !low) continue;
      if (low) q.low++;
      var c0 = E[b * 7], mx = E[b * 7 + 1] / c0, my = E[b * 7 + 2] / c0, sxx = E[b * 7 + 3] / c0 - mx * mx, syy = E[b * 7 + 4] / c0 - my * my, sxy = E[b * 7 + 5] / c0 - mx * my; q.px += c0; q.axis += E[b * 7 + 6];
      q.step.push([mx, my, 0.5 * Math.atan2(2 * sxy, sxx - syy) * 180 / Math.PI]); q.lvl += m1; q.sd += sd;
    }
    var keep = [], lvl = 0, sds = 0, cnt = 0;
    comps.forEach(function (c, ci) {
      var q = per[ci], P = q.step, m = P.length; if (!c.big || m < 22 || m < 0.25 * q.edge) return;
      if (q.low > 0.5 * m && (m < 60 || m < 0.5 * q.edge)) return;        // the weaker kind of step has to make up most of the edge
      // mostly runs along rows and columns: a box, or the square blocks that compression leaves in a dark background
      // Heavy compression also turns a slanted edge into stairs, so a partly stepped edge still counts when nearly all of it is clean.
      if (q.axis > 0.75 * q.px || (q.axis > 0.5 * q.px && (m < 90 || m < 0.7 * q.edge))) return;
      // sides of one rectangle: every direction is one of two at right angles
      var hist = new Float64Array(30), best = 0; P.forEach(function (t) { hist[Math.floor((((t[2] % 90) + 90) % 90) / 3)]++; });
      for (k = 0; k < 30; k++) best = Math.max(best, hist[(k + 29) % 30] + hist[k] + hist[(k + 1) % 30] + 0.5 * (hist[(k + 28) % 30] + hist[(k + 2) % 30]));
      if (best >= 0.8 * m) return;
      // an arc of one circle
      var sx = 0, sy = 0; P.forEach(function (t) { sx += t[0] / m; sy += t[1] / m; });
      var A = new Float64Array(12); P.forEach(function (t) { var u = t[0] - sx, z = t[1] - sy, r = [u, z, 1], f = u * u + z * z; for (var a = 0; a < 3; a++) { for (var e = 0; e < 3; e++) A[a * 4 + e] += r[a] * r[e]; A[a * 4 + 3] += r[a] * f; } });
      var cir = solve(A, 3);
      if (cir) { var cx = cir[0] / 2, cy = cir[1] / 2, R = Math.sqrt(Math.max(0, cir[2] + cx * cx + cy * cy)), res = 0; P.forEach(function (t) { var e = Math.hypot(t[0] - sx - cx, t[1] - sy - cy) - R; res += e * e / m; }); if (R < 4 * Math.max(w, h) && Math.sqrt(res) < Math.max(2.5, 0.012 * R)) return; }
      keep.push(ci + 1); lvl += q.lvl; sds += q.sd; cnt += m;
    });
    if (!keep.length) return null;
    var mask = new Uint8Array(n), box = [w, h, 0, 0], total = 0;
    for (i = 0; i < n; i++) if (lab[i] && keep.indexOf(lab[i]) >= 0) { mask[i] = 1; total++; x = i % w; y = (i / w) | 0; if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (x >= box[2]) box[2] = x + 1; if (y >= box[3]) box[3] = y + 1; }
    return { kind: "paint", dark: true, mask: mask, w: w, h: h, box: box, share: total / n, area: total, tones: [0], sd: sds / cnt, level: lvl / cnt, steps: cnt, low: keep.some(function (id) { return per[id - 1].low > 0.5 * per[id - 1].step.length; }) };
  }
  /* ---------- areas with much less grain than the film around them ----------
     A brush, a smoothing tool, or a patch that was compressed after it was painted leaves an area that is
     not one exact value, but has almost no grain. Grain is measured as in the Noise view: each pixel against
     its neighbors in a 2 x 2 square (a - b - c + d), which cancels shading and straight edges, averaged over
     9 x 9 pixels, away from bands, print, and blank paper. An area counts when its grain is under a fifth of
     what most of the film has, it is large, and the grain returns to normal within a few pixels of its edge
     at the same tone. Out-of-focus or evenly exposed film fades instead, and a picture that compression has
     flattened everywhere has too little grain to judge at all. */
  function quiet(p, only) {
    var w = p.width, h = p.height, n = w * h, d = p.data, g = new Float32Array(n), i, x, y, k;
    if (w < 60 || h < 60) return null;
    for (i = 0; i < n; i++) g[i] = (d[4 * i] + d[4 * i + 1] + d[4 * i + 2]) / 3;
    // strong edges (bands, print), grown, and blank or black areas are left out
    var lo = new Float32Array(n), hi = new Float32Array(n), edge = new Uint8Array(n), valid = new Uint8Array(n), nv = 0;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) { var a = 255, b = 0; for (k = Math.max(0, x - 2); k <= Math.min(w - 1, x + 2); k++) { var v = g[y * w + k]; if (v < a) a = v; if (v > b) b = v; } lo[y * w + x] = a; hi[y * w + x] = b; }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) { a = 255; b = 0; for (k = Math.max(0, y - 2); k <= Math.min(h - 1, y + 2); k++) { var j = k * w + x; if (lo[j] < a) a = lo[j]; if (hi[j] > b) b = hi[j]; } if (b - a > 26) edge[y * w + x] = 1; }
    edge = widen(edge, w, h, 7);
    if (only) { var ok0 = new Uint8Array(n); only.forEach(function (q) { for (y = Math.max(0, q[1] | 0); y < Math.min(h, q[3]); y++) for (x = Math.max(0, q[0] | 0); x < Math.min(w, q[2]); x++) ok0[y * w + x] = 1; }); }
    for (i = 0; i < n; i++) if (!edge[i] && g[i] > 25 && g[i] < 246 && (!only || ok0[i])) { valid[i] = 1; nv++; }
    if (nv < 0.03 * n) return null;
    var dc = new Float32Array(n), vf = new Float32Array(n);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) { i = y * w + x; var X = Math.min(w - 2, x), Y = Math.min(h - 2, y), q0 = Y * w + X; dc[i] = Math.min(12, Math.abs(g[q0] - g[q0 + 1] - g[q0 + w] + g[q0 + w + 1])); vf[i] = valid[i]; }
    var dv = new Float32Array(n); for (i = 0; i < n; i++) dv[i] = valid[i] ? dc[i] : 0;
    var S1 = mean9(dv, w, h), S0 = mean9(vf, w, h), N = new Float32Array(n), some = [], st = 1 + ((n / 60000) | 0);
    for (i = 0; i < n; i++) { if (valid[i] && S0[i] > 0.6) { N[i] = S1[i] / S0[i]; if (i % st === 0) some.push(N[i]); } else N[i] = -1; }
    if (some.length < 200) return null;
    some.sort(function (p, q) { return p - q; }); var F = some[Math.floor(some.length * 0.75)];
    if (F < 0.9) return null;                    // too little grain anywhere to tell a quiet area from the rest
    var cut = Math.max(0.12, 0.2 * F), low = new Uint8Array(n); for (i = 0; i < n; i++) if (N[i] >= 0 && N[i] < cut) low[i] = 1;
    low = opened(low, w, h, 3);
    var lab = new Int32Array(n), stack = new Int32Array(n), keep = [], id = 0;
    for (i = 0; i < n; i++) {
      if (!low[i] || lab[i]) continue;
      var top = 0, c = [w, h, 0, 0], area = 0, at; id++; stack[top++] = i; lab[i] = id;
      while (top) { at = stack[--top]; area++; x = at % w; y = (at / w) | 0; if (x < c[0]) c[0] = x; if (y < c[1]) c[1] = y; if (x > c[2]) c[2] = x; if (y > c[3]) c[3] = y;
        if (x && low[at - 1] && !lab[at - 1]) { lab[at - 1] = id; stack[top++] = at - 1; } if (x < w - 1 && low[at + 1] && !lab[at + 1]) { lab[at + 1] = id; stack[top++] = at + 1; }
        if (y && low[at - w] && !lab[at - w]) { lab[at - w] = id; stack[top++] = at - w; } if (y < h - 1 && low[at + w] && !lab[at + w]) { lab[at + w] = id; stack[top++] = at + w; } }
      if (area < Math.max(500, 0.003 * n) || Math.min(c[2] - c[0], c[3] - c[1]) < 13) continue;
      // the ground just inside the edge, and 5 to 11 pixels outside it
      var pad = 14, x0 = Math.max(0, c[0] - pad), y0 = Math.max(0, c[1] - pad), x1 = Math.min(w, c[2] + 1 + pad), y1 = Math.min(h, c[3] + 1 + pad), cw = x1 - x0, ch = y1 - y0, m = new Uint8Array(cw * ch), inv = new Uint8Array(cw * ch);
      for (y = 0; y < ch; y++) for (x = 0; x < cw; x++) { var on = lab[(y + y0) * w + x + x0] === id ? 1 : 0; m[y * cw + x] = on; inv[y * cw + x] = 1 - on; }
      var near = widen(m, cw, ch, 4), far = widen(m, cw, ch, 11), out = widen(inv, cw, ch, 2), ro = 0, ra = 0, go = 0, to = 0, ni = 0, gi = 0, ti = 0;
      for (y = 0; y < ch; y++) for (x = 0; x < cw; x++) { k = y * cw + x; j = (y + y0) * w + x + x0; if (far[k] && !near[k]) { ra++; if (valid[j]) { ro++; go += dc[j]; to += g[j]; } } else if (m[k] && !out[k]) { ni++; gi += dc[j]; ti += g[j]; } }
      if (ro < 40 || ni < 60) continue;
      go /= ro; to /= ro; gi /= ni; ti /= ni;
      if (ro < 0.3 * ra || gi > 0.1 * go || go < 0.4 * F || Math.abs(ti - to) > 5 || ti >= 240) continue;
      keep.push({ id: id, area: area, gi: gi, go: go, tone: ti });
    }
    if (!keep.length) return null;
    keep.sort(function (p, q) { return q.area - p.area; });
    var mask = new Uint8Array(n), box = [w, h, 0, 0], total = 0, ids = {}; keep.forEach(function (q) { ids[q.id] = 1; });
    for (i = 0; i < n; i++) if (lab[i] && ids[lab[i]]) { mask[i] = 1; total++; x = i % w; y = (i / w) | 0; if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (x >= box[2]) box[2] = x + 1; if (y >= box[3]) box[3] = y + 1; }
    return { kind: "paint", soft: true, mask: mask, w: w, h: h, box: box, share: total / n, area: total, tones: [Math.round(keep[0].tone)], sd: 1.5, inside: keep[0].gi, beside: keep[0].go, film: F };
  }
  // a low-grain area that the exact-value check has already reported is not reported twice
  /* ---------- suggestions from a small trained model ----------
     The rules above look for one exact value, or for far less grain than the film beside it. A brush, a smoothing tool, or paint
     followed by heavy compression can slip past both. A small convolutional network, trained on painted and unpainted images,
     marks 8-pixel cells that look painted. It runs last, only on a picture where the rules found no filled area, and what it
     finds is a suggestion: weaker than a rule, with no measurement behind it. */
  function HintNet(layers) {
    function conv(x, H, W, L, relu) {
      var k = L.k, s = L.s, p = L.p, d = L.d, ci = L.cin, co = L.cout, Ho = Math.floor((H + 2 * p - d * (k - 1) - 1) / s) + 1, Wo = Math.floor((W + 2 * p - d * (k - 1) - 1) / s) + 1;
      var y = new Float32Array(co * Ho * Wo), o, c, ky, kx, i, j, n = Ho * Wo;
      for (o = 0; o < co; o++) {
        var out = y.subarray(o * n, (o + 1) * n); out.fill(L.b[o]);
        for (c = 0; c < ci; c++) for (ky = 0; ky < k; ky++) for (kx = 0; kx < k; kx++) {
          var w = L.w[((o * ci + c) * k + ky) * k + kx]; if (w === 0) continue;
          var dx = kx * d - p, j0 = Math.max(0, Math.ceil(-dx / s)), j1 = Math.min(Wo - 1, Math.floor((W - 1 - dx) / s));
          for (i = 0; i < Ho; i++) {
            var yy = i * s + ky * d - p; if (yy < 0 || yy >= H) continue;
            var a = c * H * W + yy * W + dx, q = i * Wo;
            if (s === 1) for (j = j0; j <= j1; j++) out[q + j] += w * x[a + j];
            else for (j = j0; j <= j1; j++) out[q + j] += w * x[a + j * s];
          }
        }
        if (relu) for (i = 0; i < n; i++) if (out[i] < 0) out[i] = 0;
      }
      return { x: y, H: Ho, W: Wo };
    }
    // gray: Float32Array or Uint8 of gray levels 0..255, row by row. Returns the chance, cell by cell (8 px), that the grain was painted away.
    function map(g, W, H) {
      var x = new Float32Array(2 * W * H), n = W * H, i, j;
      for (i = 0; i < H; i++) for (j = 0; j < W; j++) {
        var s = 0, a, b;
        for (a = -1; a <= 1; a++) { var yy = Math.min(H - 1, Math.max(0, i + a)) * W; for (b = -1; b <= 1; b++) s += g[yy + Math.min(W - 1, Math.max(0, j + b))]; }
        var v = g[i * W + j], r = v - s / 9;
        x[i * W + j] = (r < -8 ? -8 : r > 8 ? 8 : r) / 4; x[n + i * W + j] = v / 255 - 0.5;
      }
      var t = { x: x, H: H, W: W };
      for (i = 0; i < layers.length; i++) t = conv(t.x, t.H, t.W, layers[i], i < layers.length - 1);
      for (i = 0; i < t.x.length; i++) t.x[i] = 1 / (1 + Math.exp(-t.x[i]));
      return { p: t.x, w: t.W, h: t.H };
    }
    return { map: map };
  }
  var HINT = { sure: 0.9, least: 30, most: 4.2e6 };
  function hinted(p, layers, only) {
    var W = p.width, H = p.height; if (!layers || W * H > HINT.most || Math.min(W, H) < 48) return null;
    var g = toGray(p), M = HintNet(layers).map(g.d, W, H), cw = M.w, ch = M.h, n = cw * ch, lab = new Int32Array(n), q = new Int32Array(n), keep = [], i, k, a, b;
    var solid = panels(g, true);   // null: no white page around the picture, so all of it counts
    function allowed(c) {
      var x = Math.min(W - 1, (c % cw) * 8 + 4), y = Math.min(H - 1, ((c / cw) | 0) * 8 + 4);
      if (solid && !solid[y * W + x]) return false;
      return !only || only.some(function (o) { return x >= o[0] && x < o[2] && y >= o[1] && y < o[3]; });
    }
    for (i = 0; i < n; i++) {
      if (lab[i] || M.p[i] < HINT.sure) continue;
      a = 0; b = 0; q[b++] = i; lab[i] = 1; var ok = 0, sum = 0;
      while (a < b) {
        k = q[a++]; var x = k % cw; sum += M.p[k]; if (allowed(k)) ok++;
        if (x && !lab[k - 1] && M.p[k - 1] >= HINT.sure) { lab[k - 1] = 1; q[b++] = k - 1; }
        if (x < cw - 1 && !lab[k + 1] && M.p[k + 1] >= HINT.sure) { lab[k + 1] = 1; q[b++] = k + 1; }
        if (k >= cw && !lab[k - cw] && M.p[k - cw] >= HINT.sure) { lab[k - cw] = 1; q[b++] = k - cw; }
        if (k < n - cw && !lab[k + cw] && M.p[k + cw] >= HINT.sure) { lab[k + cw] = 1; q[b++] = k + cw; }
      }
      if (b >= HINT.least && ok >= 0.8 * b) keep.push({ cells: Array.prototype.slice.call(q, 0, b), sure: sum / b });
    }
    if (!keep.length) return null;
    var mask = new Uint8Array(W * H), box = [W, H, 0, 0], total = 0, tone = [], sure = 0, cells = 0;
    keep.forEach(function (K) {
      sure += K.sure * K.cells.length; cells += K.cells.length;
      K.cells.forEach(function (c) {
        var x0 = (c % cw) * 8, y0 = ((c / cw) | 0) * 8, x1 = Math.min(W, x0 + 8), y1 = Math.min(H, y0 + 8), x, y;
        for (y = y0; y < y1; y++) for (x = x0; x < x1; x++) { mask[y * W + x] = 1; total++; }
        if (x0 < box[0]) box[0] = x0; if (y0 < box[1]) box[1] = y0; if (x1 > box[2]) box[2] = x1; if (y1 > box[3]) box[3] = y1;
        if (y0 + 4 < H && x0 + 4 < W) tone.push(g.d[(y0 + 4) * W + x0 + 4]);
      });
    });
    tone.sort(function (u, v) { return u - v; });
    return { kind: "paint", hint: true, mask: mask, w: W, h: H, box: box, share: total / (W * H), area: total, tones: [Math.round(tone[tone.length >> 1] || 0)], sd: 1.5, sure: sure / cells, parts: keep.length };
  }
  function lowGrain(p, only, flat) {
    var q = quiet(p, only), both = 0, i; if (!q || !flat) return q;
    for (i = 0; i < q.mask.length; i++) if (q.mask[i] && flat.mask[i]) both++;
    return both > 0.5 * q.area ? null : q;
  }
  // mean over 9 x 9 pixels
  function mean9(a, w, h) {
    var b = new Float32Array(w * h), c = new Float32Array(w * h), x, y, s, r = 4, n = 9;
    for (y = 0; y < h; y++) { var o = y * w; s = 0; for (x = -r; x <= r; x++) s += a[o + Math.max(0, Math.min(w - 1, x))]; for (x = 0; x < w; x++) { b[o + x] = s / n; s += a[o + Math.min(w - 1, x + r + 1)] - a[o + Math.max(0, x - r)]; } }
    for (x = 0; x < w; x++) { s = 0; for (y = -r; y <= r; y++) s += b[Math.max(0, Math.min(h - 1, y)) * w + x]; for (y = 0; y < h; y++) { c[y * w + x] = s / n; s += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x]; } }
    return c;
  }
  // soft-edged dark bands that sit inside the flat area; print has hard edges
  function softBands(g, m, w, h, t, rgb) {
    var n = w * h, dark = new Uint8Array(n), i, x, y, seen = new Uint8Array(n), hits = []; for (i = 0; i < n; i++) dark[i] = g[i] < t - 45 ? 1 : 0; dark = opened(dark, w, h, 1);
    for (i = 0; i < n; i++) {
      if (!dark[i] || seen[i]) continue;
      var st = [i], c = [w, h, 0, 0], low = 255, k = 0, hue = 0; seen[i] = 1;
      while (st.length) { var u = st.pop(); k++; x = u % w; y = (u / w) | 0; if (g[u] < low) low = g[u]; hue += Math.max(rgb[4 * u], rgb[4 * u + 1], rgb[4 * u + 2]) - Math.min(rgb[4 * u], rgb[4 * u + 1], rgb[4 * u + 2]); if (x < c[0]) c[0] = x; if (y < c[1]) c[1] = y; if (x > c[2]) c[2] = x; if (y > c[3]) c[3] = y;
        if (x && dark[u - 1] && !seen[u - 1]) { seen[u - 1] = 1; st.push(u - 1); } if (x < w - 1 && dark[u + 1] && !seen[u + 1]) { seen[u + 1] = 1; st.push(u + 1); } if (y && dark[u - w] && !seen[u - w]) { seen[u - w] = 1; st.push(u - w); } if (y < h - 1 && dark[u + w] && !seen[u + w]) { seen[u + w] = 1; st.push(u + w); } }
      var bw = c[2] - c[0] + 1, bh = c[3] - c[1] + 1; if (k < 45 || bw < 12 || bh < 4 || bw > 0.6 * w && bw > 400 || k < 0.4 * bw * bh) continue;
      if (bw > 14 * bh || (bw < 1.15 * bh && bw < 0.012 * w) || k < 60 || hue > 18 * k) continue;          // a ruled line, a small letter, a tick, or a colored shape in a diagram
      // letters are thin strokes, bands are solid: how deep is the darkest part, compared with its height?
      var dt = new Float32Array(bw * bh), deep = 0, X, Y, j;
      for (Y = 0; Y < bh; Y++) for (X = 0; X < bw; X++) { j = Y * bw + X; dt[j] = dark[(Y + c[1]) * w + X + c[0]] ? 1 + Math.min(X ? dt[j - 1] : 0, Y ? dt[j - bw] : 0, X && Y ? dt[j - bw - 1] : 0, Y && X < bw - 1 ? dt[j - bw + 1] : 0) : 0; }
      for (Y = bh - 1; Y >= 0; Y--) for (X = bw - 1; X >= 0; X--) { j = Y * bw + X; if (!dt[j]) continue; dt[j] = Math.min(dt[j], 1 + Math.min(X < bw - 1 ? dt[j + 1] : 0, Y < bh - 1 ? dt[j + bw] : 0, X < bw - 1 && Y < bh - 1 ? dt[j + bw + 1] : 0, Y < bh - 1 && X ? dt[j + bw - 1] : 0)); if (dt[j] > deep) deep = dt[j]; }
      if (2 * deep < 0.45 * Math.min(bw, bh)) continue;
      // columns through the band: how many pixels does the edge take, and does it end in flat gray?
      var full = t - low, tries = 0, wide = 0, ends = 0;
      for (x = c[0] + Math.round(bw * 0.2); x <= c[0] + bw * 0.8; x += Math.max(1, bw >> 4)) [-1, 1].forEach(function (s) {
        var e = 0, yy = s < 0 ? c[1] + (bh >> 1) : c[3] - (bh >> 1), stop = 0; tries++;
        for (; yy >= 0 && yy < h && stop < 70 + bh; yy += s, stop++) { var v = (t - g[yy * w + x]) / full; if (v > 0.12 && v < 0.8) e++; if (v < -0.12) break; if (m[yy * w + x]) { ends++; wide += e; break; } }
      });
      if (ends >= 0.4 * tries && wide / ends >= 2) hits.push([c[0], c[2]]);
    }
    // size marks (kDa ticks) are small, and at least four of them line up in a column
    return hits.filter(function (q) { return q[1] - q[0] > 0.06 * w || hits.filter(function (o) { return Math.abs(o[0] - q[0]) < 4 && Math.abs(o[1] - q[1]) < 4; }).length < 4; }).length;
  }
  function opened(a, w, h, r) { var b = new Uint8Array(w * h), i; for (i = 0; i < b.length; i++) b[i] = 1 - a[i]; b = widen(b, w, h, r); for (i = 0; i < b.length; i++) b[i] = 1 - b[i]; return widen(b, w, h, r); }
  function widen(a, w, h, r) {
    var b = new Uint8Array(w * h), c = new Uint8Array(w * h), x, y, k;
    for (y = 0; y < h; y++) for (k = 0, x = 0; x < w + r; x++) { if (x < w && a[y * w + x]) k = 2 * r + 1; if (k > 0) { if (x >= r) b[y * w + x - r] = 1; k--; } }
    for (x = 0; x < w; x++) for (k = 0, y = 0; y < h + r; y++) { if (y < h && b[y * w + x]) k = 2 * r + 1; if (k > 0) { if (y >= r) c[(y - r) * w + x] = 1; k--; } }
    return c;
  }

  /* ---------- faint breaks in a blot's background ----------
     A pasted or painted patch can leave a straight line where the background shifts by only a few
     gray levels. For every row, the three rows below are compared with the three above, smoothed
     along the row. A break is a long run of same-signed steps that is sharp (gone three rows
     away), lasting (the level stays different farther off), and not part of a staircase of
     compression blocks. Columns are checked the same way. */
  var Breaks = (function () {
  function one(d,w,h,out,turned,ox,oy,P){
    // d: Float32 gray of one panel, row-major. Looks for horizontal lines; the caller passes a transposed copy for vertical ones.
    var n=w*h,i,x,y,bad=new Uint8Array(n);
    for(y=1;y<h-1;y++)for(x=1;x<w-1;x++){i=y*w+x;var gx=d[i+1]-d[i-1],gy=d[i+w]-d[i-w];if(gx*gx+gy*gy>P.edge*P.edge||d[i]>250||d[i]<8)bad[i]=1}
    for(x=0;x<w;x++){bad[x]=bad[(h-1)*w+x]=1}for(y=0;y<h;y++){bad[y*w]=bad[y*w+w-1]=1}
    bad=widen(bad,w,h,P.grow);
    // column sums down the rows, of values and of bad flags
    var C=new Float64Array((h+1)*w),K=new Int32Array((h+1)*w);for(y=0;y<h;y++)for(x=0;x<w;x++){C[(y+1)*w+x]=C[y*w+x]+d[y*w+x];K[(y+1)*w+x]=K[y*w+x]+bad[y*w+x]}
    function mean(x,a,b){return(C[b*w+x]-C[a*w+x])/(b-a)}          // rows a..b-1
    var S=new Float32Array(n),V=new Uint8Array(n),R=P.rows,q=[];
    for(y=R;y<h-R;y++)for(x=0;x<w;x++){if(K[(y+R+1)*w+x]-K[(y-R+1)*w+x])continue;i=y*w+x;S[i]=mean(x,y+1,y+R+1)-mean(x,y-R+1,y+1);V[i]=1}
    // smooth along the line
    var T=new Float32Array(n),r=P.along;for(y=R;y<h-R;y++){var s=0,c=0;for(x=0;x<w+r;x++){if(x<w&&V[y*w+x]){s+=S[y*w+x];c++}if(x>=2*r+1&&V[y*w+x-2*r-1]){s-=S[y*w+x-2*r-1];c--}var m=x-r;if(m>=0&&m<w&&V[y*w+m]&&c>=r){T[y*w+m]=s/c;if((m+y)%7===0)q.push(Math.abs(s/c))}else if(m>=0&&m<w)V[y*w+m]=V[y*w+m]&&0}}
    if(q.length<300)return;q.sort(function(a,b){return a-b});var sd=Math.max(P.floor,q[q.length>>1]*1.4826),rowsHit=[];
    for(y=R+3;y<h-R-3;y++){
      // runs of crisp, same-signed steps
      var best=null,cur=null,gap=0;
      for(x=0;x<=w;x++){i=y*w+x;var ok=x<w&&V[i]&&V[i-3*w]&&V[i+3*w]&&Math.abs(T[i])>P.k*sd&&Math.abs(T[i])>P.crisp*Math.max(Math.abs(T[i-3*w]),Math.abs(T[i+3*w]));var sg=ok?(T[i]>0?1:-1):0;
        if(ok&&cur&&cur.sg===sg){cur.to=x;cur.sum+=Math.abs(T[i]);cur.n++;gap=0}
        else if(ok){if(cur&&(!best||cur.n>best.n))best=cur;if(cur&&cur.n>=6&&cur.n<P.min)out.bits=(out.bits||0)+1;cur={from:x,to:x,sum:Math.abs(T[i]),n:1,sg:sg};gap=0}
        else if(cur){gap++;if(gap>P.gap||x===w){if(!best||cur.n>best.n)best=cur;if(cur.n>=6&&cur.n<P.min)out.bits=(out.bits||0)+1;cur=null}}}
      if(cur&&(!best||cur.n>best.n))best=cur;
      if(best&&best.n>=Math.max(P.min,P.share*w)&&best.n>=0.7*(best.to-best.from+1)){
        // a real step: the level stays different well away from the line
        var st=0,cnt=0;for(x=best.from;x<=best.to;x+=2){if(y+2+P.far>h||y-P.far-1<0)continue;if(K[(y+2+P.far)*w+x]-K[(y-P.far-1)*w+x])continue;st+=mean(x,y+2,y+2+P.far)-mean(x,y-P.far-1,y-1);cnt++}
        var step=cnt>best.n/6?st/cnt:0,amp=best.sum/best.n;
        rowsHit.push({y:y,from:best.from,to:best.to,n:best.n,amp:amp,sg:best.sg,step:step,score:best.n*amp/sd,sd:sd})}}
    // one line per break, and no staircases of compression blocks
    rowsHit.sort(function(a,b){return b.score-a.score});var keep=[];
    rowsHit.forEach(function(q){if(!keep.some(function(k){return Math.abs(k.y-q.y)<=4&&Math.min(k.to,q.to)-Math.max(k.from,q.from)>0}))keep.push(q)});
    keep=keep.filter(function(q){return q.step*q.sg>P.hold*q.amp});
    var lines=keep.filter(function(q){return!keep.some(function(k){return k!==q&&Math.abs(Math.abs(k.y-q.y)%8)<1&&Math.abs(k.y-q.y)<=32&&k.n>0.4*q.n&&Math.min(k.to,q.to)-Math.max(k.from,q.from)>0.4*q.n})});
    if(lines.length>P.most)return;
    // Heavy JPEG compression leaves a step at every eighth row. Where the steps at one of the eight row positions
    // are much larger than at the others, a faint line at that position can't be told from the edge of a block.
    var ph=[[],[],[],[],[],[],[],[]];for(y=R;y<h-R;y++){var gs=0,gc=0;for(x=0;x<w;x+=2){i=y*w+x;if(V[i]){gs+=Math.abs(T[i]);gc++}}if(gc>20)ph[y%8].push(gs/gc)}
    var md=ph.map(function(a){a.sort(function(p,q){return p-q});return a.length?a[a.length>>1]:0});
    lines.forEach(function(q){var p=q.y%8,rest=md.filter(function(v,k){return k!==p}).sort(function(a,b){return a-b}),ref=rest[3];q.grid=ref>0?md[p]>P.grid*ref:md[p]>0.2});
    lines.forEach(function(q){var o={turned:turned,at:(turned?oy:ox)+q.y+1,from:(turned?ox:oy)+q.from,to:(turned?ox:oy)+q.to+1,score:q.score,full:q.n/w,strength:q.amp/q.sd,amp:q.amp,step:q.step,faint:true,grid:q.grid};out.push(o)})}
    // pic: the color picture. In a nearly black field (fluorescence) the steps are under one gray level, so the
    // brightest channel is lifted first, as raising the white point would do
    function find(g, boxes, pic) {
      var P = { edge: 22, grow: 3, rows: 3, along: 6, floor: 0.25, k: 2.6, crisp: 2.2, gap: 14, min: 28, share: 0.08, far: 7, hold: 0.45, most: 40, grid: 1.6 }, out = [];
      (boxes && boxes.length ? boxes : [[0, 0, g.w, g.h]]).forEach(function (b) {
        var x0 = Math.max(0, b[0] | 0), y0 = Math.max(0, b[1] | 0), w = Math.min(g.w, b[2]) - x0, h = Math.min(g.h, b[3]) - y0, got = [], x, y; if (w < 60 || h < 60) return;
        var d = new Float32Array(w * h), t = new Float32Array(w * h), u = [], G = 1, i, v; for (y = 0; y < h; y++) for (x = 0; x < w; x++) d[y * w + x] = t[x * h + y] = g.d[(y + y0) * g.w + x + x0];
        for (i = 0; i < d.length; i += 11) u.push(d[i]); u.sort(function (p, q) { return p - q; });
        if (pic && u[u.length >> 1] < 20) {
          G = DARK; for (y = 0; y < h; y++) for (x = 0; x < w; x++) { i = ((y + y0) * g.w + x + x0) * 4; v = Math.min(255, 12 + G * Math.max(pic.data[i], pic.data[i + 1], pic.data[i + 2])); d[y * w + x] = t[x * h + y] = v; }
        }
        one(d, w, h, got, 1, x0, y0, P); one(t, h, w, got, 0, x0, y0, P);
        // strong lines are for the seam check. Here: long faint lines, or shorter ones that meet at a corner, as the sides of a pasted box do
        var bits = (got.bits || 0) / (w + h); got = got.filter(function (q) { return G > 1 ? q.amp >= 1 && q.amp <= 5 * G : q.amp >= 1.2 && q.amp <= 5; });
        var keep = got.filter(function (q) {
          var len = q.to - q.from;
          return (q.full >= 0.28 && len >= 40) || (len >= 90 && q.strength >= 5) || got.some(function (o) { return o.turned !== q.turned && Math.min(Math.abs(o.at - q.from), Math.abs(o.at - q.to)) <= 7 && Math.min(Math.abs(q.at - o.from), Math.abs(q.at - o.to)) <= 7; });
        });
        // in a dark field, compression leaves short steps of its own. Keep long lines that stop inside the field, as a pasted box does
        if (G > 1) keep = got.filter(function (q) { var len = q.to - q.from; return len >= 200 && q.full <= 0.6 && Math.abs(q.step) >= 0.8 * q.amp; });
        if (keep.length <= (G > 1 ? 6 : 4)) keep.forEach(function (q) { if (q.grid) return; q.box = [x0, y0, x0 + w, y0 + h]; if (G > 1) { q.dark = G; q.amp /= G; q.step /= G; q.bits = bits; } out.push(q); });
      });
      return out.sort(function (p, q) { return q.score - p.score; });
    }
    var DARK = 4;
    return { find: find, set: function (v) { DARK = v; } };
  })();

  /* ---------- repeated bands ----------
     Neighboring bands look alike by nature, so likeness alone proves little. Every pair of bands is
     lined up exactly, in four orientations, with one gain and offset. A pair counts only when the
     two agree far better than either agrees with its own mirror images, which is what an ordinary,
     nearly symmetric band can't do. A reweighted fit still finds copies with one edited part. */
  var Bands = (function () {
    function box(a,w,h,rx,ry){var b=new Float32Array(a.length),c=new Float32Array(a.length),x,y,s,n,m=Math.min,M=Math.max;n=2*rx+1;
      for(y=0;y<h;y++){var o=y*w;s=0;for(x=-rx;x<=rx;x++)s+=a[o+M(0,m(w-1,x))];for(x=0;x<w;x++){b[o+x]=s/n;s+=a[o+m(w-1,x+rx+1)]-a[o+M(0,x-rx)]}}n=2*ry+1;
      for(x=0;x<w;x++){s=0;for(y=-ry;y<=ry;y++)s+=b[M(0,m(h-1,y))*w+x];for(y=0;y<h;y++){c[y*w+x]=s/n;s+=b[m(h-1,y+ry+1)*w+x]-b[M(0,y-ry)*w+x]}}return c}
    function ext(a,w,h,r,sign){ // running max (sign 1) or min (-1), square window
      var b=new Float32Array(a.length),c=new Float32Array(a.length),q=new Int32Array(Math.max(w,h)+1),x,y,hd,tl;
      for(y=0;y<h;y++){hd=tl=0;for(x=0;x<w+r;x++){if(x<w){var v=sign*a[y*w+x];while(tl>hd&&sign*a[y*w+q[tl-1]]<=v)tl--;q[tl++]=x}if(q[hd]<x-2*r)hd++;if(x>=r)b[y*w+x-r]=a[y*w+q[hd]]}}
      for(x=0;x<w;x++){hd=tl=0;for(y=0;y<h+r;y++){if(y<h){var v2=sign*b[y*w+x];while(tl>hd&&sign*b[q[tl-1]*w+x]<=v2)tl--;q[tl++]=y}if(q[hd]<y-2*r)hd++;if(y>=r)c[(y-r)*w+x]=b[q[hd]*w+x]}}return c}
    function comps(D,w,h,th,inside){var L=new Int32Array(w*h),st=new Int32Array(w*h),out=[],i,id=0;
      function go(i0){var top=0,c={id:++id,px:[],x0:w,y0:h,x1:0,y1:0,peak:0};st[top++]=i0;L[i0]=id;while(top){var i=st[--top],x=i%w,y=(i/w)|0;c.px.push(i);if(D[i]>c.peak)c.peak=D[i];if(x<c.x0)c.x0=x;if(x>c.x1)c.x1=x;if(y<c.y0)c.y0=y;if(y>c.y1)c.y1=y;
        if(x&&!L[i-1]&&D[i-1]>th&&(!inside||inside[i-1])){L[i-1]=id;st[top++]=i-1}if(x<w-1&&!L[i+1]&&D[i+1]>th&&(!inside||inside[i+1])){L[i+1]=id;st[top++]=i+1}if(y&&!L[i-w]&&D[i-w]>th&&(!inside||inside[i-w])){L[i-w]=id;st[top++]=i-w}if(y<h-1&&!L[i+w]&&D[i+w]>th&&(!inside||inside[i+w])){L[i+w]=id;st[top++]=i+w}}return c}
      if(inside&&inside.list)inside.list.forEach(function(i){if(!L[i]&&D[i]>th)out.push(go(i))});else for(i=0;i<w*h;i++)if(!L[i]&&D[i]>th)out.push(go(i));return out}
    // dark bands on a lighter film
    function find(g,boxes){
      if(!boxes)return find1(g);
      var out=[];boxes.forEach(function(b){var x0=b[0]+2,y0=b[1]+2,w=b[2]-b[0]-4,h=b[3]-b[1]-4;if(w<30||h<14)return;var d=new Float32Array(w*h);for(var y=0;y<h;y++)for(var x=0;x<w;x++)d[y*w+x]=g.d[(y+y0)*g.w+x+x0];
        var u=[];for(y=0;y<d.length;y+=7)u.push(d[y]);u.sort(function(p,q){return p-q});if(u[u.length>>1]<70)return;      // dark field
        find1({w:w,h:h,d:d}).forEach(function(c){c.ox=x0;c.oy=y0;out.push(c)})});
      // panels of plain even gray are easy to miss, so look at the rest of the picture too
      find1(g).forEach(function(c){var x=(c.x0+c.x1)/2,y=(c.y0+c.y1)/2;if(!boxes.some(function(b){return x>b[0]&&x<b[2]&&y>b[1]&&y<b[3]}))out.push(c)});return out}
    function find1(g){
      var w=g.w,h=g.h,d=g.d,s=box(d,w,h,1,1),R=Math.max(6,Math.round(h<170?h*.42:Math.max(24,Math.min(w,h)*.06))),B=box(ext(ext(s,w,h,R,1),w,h,R,-1),w,h,R>>1,R>>1),D=new Float32Array(w*h),i,out=[];
      for(i=0;i<D.length;i++)D[i]=B[i]-d[i];
      function split(c,depth){
        var W=c.x1-c.x0+1,H=c.y1-c.y0+1;
        if(depth<5&&W>10){for(var k=0;k<5;k++){var th=c.th+(c.peak-c.th)*[.2,.35,.5,.65,.8][k],ins=split.m;c.px.forEach(function(i){ins[i]=1});ins.list=c.px;var q=comps(D,w,h,th,ins).filter(function(u){return u.px.length>=Math.max(20,0.12*c.px.length)&&u.x1-u.x0>=8});c.px.forEach(function(i){ins[i]=0});
          if(q.length>1){q.forEach(function(u){u.th=th;split(u,depth+1)});return}}}
        out.push(c)}
      split.m=new Uint8Array(w*h);
      comps(D,w,h,16).forEach(function(c){if(c.px.length<50||c.peak<28)return;c.th=16;split(c,0)});
      // bands: wide enough, soft edges, not printing
      out=out.filter(function(c){var W=c.x1-c.x0+1,H=c.y1-c.y0+1;if(W<14||H<5||W/H<0.9||W/H>16||(W>0.6*w&&(c.x0<2||c.x1>w-3))||c.px.length<0.42*W*H)return false;
        var hard=0,n=0,x,y;for(x=c.x0+(W>>2);x<=c.x1-(W>>2);x+=Math.max(1,W>>4)){var best=0;for(y=Math.max(1,c.y0-4);y<=Math.min(h-1,c.y1+4);y++)best=Math.max(best,Math.abs(d[y*w+x]-d[(y-1)*w+x]));hard+=best/c.peak;n++}c.hard=hard/n;if(c.hard>=0.62||W/H<1.15)return false;
        // letters are thin strokes, bands are solid
        var t=new Float32Array(W*H),deep=0,i;for(y=0;y<H;y++)for(x=0;x<W;x++){i=y*W+x;if(D[(y+c.y0)*w+x+c.x0]<.5*c.peak){t[i]=0;continue}t[i]=1+Math.min(x?t[i-1]:0,y?t[i-W]:0,x&&y?t[i-W-1]:0,y&&x<W-1?t[i-W+1]:0)}
        for(y=H-1;y>=0;y--)for(x=W-1;x>=0;x--){i=y*W+x;if(!t[i])continue;t[i]=Math.min(t[i],1+Math.min(x<W-1?t[i+1]:0,y<H-1?t[i+W]:0,x<W-1&&y<H-1?t[i+W+1]:0,y<H-1&&x?t[i+W-1]:0));if(t[i]>deep)deep=t[i]}
        c.thick=2*deep/Math.min(W,H);return c.thick>=.5});
      // printing sits on blank paper, which is flat and white, or outside every panel
      out=out.filter(function(c){var n=0,flat=0,ink=0,x,y,i,m=5;
        for(y=Math.max(0,c.y0-m);y<=Math.min(h-1,c.y1+m);y++)for(x=Math.max(0,c.x0-m);x<=Math.min(w-1,c.x1+m);x++){if(y>c.y0-3&&y<c.y1+3&&x>c.x0-3&&x<c.x1+3)continue;i=y*w+x;n++;if(d[i]>250)flat++}
        if(!n||flat/n>.6)return false;
        return true});
      // size marks line up in a column
      out=out.filter(function(c){return c.x1-c.x0>0.07*w||out.filter(function(o){return Math.abs(o.x0-c.x0)<4&&Math.abs(o.x1-c.x1)<4&&Math.abs((o.y1-o.y0)-(c.y1-c.y0))<4}).length<4});
      out.forEach(function(c){var sx=0,sy=0,m=0,xx=0,yy=0;c.px.forEach(function(i){var v=D[i];m+=v;sx+=v*(i%w);sy+=v*((i/w)|0)});c.cx=sx/m;c.cy=sy/m;c.px.forEach(function(i){var v=D[i];xx+=v*Math.pow(i%w-c.cx,2);yy+=v*Math.pow(((i/w)|0)-c.cy,2)});c.sx=Math.sqrt(xx/m);c.sy=Math.sqrt(yy/m);c.W=c.x1-c.x0+1;c.H=c.y1-c.y0+1;c.D=D;c.w=w;c.h=h;c.n=c.px.length;c.px=null});
      return out}
    // fit band b onto band a: affine by Gauss-Newton, with one gain and offset. o: 0 none, 1 left-right, 2 top-bottom, 3 both
    function fit(a,b,o,free){
      var px=Math.max(3,Math.round(0.35*a.H)),X0=Math.max(1,a.x0-px),X1=Math.min(a.w-2,a.x1+px),Y0=Math.max(1,a.y0-px),Y1=Math.min(a.h-2,a.y1+px),st=Math.max(1,Math.sqrt((X1-X0)*(Y1-Y0)/1100)),P=[],x,y;
      for(y=Y0;y<=Y1;y+=st)for(x=X0;x<=X1;x+=st)P.push([x-a.cx,y-a.cy,smp(a.D,a.w,a.h,x,y)]);
      var fx=o&1?-1:1,fy=o&2?-1:1,best=null;
      function smp(D,w,h,x,y){if(x<0||y<0||x>w-1.001||y>h-1.001)return NaN;var i=x|0,j=y|0,p=x-i,q=y-j,k=j*w+i;return(1-q)*((1-p)*D[k]+p*D[k+1])+q*((1-p)*D[k+w]+p*D[k+w+1])}
      var starts=[[1,1]];if(free&&(Math.abs(b.sx/a.sx-1)>.04||Math.abs(b.sy/a.sy-1)>.06))starts.push([b.sx/a.sx,b.sy/a.sy]);
      starts.forEach(function(s0){
        if(s0[0]<.55||s0[0]>1.8||s0[1]<.55||s0[1]>1.8)return;
        var T=[fx*s0[0],0,b.cx,0,fy*s0[1],b.cy],r=-1,last=null;
        for(var it=0;it<16;it++){
          var n=0,sa=0,sb=0,saa=0,sbb=0,sab=0,V=[],k;
          for(k=0;k<P.length;k++){var p=P[k],u=T[0]*p[0]+T[1]*p[1]+T[2],v=T[3]*p[0]+T[4]*p[1]+T[5],q=smp(b.D,b.w,b.h,u,v);V.push(q);if(q!==q)continue;n++;sa+=p[2];sb+=q;saa+=p[2]*p[2];sbb+=q*q;sab+=p[2]*q}
          if(n<0.85*P.length)return;
          var va=saa-sa*sa/n,vb=sbb-sb*sb/n,co=sab-sa*sb/n,rr=co/Math.sqrt(va*vb),g=co/vb,c=(sa-g*sb)/n;
          if(rr>r+1e-5){r=rr;last={T:T.slice(),r:rr,g:g,n:n,va:va/n}}else if(it>9)break;
          if((it===3&&r<.8)||(it===7&&r<.9))break;      // hopeless
          if(it==15)break;
          var J=new Float64Array(36),e=new Float64Array(6);
          for(k=0;k<P.length;k++){if(V[k]!==V[k])continue;p=P[k];u=T[0]*p[0]+T[1]*p[1]+T[2];v=T[3]*p[0]+T[4]*p[1]+T[5];
            var gx=g*(smp(b.D,b.w,b.h,u+.7,v)-smp(b.D,b.w,b.h,u-.7,v))/1.4,gy=g*(smp(b.D,b.w,b.h,u,v+.7)-smp(b.D,b.w,b.h,u,v-.7))/1.4;if(gx!==gx||gy!==gy)continue;
            var d=p[2]-(g*V[k]+c),z=[gx*p[0],gx*p[1],gx,gy*p[0],gy*p[1],gy];for(var i=0;i<6;i++){e[i]+=z[i]*d;for(var j=0;j<6;j++)J[i*6+j]+=z[i]*z[j]}}
          var use=it<4?[2,5]:it<7?[0,2,4,5]:[0,1,2,3,4,5],q2=solve(J,e,use);if(!q2)break;use.forEach(function(m,i){T[m]+=q2[i]})}
        if(last&&(!best||last.r>best.r))best=last});
      if(best){best.f=0;if(best.r>.93)robust(a,b,P,best,smp);var t=best.T;if(Math.abs(t[2]-b.cx)>.3*b.W+2||Math.abs(t[5]-b.cy)>.45*b.H+2)return null;best.sx=Math.hypot(t[0],t[3]);best.sy=(t[0]*t[4]-t[1]*t[3])/best.sx;best.ang=Math.atan2(t[3]*fx,t[0]*fx)*57.3;best.sh=(t[0]*t[1]+t[3]*t[4])/best.sx/best.sx;
        if(best.sx<.5||best.sx>2||Math.abs(best.sy)<.5||Math.abs(best.sy)>2||Math.abs(best.ang)>12||Math.abs(best.sh)>.35)return null;best.e=Math.sqrt(Math.max(0,1-best.r*best.r))}
      return best}
    // reweighted fit: parts that disagree lose their say, so a copy with one edited corner still locks on
    function robust(a,b,P,F,smp){
      var T=F.T.slice(),A=a.peak,k,G=P.map(function(p){var x=p[0]+a.cx,y=p[1]+a.cy;return Math.hypot(smp(a.D,a.w,a.h,x+.7,y)-smp(a.D,a.w,a.h,x-.7,y),smp(a.D,a.w,a.h,x,y+.7)-smp(a.D,a.w,a.h,x,y-.7))/1.4||0}),W=P.map(function(){return 1}),g=F.g,c=0,out=null;
      for(var it=0;it<14;it++){
        var V=P.map(function(p){return smp(b.D,b.w,b.h,T[0]*p[0]+T[1]*p[1]+T[2],T[3]*p[0]+T[4]*p[1]+T[5])}),n=0,sa=0,sb=0,sbb=0,sab=0;
        for(k=0;k<P.length;k++){if(V[k]!==V[k])continue;var w=W[k];n+=w;sa+=w*P[k][2];sb+=w*V[k];sbb+=w*V[k]*V[k];sab+=w*P[k][2]*V[k]}
        g=(sab-sa*sb/n)/(sbb-sb*sb/n);c=(sa-g*sb)/n;if(!(g>.25&&g<4))break;
        var good=0,fine=0,all=0,s=Math.max(.05,.3*Math.pow(.8,it))*A,J=new Float64Array(36),e=new Float64Array(6);
        for(k=0;k<P.length;k++){if(V[k]!==V[k]){all+=G[k];continue}var d=P[k][2]-g*V[k]-c,z=d/(2.5*s);W[k]=Math.abs(z)<1?Math.pow(1-z*z,2):0;all+=G[k];if(Math.abs(d)<.1*A)good+=G[k];if(Math.abs(d)<.05*A)fine+=G[k];
          var p=P[k],u=T[0]*p[0]+T[1]*p[1]+T[2],v=T[3]*p[0]+T[4]*p[1]+T[5],gx=g*(smp(b.D,b.w,b.h,u+.7,v)-smp(b.D,b.w,b.h,u-.7,v))/1.4,gy=g*(smp(b.D,b.w,b.h,u,v+.7)-smp(b.D,b.w,b.h,u,v-.7))/1.4;if(gx!==gx||gy!==gy)continue;
          var q=[gx*p[0],gx*p[1],gx,gy*p[0],gy*p[1],gy];for(var i=0;i<6;i++){e[i]+=W[k]*q[i]*d;for(var j=0;j<6;j++)J[i*6+j]+=W[k]*q[i]*q[j]}}
        if(!out||good/all>out.f)out={T:T.slice(),f:good/all,f5:fine/all,g:g};
        var st=solve(J,e,[0,1,2,3,4,5]);if(!st)break;for(i=0;i<6;i++)T[i]+=st[i]}
      if(out){F.f=out.f;F.f5=out.f5;F.Tr=out.T}}
    function solve(J,e,u){var n=u.length,A=[],i,j,k;for(i=0;i<n;i++){A.push(u.map(function(c){return J[u[i]*6+c]}));A[i][i]*=1.0005;A[i].push(e[u[i]])}
      for(i=0;i<n;i++){k=i;for(j=i+1;j<n;j++)if(Math.abs(A[j][i])>Math.abs(A[k][i]))k=j;var t=A[i];A[i]=A[k];A[k]=t;if(Math.abs(A[i][i])<1e-9)return null;for(j=0;j<n;j++)if(j!==i){var f=A[j][i]/A[i][i];for(k=i;k<=n;k++)A[j][k]-=f*A[i][k]}}return A.map(function(r,i){return r[n]/r[i]})}
    // how far a band is from its own mirror images: the yardstick for "distinctive"
    function own(a){if(a.own===undefined){a.own=1;[1,2,3].forEach(function(o){var f=fit(a,a,o,true);if(f){a.own=Math.min(a.own,f.e);a.ownf=Math.max(a.ownf||0,f.f)}})}return a.own}
    // small normalized picture of a band, for a quick first look
    function thumb(c){if(c.th2)return c.th2;var N=24,M=10,t=new Float32Array(N*M),m=0,v=0,i,j;for(j=0;j<M;j++)for(i=0;i<N;i++){var x=c.cx+(i-(N-1)/2)*c.sx*5/N,y=c.cy+(j-(M-1)/2)*c.sy*5/M,X=Math.round(x),Y=Math.round(y);t[j*N+i]=X<0||Y<0||X>=c.w||Y>=c.h?0:c.D[Y*c.w+X]}
      for(i=0;i<t.length;i++)m+=t[i];m/=t.length;for(i=0;i<t.length;i++){t[i]-=m;v+=t[i]*t[i]}v=Math.sqrt(v)||1;for(i=0;i<t.length;i++)t[i]/=v;return c.th2=t}
    function look(a,b,o){var A=thumb(a),B=thumb(b),s=0,N=24,M=10;for(var j=0;j<M;j++)for(var i=0;i<N;i++)s+=A[j*N+i]*B[(o&2?M-1-j:j)*N+(o&1?N-1-i:i)];return s}
    function pairs(L,floor,tell,only){var R=[];for(var i=0;i<L.length;i++){tell(i*(2*L.length-i)/L.length/L.length);for(var j=i+1;j<L.length;j++){var a=L[i],b=L[j];if(only&&!a.boxed&&!b.boxed)continue;if(own(a)<.045||own(b)<.045)continue;      // too plain to tell apart
          var kx=b.sx/a.sx,ky=b.sy/a.sy;if(kx<.6||kx>1.67||ky<.6||ky>1.67||kx/ky>1.5||kx/ky<.67)continue;var best=null;for(var o=0;o<4;o++){if(look(a,b,o)<floor)continue;var m=fit(a,b,o,true);if(m){m.i=i;m.j=j;m.o=o;m.q=m.e/Math.min(own(a),own(b));m.fo=Math.max(a.ownf||0,b.ownf||0);R.push(m)}}}}return R}
    // The run of a band along its lane as three curves: where its middle sits, how thick it is, and how dark, in 24 steps.
    // Heights are in units of the band's own mean thickness and darkness of its own mean, so a copy that was stretched in
    // height, resized, or changed in contrast keeps the same curves.
    var SK=24;
    function shape(c){
      if(c.shp!==undefined)return c.shp;var D=c.D,w=c.w,W=c.W,m=new Float64Array(W),yc=new Float64Array(W),th=new Float64Array(W),t0=.25*c.peak,mx=0,x,y,i,v,k;
      for(x=0;x<W;x++){var sm=0,sy=0,q=0;for(y=c.y0;y<=c.y1;y++){v=D[y*w+x+c.x0]-t0;if(v>0){sm+=v;sy+=v*y}}m[x]=sm;yc[x]=sm?sy/sm:0;if(sm){for(y=c.y0;y<=c.y1;y++){v=D[y*w+x+c.x0]-t0;if(v>0)q+=v*(y-yc[x])*(y-yc[x])}th[x]=Math.sqrt(q/sm)}if(sm>mx)mx=sm}
      var a=0,b=W-1;while(a<b&&m[a]<.2*mx)a++;while(b>a&&m[b]<.2*mx)b--;if(b-a<12)return c.shp=null;
      var cen=[],thk=[],drk=[],T=0,C=0,Dm=0;
      for(k=0;k<SK;k++){var f=a+(b-a)*(k+.5)/SK,lo=Math.max(a,Math.floor(f-(b-a)/SK/2)),hi=Math.min(b,Math.ceil(f+(b-a)/SK/2)),s0=0,sc=0,st=0;for(x=lo;x<=hi;x++){s0+=m[x];sc+=m[x]*yc[x];st+=m[x]*th[x]}cen.push(sc/s0);thk.push(st/s0);drk.push(s0/(hi-lo+1));T+=st/s0/SK;C+=sc/s0/SK;Dm+=s0/(hi-lo+1)/SK}
      if(T<.8)return c.shp=null;
      var S={c:cen.map(function(v){return(v-C)/T}),t:thk.map(function(v){return v/T-1}),d:drk.map(function(v){return v/Dm-1}),T:T,len:b-a+1,mid:(a+b)/2+c.x0,C:C};
      S.own=Math.min(apart(S,S,1),apart(S,S,2),apart(S,S,3));return c.shp=S}
    function apart(p,q,o){var s=0,k,j,g=o&2?-1:1,u;for(k=0;k<SK;k++){j=o&1?SK-1-k:k;u=p.c[k]-g*q.c[j];s+=u*u;u=p.t[k]-q.t[j];s+=u*u;u=p.d[k]-q.d[j];s+=.5*u*u}return Math.sqrt(s/SK)}
    // bands in different pictures whose curves agree far better than either agrees with its own mirror images, and with no other band
    function alike(L){
      var R=[],i,j,o,n=L.length,M={},S=L.map(shape);
      function d(i,j){var k=i<j?i+"_"+j:j+"_"+i;if(M[k]===undefined){var b=9,bo=0;for(o=0;o<4;o++){var v=apart(S[i],S[j],o);if(v<b){b=v;bo=o}}M[k]=[b,bo]}return M[k]}
      for(i=0;i<n;i++)for(j=i+1;j<n;j++){
        var a=L[i],b=L[j];if(a.pic===b.pic||!S[i]||!S[j]||Math.min(a.W,b.W)<22||Math.min(a.H,b.H)<7)continue;
        var ow=Math.min(S[i].own,S[j].own);if(ow<.15)continue;var m=d(i,j);if(m[0]>.06||m[0]>.35*ow)continue;
        var next=9,k;for(k=0;k<n;k++){if(k===i||k===j||!S[k])continue;if(L[k].pic===b.pic)next=Math.min(next,d(i,k)[0]);if(L[k].pic===a.pic)next=Math.min(next,d(k,j)[0])}
        if(next<Math.max(2.5*m[0],.06))continue;
        R.push({i:i,j:j,o:m[1],d:m[0],own:ow,next:next})}
      return R}
    return{pairs:pairs,look:look,find:find,fit:fit,own:own,alike:alike,shape:shape}
  })();
  function repeats(job, say) {
    var N = job.pics.length, boxes = job.boxes || [], L = [];
    job.pics.forEach(function (p, i) {
      say("Finding bands" + (N > 1 ? " in picture " + (i + 1) + " of " + N : ""));
      var g = toGray(p), m = panels(g), mine = boxes.filter(function (b) { return b.pic === i; });
      Bands.find(g, m && m.boxes).sort(function (a, b) { return b.n * b.peak - a.n * a.peak; }).slice(0, 90).forEach(function (c) {
        c.pic = i; c.X = c.x0 + (c.ox || 0); c.Y = c.y0 + (c.oy || 0); c.boxed = mine.some(function (b) { b = b.box; return c.X + c.W / 2 > b[0] && c.X + c.W / 2 < b[2] && c.Y + c.H / 2 > b[1] && c.Y + c.H / 2 < b[3]; }); L.push(c);
      });
    });
    if (L.length > 300) L = L.sort(function (a, b) { return b.n * b.peak - a.n * a.peak; }).slice(0, 300);
    var good = [], best = {}, tick = 0;
    Bands.pairs(L, 0.88, function (k) { if (k - tick > 0.05) { tick = k; say("Comparing " + L.length + " bands, " + Math.round(100 * k) + "%"); } }, boxes.length > 0).forEach(function (m) {
      var a = L[m.i], b = L[m.j], w = Math.min(a.W, b.W), h = Math.min(a.H, b.H), sy = Math.abs(m.sy); m.f5 = m.f5 || 0;
      if (w < 22 || h < 7 || (w < 30 && Math.min(a.peak, b.peak) > 245)) return;
      var exact = (m.e <= 0.12 && m.q <= 0.45 && m.f5 >= 0.7) || (m.e <= 0.09 && m.q <= 0.58 && m.f5 >= 0.9);
      var part = m.r >= 0.95 && m.f >= 0.8 && m.f5 >= 0.68 && m.f - m.fo >= 0.3 && Math.abs(m.ang) <= 6 && m.sx > 0.75 && m.sx < 1.33 && sy > 0.75 && sy < 1.33 && w >= 26 && h >= 9;
      if (!exact && !part) return;
      m.part = !exact; var key = m.i + "_" + m.j; if (!best[key] || m.e < best[key].e) best[key] = m;
    });
    Object.keys(best).forEach(function (k) { good.push(best[k]); });
    // the same band in two pictures after a stretch in height or a change in contrast: found by the run of its outline
    if (N > 1) Bands.alike(L).forEach(function (s) {
      if (best[s.i + "_" + s.j]) return;
      var a = L[s.i], b = L[s.j], A = Bands.shape(a), B = Bands.shape(b), kx = B.len / A.len * (s.o & 1 ? -1 : 1), ky = B.T / A.T * (s.o & 2 ? -1 : 1);
      good.push({ i: s.i, j: s.j, o: s.o, e: 1 + s.d, part: false, like: s, r: 0, g: 1, f: 0, fo: 0, T: [kx, 0, B.mid - kx * (A.mid - a.cx), 0, ky, B.C - ky * (A.C - a.cy)] });
    });
    // five copies of one band make ten pairs; keep enough to link them
    good.sort(function (p, q) { return p.e - q.e; });
    var g = L.map(function (c, i) { return i; }), keep = [];
    good.forEach(function (m) { var x = g[m.i], y = g[m.j]; if (x === y) return; for (var i = 0; i < g.length; i++) if (g[i] === y) g[i] = x; keep.push(m); });
    return keep.map(function (m) {
      var a = L[m.i], b = L[m.j], T0 = m.part && m.Tr ? m.Tr : m.T, ax = a.cx + (a.ox || 0) + 0.5, ay = a.cy + (a.oy || 0) + 0.5, T = T0.slice(), n = 0;
      T[2] = T0[2] + (b.ox || 0) + 0.5 - T0[0] * ax - T0[1] * ay; T[5] = T0[5] + (b.oy || 0) + 0.5 - T0[3] * ax - T0[4] * ay;
      for (var i = 0; i < g.length; i++) if (g[i] === g[m.i]) n++;
      var on = new Uint8Array((a.W + 2) * (a.H + 2)), pics = {}; for (var y = 0; y < a.H; y++) for (var x = 0; x < a.W; x++) if (a.D[(y + a.y0) * a.w + x + a.x0] > 0.3 * a.peak) on[(y + 1) * (a.W + 2) + x + 1] = 1;
      L.forEach(function (c, i) { if (g[i] === g[m.i]) pics[c.pic] = 1; });
      return { kind: "band", a: a.pic, b: b.pic, T: T, box: [a.X - 1, a.Y - 1, a.X + a.W + 1, a.Y + a.H + 1], r: m.r, gain: m.g, bias: 0, how: describe(T), outline: m.f, own: m.fo, part: m.part, like: m.like ? { d: m.like.d, own: m.like.own, next: m.like.next, wide: Math.abs(T[0]), tall: Math.abs(T[4]) } : null, count: n, area: a.n,
        shape: { on: on, w: a.W + 2, h: a.H + 2, sx: 1, sy: 1, x: a.X - 1, y: a.Y - 1 }, set: g[m.i] };
    }).sort(function (p, q) { return q.count - p.count || p.set - q.set || q.r - p.r; }).slice(0, 24);
  }

  // The true outline of a copy: small cells where the two pieces agree, joined to where the match was found.
  function outline(a, b, m) {
    var st = Math.max(2, Math.round(Math.sqrt((m.box[2] - m.box[0]) * (m.box[3] - m.box[1])) / 70)), pad = 0.15 * Math.max(m.box[2] - m.box[0], m.box[3] - m.box[1]);
    var x0 = Math.max(0, Math.floor(m.box[0] - pad)), y0 = Math.max(0, Math.floor(m.box[1] - pad)), x1 = Math.min(a.w - 1, Math.ceil(m.box[2] + pad)), y1 = Math.min(a.h - 1, Math.ceil(m.box[3] + pad)), w = Math.floor((x1 - x0) / st), h = Math.floor((y1 - y0) / st);
    if (w < 6 || h < 6) return null;
    var n = w * h, S = [0, 1, 2, 3, 4, 5].map(function () { return new Float32Array(n); }), T = m.T, x, y, i, k;
    for (y = 0; y < h * st; y++) for (x = 0; x < w * st; x++) {
      var u = x + x0, v = y + y0, X = T[0] * u + T[1] * v + T[2], Y = T[3] * u + T[4] * v + T[5]; if (X < 0 || Y < 0 || X > b.w - 1.01 || Y > b.h - 1.01) continue;
      var p = a.d[v * a.w + u], q = sample(b, X, Y); i = ((y / st) | 0) * w + ((x / st) | 0);
      S[0][i]++; S[1][i] += p; S[2][i] += q; S[3][i] += p * p; S[4][i] += q * q; S[5][i] += p * q;
    }
    // windows of about 5 cells
    S = S.map(function (s) { var t = new Float32Array(n), r = new Float32Array(n), d, e; for (y = 0; y < h; y++) for (x = 0; x < w; x++) { e = 0; for (d = -2; d <= 2; d++) if (x + d >= 0 && x + d < w) e += s[y * w + x + d]; t[y * w + x] = e; } for (y = 0; y < h; y++) for (x = 0; x < w; x++) { e = 0; for (d = -2; d <= 2; d++) if (y + d >= 0 && y + d < h) e += t[(y + d) * w + x]; r[y * w + x] = e; } return r; });
    var on = new Int8Array(n), cx = 0; // 1 agree, -1 disagree, 0 too smooth to tell
    for (i = 0; i < n; i++) {
      var c = S[0][i]; if (c < 4 * st * st) { on[i] = -1; continue; }
      var va = S[3][i] / c - S[1][i] * S[1][i] / c / c, vb = S[4][i] / c - S[2][i] * S[2][i] / c / c, co = S[5][i] / c - S[1][i] * S[2][i] / c / c, off = Math.abs(S[1][i] / c - (m.gain * S[2][i] / c + m.bias));
      if (va > 2.5 && co > 0.8 * Math.sqrt(va * Math.max(1, vb)) && off < 8) on[i] = 1; else if (va < 14 && vb * m.gain * m.gain < 14) on[i] = off > 14 ? -1 : 0; else on[i] = co > 0.72 * Math.sqrt(Math.max(4, va) * Math.max(4, vb)) || (off < 6 && va + m.gain * m.gain * vb - 2 * m.gain * co < Math.min(16, 0.5 * va)) ? 1 : -1;
    }
    // smooth cells follow their neighbors, a few cells deep
    for (k = 0; k < 4; k++) { var o = on.slice(); for (y = 1; y < h - 1; y++) for (x = 1; x < w - 1; x++) { i = y * w + x; if (on[i]) continue; var s4 = 0; [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1].forEach(function (d) { s4 += on[i + d]; }); if (s4 > 1) o[i] = 1; else if (s4 < -1) o[i] = -1; } on = o; }
    var f = new Uint8Array(n); for (i = 0; i < n; i++) f[i] = on[i] > 0 ? 1 : 0;
    for (k = 0; k < 2; k++) { var g2 = f.slice(); for (y = 0; y < h; y++) for (x = 0; x < w; x++) { var t9 = 0; for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) if (x + dx >= 0 && y + dy >= 0 && x + dx < w && y + dy < h) t9 += f[(y + dy) * w + x + dx]; g2[y * w + x] = t9 > 4 ? 1 : 0; } f = g2; }
    // largest connected piece, then fill its holes
    var lab = new Int32Array(n), best = null, id = 0;
    for (i = 0; i < n; i++) { if (!f[i] || lab[i]) continue; var q2 = [i], L = [], z; lab[i] = ++id; while (q2.length) { z = q2.pop(); L.push(z); x = z % w; if (x && f[z - 1] && !lab[z - 1]) { lab[z - 1] = id; q2.push(z - 1); } if (x < w - 1 && f[z + 1] && !lab[z + 1]) { lab[z + 1] = id; q2.push(z + 1); } if (z >= w && f[z - w] && !lab[z - w]) { lab[z - w] = id; q2.push(z - w); } if (z < n - w && f[z + w] && !lab[z + w]) { lab[z + w] = id; q2.push(z + w); } } if (!best || L.length > best.length) best = L; }
    if (!best || best.length < 30 || best.length * st * st < 0.3 * (m.box[2] - m.box[0]) * (m.box[3] - m.box[1])) return null;
    var out = new Uint8Array(n), hole = new Uint8Array(n), Q = []; best.forEach(function (z) { out[z] = 1; });
    for (i = 0; i < n; i++) { x = i % w; if ((x === 0 || x === w - 1 || i < w || i >= n - w) && !out[i]) { hole[i] = 1; Q.push(i); } }
    while (Q.length) { z = Q.pop(); x = z % w; [x ? z - 1 : -1, x < w - 1 ? z + 1 : -1, z - w, z + w].forEach(function (d) { if (d >= 0 && d < n && !out[d] && !hole[d]) { hole[d] = 1; Q.push(d); } }); }
    // small specks inside are noise; larger ones really differ and stay open
    var seen = new Uint8Array(n); for (i = 0; i < n; i++) { if (hole[i] || out[i] || seen[i]) continue; q2 = [i]; L = []; seen[i] = 1; while (q2.length) { z = q2.pop(); L.push(z); x = z % w; [x ? z - 1 : -1, x < w - 1 ? z + 1 : -1, z - w, z + w].forEach(function (d) { if (d >= 0 && d < n && !out[d] && !hole[d] && !seen[d]) { seen[d] = 1; q2.push(d); } }); } if (L.length < Math.max(24, 0.03 * best.length)) L.forEach(function (d) { out[d] = 1; }); }
    var bx = [w, h, 0, 0], area = 0; for (i = 0; i < n; i++) { if (hole[i]) continue; if (on[i] >= 0) { out[i] = 1; } if (!out[i]) continue; area++; x = i % w; y = (i / w) | 0; bx = [Math.min(bx[0], x), Math.min(bx[1], y), Math.max(bx[2], x + 1), Math.max(bx[3], y + 1)]; }
    return { on: out, w: w, h: h, st: st, x: x0, y: y0, area: area * st * st, box: [x0 + bx[0] * st, y0 + bx[1] * st, x0 + bx[2] * st, y0 + bx[3] * st] };
  }

  /* ---------- the whole job ----------
     job = { pics: [ImageData], boxes: [{ pic, box }], panels: bool, mode: "copies" | "blots" | "backgrounds" | "splices" }
     Coordinates go in and come out in canvas pixels of the pictures as given. */
  var WORK = 1600;
  function run(job, say) {
    say = say || function () {};
    var N = job.pics.length, boxes = job.boxes || [], out = [], pre = [];
    if (job.mode === "blots") {          // everything that applies to a blot, one after the other
      var got = [], sub = function (mode) { return run({ pics: job.pics, boxes: boxes, mode: mode, from: "blots" }, function (t, m) { if (m) say(null, got.concat(m)); else say(t); }); };
      var bg = backgrounds(job, function (t, m) { say(t, m); }); got = bg.matches.slice(); got = got.concat(repeats(job, say)); say(null, got);
      job.pics.forEach(function (p, i) {
        var mine = boxes.filter(function (b) { return b.pic === i; }); if (boxes.length && !mine.length) return;
        say("Looking for painted areas" + (N > 1 ? " in picture " + (i + 1) + " of " + N : ""));
        var only = mine.length ? mine.map(function (b) { return b.box; }) : null, q = painted(p, only), z = lowGrain(p, only, q); if (q) { q.pic = i; got.push(q); say(null, got); }
        if (z) { z.pic = i; got.push(z); say(null, got); }
        q = blackout(p, only); if (q) { q.pic = i; got.push(q); say(null, got); }
        if (job.hint && !got.some(function (m) { return m.kind === "paint" && m.pic === i; })) { say("Attempting back up model"); q = hinted(p, job.hint, only); if (q) { q.pic = i; got.push(q); say(null, got); } }
      });
      var sm = sub("splices").matches;
      return { matches: got.concat(sm), blank: bg.blank, unsized: bg.unsized };
    }
    if (job.mode === "backgrounds") return backgrounds(job, say);
    if (job.mode === "splices") {
      var fills = [];
      job.pics.forEach(function (p, i) {
        var mine = boxes.filter(function (b) { return b.pic === i; });
        if (boxes.length && !mine.length) return;
        say("Looking for seams" + (N > 1 ? " in picture " + (i + 1) + " of " + N : ""));
        var g = toGray(p), sm = splices(g, mine.map(function (b) { return b.box; })).slice(0, 10), m = mine.length ? null : panels(g);
        sm.forEach(function (s) { s.pic = i; out.push(s); });
        // areas filled with one flat gray, or blacked out in a dark field: their edges are discontinuities too
        if (job.from !== "blots") { var only = mine.length ? mine.map(function (b) { return b.box; }) : null, flat = painted(p, only); [flat, lowGrain(p, only, flat), blackout(p, only)].forEach(function (q) { if (q) { q.pic = i; q.score = 1e9; fills.push(q); } });
          if (job.hint && !fills.some(function (q) { return q.pic === i; })) { say("Attempting back up model"); var hq = hinted(p, job.hint, only); if (hq) { hq.pic = i; hq.score = 1e8; fills.push(hq); } } }
        // faint breaks: edges of pasted or painted patches, too weak for the seam check
        Breaks.find(g, mine.length ? mine.map(function (b) { return b.box; }) : m && m.boxes, p).slice(0, 4).forEach(function (q) {
          if (!sm.some(function (s) { return s.turned === q.turned && Math.abs(s.at - q.at) < 8; })) { q.pic = i; out.push(q); }
        });
      });
      out.sort(function (p, q) { return q.score - p.score; });
      return { matches: fills.concat(out.slice(0, 24)) };
    }
    /* A figure with several panels is compared panel by panel, the way hand-cropped panels would be: each panel keeps its
       own resolution and its own share of matching points, so small blot strips are not drowned out by the rest of the
       figure. The panels are the solid picture areas on the white page. Results come back in the figure's own pixels. */
    if (job.mode === "copies" && !boxes.length && job.split !== false && job.panels !== false) {
      var parts = [], subs = [], masks = [];
      job.pics.forEach(function (p, i) {
        var m = panels(toGray(p)), bs = (m && m.boxes ? m.boxes : []).map(function (b) { return b.slice(); }), again = true;
        // A pale blot comes apart at its bands, because its film is as light as the page. Pieces that sit side by side
        // at the same height, with only a small gap, are one strip.
        while (again) {
          again = false;
          for (var u = 0; u < bs.length && !again; u++) for (var v = u + 1; v < bs.length && !again; v++) {
            var P = bs[u], Q = bs[v], hp = P[3] - P[1], hq = Q[3] - Q[1], over = Math.min(P[3], Q[3]) - Math.max(P[1], Q[1]), gap = Math.max(P[0], Q[0]) - Math.min(P[2], Q[2]);
            if (Math.max(hp, hq) <= 110 && over >= 0.6 * Math.min(hp, hq) && gap <= 24) {
              bs[u] = [Math.min(P[0], Q[0]), Math.min(P[1], Q[1]), Math.max(P[2], Q[2]), Math.max(P[3], Q[3])]; bs.splice(v, 1); again = true;
            }
          }
        }
        bs = bs.filter(function (b) { return b[2] - b[0] >= 40 && b[3] - b[1] >= 24 && (b[2] - b[0]) * (b[3] - b[1]) >= 2500; });
        if (bs.length < 2) { parts.push({ pic: i, x: 0, y: 0 }); subs.push(p); masks.push(null); return; }
        bs.forEach(function (b) {
          var x0 = Math.max(0, b[0] - 10), y0 = Math.max(0, b[1] - 10), x1 = Math.min(p.width, b[2] + 10), y1 = Math.min(p.height, b[3] + 10), w = x1 - x0, h = y1 - y0, d = new Uint8ClampedArray(w * h * 4);
          for (var y = 0; y < h; y++) d.set(p.data.subarray(((y0 + y) * p.width + x0) * 4, ((y0 + y) * p.width + x0 + w) * 4), y * w * 4);
          parts.push({ pic: i, x: x0, y: y0, w: w, h: h }); subs.push({ width: w, height: h, data: d });
          var mk = new Uint8Array(w * h); for (y = 0; y < h; y++) for (var x = 0; x < w; x++) mk[y * w + x] = m[(y0 + y) * p.width + x0 + x]; masks.push(mk);
        });
      });
      if (subs.length > N && subs.length <= 200) {
        var inner = run({ pics: subs, mode: "copies", panels: job.panels, boxes: [], share: job.share, split: false, limit: job.limit, masks: masks, debug: job.debug, family: parts.map(function (q) { return q.pic; }) }, say);
        inner.matches.forEach(function (m) {
          var A = parts[m.a], B = parts[m.b], T = m.T;
          m.T = [T[0], T[1], T[2] - T[0] * A.x - T[1] * A.y + B.x, T[3], T[4], T[5] - T[3] * A.x - T[4] * A.y + B.y];
          m.box = [m.box[0] + A.x, m.box[1] + A.y, m.box[2] + A.x, m.box[3] + A.y];
          if (m.shape) { m.shape.x += A.x; m.shape.y += A.y; }
          m.a = A.pic; m.b = B.pic;
        });
        inner.panels = subs.length; inner.parts = null; if (job.debug) inner.boxes = parts;
        // The figures are also compared whole, as before, and anything only that comparison finds is added.
        var shown = inner.matches.slice(), tell = function (t, mm) { if (mm) say(null, shown.concat(mm)); else say(t); };
        var all = run({ pics: job.pics, mode: "copies", panels: job.panels, boxes: [], share: job.share, split: false, limit: job.limit, pages: job.pages, per: job.per, grow: job.grow }, tell);
        all.matches.forEach(function (m) {
          if (!inner.matches.some(function (o) { return ((o.a === m.a && o.b === m.b) || (o.a === m.b && o.b === m.a)) && (same(o, m, false) || (overlap(o.box, m.box) > 0.5 || overlap(mapBox(o.T, o.box), m.box) > 0.5)); })) inner.matches.push(m);
        });
        inner.matches.sort(function (p, q) { return (q.kind === "copy") - (p.kind === "copy") || q.area - p.area; });
        inner.matches = inner.matches.slice(0, job.limit || 40);
        return inner;
      }
    }
    // Keypoints are handed out by area: one for every 100 square pixels, and fewer when there are so many pictures that
    // comparing them all would take too long (about 40,000 keypoints in all).
    var per = job.per || 100;
    if (!job.per) { var whole = 0; job.pics.forEach(function (q) { var ar = q.width * q.height; whole += ar < 60000 && job.grow !== false ? 4 * ar : Math.min(ar, WORK * WORK); }); per = Math.max(100, whole / 40000); }
    function prep(i) {
      if (pre[i]) return pre[i];
      var g = toGray(job.pics[i]), k = Math.min(1, WORK / Math.max(g.w, g.h));
      // a small panel has too few pixels for keypoints to hold on to: double it first
      if (job.grow !== false && g.w * g.h < (job.growBelow || 60000)) {
        k = 2; var small = g, K0 = ink(small), K2; g = resize(small, small.w * 2, small.h * 2); g.rgb = shrink(small, g.w, g.h);
        // print is told apart at the picture's own size, where letters and lines are still a pixel or two wide
        K2 = new Uint8Array(g.w * g.h); for (var yy = 0; yy < g.h; yy++) for (var xx = 0; xx < g.w; xx++) K2[yy * g.w + xx] = K0[(yy >> 1) * small.w + (xx >> 1)]; g.ink = K2;
      }
      else if (k < 1) { var w = Math.round(g.w * k), h = Math.round(g.h * k); var full = g; g = resize(blur(g, 0.45 / k), w, h); g.rgb = shrink(full, w, h); }
      if (job.panels !== false) g.mask = panels(g);
      // a panel cut from a figure: whatever counted as picture in the figure still counts here (a pale slide that reaches
      // the panel's edge would otherwise be taken for blank page)
      if (g.mask && job.masks && job.masks[i]) { var Mk = job.masks[i], W0 = job.pics[i].width, H0 = job.pics[i].height, bx = g.mask.boxes, kept = g.mask.kept; for (var my = 0; my < g.h; my++) for (var mx = 0; mx < g.w; mx++) if (Mk[Math.min(H0 - 1, my * H0 / g.h | 0) * W0 + Math.min(W0 - 1, mx * W0 / g.w | 0)]) g.mask[my * g.w + mx] = 1; g.mask.boxes = bx; g.mask.kept = kept; }
      return (pre[i] = { g: g, kx: g.w / job.pics[i].width, ky: g.h / job.pics[i].height, F: null, M: null });
    }
    function feats(i) {
      var p = prep(i);
      if (!p.F) { say("Reading picture " + (i + 1) + " of " + N); p.F = sift(p.g, Math.min(N > 6 ? 2000 : N > 3 ? 3000 : 5000, Math.max(250, Math.round(p.g.w * p.g.h / per))), p.g.mask); p.M = mirror(p.F); }
      return p;
    }
    // Most repeats in a figure are there for ordinary reasons. Sort them out.
    //   print: text, frames, or plots   channels: one field shown in different colors   inset: a magnified part
    function sort(m, a, b, self, zoom) {      // zoom: how much more picture a was enlarged for the search than picture b
      var KA = ink(a), KB = ink(b), T = m.T, x0 = m.box[0], y0 = m.box[1], w = m.box[2] - x0, h = m.box[3] - y0, st = Math.max(1, Math.floor(Math.sqrt(w * h / 40000))), n = 0, all = 0;
      var lightA = 0, lightB = 0, tile = Math.max(6, 3 * st), wide = Math.ceil(w / tile) + 1, C3 = {}, even = 0, L = levels(a, b, T, 1), cell = Math.max(10, Math.round(Math.min(w, h) / 12)), cols = Math.ceil(w / cell), C = {};
      for (var y = y0; y < m.box[3]; y += st) for (var x = x0; x < m.box[2]; x += st) {
        var X = Math.round(T[0] * x + T[1] * y + T[2]), Y = Math.round(T[3] * x + T[4] * y + T[5]);
        if (X < 0 || Y < 0 || X >= b.w || Y >= b.h) continue;
        var p = (y | 0) * a.w + (x | 0), q = Y * b.w + X; all++;
        if (KA[p] || KB[q]) continue;
        n++; lightA += a.d[p]; lightB += b.d[q];
        if (Math.abs(a.d[p] - a.d[p + 1]) + Math.abs(a.d[p] - a.d[p + a.w]) < 0.4 && a.d[p] > 30 && a.d[p] < 235) even++;
        var kt = Math.floor((y - y0) / tile) * wide + Math.floor((x - x0) / tile), t = C3[kt] || (C3[kt] = [0, 0, 0, 0, 0, 0, 0]); t[6]++;
        for (var c = 0; c < 3; c++) { t[c] += a.rgb[p * 4 + c]; t[c + 3] += b.rgb[q * 4 + c]; }
        var key = Math.floor((y - y0) / cell) * cols + Math.floor((x - x0) / cell), k = C[key] || (C[key] = [0, 0, 0, 0, 0, 0]), e = L[0].d[p], f = L[1].d[q];
        k[0]++; k[1] += e; k[2] += f; k[3] += e * e; k[4] += f * f; k[5] += e * f;
      }
      // what is left without the print: does it still agree, piece by piece?
      var yes = 0, no = 0;
      Object.keys(C).forEach(function (key) {
        var k = C[key], n = k[0]; if (n < 15) return;
        var va = k[3] / n - k[1] * k[1] / n / n, vb = k[4] / n - k[2] * k[2] / n / n, co = k[5] / n - k[1] * k[2] / n / n;
        if (va < 3 && vb < 3) return;
        if (co > 0.7 * Math.sqrt(Math.max(1, va) * Math.max(1, vb))) yes++; else no++;
      });
      m.agree2 = yes / Math.max(1, yes + no); m.left = n / Math.max(1, all); m.cells = yes; m.even = even / Math.max(1, n);
      if (yes < 3 || yes < 0.45 * (yes + no)) return "print";
      if (n < 0.2 * all && ((yes < 6 && m.points < 20) || yes < 0.9 * (yes + no))) return "print";      // crisp, high-contrast photos keep only a little
      if (self && m.even > 0.3 && describe(T).flip) return "print";                  // labels on flat gray that look alike in a mirror
      if (m.even > 0.6) return "print";                                              // computer-drawn fills
      // a true copy agrees in every color; a merged image and one of its channels do not
      // (compared on small tiles, so that a slight misfit does not matter)
      var Q = Object.keys(C3).map(function (k) { return C3[k]; }).filter(function (t) { return t[6] > 3; }), nq = Q.length, rc = [], sa = [], sb = [], odd = 1;
      for (c = 0; c < 3; c++) {
        var u1 = 0, v1 = 0, uu = 0, vv = 0, uv = 0;
        Q.forEach(function (t) { var u = t[c] / t[6], v = t[c + 3] / t[6]; u1 += u; v1 += v; uu += u * u; vv += v * v; uv += u * v; });
        sa.push(Math.sqrt(Math.max(0, uu / nq - u1 * u1 / nq / nq))); sb.push(Math.sqrt(Math.max(0, vv / nq - v1 * v1 / nq / nq)));
        rc.push((uv / nq - u1 * v1 / nq / nq) / Math.max(1, sa[c]) / Math.max(1, sb[c]));
      }
      var ma = Math.max(sa[0], sa[1], sa[2]), mb = Math.max(sb[0], sb[1], sb[2]), best = Math.max(rc[0], rc[1], rc[2]);
      for (c = 0; c < 3; c++) if (Math.max(sa[c] / ma, sb[c] / mb) > 0.3) {
        var pa = sa[c] / ma + 0.05, pb = sb[c] / mb + 0.05;
        odd = Math.min(odd, rc[c] / best, 0.4 + Math.min(pa / pb, pb / pa));
      }
      m.color = odd;
      // channels and merged images are fluorescence: light on black. Stained tissue on a white slide is not split into channels
      if (odd < 0.86 && !(lightA / n > 150 && lightB / n > 150)) return "channels";
      var how = describe(T);
      var size = how.scale * (zoom || 1); if (self && !how.flip && how.stretch < 1.06 && (size > 1.6 || size < 0.625)) return "inset";
      return "copy";
    }
    // how much of a piece has detail in it: the share of small cells whose tones vary. Cells, tissue and fibers score high;
    // a blot strip scores low, because only the rims of its bands vary.
    function busy(g, b, k) {
      var c = Math.max(4, Math.round(6 * (k || 1))), n = 0, hit = 0, x, y, u, v;
      for (y = Math.max(0, Math.floor(b[1])); y + c <= Math.min(g.h, b[3]); y += c) for (x = Math.max(0, Math.floor(b[0])); x + c <= Math.min(g.w, b[2]); x += c) {
        var s1 = 0, s2 = 0; for (v = 0; v < c; v++) for (u = 0; u < c; u++) { var p = g.d[(y + v) * g.w + x + u]; s1 += p; s2 += p * p; }
        n++; if (s2 / (c * c) - s1 * s1 / (c * c) / (c * c) > 25) hit++;
      }
      return n ? hit / n : 0;
    }
    function done(list, i, j) {      // working pixels (centers at whole numbers) -> canvas pixels of the originals
      var a = prep(i), b = prep(j);
      list.forEach(function (m) {
        m.kind = m.boxed ? "copy" : sort(m, a.g, b.g, i === j || !!(job.family && job.family[i] === job.family[j]), a.kx / b.kx);
        var s = outline(a.g, b.g, m); if (s) { m.box = s.box; m.area = s.area; m.shape = { on: s.on, w: s.w, h: s.h, sx: s.st / a.kx, sy: s.st / a.ky, x: s.x / a.kx, y: s.y / a.ky }; }
        var T = m.T, c = T[2] + 0.5 - 0.5 * (T[0] + T[1]), f = T[5] + 0.5 - 0.5 * (T[3] + T[4]);
        m.T = [T[0] * a.kx / b.kx, T[1] * a.ky / b.kx, c / b.kx, T[3] * a.kx / b.ky, T[4] * a.ky / b.ky, f / b.ky];
        m.box = [m.box[0] / a.kx, m.box[1] / a.ky, m.box[2] / a.kx, m.box[3] / a.ky];
        m.how = describe(m.T); m.a = i; m.b = j; m.area /= a.kx * a.ky;
        // A small, smooth piece with little detail, such as a blot band, can line up well with another by chance. Under
        // 10,000 square pixels and with fewer than 40 matched points, a match has to be nearly exact to count (.996, or
        // .999 with under 8 points), and under 4,000 square pixels it does not count at all: that is one band or less.
        // The rest are kept aside as likely harmless.
        // a thin strip along the rim of a much larger picture is its frame or the line between two panels, not a copy
        var bw = m.box[2] - m.box[0], bh = m.box[3] - m.box[1], pw = job.pics[i].width, ph = job.pics[i].height;
        if (m.kind === "copy" && !m.boxed && ((bw > 4 * bh && bh < 0.3 * ph && (m.box[1] < 0.06 * ph || m.box[3] > 0.94 * ph)) || (bh > 4 * bw && bw < 0.3 * pw && (m.box[0] < 0.06 * pw || m.box[2] > 0.94 * pw)))) m.kind = "print";
        if (m.kind === "copy" && !m.boxed && !m.direct && m.area < 1e4 && !(m.points >= 40) && (m.area < 4000 || m.r < (m.points >= 8 ? 0.996 : 0.999))) m.kind = "alike";
        out.push(m);
      });
    }
    // the same thing at the same spot near the top or bottom of two PDF pages is a running header
    function header(m, i, j) {
      var P = job.pages; if (!P || !P[i] || !P[j] || i === j) return false;
      var y = P[i].top + m.box[1] / prep(i).ky * P[i].scale, q = mapBox(m.T, m.box), y2 = P[j].top + q[1] / prep(j).ky * P[j].scale, x = P[i].left + m.box[0] / prep(i).kx * P[i].scale, x2 = P[j].left + q[0] / prep(j).kx * P[j].scale;
      return Math.abs(y - y2) < 0.01 && Math.abs(x - x2) < 0.01 && (y < 0.12 || y > 0.88);
    }
    var todo = [], i, j;
    if (boxes.length) boxes.forEach(function (b) { for (var k = 0; k < N; k++) todo.push([b.pic, k, b.box]); });
    else for (i = 0; i < N; i++) for (j = i; j < N; j++) todo.push([i, j, null]);
    todo.forEach(function (t, k) {
      if (job.share && k % job.share[1] !== job.share[0]) return;        // several workers split the comparisons between them
      var tag = todo.length > 1 ? " (" + (k + 1) + " of " + todo.length + ")" : "", self = t[0] === t[1], found = [], ms = [];
      if (t[2]) {
        var a = prep(t[0]), b = prep(t[1]), q = [t[2][0] * a.kx, t[2][1] * a.ky, t[2][2] * a.kx, t[2][3] * a.ky];
        say("Comparing the boxed area" + tag);
        // keypoints first (any angle, any stretch), then direct comparison
        var FA = feats(t[0]).F, FB = feats(t[1]), keep = [];
        for (i = 0; i < FA.n; i++) if (FA.x[i] > q[0] && FA.x[i] < q[2] && FA.y[i] > q[1] && FA.y[i] < q[3]) keep.push(i);
        var sub = pick(FA, keep);
        match(sub, FB.F, self, false, ms); match(sub, FB.M, self, true, ms);
        accept(ms, a.g, b.g, self, found, 4);
        found = found.filter(function (m) { return overlap(m.box, q) > 0.5; });
        var more = []; hunt(a.g, q, b.g, self, more);
        more.forEach(function (m) { if (!found.some(function (f) { return overlap(mapBox(f.T, f.box), mapBox(m.T, m.box)) > 0.4; })) found.push(m); });
      } else {
        say("Comparing" + tag);
        var x = feats(t[0]), y = feats(t[1]);
        // With many panels, most pairs share nothing. A third of the keypoints is enough to tell: no match among them, no full comparison.
        var skip = false;
        if (!self && N > 6 && job.quick !== false && x.F.n > 90) {
          if (!x.T3) { var ix = []; for (var q3 = 0; q3 < x.F.n; q3 += 3) ix.push(q3); x.T3 = pick(x.F, ix); }
          var few = []; match(x.T3, y.F, false, false, few); match(x.T3, y.M, false, true, few); skip = few.length < (job.quickMin || 2);
        }
        if (!skip) { match(x.F, y.F, self, false, ms); match(x.F, y.M, self, true, ms); }
        accept(ms, x.g, y.g, self, found, 5);
        if (job.debug) say("dbg " + t[0] + "," + t[1] + " F " + x.F.n + " " + y.F.n + " ms " + ms.length + " found " + found.length + " skip " + skip);
        if (!found.length && N < 3) stretched(ms, x, y, self, found, say);
        if (!found.length && !self && job.direct === true) direct(x.g, y.g, found);
        found.sort(function (p, q) { return q.area - p.area; });
        found = found.slice(0, 12).filter(function (m) { return !header(m, t[0], t[1]); });
      }
      // pieces of one and the same overlap (same two pictures, same fit) are one result
      if (!t[2] && found.length > 1) {
        var merged = [];
        found.forEach(function (m) {
          var w = Math.max(m.box[2] - m.box[0], m.box[3] - m.box[1]);
          var twin = merged.filter(function (o) {
            var far = 0; [[o.box[0], o.box[1]], [o.box[2], o.box[3]], [m.box[0], m.box[1]], [m.box[2], m.box[3]]].forEach(function (c) { far = Math.max(far, Math.hypot(o.T[0] * c[0] + o.T[1] * c[1] + o.T[2] - m.T[0] * c[0] - m.T[1] * c[1] - m.T[2], o.T[3] * c[0] + o.T[4] * c[1] + o.T[5] - m.T[3] * c[0] - m.T[4] * c[1] - m.T[5])); });
            return far < Math.max(4, 0.04 * w);
          })[0];
          if (!twin) return merged.push(m);
          twin.box = [Math.min(twin.box[0], m.box[0]), Math.min(twin.box[1], m.box[1]), Math.max(twin.box[2], m.box[2]), Math.max(twin.box[3], m.box[3])];
          twin.r = (twin.r * twin.area + m.r * m.area) / (twin.area + m.area); twin.area += m.area; twin.points += m.points;
        });
        found = merged;
      }
      var had = out.length;
      done(found, t[0], t[1]);
      if (out.length > had) say(null, out);          // so a long search can be stopped early
    });
    out.sort(function (p, q) { return (q.kind === "copy") - (p.kind === "copy") || (boxes.length ? q.r - p.r : q.area - p.area); });
    return { matches: out.slice(0, job.limit || 40) };
  }
  function pick(F, ix) {
    var n = ix.length, G = { n: n, x: new Float32Array(n), y: new Float32Array(n), s: new Float32Array(n), t: new Float32Array(n), d: new Float32Array(n * 128) };
    ix.forEach(function (i, k) { G.x[k] = F.x[i]; G.y[k] = F.y[i]; G.s[k] = F.s[i]; G.t[k] = F.t[i]; G.d.set(F.d.subarray(i * 128, i * 128 + 128), k * 128); });
    return G;
  }
  // strongly stretched copies: compare with squashed versions of the image
  function stretched(ms, x, y, single, found, say) {
    var B = y.g, more = ms.slice();
    more.forEach(function (m) { m.dead = false; });
    [[0, 0.6], [1, 0.6]].forEach(function (q) {
      var s = squash(B, q[0], q[1]), part = [], sm = null;
      if (B.mask) { sm = new Uint8Array(s.img.w * s.img.h); for (var v = 0; v < s.img.h; v++) for (var u = 0; u < s.img.w; u++) sm[v * s.img.w + u] = B.mask[Math.min(B.h - 1, v * s.fy | 0) * B.w + Math.min(B.w - 1, u * s.fx | 0)]; }
      say("Looking for stretched copies");
      var F = sift(s.img, 2500, sm);
      match(x.F, F, false, false, part); match(x.F, mirror(F), false, true, part);
      part.forEach(function (m) {     // squashed coordinates -> B
        var T = m.T; m.bx = (m.bx + 0.5) * s.fx - 0.5; m.by = (m.by + 0.5) * s.fy - 0.5;
        m.T = [T[0] * s.fx, T[1] * s.fx, 0, T[3] * s.fy, T[4] * s.fy, 0];
        m.T[2] = m.bx - m.T[0] * m.ax - m.T[1] * m.ay; m.T[5] = m.by - m.T[3] * m.ax - m.T[4] * m.ay;
        if (!single || Math.hypot(m.bx - m.ax, m.by - m.ay) > 16) more.push(m);
      });
    });
    accept(more, x.g, B, single, found, 5);
  }

  return { run: run, invert: invert, describe: describe, mapBox: mapBox, panels: panels, toGray: toGray, splices: splices, ink: ink };
}
if (typeof module !== "undefined") module.exports = OverlapEngine;
