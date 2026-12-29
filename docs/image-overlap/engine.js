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
    function pure(j) { var a = p[j], b = p[j + 1], c = p[j + 2]; return (a > 232 || a < 24) && (b > 232 || b < 24) && (c > 232 || c < 24); }
    for (y = 2; y < h - 2; y++) for (x = 2; x < w - 2; x++) {
      i = y * w + x; if (!pure(i * 4)) continue;
      var v = d[i], j = i * 4;
      for (k = 0; k < 4; k++) {
        var o = [2, -2, 2 * w, -2 * w][k], q = (i + o) * 4;
        if (Math.max(Math.abs(p[q] - p[j]), Math.abs(p[q + 1] - p[j + 1]), Math.abs(p[q + 2] - p[j + 2])) > 85) { hot[i] = 1; break; }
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
    if (!(boxes && boxes.length)) out = out.filter(function (s) { return s.full >= 0.62 && s.strength >= 0.42; });
    var keep = [];                       // one seam can show up in neighboring columns
    out.forEach(function (s) {
      if (!keep.some(function (k) { return k.turned === s.turned && Math.abs(k.at - s.at) < 8 && Math.min(k.to, s.to) - Math.max(k.from, s.from) > 0.2 * Math.min(k.to - k.from, s.to - s.from); })) keep.push(s);
    });
    return keep;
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
    function peaks(P,A,B,self,top){
      var W=P.W,H=P.H,least=Math.max(700,0.2*Math.min(A.n,B.n)),v=[],n=P.re.length,Z=new Float32Array(n),i,s=0,c=0;
      for(i=0;i<n;i++)if(P.im[i]>least){Z[i]=P.re[i]/Math.sqrt(P.im[i]);if((i%5)===0)v.push(Math.abs(Z[i]))}
      if(v.length<200)return[];v.sort(function(a,b){return a-b});var sd=v[v.length>>1]*1.4826,out=[];
      for(i=0;i<n;i++){if(Z[i]<5*sd)continue;var x=i%W,y=(i/W)|0,ok=true;for(var dy=-1;dy<=1&&ok;dy++)for(var dx=-1;dx<=1;dx++){var q=((y+dy+H)%H)*W+(x+dx+W)%W;if(Z[q]>Z[i]){ok=false;break}}
        if(!ok)continue;
        // a real copy fits in one place; streaks and frames fit just as well a few pixels further along
        for(var dd=5;dd<=11&&ok;dd+=3)[[dd,0],[-dd,0],[0,dd],[0,-dd]].forEach(function(o){if(Z[((y+o[1]+H)%H)*W+(x+o[0]+W)%W]>0.6*Z[i])ok=false});
        if(!ok)continue;var sx=x>W/2?x-W:x,sy=y>H/2?y-H:y;if(self&&(sy<0||(sy===0&&sx<0)||Math.abs(sx)+Math.abs(sy)<24))continue;out.push({sx:sx,sy:sy,z:Z[i]/sd,r:P.re[i]/P.im[i],n:P.im[i]})}
      return out.sort(function(a,b){return b.z-a.z}).slice(0,top||3)}

    function pick(g, max) {              // working copy
      var k = Math.min(1, max / Math.max(g.w, g.h)); return k < 1 ? shrink(g, Math.round(g.w * k), Math.round(g.h * k)) : g;
    }
    function fit(a, b, top, self) { var W = pow2(Math.max(a.w, b.w) * 1.02), H = pow2(Math.max(a.h, b.h) * 1.02); return peaks(corr(sp(a, W, H), sp(b, W, H)), a, b, self, top || 1); }
    function sp(a, W, H) { var k = W + "x" + H; a.sp = a.sp || {}; return a.sp[k] || (a.sp[k] = spec(a, W, H)); }
    // different file sizes: coarse search on the blotches, then finer steps on the grain
    function ratio(A, B, known) {
      var best = null, k, f = Math.min(1, 120 / Math.min(A.w, A.h), 240 / Math.max(A.w, A.h)), a = flatten(shrink(A, Math.round(A.w * f), Math.round(A.h * f)), 0.9, 7, 0.2), C = [];
      function at(k) { var w = Math.round(B.w * k * f), h = Math.round(B.h * k * f); if (Math.min(w, h) < 40 || Math.max(w, h) > 500) return; var b = flatten(shrink(B, w, h), 0.9, 7, 0.2), p = fit(a, b); if (p[0]) C.push({ k: k, z: p[0].z }); }
      if (known) C = known.map(function (k) { return { k: k, z: 99 }; });
      else { for (k = 0.3; k < 3.4; k *= 1.02) at(k); C.sort(function (p, q) { return q.z - p.z; }); C = C.filter(function (c) { return c.z > 5.5; }).slice(0, 3); }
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
      var can = 0, hit = 0, rs = 0, rn = 0, box = [1e9, 1e9, -1, -1], keep = new Uint8Array(n), near = function (i) { return M[i] > 5 && Math.abs(t[i] - top) < 32; };
      for (i = 0; i < n; i++) {                // connected pieces of at least 15 cells
        if (near(i)) can++;
        if (!c.on[i] || lab[i] || (M[i] > 5 && !near(i))) continue;
        var st = [i], all = []; lab[i] = 1;
        while (st.length) { var j = st.pop(); all.push(j); [j - 1, j + 1, j - c.w, j + c.w].forEach(function (u) { if (u >= 0 && u < n && c.on[u] && !lab[u] && (M[u] <= 5 || near(u))) { lab[u] = 1; st.push(u); } }); }
        if (all.length >= 15) all.forEach(function (u) { keep[u] = 1; if (near(u)) { hit++; rs += P[u]; rn += M[u]; } x = (u % c.w) * c.st; y = ((u / c.w) | 0) * c.st; box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x + c.st), Math.max(box[3], y + c.st)]; });
      }
      var hug = widen(M.map(function (v) { return v < 8 ? 1 : 0; }), c.w, c.h, 2), deep = 0, kept = 0; for (i = 0; i < n; i++) if (keep[i] && M[i] > 5) { kept++; if (!hug[i]) deep++; }
      if (rn < 600 || hit < 40) return null;
      return { deep: deep / (kept || 1), sx: w.sx, sy: w.sy, box: box, share: hit / can, r: rs / rn, cells: { on: keep, w: c.w, h: c.h, st: c.st } };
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
    var todo = [], i, j;
    for (i = 0; i < N; i++) for (j = 0; j < N; j++) if (boxes.length ? P[i].boxed && (i !== j || true) && !(P[j].boxed && j < i) : j >= i) todo.push([i, j]);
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
      if (!best && !self && differ && !A.boxed) {
        var key = [A.g.w, A.g.h, B.g.w, B.g.h].join(), R = null;
        if (known[key]) R = Grain.ratio(A.g, B.g, known[key]);
        if (!(R && R.p.z > 8.5) && (tries[key] = (tries[key] || 0) + 1) <= (N > 8 ? 2 : 6)) { say("Trying different sizes" + (todo.length > 1 ? " (" + (n + 1) + " of " + todo.length + ")" : "")); R = Grain.ratio(A.g, B.g); }
        if (R && R.p.z > 9) { best = { p: R.p, a: R.a, b: R.b, k: R.k, fx: 0, fy: 0, scaled: true }; known[key] = [R.k]; }
      }
      if (!best) return;
      var w = Grain.where(best.a, best.b, best.p); if (!w || !w.box) return;
      w = Grain.film(best.a, best.b, w); if (!w || (self && w.deep < 0.45)) return;     // ripples along panel edges repeat too
      var lv = Grain.levels(best.a, best.b, w);
      if (Math.min(lv[0][1] - lv[0][0], lv[1][1] - lv[1][0]) < 5.5) return;      // solid gray, such as bars in a plot
      // A canvas -> A working -> offset (and mirror) -> B working -> B canvas
      var ka = best.a.w / job.pics[t[0]].width, la = best.a.h / job.pics[t[0]].height, kb = best.b.w / job.pics[t[1]].width, lb = best.b.h / job.pics[t[1]].height;
      var T = best.fx ? [-ka / kb, 0, (best.b.w - w.sx) / kb, 0, 0, 0] : [ka / kb, 0, w.sx / kb, 0, 0, 0];
      T[4] = best.fy ? -la / lb : la / lb; T[5] = best.fy ? (best.b.h - w.sy) / lb : w.sy / lb;
      var ca = tint(job.pics[t[0]], w.cells, ka, la, null), cb = tint(job.pics[t[1]], w.cells, ka, la, T);
      // colored or dark, in one figure: usually the channels of one microscope field
      var field = self ? Math.max(ca.c, cb.c) > 12 || Math.min(ca.v, cb.v) < 60 : Math.hypot(ca.r - cb.r, ca.b - cb.b) > 14;
      out.push({ kind: field ? "field" : "background", a: t[0], b: t[1], T: T, box: [w.box[0] / ka, w.box[1] / la, w.box[2] / ka, w.box[3] / la], z: best.p.z, r: w.r, share: w.share, how: describe(T), gain: 1, bias: 0, la: lv[0], lb: lv[1], cells: { on: w.cells.on, w: w.cells.w, h: w.cells.h, sx: w.cells.st / ka, sy: w.cells.st / la }, area: 0 });
      say(null, tree(out, N));
    });
    return { matches: tree(out, N), blank: P.filter(function (p) { return p.f.n < 0.03 * p.f.z.length || p.f.n < 700; }).length };
  }
  // mean brightness and color of the shared cells
  function tint(p, c, ka, la, T) {
    var v = 0, k = 0, r = 0, b = 0, n = 0;
    for (var i = 0; i < c.on.length; i++) { if (!c.on[i]) continue; var x = (i % c.w + 0.5) * c.st / ka, y = (((i / c.w) | 0) + 0.5) * c.st / la; if (T) { var q = T[0] * x + T[1] * y + T[2]; y = T[3] * x + T[4] * y + T[5]; x = q; } x = Math.round(x); y = Math.round(y); if (x < 0 || y < 0 || x >= p.width || y >= p.height) continue; var o = (y * p.width + x) * 4, d = p.data, m = (d[o] + d[o + 1] + d[o + 2]) / 3; v += m; k += Math.max(d[o], d[o + 1], d[o + 2]) - Math.min(d[o], d[o + 1], d[o + 2]); r += d[o] - m; b += d[o + 2] - m; n++; }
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
      var soft = softBands(g, m, w, h, t);
      out.push({ film: all / (film || 1), bands: soft, tone: t, key: +key, area: area, big: big, same: same, solid: solid, rim: rim, all: all, blocks: blocks, kinds: Object.keys(kinds).filter(function (k) { return kinds[k] > 0.12 * area; }).length, sd: sd, mask: m });
    });
    // when someone boxes an area, a large flat fill is enough
    out = out.filter(function (q) { var r = q.key >> 16, u = (q.key >> 8) & 255, b = q.key & 255; return Math.max(r, u, b) - Math.min(r, u, b) <= 14 && q.tone > 30 && q.tone < 241 && q.solid >= 0.6 * q.area && q.kinds < 3 && q.blocks < 1.6 * q.area && (only || (film < 400 || q.film >= 0.18) && (q.same >= 60 && q.same >= 0.23 * q.rim || q.bands > 0)); });
    if (!out.length) return null;
    out.sort(function (p, q) { return q.area - p.area; });
    // the 5 x 5 window trims two pixels all around; put them back where the value agrees
    var all = new Uint8Array(n), box = [w, h, 0, 0], total = 0, wide;
    out.forEach(function (q) { wide = widen(q.mask, w, h, 2); for (i = 0; i < n; i++) if (wide[i] && Math.abs(g[i] - q.tone) <= 1) all[i] = 1; });
    for (i = 0; i < n; i++) if (all[i]) { total++; x = i % w; y = (i / w) | 0; if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (x >= box[2]) box[2] = x + 1; if (y >= box[3]) box[3] = y + 1; }
    return { kind: "paint", mask: all, w: w, h: h, box: box, share: total / n, area: total, tones: out.map(function (q) { return q.tone; }), sd: out[0].same > 60 ? out[0].sd : 0 };
  }
  // soft-edged dark bands that sit inside the flat area; print has hard edges
  function softBands(g, m, w, h, t) {
    var n = w * h, dark = new Uint8Array(n), i, x, y, seen = new Uint8Array(n), hits = []; for (i = 0; i < n; i++) dark[i] = g[i] < t - 45 ? 1 : 0; dark = opened(dark, w, h, 1);
    for (i = 0; i < n; i++) {
      if (!dark[i] || seen[i]) continue;
      var st = [i], c = [w, h, 0, 0], low = 255, k = 0; seen[i] = 1;
      while (st.length) { var u = st.pop(); k++; x = u % w; y = (u / w) | 0; if (g[u] < low) low = g[u]; if (x < c[0]) c[0] = x; if (y < c[1]) c[1] = y; if (x > c[2]) c[2] = x; if (y > c[3]) c[3] = y;
        if (x && dark[u - 1] && !seen[u - 1]) { seen[u - 1] = 1; st.push(u - 1); } if (x < w - 1 && dark[u + 1] && !seen[u + 1]) { seen[u + 1] = 1; st.push(u + 1); } if (y && dark[u - w] && !seen[u - w]) { seen[u - w] = 1; st.push(u - w); } if (y < h - 1 && dark[u + w] && !seen[u + w]) { seen[u + w] = 1; st.push(u + w); } }
      var bw = c[2] - c[0] + 1, bh = c[3] - c[1] + 1; if (k < 45 || bw < 12 || bh < 4 || bw > 0.6 * w && bw > 400 || k < 0.4 * bw * bh) continue;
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

  /* ---------- the whole job ----------
     job = { pics: [ImageData], boxes: [{ pic, box }], panels: bool, mode: "copies" | "blots" | "backgrounds" | "splices" }
     Coordinates go in and come out in canvas pixels of the pictures as given. */
  var WORK = 1600;
  function run(job, say) {
    say = say || function () {};
    var N = job.pics.length, boxes = job.boxes || [], out = [], pre = [];
    if (job.mode === "blots") {          // everything that applies to a blot, one after the other
      var got = [], sub = function (mode) { return run({ pics: job.pics, boxes: boxes, mode: mode }, function (t, m) { if (m) say(null, got.concat(m)); else say(t); }); };
      var bg = backgrounds(job, function (t, m) { say(t, m); }); got = bg.matches.slice();
      job.pics.forEach(function (p, i) {
        var mine = boxes.filter(function (b) { return b.pic === i; }); if (boxes.length && !mine.length) return;
        say("Looking for painted areas" + (N > 1 ? " in picture " + (i + 1) + " of " + N : ""));
        var q = painted(p, mine.length ? mine.map(function (b) { return b.box; }) : null); if (q) { q.pic = i; got.push(q); say(null, got); }
      });
      return { matches: got.concat(sub("splices").matches), blank: bg.blank };
    }
    if (job.mode === "backgrounds") return backgrounds(job, say);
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
      if (k < 1) { var w = Math.round(g.w * k), h = Math.round(g.h * k); var full = g; g = resize(blur(g, 0.45 / k), w, h); g.rgb = shrink(full, w, h); }
      if (job.panels !== false) g.mask = panels(g);
      return (pre[i] = { g: g, kx: g.w / job.pics[i].width, ky: g.h / job.pics[i].height, F: null, M: null });
    }
    function feats(i) {
      var p = prep(i);
      if (!p.F) { say("Reading picture " + (i + 1) + " of " + N); p.F = sift(p.g, N > 6 ? 2000 : N > 3 ? 3000 : 5000, p.g.mask); p.M = mirror(p.F); }
      return p;
    }
    // Most repeats in a figure are there for ordinary reasons. Sort them out.
    //   print: text, frames, or plots   channels: one field shown in different colors   inset: a magnified part
    function sort(m, a, b, self) {
      var KA = ink(a), KB = ink(b), T = m.T, x0 = m.box[0], y0 = m.box[1], w = m.box[2] - x0, h = m.box[3] - y0, st = Math.max(1, Math.floor(Math.sqrt(w * h / 40000))), n = 0, all = 0;
      var tile = Math.max(6, 3 * st), wide = Math.ceil(w / tile) + 1, C3 = {}, even = 0, L = levels(a, b, T, 1), cell = Math.max(10, Math.round(Math.min(w, h) / 12)), cols = Math.ceil(w / cell), C = {};
      for (var y = y0; y < m.box[3]; y += st) for (var x = x0; x < m.box[2]; x += st) {
        var X = Math.round(T[0] * x + T[1] * y + T[2]), Y = Math.round(T[3] * x + T[4] * y + T[5]);
        if (X < 0 || Y < 0 || X >= b.w || Y >= b.h) continue;
        var p = (y | 0) * a.w + (x | 0), q = Y * b.w + X; all++;
        if (KA[p] || KB[q]) continue;
        n++;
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
      if (odd < 0.86) return "channels";
      var how = describe(T);
      if (self && !how.flip && how.stretch < 1.06 && (how.scale > 1.6 || how.scale < 0.625)) return "inset";
      return "copy";
    }
    function done(list, i, j) {      // working pixels (centers at whole numbers) -> canvas pixels of the originals
      var a = prep(i), b = prep(j);
      list.forEach(function (m) {
        m.kind = m.boxed ? "copy" : sort(m, a.g, b.g, i === j);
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
    out.sort(function (p, q) { return (q.kind === "copy") - (p.kind === "copy") || (boxes.length ? q.r - p.r : q.area - p.area); });
    return { matches: out.slice(0, 40) };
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
