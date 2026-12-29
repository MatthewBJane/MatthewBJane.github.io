/* Image Overlap Finder (image-overlap.qmd): page, animation, and GIF export.
   The matching is in engine.js (run in a Web Worker), the GIF writer in gif.js. */
(function () {
  "use strict";
  var app = document.getElementById("io-app");
  if (!app) return;
  var MAX = 1600, $ = function (s) { return app.querySelector(s); }, engine = OverlapEngine();
  var pics = [null, null], worker = null, found = [], cur = 0, scene = null, playing = false, clock = 0, last = 0, raf = 0;
  var opt = { mode: "subtract", whole: true, zoom: true, level: true, panels: true };
  var canvas = $(".io-canvas"), ctx = canvas.getContext("2d"), still = matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- loading ---------- */
  function newCanvas(w, h) { var c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  function toPic(src, w, h, name) {
    var s = Math.min(1, MAX / Math.max(w, h)), c = newCanvas(w * s, h * s), g = c.getContext("2d", { willReadFrequently: true });
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.imageSmoothingQuality = "high"; g.drawImage(src, 0, 0, c.width, c.height);
    return { c: c, w: c.width, h: c.height, name: name, shrunk: s < 1 };
  }
  function load(file, slot) {
    var url = URL.createObjectURL(file), im = new Image();
    im.onload = function () { pics[slot] = toPic(im, im.naturalWidth, im.naturalHeight, file.name || "Pasted image"); URL.revokeObjectURL(url); slots(); search(); };
    im.onerror = function () { URL.revokeObjectURL(url); say("This browser can't open " + (file.name || "that file") + ". Save it as a PNG or JPEG and try again.", true); };
    im.src = url;
  }
  function take(files, slot) {
    files = Array.prototype.filter.call(files || [], function (f) { return /^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(f.name); });
    if (!files.length) return;
    if (files.length > 1) { load(files[0], 0); load(files[1], 1); } else load(files[0], slot);
  }
  function slots() {
    app.querySelectorAll(".io-slot").forEach(function (el, i) {
      var p = pics[i], pre = el.querySelector(".io-thumb");
      el.classList.toggle("is-full", !!p);
      pre.innerHTML = "";
      if (p) { var s = Math.min(1, 300 / p.w, 220 / p.h), t = newCanvas(p.w * s, p.h * s), g = t.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(p.c, 0, 0, t.width, t.height); pre.appendChild(t); }
      el.querySelector(".io-name").textContent = p ? p.name : (i ? "Second image (optional)" : "Choose an image");
      el.querySelector(".io-hint").textContent = p ? p.w + " × " + p.h + " px" + (p.shrunk ? " (scaled down)" : "") : "or drop or paste it here";
      el.parentNode.querySelector(".io-clear").hidden = !p;
    });
  }

  /* ---------- examples: drawn here, so there is no real data in them ---------- */
  function cells(w, h, seed) {
    function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
    var c = newCanvas(w, h), g = c.getContext("2d", { willReadFrequently: true }), i;
    g.fillStyle = "#1b1b1b"; g.fillRect(0, 0, w, h);
    for (i = 0; i < w * h / 1500; i++) {
      var x = rnd() * w, y = rnd() * h, r = 7 + rnd() * 13, b = 70 + rnd() * 150, a = rnd() * 3.15;
      g.save(); g.translate(x, y); g.rotate(a); g.scale(1, 0.55 + rnd() * 0.4);
      var q = g.createRadialGradient(r * 0.2, 0, r * 0.1, 0, 0, r);
      q.addColorStop(0, "rgba(" + [b, b, b] + ",0.95)"); q.addColorStop(0.7, "rgba(" + [b * 0.75, b * 0.75, b * 0.75].map(Math.round) + ",0.85)"); q.addColorStop(1, "rgba(60,60,60,0)");
      g.fillStyle = q; g.beginPath(); g.arc(0, 0, r, 0, 7); g.fill();
      for (var k = 0; k < 3; k++) { g.fillStyle = "rgba(20,20,20,0.35)"; g.beginPath(); g.arc((rnd() - 0.5) * r, (rnd() - 0.5) * r, r * 0.13, 0, 7); g.fill(); }
      g.restore();
    }
    var d = g.getImageData(0, 0, w, h);
    for (i = 0; i < d.data.length; i += 4) { var n = (rnd() + rnd() - 1) * 16; d.data[i] += n; d.data[i + 1] += n; d.data[i + 2] += n; }
    g.putImageData(d, 0, 0);
    return c;
  }
  function example(two) {
    var g, c;
    if (!two) {
      c = cells(720, 500, 11); g = c.getContext("2d");
      var p = newCanvas(170, 140); p.getContext("2d").drawImage(c, 60, 50, 170, 140, 0, 0, 170, 140);
      g.save(); g.translate(540, 335); g.rotate(Math.PI / 2); g.scale(-1.25, 1); g.drawImage(p, -85, -70); g.restore();
      pics = [toPic(c, 720, 500, "Simulated image"), null];
    } else {
      c = cells(860, 560, 29);
      var a = newCanvas(500, 400), b = newCanvas(500, 400);
      a.getContext("2d").drawImage(c, 0, 0, 500, 400, 0, 0, 500, 400);
      g = b.getContext("2d"); g.filter = "brightness(0.8)"; g.translate(500, 400); g.rotate(Math.PI); g.drawImage(c, 310, 130, 500, 400, 0, 0, 500, 400);
      pics = [toPic(a, 500, 400, "Simulated image 1"), toPic(b, 500, 400, "Simulated image 2")];
    }
    slots(); search();
  }

  /* ---------- searching ---------- */
  function say(t, bad) { var s = $(".io-status"); s.textContent = t; s.classList.toggle("is-bad", !!bad); s.hidden = !t; }
  function reset() {
    if (worker) { worker.terminate(); worker = null; }
    stop(); found = []; scene = null; app.classList.remove("has-match", "is-busy");
  }
  function search() {
    reset();
    var A = pics[0] || pics[1], B = pics[0] && pics[1];
    if (!A) { say("The animation will appear here."); return; }
    app.classList.add("is-busy"); say("Searching…");
    var data = function (p) { return p.c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, p.w, p.h); };
    var src = "var E = (" + OverlapEngine.toString() + ")();\nonmessage = function (e) { try { postMessage({ done: E.find(e.data.a, e.data.b, function (t) { postMessage({ say: t }); }, { panels: e.data.panels }) }); } catch (x) { postMessage({ fail: String(x) }); } };";
    var url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    worker = new Worker(url);
    worker.onmessage = function (e) {
      if (e.data.say) return say(e.data.say + "…");
      worker.terminate(); worker = null; URL.revokeObjectURL(url); app.classList.remove("is-busy");
      if (e.data.fail) return say("Something went wrong while comparing the images. A smaller image may work.", true);
      found = e.data.done.matches; cur = 0;
      // the engine puts pixel centers at whole numbers, the canvas at halves
      found.forEach(function (m) { var T = m.T; T[2] += 0.5 - 0.5 * (T[0] + T[1]); T[5] += 0.5 - 0.5 * (T[3] + T[4]); });
      if (!found.length) return say(B ? "No overlap found between these two images." : "No repeated pieces found in this image.");
      say(""); app.classList.add("has-match"); show(0);
      if (matchMedia("(max-width: 860px)").matches) $(".as-output").scrollIntoView({ behavior: still ? "auto" : "smooth" });
    };
    worker.onerror = function () { app.classList.remove("is-busy"); say("Something went wrong while comparing the images. A smaller image may work.", true); };
    worker.postMessage({ a: data(A), b: B ? data(pics[1]) : null, panels: opt.panels });
  }

  /* ---------- results ---------- */
  function sentence(m) {
    var h = m.how, p = [];
    if (h.flip) p.push("flipped " + (h.flip === "horizontal" ? "left to right" : "top to bottom"));
    if (Math.abs(h.angle) >= 0.5) p.push("rotated " + Math.abs(h.angle).toFixed(Math.abs(h.angle % 1) < 0.15 || Math.abs(h.angle % 1) > 0.85 ? 0 : 1) + "°" + (Math.abs(h.angle) > 179.5 ? "" : h.angle > 0 ? " clockwise" : " counterclockwise"));
    if (h.stretch >= 1.02) p.push("stretched " + h.stretch.toFixed(2) + "× in one direction");
    if (Math.abs(h.scale - 1) >= 0.02) p.push("resized to " + Math.round(h.scale * 100) + "%");
    var t = p.length > 1 ? p.slice(0, -1).join(", ") + (p.length > 2 ? "," : "") + " and " + p[p.length - 1] : p[0];
    return "The magenta piece matches the cyan piece" + (t ? " after being " + t + "." : " with no flip, rotation, or stretch.");
  }
  function show(i) {
    cur = i;
    var m = found[i], h = m.how, b = m.box, two = !!(pics[0] && pics[1]);
    var tiles = [["Correlation", m.r > 0.9995 ? "> .999" : m.r.toFixed(3).replace(/^0/, "")], ["Size of match", Math.round(b[2] - b[0]) + " × " + Math.round(b[3] - b[1]) + " px"], ["Flipped", h.flip ? "Yes" : "No"], ["Rotated", Math.abs(Math.round(h.angle)) + "°"], ["Stretched", h.stretch < 1.02 ? "No" : h.stretch.toFixed(2) + "×"]];
    $(".as-stats").innerHTML = tiles.map(function (t, k) { return '<div class="as-stat"><div class="as-key">' + t[0] + '</div><div class="as-stat-val' + (k ? "" : " as-lead") + '">' + t[1] + "</div></div>"; }).join("");
    $(".io-say").textContent = sentence(m); canvas.setAttribute("aria-label", "Animation. " + sentence(m));
    $(".io-list").hidden = found.length < 2;
    $(".io-list .as-seg").innerHTML = found.map(function (f, k) { return '<label><input type="radio" name="io-m" value="' + k + '"' + (k === i ? " checked" : "") + ">Match " + (k + 1) + "</label>"; }).join("");
    $(".io-whole").hidden = !two;
    build();
  }

  /* ---------- the scene: where everything sits, and how it moves ---------- */
  function mul(P, Q) { return [P[0] * Q[0] + P[1] * Q[3], P[0] * Q[1] + P[1] * Q[4], P[0] * Q[2] + P[1] * Q[5] + P[2], P[3] * Q[0] + P[4] * Q[3], P[3] * Q[1] + P[4] * Q[4], P[3] * Q[2] + P[4] * Q[5] + P[5]]; }
  function pt(T, p) { return [T[0] * p[0] + T[1] * p[1] + T[2], T[3] * p[0] + T[4] * p[1] + T[5]]; }
  function bounds(ps) { var xs = ps.map(function (p) { return p[0]; }), ys = ps.map(function (p) { return p[1]; }); return [Math.min.apply(0, xs), Math.min.apply(0, ys), Math.max.apply(0, xs), Math.max.apply(0, ys)]; }
  function corners(b) { return [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]; }
  function grow(b, px, py) { return [b[0] - px, b[1] - (py === undefined ? px : py), b[2] + px, b[3] + (py === undefined ? px : py)]; }
  function join(a, b) { return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]; }
  // linear part = rotation x (scale, shear); a flip shows up as one scale passing through zero, like turning a card
  function split(M) {
    var th = Math.atan2(M[3], M[0]), det = M[0] * M[4] - M[1] * M[3], s = 1;
    if (det < 0 && Math.abs(th) > Math.PI / 2 + 1e-6) { th -= Math.sign(th) * Math.PI; s = -1; }
    var c = Math.cos(th), n = Math.sin(th);
    return { th: th, a: s * Math.hypot(M[0], M[3]), b: c * M[1] + n * M[4], d: -n * M[1] + c * M[4] };
  }
  function build() {
    var m = found[cur], two = !!(pics[0] && pics[1]), A = pics[0] || pics[1], B = two ? pics[1] : A, whole = two && opt.whole;
    var S = { A: A, B: B, m: m, two: two, whole: whole }, pad = Math.max(6, 0.1 * Math.max(m.box[2] - m.box[0], m.box[3] - m.box[1]));
    S.boxA = corners(m.box); S.boxB = S.boxA.map(function (p) { return pt(m.T, p); });
    S.cut = whole ? corners([0, 0, B.w, B.h]) : corners(grow(m.box, pad)).map(function (p) { return pt(m.T, p); });
    var frameA = [0, 0, A.w, A.h];
    if (two) {
      var gap = 0.04 * Math.max(A.w, A.h), wide = A.w + B.w * A.h / B.h, k = A.h / B.h, below = wide / A.h > 2.8;
      if (below) k = A.w / B.w;
      S.M0 = below ? [k, 0, 0, 0, k, A.h + gap] : [k, 0, A.w + gap, 0, k, 0];
    } else S.M0 = [1, 0, 0, 0, 1, 0];
    S.M1 = engine.invert(m.T);
    var home = bounds(corners([0, 0, B.w, B.h]).map(function (p) { return pt(S.M0, p); }));
    S.all = two ? join(frameA, home) : frameA;
    if (whole && !opt.zoom) S.all = join(S.all, bounds(S.cut.map(function (p) { return pt(S.M1, p); })));
    if (two) S.all = grow(S.all, 0.02 * (S.all[2] - S.all[0]));
    var ar = (S.all[2] - S.all[0]) / (S.all[3] - S.all[1]);
    if (ar < 1) { var ex = ((S.all[3] - S.all[1]) - (S.all[2] - S.all[0])) / 2; S.all = grow(S.all, ex, 0); ar = 1; }   // tall images: square frame
    S.ar = ar;
    // close-up: the match (and, for two whole images, how they join) at the same aspect ratio
    var near = whole ? join(frameA, bounds(S.cut.map(function (p) { return pt(S.M1, p); }))) : grow(m.box, 0.35 * (m.box[2] - m.box[0]) + pad, 0.35 * (m.box[3] - m.box[1]) + pad);
    if (whole && (near[2] - near[0]) > 3 * (m.box[2] - m.box[0]) && (near[3] - near[1]) > 3 * (m.box[3] - m.box[1])) near = grow(m.box, 0.6 * (m.box[2] - m.box[0]), 0.6 * (m.box[3] - m.box[1]));
    if (whole) near = grow(near, 0.02 * (near[2] - near[0]));
    var nw = near[2] - near[0], nh = near[3] - near[1];
    near = nw / nh < ar ? grow(near, (nh * ar - nw) / 2, 0) : grow(near, 0, (nw / ar - nh) / 2);
    S.near = opt.zoom ? near : S.all;
    // the moving copy, with its brightness fitted to the other piece, and its negative
    var img = B.c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, B.w, B.h), d = img.data, g = opt.level ? m.gain : 1, o = opt.level ? m.bias : 0, neg = new ImageData(B.w, B.h), n = neg.data;
    for (var i = 0; i < d.length; i++) {
      if ((i & 3) === 3) { n[i] = 255; continue; }
      d[i] = d[i] * g + o; n[i] = 255 - d[i];
    }
    S.pos = newCanvas(B.w, B.h); S.pos.getContext("2d").putImageData(img, 0, 0);
    S.neg = newCanvas(B.w, B.h); S.neg.getContext("2d").putImageData(neg, 0, 0);
    S.s0 = split(S.M0); S.s1 = split(S.M1);
    var turn = S.s1.th - S.s0.th; S.turn = Math.atan2(Math.sin(turn), Math.cos(turn));
    S.mid = [(S.boxB[0][0] + S.boxB[2][0]) / 2, (S.boxB[0][1] + S.boxB[2][1]) / 2];
    S.c0 = pt(S.M0, S.mid); S.c1 = pt(S.M1, S.mid);
    // steps: [milliseconds, from, to]; a step with equal ends is a still
    var a0 = { move: 0, neg: 0, alpha: 1, mark: 1, on: 1 }, flat = { move: 1, neg: 1, alpha: 0.5, mark: 0.4, on: 1 }, top = { move: 1, neg: 0, alpha: 1, mark: 0.4, on: 1 }, base = { move: 1, neg: 0, alpha: 1, mark: 0.4, on: 0 };
    S.steps = opt.mode === "subtract"
      ? [[1100, a0, a0], [500, a0, { move: 0, neg: 1, alpha: 1, mark: 1, on: 1 }], [1700, { move: 0, neg: 1, alpha: 1, mark: 1, on: 1 }, flat], [2400, flat, flat], [900, flat, a0]]
      : [[1100, a0, a0], [1700, a0, top], [600, top, top], [600, base, base], [600, top, top], [600, base, base], [600, top, top], [600, base, base], [600, top, top], [900, top, a0]];
    S.total = S.steps.reduce(function (s, q) { return s + q[0]; }, 0);
    scene = S;
    canvas.width = 1280; canvas.height = Math.round(1280 / ar);
    clock = still ? stillAt() : 0; if (still) { stop(); draw(ctx, canvas.width, canvas.height, clock); label(); } else play();
  }
  function stillAt() { return opt.mode === "subtract" ? 4000 : 3000; }
  function stateAt(t) {
    t = ((t % scene.total) + scene.total) % scene.total;
    for (var i = 0; i < scene.steps.length; i++) {
      var s = scene.steps[i];
      if (t < s[0] || i === scene.steps.length - 1) {
        var u = Math.min(1, t / s[0]), e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(2 - 2 * u, 3) / 2, r = {};
        for (var k in s[1]) r[k] = s[1][k] + (s[2][k] - s[1][k]) * e;
        return r;
      }
      t -= s[0];
    }
  }
  function path(g, ps) { g.beginPath(); ps.forEach(function (p, i) { g[i ? "lineTo" : "moveTo"](p[0], p[1]); }); g.closePath(); }
  function draw(g, W, H, t) {
    var S = scene, s = stateAt(t), v = s.move, z = [0, 1, 2, 3].map(function (i) { return S.all[i] + (S.near[i] - S.all[i]) * v; }), k = W / (z[2] - z[0]);
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1;
    g.fillStyle = document.body.classList.contains("quarto-dark") ? "#363636" : "#ffffff"; g.fillRect(0, 0, W, H);
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
    var view = [k, 0, -z[0] * k, 0, k, -z[1] * k], set = function (M) { var Q = mul(view, M); g.setTransform(Q[0], Q[3], Q[1], Q[4], Q[2], Q[5]); };
    var I = [1, 0, 0, 0, 1, 0];
    set(I); g.drawImage(S.A.c, 0, 0);
    if (S.two && !S.whole) { set(S.M0); g.drawImage(S.B.c, 0, 0); }
    // the moving copy
    var th = S.s0.th + S.turn * v, a = S.s0.a + (S.s1.a - S.s0.a) * v, b = S.s0.b + (S.s1.b - S.s0.b) * v, d = S.s0.d + (S.s1.d - S.s0.d) * v, c = Math.cos(th), n = Math.sin(th);
    var M = v === 0 ? S.M0.slice() : v === 1 ? S.M1.slice() : [c * a, c * b - n * d, 0, n * a, n * b + c * d, 0];
    if (v > 0 && v < 1) { var q = pt(M, S.mid); M[2] = S.c0[0] + (S.c1[0] - S.c0[0]) * v - q[0]; M[5] = S.c0[1] + (S.c1[1] - S.c0[1]) * v - q[1]; }
    if (s.on > 0.5) {
      set(M); g.save(); path(g, S.cut); g.clip();
      if (s.neg < 1) { g.globalAlpha = s.alpha; g.drawImage(S.pos, 0, 0); }
      if (s.neg > 0) { g.globalAlpha = s.alpha * s.neg; g.drawImage(S.neg, 0, 0); }
      g.restore();
    }
    // outlines
    g.setTransform(1, 0, 0, 1, 0, 0); g.lineJoin = "round";
    var line = function (T, ps, col, al) {
      path(g, ps.map(function (p) { return pt(mul(view, T), p); }));
      g.globalAlpha = al * 0.6; g.strokeStyle = "#111"; g.lineWidth = W / 210; g.stroke();
      g.globalAlpha = al; g.strokeStyle = col; g.lineWidth = W / 370; g.stroke();
    };
    if (s.mark > 0.42) { line(I, S.boxA, "#03e5ff", (s.mark - 0.4) / 0.6); if (s.on > 0.5) line(M, S.boxB, "#e262e2", (s.mark - 0.4) / 0.6); }
    g.globalAlpha = 1;
  }

  /* ---------- playback ---------- */
  function label() { var b = $(".io-play"); b.textContent = playing ? "Pause" : "Play"; $(".io-time").value = scene ? Math.round(1000 * ((clock % scene.total) / scene.total)) : 0; }
  function tick(now) {
    if (!playing || !scene) return;
    clock = (clock + Math.min(100, now - last)) % scene.total; last = now;
    draw(ctx, canvas.width, canvas.height, clock); $(".io-time").value = Math.round(1000 * clock / scene.total);
    raf = requestAnimationFrame(tick);
  }
  function play() { cancelAnimationFrame(raf); playing = true; last = performance.now(); label(); raf = requestAnimationFrame(tick); }
  function stop() { playing = false; cancelAnimationFrame(raf); label(); }

  /* ---------- GIF ---------- */
  function frames() {
    var out = [], t = 0;
    scene.steps.forEach(function (s) {
      if (s[1] === s[2]) out.push([t + s[0] / 2, s[0]]);
      else { var n = Math.max(2, Math.round(s[0] / 100)); for (var i = 0; i < n; i++) out.push([t + s[0] * (i + 0.5) / n, Math.round(s[0] / n / 10) * 10]); }
      t += s[0];
    });
    return out;
  }
  function saveGif() {
    var b = $(".io-gif"), W = 540, H = Math.round(W / scene.ar), c = newCanvas(W, H), g = c.getContext("2d", { willReadFrequently: true }), list = frames(), i = 0, me = scene, was = playing;
    function grab(t) { draw(g, W, H, t); return g.getImageData(0, 0, W, H).data; }
    b.disabled = true; stop();
    var gif = GifWriter(W, H, [0, Math.floor(list.length / 3), Math.floor(list.length * 0.7)].map(function (k) { return grab(list[k][0]); }));
    (function next() {
      if (me !== scene) { b.disabled = false; b.textContent = "Download GIF"; return; }     // changed while working
      for (var e = performance.now() + 40; i < list.length && performance.now() < e; i++) gif.add(grab(list[i][0]), list[i][1]);
      b.textContent = "Making GIF " + Math.round(100 * i / list.length) + "%";
      if (i < list.length) return setTimeout(next, 0);
      var a = document.createElement("a"), url = URL.createObjectURL(new Blob([gif.end()], { type: "image/gif" }));
      a.href = url; a.download = "image-overlap-" + opt.mode + (found.length > 1 ? "-" + (cur + 1) : "") + ".gif"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      b.disabled = false; b.textContent = "Download GIF"; if (was) play();
    })();
  }

  /* ---------- events ---------- */
  app.querySelectorAll(".io-slot").forEach(function (el, i) {
    el.querySelector("input").addEventListener("change", function () { take(this.files, i); this.value = ""; });
    ["dragenter", "dragover"].forEach(function (n) { el.addEventListener(n, function (e) { e.preventDefault(); el.classList.add("is-over"); }); });
    ["dragleave", "drop"].forEach(function (n) { el.addEventListener(n, function (e) { e.preventDefault(); el.classList.remove("is-over"); }); });
    el.addEventListener("drop", function (e) { take(e.dataTransfer.files, i); });
    el.parentNode.querySelector(".io-clear").addEventListener("click", function () { pics[i] = null; slots(); search(); });
  });
  // a file dropped beside a box should not replace the page
  ["dragover", "drop"].forEach(function (n) { window.addEventListener(n, function (e) { if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0) e.preventDefault(); }); });
  document.addEventListener("paste", function (e) { if (e.clipboardData && e.clipboardData.files.length) take(e.clipboardData.files, pics[0] ? 1 : 0); });
  $(".io-ex1").addEventListener("click", function () { example(false); });
  $(".io-ex2").addEventListener("click", function () { example(true); });
  $(".io-play").addEventListener("click", function () { if (playing) stop(); else play(); });
  $(".io-time").addEventListener("input", function () { if (!scene) return; var v = +this.value; stop(); clock = v / 1000 * scene.total * 0.9999; draw(ctx, canvas.width, canvas.height, clock); });
  $(".io-gif").addEventListener("click", saveGif);
  app.addEventListener("change", function (e) {
    var t = e.target;
    if (t.name === "io-m") return show(+t.value);
    if (t.name === "io-mode") opt.mode = t.value;
    else if (t.name === "io-what") opt.whole = t.value === "whole";
    else if (t.dataset.opt) { opt[t.dataset.opt] = t.checked; t.nextElementSibling.textContent = t.checked ? "On" : "Off"; }
    else return;
    if (t.dataset.opt === "panels") return search();
    if (scene) build();
  });
  new MutationObserver(function () { if (scene && !playing) draw(ctx, canvas.width, canvas.height, clock); }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  slots(); say("The animation will appear here.");
})();
