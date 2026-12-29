/* Image Overlap Finder: the matching engine (no dependencies).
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
    return { w: img.width, h: img.height, d: d };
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
      bd.fill(9); bi.fill(-1);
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
    var R = regionAt(A, B, T, inl, 0.92, 7);
    if (!R || R.n < 60) R = regionAt(A, B, T, inl, 0.78, 7);
    // mostly disagreement inside the outline: it has spilled into neighboring panels
    if (R && R.agree < 0.65) { var t = regionAt(A, B, T, inl, 0.92, 2); if (t && t.n >= 60 && t.agree > R.agree) R = t; }
    return R;
  }
  function regionAt(A, B, T, inl, cut, gap) {
    var x0 = 1e9, y0 = 1e9, x1 = 0, y1 = 0, pad = 60;
    inl.forEach(function (m) { x0 = Math.min(x0, m.ax); y0 = Math.min(y0, m.ay); x1 = Math.max(x1, m.ax); y1 = Math.max(y1, m.ay); });
    for (;;) {
      var a = Math.max(0, Math.floor(x0 - pad)), b = Math.max(0, Math.floor(y0 - pad)), c = Math.min(A.w, Math.ceil(x1 + pad)), d = Math.min(A.h, Math.ceil(y1 + pad));
      var R = regionIn(A, B, T, inl, cut, gap, a, b, c - a, d - b);
      if (!R) return null;
      var q = R.box, hit = (a > 0 && q[0] < a + 30) || (b > 0 && q[1] < b + 30) || (c < A.w && q[2] > c - 30) || (d < A.h && q[3] > d - 30);
      if (!hit) return R;
      pad = pad * 2 + 60;
    }
  }
  function regionIn(A0, B, T, inl, cut, gap, ox, oy, w, h) {
    var A = { w: w, h: h, d: new Float32Array(w * h) };
    for (var yy = 0; yy < h; yy++) A.d.set(A0.d.subarray((yy + oy) * A0.w + ox, (yy + oy) * A0.w + ox + w), yy * w);
    var W = warp(B, T, ox, oy, w, h), n = (w + 1) * (h + 1), R = 9, ST = 3;
    var I = [0, 0, 0, 0, 0, 0].map(function () { return new Float64Array(n); });
    for (var y = 0; y < h; y++) {
      var r = [0, 0, 0, 0, 0, 0];
      for (var x = 0; x < w; x++) {
        var i = y * w + x, a = A.d[i], b = W.d[i];
        if (W.ok[i]) { r[0]++; r[1] += a; r[2] += b; r[3] += a * a; r[4] += b * b; r[5] += a * b; }
        for (var k = 0; k < 6; k++) I[k][(y + 1) * (w + 1) + x + 1] = I[k][y * (w + 1) + x + 1] + r[k];
      }
    }
    var gw = Math.floor(w / ST), gh = Math.floor(h / ST), pass = new Uint8Array(gw * gh), busy = new Uint8Array(gw * gh), va2 = new Float32Array(gw * gh), s = new Float64Array(6);
    for (var gy = 0; gy < gh; gy++) for (var gx = 0; gx < gw; gx++) {
      var cx = gx * ST + 1, cy = gy * ST + 1;
      if (!W.ok[cy * w + cx]) continue;
      if (A0.mask && !A0.mask[(cy + oy) * A0.w + cx + ox]) continue;
      if (B.mask) { var U = cx + ox, V = cy + oy; if (!B.mask[Math.round(T[3] * U + T[4] * V + T[5]) * B.w + Math.round(T[0] * U + T[1] * V + T[2])]) continue; }
      var xa = Math.max(0, cx - R), xb = Math.min(w, cx + R + 1), ya = Math.max(0, cy - R), yb = Math.min(h, cy + R + 1);
      for (k = 0; k < 6; k++) s[k] = I[k][yb * (w + 1) + xb] - I[k][ya * (w + 1) + xb] - I[k][yb * (w + 1) + xa] + I[k][ya * (w + 1) + xa];
      if (s[0] < 0.4 * (xb - xa) * (yb - ya)) continue;
      var va = s[3] / s[0] - s[1] * s[1] / s[0] / s[0], vb = s[4] / s[0] - s[2] * s[2] / s[0] / s[0], co = s[5] / s[0] - s[1] * s[2] / s[0] / s[0];
      if (va > 9 || vb > 9) { busy[gy * gw + gx] = 1; va2[gy * gw + gx] = Math.max(va, vb); }
      if (va > 2 && vb > 2 && co > cut * Math.sqrt(va * vb)) pass[gy * gw + gx] = 1;
    }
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
      pts: pts.map(function (p) { return ((p / w | 0) + oy) * A0.w + p % w + ox; }),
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
    var k = Math.round(sigma * 5) / 5; g.soft = g.soft || {};
    if (!g.soft[k]) { if (Object.keys(g.soft).length > 5) g.soft = {}; g.soft[k] = blur(g, k); }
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
    var mask = panels(g), list = mask ? mask.boxes : [[0, 0, g.w, g.h]], out = [];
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
      [0, 1].forEach(function (turned) { [0, 1, 2].forEach(function (soft) { seams(g, b, turned, soft, out); }); });
    });
    out.sort(function (p, q) { return q.score - p.score; });
    // one seam can show up at both scales or in neighboring columns
    var keep = [];
    out.forEach(function (s) {
      if (!keep.some(function (k) { return k.turned === s.turned && Math.abs(k.at - s.at) < 6 && Math.min(k.to, s.to) - Math.max(k.from, s.from) > 0.2 * Math.min(k.to - k.from, s.to - s.from); })) keep.push(s);
    });
    return keep;
  }
  function seams(g, b, turned, h, out) {
    var W = turned ? b[3] - b[1] : b[2] - b[0], H = turned ? b[2] - b[0] : b[3] - b[1], x, y, k;
    if (W < 40 || H < 14) return;
    var I = new Float32Array(W * H);
    for (y = 0; y < H; y++) for (x = 0; x < W; x++) I[y * W + x] = turned ? g.d[(b[1] + x) * g.w + b[0] + y] : g.d[(b[1] + y) * g.w + b[0] + x];
    var m = Math.max(8, Math.min(24, Math.round(0.03 * W))), U = new Float32Array(W * H), V = new Float32Array(W * H), E = new Float32Array(W), D = new Float32Array(W), P = new Float64Array(W + 1), R = 18;
    // h = 0, 1: one pixel against the next. h = 2: averages of four pixels, for grainy images
    var wide = h === 2, near = wide ? 9 : 3 + 2 * h, Q = new Float64Array(W + 1); if (wide) h = 0;
    for (y = 0; y < H; y++) {
      var o = y * W; E.fill(0);
      if (wide) {
        for (x = 0; x < W; x++) Q[x + 1] = Q[x] + I[o + x];
        for (x = 8; x < W - 8; x++) E[x] = Math.abs(D[x] = (Q[x + 4] - 2 * Q[x] + Q[x - 4]) / 4 - (Q[x] - 2 * Q[x - 4] + Q[x - 8] + Q[x + 8] - 2 * Q[x + 4] + Q[x]) / 8);
      } else
      for (x = 2 + 3 * h; x < W - 1 - 3 * h; x++)
        E[x] = Math.abs(D[x] = I[o + x + h] - I[o + x - 1 - h] - (I[o + x - 1 - h] - I[o + x - 2 - 3 * h] + I[o + x + 1 + 3 * h] - I[o + x + h]) / 2);
      for (x = 0; x < W; x++) P[x + 1] = P[x] + E[x];
      for (x = m; x < W - m; x++) {
        var l0 = Math.max(0, x - R), l1 = Math.max(0, x - near), r0 = Math.min(W, x + near + 1), r1 = Math.min(W, x + R + 1);
        var base = (P[l1] - P[l0] + P[r1] - P[r0]) / Math.max(1, l1 - l0 + r1 - r0);
        U[o + x] = Math.max(-0.8, Math.min(1.5, E[x] / (base + 0.8) - 1.6)); V[o + x] = Math.max(-2, Math.min(2, D[x] / (base + 0.8)));
      }
    }
    // three readings: big jumps of any kind, then steps that go the same way in every row
    (wide ? [1, -1] : [0, 1, -1]).forEach(function (sign) {
    // best run of rows in every column
    var S = new Float32Array(W), A = new Int32Array(W), Z = new Int32Array(W), ref = [];
    for (x = m; x < W - m; x++) {
      var c = 0, st = 0;
      for (y = 0; y < H; y++) { if (c <= 0) { c = 0; st = y; } c += sign ? Math.max(-1.6, sign * V[y * W + x] - 0.8) : U[y * W + x]; if (c > S[x]) { S[x] = c; A[x] = st; Z[x] = y + 1; } }
      ref.push(S[x]);
    }
    ref.sort(function (p, q) { return p - q; });
    var med = ref[ref.length >> 1], hi = ref[Math.floor(ref.length * 0.9)], least = Math.max(14, 0.22 * H);
    for (x = m; x < W - m; x++) {
      var len = Z[x] - A[x], s = S[x];
      if (len < least || s < 36 || (len < 60 && len < 0.85 * H) || s < 0.33 * len || s < 3 * hi || s < med + 9) continue;
      for (k = -3; k <= 3; k++) if (S[x + k] > s || (k < 0 && S[x + k] === s)) break;
      if (k <= 3) continue;
      // JPEG blocks: a seam must beat its neighbors on the same 8-pixel grid
      var grid = 0, gn = 0; for (k = -4; k <= 4; k++) if (k && x + 8 * k >= m && x + 8 * k < W - m) { grid += S[x + 8 * k]; gn++; }
      if (gn && s < 2.5 * grid / gn) continue;
      if (sign && !cliff(I, W, x, h, A[x], Z[x])) continue;
      if (border(I, W, H, x, A[x], Z[x])) continue;
      var at = (turned ? b[1] : b[0]) + x, off = turned ? b[0] : b[1];
      out.push({ turned: turned, at: at, from: off + A[x], to: off + Z[x], score: s, strength: s / len, box: b.slice(0, 4), full: len / H });
    }
    });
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

  /* ---------- the whole job ----------
     job = { pics: [ImageData], boxes: [{ pic, box }], panels: bool, mode: "copies" | "splices" }
     Coordinates go in and come out in canvas pixels of the pictures as given. */
  var WORK = 1600;
  function run(job, say) {
    say = say || function () {};
    var N = job.pics.length, boxes = job.boxes || [], out = [], pre = [];
    if (job.mode === "splices") {
      job.pics.forEach(function (p, i) {
        var mine = boxes.filter(function (b) { return b.pic === i; });
        if (boxes.length && !mine.length) return;
        say("Looking for seams" + (N > 1 ? " in picture " + (i + 1) + " of " + N : ""));
        splices(toGray(p), mine.map(function (b) { return b.box; })).slice(0, 10).forEach(function (s) { s.pic = i; out.push(s); });
      });
      out.sort(function (p, q) { return q.score - p.score; });
      return { matches: out.slice(0, 24) };
    }
    function prep(i) {
      if (pre[i]) return pre[i];
      var g = toGray(job.pics[i]), k = Math.min(1, WORK / Math.max(g.w, g.h));
      if (k < 1) { var w = Math.round(g.w * k), h = Math.round(g.h * k); g = resize(blur(g, 0.45 / k), w, h); }
      if (job.panels !== false) g.mask = panels(g);
      return (pre[i] = { g: g, kx: g.w / job.pics[i].width, ky: g.h / job.pics[i].height, F: null, M: null });
    }
    function feats(i) {
      var p = prep(i);
      if (!p.F) { say("Reading picture " + (i + 1) + " of " + N); p.F = sift(p.g, N > 6 ? 2000 : N > 3 ? 3000 : 5000, p.g.mask); p.M = mirror(p.F); }
      return p;
    }
    function done(list, i, j) {      // working pixels (centers at whole numbers) -> canvas pixels of the originals
      var a = prep(i), b = prep(j);
      list.forEach(function (m) {
        var T = m.T, c = T[2] + 0.5 - 0.5 * (T[0] + T[1]), f = T[5] + 0.5 - 0.5 * (T[3] + T[4]);
        m.T = [T[0] * a.kx / b.kx, T[1] * a.ky / b.kx, c / b.kx, T[3] * a.kx / b.ky, T[4] * a.ky / b.ky, f / b.ky];
        m.box = [m.box[0] / a.kx, m.box[1] / a.ky, m.box[2] / a.kx, m.box[3] / a.ky];
        m.how = describe(m.T); m.a = i; m.b = j; m.area /= a.kx * a.ky; out.push(m);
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
        match(x.F, y.F, self, false, ms); match(x.F, y.M, self, true, ms);
        accept(ms, x.g, y.g, self, found, 5);
        if (!found.length && N < 3) stretched(ms, x, y, self, found, say);
        found.sort(function (p, q) { return q.area - p.area; });
        found = found.slice(0, 12).filter(function (m) { return !header(m, t[0], t[1]); });
      }
      var had = out.length;
      done(found, t[0], t[1]);
      if (out.length > had) say(null, out);          // so a long search can be stopped early
    });
    out.sort(function (p, q) { return boxes.length ? q.r - p.r : q.area - p.area; });
    return { matches: out.slice(0, 24) };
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

  return { run: run, invert: invert, describe: describe, mapBox: mapBox, panels: panels, toGray: toGray, splices: splices };
}
if (typeof module !== "undefined") module.exports = OverlapEngine;
