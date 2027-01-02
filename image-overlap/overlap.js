/* Image Forensics Suite (image-overlap.qmd): page, animation, and GIF export.
   The analysis is in engine.js (run in a Web Worker), the GIF writer in gif.js.
   PDFs are read with pdf.js, which is loaded only when someone adds one. */
(function () {
  "use strict";
  var app = document.getElementById("io-app");
  if (!app) return;
  var MAX = 2400, MANY = 40, PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/";
  var $ = function (s) { return app.querySelector(s); }, engine = OverlapEngine();
  var pics = [], worker = null, found = [], partial = [], cur = 0, scene = null, playing = false, clock = 0, last = 0, raf = 0;
  var all = [], extra = false, tab = "all", scope = "all", boxes = [], look = 0, loading = 0, blank = 0, cut = "", unsized = 0, run = "all", only = "", pair = null;
  // which checks run in the Check tab: everything, or one family to save time. The blot family includes the seam family.
  function does(x) { return tab === "all" && (run === "all" ? x !== "splices" : run === x); }
  var opt = { mode: "subtract", whole: true, zoom: true, level: true, panels: true, boost: true, tight: true, values: true };
  var canvas = $(".io-canvas"), ctx = canvas.getContext("2d"), pick = $(".io-pick"), still = matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- loading ---------- */
  function newCanvas(w, h) { var c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  function toPic(src, w, h, name) {
    var s = Math.min(1, MAX / Math.max(w, h)), c = newCanvas(w * s, h * s), g = c.getContext("2d", { willReadFrequently: true });
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.imageSmoothingQuality = "high"; g.drawImage(src, 0, 0, c.width, c.height);
    return { c: c, w: c.width, h: c.height, name: name, shrunk: s < 1, k: s < 1 ? w / c.width : 1, from: Math.round(w) + " × " + Math.round(h) + " px" };
  }
  function pixels(p) { return p.c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, p.w, p.h); }
  function readImage(file) {
    return new Promise(function (ok, no) {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () { URL.revokeObjectURL(url); if (!im.naturalWidth || !im.naturalHeight) return no(new Error((file.name || "That file") + " has no size of its own, so it can't be checked. Save it as a PNG and try again.")); ok([toPic(im, im.naturalWidth, im.naturalHeight, file.name && file.name !== "image.png" ? file.name : "Image " + (pics.length + 1))]); };
      im.onerror = function () { URL.revokeObjectURL(url); no(new Error("This browser can't open " + (file.name || "that file") + ". Save it as a PNG or JPEG and try again.")); };
      im.src = url;
    });
  }
  // the pictures stored on one PDF page, at their own resolution. None if the page has no large picture, or has one cut into strips
  async function stored(lib, page, n) {
    var list = [], seen = {}, ops, k;
    try { ops = await page.getOperatorList(); } catch (e) { return []; }
    for (k = 0; k < ops.fnArray.length; k++) {
      if (ops.fnArray[k] !== lib.OPS.paintImageXObject) continue;
      var id = ops.argsArray[k][0], o = null; if (seen[id]) continue; seen[id] = 1;
      // a stored picture may still be decoding: wait for it, but not forever
      try { o = await new Promise(function (ok) { var t = setTimeout(function () { ok(null); }, 8000), store = /^g_/.test(id) ? page.commonObjs : page.objs; store.get(id, function (v) { clearTimeout(t); ok(v); }); }); } catch (e) { o = null; }
      if (!o || !o.width || !o.height) continue;
      list.push({ o: o, w: o.width, h: o.height });
    }
    var big = list.filter(function (q) { return Math.min(q.w, q.h) >= 150 && q.w * q.h >= 60000; }), strips = list.filter(function (q) { return Math.min(q.w, q.h) < 60 && Math.max(q.w, q.h) > 300; }).length;
    if (!big.length || big.length > 30 || strips > 5) return [];
    var out = [];
    big.forEach(function (q, j) {
      var o = q.o, c = newCanvas(q.w, q.h), g = c.getContext("2d", { willReadFrequently: true });
      try {
        if (o.bitmap) g.drawImage(o.bitmap, 0, 0);
        else if (o.data) {
          var im = g.createImageData(q.w, q.h), d = im.data, s = o.data, t, u, step = s.length === q.w * q.h * 4 ? 4 : s.length === q.w * q.h * 3 ? 3 : s.length === q.w * q.h ? 1 : 0; if (!step) return;
          for (t = 0, u = 0; t < d.length; t += 4, u += step) { d[t] = s[u]; d[t + 1] = step > 1 ? s[u + 1] : s[u]; d[t + 2] = step > 1 ? s[u + 2] : s[u]; d[t + 3] = step === 4 ? s[u + 3] : 255; }
          g.putImageData(im, 0, 0);
        } else return;
      } catch (e) { return; }
      // a stored picture that is all plot and text has no photo to compare
      var mask = engine.panels(engine.toGray(g.getImageData(0, 0, q.w, q.h)), true);
      if (mask && !mask.boxes.some(function (b) { return Math.min(b[2] - b[0], b[3] - b[1]) > 34 && (b[2] - b[0]) * (b[3] - b[1]) > 9000; })) return;
      out.push(toPic(c, q.w, q.h, "page " + n + ", picture " + (j + 1)));
    });
    return out;
  }
  // PDF: the stored pictures of each page, or else the drawn page cut down to its photos, blots, or other solid panels
  async function readPdf(file) {
    var lib, task, doc, out = [], i;
    say("Opening " + file.name + "…");
    try { lib = await import(PDFJS + "legacy/build/pdf.min.mjs"); lib.GlobalWorkerOptions.workerSrc = PDFJS + "legacy/build/pdf.worker.min.mjs"; }
    catch (e) { throw new Error("The PDF reader could not be loaded. Check your connection, or add the figures as images."); }
    try { task = lib.getDocument({ data: await file.arrayBuffer(), cMapUrl: PDFJS + "cmaps/", cMapPacked: true, standardFontDataUrl: PDFJS + "standard_fonts/", wasmUrl: PDFJS + "wasm/", iccUrl: PDFJS + "iccs/", isEvalSupported: false, verbosity: 0 }); doc = await task.promise; }
    catch (e) { throw new Error(e && e.name === "PasswordException" ? "That PDF is locked with a password." : "That PDF could not be read. Try adding its figures as images."); }
    for (i = 1; i <= Math.min(doc.numPages, 80) && out.length < 4 * MANY; i++) {
      say("Looking for figures on page " + i + " of " + doc.numPages + "…");
      var page = await doc.getPage(i), v = page.getViewport({ scale: 1 }), k = Math.min(3, 2300 / Math.max(v.width, v.height)), view = page.getViewport({ scale: k }), c = newCanvas(view.width, view.height), g = c.getContext("2d", { willReadFrequently: true });
      g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: g, canvas: c, viewport: view }).promise;
      // The photos stored in the PDF are sharper than the drawn page. Use them when the page holds a few whole pictures.
      var own = await stored(lib, page, i);
      if (own.length) { own.forEach(function (q) { out.push(q); }); page.cleanup(); continue; }
      var mask = engine.panels(engine.toGray(g.getImageData(0, 0, c.width, c.height)), true), b = [0, 0, c.width, c.height];
      if (mask) {
        var big = mask.boxes.filter(function (q) { return Math.min(q[2] - q[0], q[3] - q[1]) > 34 && (q[2] - q[0]) * (q[3] - q[1]) > 9000; });
        if (!big.length) { page.cleanup(); continue; }
        b = big.reduce(join); var m = 24; b = [Math.max(0, b[0] - m), Math.max(0, b[1] - m), Math.min(c.width, b[2] + m), Math.min(c.height, b[3] + m)];
      }
      var part = newCanvas(b[2] - b[0], b[3] - b[1]); part.getContext("2d").drawImage(c, -b[0], -b[1]);
      var p = toPic(part, part.width, part.height, "page " + i); p.page = { top: b[1] / c.height, left: b[0] / c.height, scale: part.height / p.h / c.height };
      out.push(p); page.cleanup();
    }
    // say so when part of a long paper was not read
    if (i <= doc.numPages) out.cut = "Only the first " + (i - 1) + " pages of " + file.name + " were read.";
    if (out.length > MANY) { out.cut = (out.cut ? out.cut + " " : "") + "Only the " + MANY + " largest of the " + out.length + " pictures found were kept."; var keep = out.slice().sort(function (p, q) { return q.w * q.h - p.w * p.h; }).slice(0, MANY), cutNote = out.cut; out = out.filter(function (p) { return keep.indexOf(p) >= 0; }); out.cut = cutNote; }
    await task.destroy();
    if (!out.length) throw new Error("No photos, blots, or other solid panels were found in " + file.name + ". You can add its figures as images instead.");
    return out;
  }
  async function take(files) {
    files = Array.prototype.filter.call(files || [], function (f) { return /^image\/|pdf$/.test(f.type) || /\.(png|jpe?g|webp|gif|bmp|tiff?|pdf)$/i.test(f.name); });
    if (!files.length || loading) return;
    halt(); loading = 1; clearResults(); app.classList.add("is-busy"); if (demo) { pics = []; boxes = []; demo = false; }
    // 40 images at a time, or up to 80 when they are small (under 40 megapixels in all)
    function room(more) { var px = 0; pics.concat(more || []).forEach(function (p) { px += p.w * p.h; }); return px < 40e6 ? 2 * MANY : MANY; }
    var err = "", over = 0; cut = "";
    for (var i = 0; i < files.length; i++) {
      if (pics.length >= room()) { over += files.length - i; break; }           // full: don't read what can't be kept
      try { var got = await (/pdf$/i.test(files[i].type) || /\.pdf$/i.test(files[i].name) ? readPdf(files[i]) : readImage(files[i])); got.forEach(function (q) { q.file = files[i]; }); if (got.length === 1 && !got[0].page) labelOf(got[0]); if (got.cut) cut = got.cut; over += Math.max(0, pics.length + got.length - room(got)); pics = pics.concat(got).slice(0, room(got)); }
      catch (e) { err = e.message; }
    }
    if (over) cut = "The app takes " + room() + " images of this size at a time, so " + (over > 1 ? over + " were" : "one was") + " left out." + (cut ? " " + cut : "");
    loading = 0; app.classList.remove("is-busy"); thumbs();
    if (err) say(err, true); else begin();
  }
  // Every image file is read for an AI label as it is added. A labeled one gets a small tag on its thumbnail.
  function labelOf(p) {
    if (!window.Provenance || !p.file) return;
    p.file.arrayBuffer().then(function (b) { return Provenance.scan(b, p.file.name); }).then(function (R) {
      if (!R || (R.verdict !== "ai" && R.verdict !== "edit")) return;
      p.label = R.verdict === "ai" ? "AI label" : "AI edit label"; if (pics.indexOf(p) >= 0) thumbs();
    }).catch(function () {});
  }
  function thumbs() {
    var box = $(".io-pics"); box.innerHTML = "";
    pics.forEach(function (p, i) {
      var d = document.createElement("div"), b = document.createElement("button"), x = document.createElement("button"), s = Math.min(1, 220 / p.w, 160 / p.h), t = newCanvas(p.w * s, p.h * s), g = t.getContext("2d"), n = document.createElement("span");
      g.imageSmoothingQuality = "high"; g.drawImage(p.c, 0, 0, t.width, t.height);
      d.className = "io-thumb" + (i === look && (scope === "boxes" || tab === "levels") ? " is-on" : ""); b.type = x.type = "button"; b.className = "io-open"; x.className = "io-clear"; x.textContent = "×";
      n.textContent = (pics.length > 2 ? (i + 1) + ". " : "") + p.name; b.title = p.name + ", " + p.w + " × " + p.h + " px" + (p.shrunk ? " (reduced from " + p.from + ")" : ""); x.setAttribute("aria-label", "Remove " + p.name);
      b.appendChild(t); b.appendChild(n); d.appendChild(b); d.appendChild(x); box.appendChild(d);
      if (p.label) { var tag = document.createElement("span"); tag.className = "io-tag"; tag.textContent = p.label; tag.title = "This file says it was made or edited with AI. Open the AI detection tab to see what it says."; d.appendChild(tag); }
      b.addEventListener("click", function () { look = i; if (tab === "levels") { thumbs(); begin(); } else if (scope === "boxes") { thumbs(); drawPick(); } });
      x.addEventListener("click", function () { if (loading) return; cut = ""; pics.splice(i, 1); boxes = boxes.filter(function (q) { return q.pic !== i; }); boxes.forEach(function (q) { if (q.pic > i) q.pic--; }); look = Math.min(look, Math.max(0, pics.length - 1)); thumbs(); begin(); });
    });
    $(".io-name").textContent = pics.length ? "Add more images or a PDF" : "Choose images or a PDF";
    var note = $(".io-cut"); if (!note) { note = document.createElement("p"); note.className = "io-hint io-cut"; note.setAttribute("role", "status"); box.parentNode.insertBefore(note, box.nextSibling); }
    note.textContent = [cut, unsized && does("blots") ? "With this many images, different sizes were tried only for the 12 pairs whose blot areas have the closest proportions. To compare two images at different sizes, add just those two." : ""].filter(Boolean).join(" "); note.hidden = !note.textContent;
    $(".io-all").hidden = pics.length < 2;
  }

  /* ---------- examples: drawn here, so there is no real data in them ---------- */
  var demo = false;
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
  function blot(w, h, seed, tone) {
    function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
    var c = newCanvas(w, h), g = c.getContext("2d", { willReadFrequently: true }), d = g.createImageData(w, h), B = [], x, y, i;
    for (i = 0; i < w / 84; i++) { var a = 50 + rnd() * 110; B.push([42 + i * 84 + rnd() * 6, h * 0.4 + rnd() * 5, 27, 8, a], [42 + i * 84, h * 0.72 + rnd() * 6, 24, 5, a * 0.35 * rnd()]); }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var v = tone + 7 * Math.sin(x / 90 + seed % 7) + 5 * Math.sin(y / 45);
      B.forEach(function (b) { var u = (x - b[0]) / b[2]; v -= b[4] * Math.exp(-Math.pow(u * u, 2) - Math.pow((y - b[1] - 3 * u * u) / b[3], 2)); });
      v += (rnd() + rnd() + rnd() - 1.5) * 7; i = (y * w + x) * 4; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255;
    }
    g.putImageData(d, 0, 0); return c;
  }
  // faint film grain, and a blot drawn on top of it; the lower right can come from another film
  function film(w, h, seed) {
    function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
    var f = new Float32Array(w * h), i, x, y;
    for (i = 0; i < w * h / 9; i++) { var X = rnd() * w, Y = rnd() * h, s = 0.8 + rnd() * 2.4, a = (rnd() - 0.55) * 5, r = Math.ceil(2.5 * s); for (y = Math.max(0, Y - r | 0); y < Math.min(h, Y + r); y++) for (x = Math.max(0, X - r | 0); x < Math.min(w, X + r); x++) f[y * w + x] += a * Math.exp(-((x - X) * (x - X) + (y - Y) * (y - Y)) / (2 * s * s)); }
    return f;
  }
  function lanes(w, h, f, f2, seed, n) {
    function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
    var c = newCanvas(w, h), g = c.getContext("2d", { willReadFrequently: true }), d = g.createImageData(w, h), B = [], i, x, y;
    for (i = 0; i < 3; i++) B.push([75 + i * 75, 70 + 95 * n + rnd() * 30, 24, 7, 90 + rnd() * 110]);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var v = 228 - 6 * n + (y > 230 && x > 110 ? f2 : f)[y * w + x] * (1 - 0.15 * n) + (rnd() - 0.5) * 2;
      B.forEach(function (b) { v -= b[4] * Math.exp(-Math.pow((x - b[0]) / b[2], 4) - Math.pow((y - b[1]) / b[3], 2)); });
      i = (y * w + x) * 4; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255;
    }
    g.putImageData(d, 0, 0); return c;
  }
  // five bands with uneven edges; the last is the second one, mirrored and a little darker
  function oddBands(w, h) {
    var seed = 77; function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
    var c = newCanvas(w, h), g = c.getContext("2d", { willReadFrequently: true }), d = g.createImageData(w, h), f = film(w, h, 12), v = new Float32Array(w * h), S = [], k, x, y, i;
    for (k = 0; k < 5; k++) S.push(k === 4 ? S[1] : [0, 1, 2, 3, 4, 5].map(function () { return rnd() - 0.5; }));
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) v[y * w + x] = 214 + f[y * w + x] * 0.8;
    S.forEach(function (s, k) {
      var cx = 62 + 98 * k, cy = 128 + [0, 4, -3, 3, 0][k], m = k === 4 ? -1 : 1;
      for (y = 60; y < 200; y++) for (x = Math.max(0, cx - 48); x < Math.min(w, cx + 48); x++) {
        var u = m * (x - cx) / 34, mid = 5 * s[0] * u + 9 * s[1] * Math.sin(2.6 * u + 4 * s[2]), half = 8 + 6 * s[3] * u + 5 * s[4] * Math.cos(5 * u + 6 * s[5]);
        var edge = 1 / (1 + Math.exp((Math.abs(y - cy - mid) - half) / 1.3)) / (1 + Math.exp((Math.abs(u) - 1) * 16)); v[y * w + x] -= (k === 4 ? 178 : 150) * edge;
      }
    });
    for (i = 0; i < w * h; i++) { d.data[4 * i] = d.data[4 * i + 1] = d.data[4 * i + 2] = v[i] + (rnd() - 0.5) * 2; d.data[4 * i + 3] = 255; }
    g.putImageData(d, 0, 0); return c;
  }
  // a PNG with one text note added, as image generators do
  function noted(canvas, key, text) {
    return new Promise(function (ok) { canvas.toBlob(async function (blob) {
      var b = new Uint8Array(await blob.arrayBuffer()), body = new TextEncoder().encode("tEXt" + key + "\0" + text), n = body.length - 4, ch = new Uint8Array(n + 12), crc = -1, i, k, v = new DataView(ch.buffer);
      for (i = 0; i < body.length; i++) { crc ^= body[i]; for (k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1; }
      v.setUint32(0, n); ch.set(body, 4); v.setUint32(n + 8, ~crc >>> 0);
      var out = new Uint8Array(b.length + ch.length); out.set(b.subarray(0, 33)); out.set(ch, 33); out.set(b.subarray(33), 33 + ch.length);
      ok(new File([out], "example-generated.png", { type: "image/png" }));
    }, "image/png"); });
  }
  function example(n) {
    var g, c, a; if (loading) return; cut = "";
    if (n === 8) {
      halt(); boxes = []; look = 0; demo = true; c = cells(480, 320, 5);
      return noted(c, "parameters", "stained cells under a microscope, fluorescence\nNegative prompt: text, blur\nSteps: 28, Sampler: DPM++ 2M, CFG scale: 6.5, Seed: 20261229, Size: 480x320, Model: example").then(function (f) { var q = toPic(c, 480, 320, "Simulated generated image"); q.file = f; labelOf(q); pics = [q]; setTab("source"); setScope("all"); thumbs(); begin(); });
    }
    halt(); boxes = []; look = 0; demo = true;
    if (n === 1) {
      c = cells(720, 500, 11); g = c.getContext("2d");
      var p = newCanvas(170, 140); p.getContext("2d").drawImage(c, 60, 50, 170, 140, 0, 0, 170, 140);
      g.save(); g.translate(540, 335); g.rotate(Math.PI / 2); g.scale(-1.25, 1); g.drawImage(p, -85, -70); g.restore();
      pics = [toPic(c, 720, 500, "Simulated image")];
    } else if (n === 2) {
      c = cells(860, 560, 29);
      a = newCanvas(500, 400); var b = newCanvas(500, 400);
      a.getContext("2d").drawImage(c, 0, 0, 500, 400, 0, 0, 500, 400);
      g = b.getContext("2d"); g.filter = "brightness(0.8)"; g.translate(500, 400); g.rotate(Math.PI); g.drawImage(c, 310, 130, 500, 400, 0, 0, 500, 400);
      pics = [toPic(a, 500, 400, "Simulated image 1"), toPic(b, 500, 400, "Simulated image 2")];
    } else if (n === 7) {
      pics = [toPic(oddBands(520, 260), 520, 260, "Simulated blot")];
    } else if (n > 4) {
      a = film(300, 420, 3); c = lanes(300, 420, a, a, 61, 0); g = c.getContext("2d");
      g.fillStyle = "rgb(228,228,228)"; g.fillRect(150, 190, 118, 150);
      pics = [toPic(c, 300, 420, "Simulated blot")];
    } else if (n === 4) {
      a = film(300, 420, 3); var other = film(300, 420, 91);
      pics = [0, 1, 2].map(function (i) { return toPic(lanes(300, 420, a, i === 1 ? other : a, 40 + i * 13, i), 300, 420, "Simulated blot " + (i + 1)); });
    } else {
      c = newCanvas(760, 260); g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 760, 260);
      g.drawImage(blot(672, 180, 5, 205), 44, 40); g.drawImage(blot(672, 180, 77, 190), 420, 0, 252, 180, 464, 40, 252, 180);
      g.strokeStyle = "#111"; g.lineWidth = 2; g.strokeRect(44, 40, 672, 180);
      pics = [toPic(c, 760, 260, "Simulated blot")];
    }
    setTab(n === 8 ? "source" : n === 6 ? "levels" : "all"); setScope("all"); thumbs(); begin();
  }

  /* ---------- drawing boxes ---------- */
  var drag = null;
  function drawPick() {
    var p = pics[look], on = scope === "boxes" && !!p && tab !== "levels" && tab !== "source";
    $(".io-picker").hidden = !on; if (!on) return;
    var s = Math.min(1, 1500 / p.w); pick.width = p.w * s; pick.height = p.h * s;
    var g = pick.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(p.c, 0, 0, pick.width, pick.height);
    boxes.concat(drag ? [drag] : []).forEach(function (b) {
      if (b.pic !== look) return;
      var q = [b.box[0] * s, b.box[1] * s, (b.box[2] - b.box[0]) * s, (b.box[3] - b.box[1]) * s], w = pick.width / 260;
      g.fillStyle = "rgba(3,229,255,0.12)"; g.fillRect(q[0], q[1], q[2], q[3]);
      g.strokeStyle = "#111"; g.lineWidth = w * 1.9; g.strokeRect(q[0], q[1], q[2], q[3]); g.strokeStyle = "#03e5ff"; g.lineWidth = w; g.strokeRect(q[0], q[1], q[2], q[3]);
    });
    $(".io-go").disabled = !boxes.length || !!worker; $(".io-unbox").disabled = !boxes.length;
    $(".io-tell").textContent = boxes.length ? boxes.length + (boxes.length > 1 ? " areas" : " area") + " selected." : (run === "splices" ? "Drag a box around each panel you want checked." : run === "blots" ? "Drag a box around each blot or background you want checked. Include some empty film, not just bands." : run === "copies" ? "Drag a box around each piece you want to look for." : "Drag a box around each piece or panel you want checked. For a blot, include some empty film, not just bands.") + (pics.length > 1 ? " Click a thumbnail to change pictures." : "");
  }
  function spot(e) { var r = pick.getBoundingClientRect(), p = pics[look]; return [Math.max(0, Math.min(p.w, (e.clientX - r.left) / r.width * p.w)), Math.max(0, Math.min(p.h, (e.clientY - r.top) / r.height * p.h))]; }
  pick.addEventListener("pointerdown", function (e) { if (e.button) return; e.preventDefault(); pick.setPointerCapture(e.pointerId); var q = spot(e); drag = { pic: look, from: q, box: [q[0], q[1], q[0], q[1]] }; });
  pick.addEventListener("pointermove", function (e) { if (!drag) return; var q = spot(e), f = drag.from; drag.box = [Math.min(f[0], q[0]), Math.min(f[1], q[1]), Math.max(f[0], q[0]), Math.max(f[1], q[1])]; drawPick(); });
  function drop() { if (!drag) return; var b = drag.box, d = drag; drag = null; if (b[2] - b[0] > 9 && b[3] - b[1] > 9) boxes.push({ pic: d.pic, box: b }); drawPick(); }
  pick.addEventListener("pointerup", drop); pick.addEventListener("pointercancel", function () { drag = null; drawPick(); });

  /* ---------- searching ---------- */
  function say(t, bad) { var s = $(".io-status"); s.textContent = t; s.classList.toggle("is-bad", !!bad); s.hidden = !t; }
  function halt() { if (worker) { worker.terminate(); worker = null; } app.classList.remove("is-busy"); $(".io-stop").hidden = true; }
  function clearResults() { stop(); found = []; all = []; extra = false; only = ""; pair = null; $(".io-more").hidden = true; $(".io-kinds").hidden = true; $(".io-matrix").hidden = true; partial = []; scene = null; app.classList.remove("has-match", "has-levels"); }
  // after any change: search right away, or wait for boxes
  function begin() {
    halt(); clearResults(); drawPick();
    $(".io-prov").innerHTML = "";
    if (!pics.length) return say(tab === "levels" ? "The enhanced image will appear here." : tab === "source" ? "What the file says about its origin will appear here." : "The animation will appear here.");
    if (tab === "levels") return levelsTab();
    if (tab === "source") return sourceTab();
    if (scope === "boxes") return say("");
    search();
  }
  function so() { var n = partial.filter(function (m) { return m.kind !== "field" && !WHY[m.kind]; }).length; return n ? " " + n + (n > 1 ? " results" : " result") + " so far." : ""; }
  // The back-up check for filled areas, used where the rules found none. Its weights are fetched once, when first needed.
  var hint = null, hintAsked = false;
  function loadHint() {
    hintAsked = true;
    return fetch("image-overlap/hint.json?v=1").then(function (r) { return r.json(); }).then(function (L) {
      function f32(t) { var b = atob(t), u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Float32Array(u.buffer); }
      L.forEach(function (l) { l.w = f32(l.w); l.b = f32(l.b); }); hint = L;
    }).catch(function () { hint = null; });
  }
  function search() {
    halt(); clearResults(); if (!pics.length) return;
    app.classList.add("is-busy"); say("Searching…");
    if (!hintAsked && run !== "copies") { var then = pics.length; loadHint().then(function () { if (pics.length === then) search(); }); return; }
    var src = "var E = (" + OverlapEngine.toString() + ")();\nonmessage = function (e) { try { postMessage({ done: E.run(e.data, function (t, m) { postMessage(m ? { some: m } : { say: t }); }) }); } catch (x) { postMessage({ fail: String(x) }); } };";
    var url = URL.createObjectURL(new Blob([src], { type: "text/javascript" })), oops = "Something went wrong while comparing the images. Smaller images may work.";
    // Each family of checks gets its own worker. Comparing many images for duplicates is split between several more,
    // each taking every nth comparison.
    var N = pics.length, modes = run === "all" ? ["copies", "blots"] : [run], jobs = [];
    var crew = window.ioCrew ? window.ioCrew : scope !== "boxes" && N >= 4 && (navigator.deviceMemory === undefined || navigator.deviceMemory >= 4) ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - modes.length, Math.floor(N * (N + 1) / 8))) : 1;
    modes.forEach(function (m) { if (m === "copies" && crew > 1) for (var k = 0; k < crew; k++) jobs.push({ mode: m, share: [k, crew] }); else jobs.push({ mode: m }); });
    var team = [], left = jobs.length, parts = [], sofar = [], failed = false;
    function stopAll() { URL.revokeObjectURL(url); halt(); drawPick(); }
    worker = { terminate: function () { team.forEach(function (w) { w.terminate(); }); } };
    drawPick(); $(".io-stop").hidden = pics.length < 3 && jobs.length < 2;
    var data = pics.map(pixels);
    jobs.forEach(function (J, k) {
      var w = new Worker(url); team.push(w);
      w.onmessage = function (e) {
        if (failed) return;
        if (e.data.some) { sofar[k] = e.data.some; partial = [].concat.apply([], sofar.filter(Boolean)); return; }
        if (e.data.say) return say(e.data.say + "…" + so());
        if (e.data.fail) { failed = true; stopAll(); return say(oops, true); }
        parts[k] = e.data.done; sofar[k] = e.data.done.matches; partial = [].concat.apply([], sofar.filter(Boolean)); if (--left) return;
        stopAll();
        var dup = [], rest = [], d = {};
        jobs.forEach(function (J, k) { if (J.mode === "copies") dup = dup.concat(parts[k].matches); else { rest = rest.concat(parts[k].matches); d = parts[k]; } });
        if (crew > 1) dup.sort(function (p, q) { return (q.kind === "copy") - (p.kind === "copy") || q.area - p.area; });
        blank = d.blank || 0; if ((d.unsized || 0) !== unsized) { unsized = d.unsized || 0; thumbs(); } finish(once(dup.slice(0, 40), rest));
      };
      w.onerror = function () { if (failed) return; failed = true; stopAll(); say(oops, true); };
      var job = { mode: J.mode, pics: data, panels: opt.panels, boxes: scope === "boxes" ? boxes : [], pages: pics.map(function (p) { return p.page || null; }) };
      if (J.share) job.share = J.share;
      if (hint && J.mode !== "copies") job.hint = hint;
      w.postMessage(job, k === jobs.length - 1 ? data.map(function (d) { return d.data.buffer; }) : []);
    });
  }
  // The duplicate check and the background check can both find the same overlap between two images.
  // Where they agree on how the images line up, keep the wider result and drop the other.
  function once(dup, rest) {
    var way = {}, gone = [];
    rest.forEach(function (m, k) { if (type(m) !== "background" || !m.T) return; way[m.a + "_" + m.b] = { T: m.T, k: k, box: m.box }; if (m.a !== m.b) way[m.b + "_" + m.a] = { T: engine.invert(m.T), k: k }; });
    function same(m, T) { return corners(m.box).every(function (c) { var p = pt(m.T, c), q = pt(T, c); return Math.hypot(p[0] - q[0], p[1] - q[1]) < Math.max(6, 0.04 * Math.max(m.box[2] - m.box[0], m.box[3] - m.box[1])); }); }
    dup = dup.filter(function (m) {
      if (!m.T || !m.box) return true;
      var w = way[m.a + "_" + m.b];
      if (!w || !same(m, w.T)) return true;
      var big = w.box ? (w.box[2] - w.box[0]) * (w.box[3] - w.box[1]) : Infinity, mine = (m.box[2] - m.box[0]) * (m.box[3] - m.box[1]);
      if (WHY[m.kind] || big > 1.5 * mine) return false;
      gone[w.k] = true; return true;
    });
    // two images that each share a background with a third
    dup = dup.filter(function (m) {
      if (!m.T || !m.box || m.a === m.b) return true;
      for (var c = 0; c < pics.length; c++) { var u = way[m.a + "_" + c], v = way[c + "_" + m.b]; if (c !== m.a && c !== m.b && u && v && !gone[u.k] && !gone[v.k] && same(m, mul(v.T, u.T))) return false; }
      return true;
    });
    rest = rest.filter(function (m, k) { return !gone[k]; });
    // a repeated band between two images is the same finding as a duplicated piece between them: keep the duplicate
    rest = rest.filter(function (m) { return type(m) !== "band" || !dup.some(function (c) { return !WHY[c.kind] && ((c.a === m.a && c.b === m.b) || (c.a === m.b && c.b === m.a)); }); });
    dup = dup.filter(function (c) { return !WHY[c.kind]; }).concat(rest.filter(function (m) { return type(m) === "band"; }), dup.filter(function (c) { return WHY[c.kind]; }));
    rest = rest.filter(function (m) { return type(m) !== "band"; });
    // the weakest kind of filled area goes last
    return dup.concat(rest.filter(function (m) { return !m.hint; }), rest.filter(function (m) { return m.hint; }));
  }
  // Matches with an everyday explanation stay out of the way until someone asks for them.
  var WHY = {
    field: "The shared area is dark or colored, so these may be channels of one microscope field and not the background of a blot.",
    print: "This looks like text, a frame, or part of a plot, which often repeats for ordinary reasons.",
    channels: "The two pieces differ in color, so they may be separate channels, or a channel and the merged image, of the same field.",
    inset: "One piece is a magnified version of the other in the same figure, so it may be a labeled inset.",
    alike: "The two pieces are small and smooth, with few details to match on, and the correlation is not high enough for so little. Two different bands or two plain areas often come out this alike, so this is a weak match."
  };
  var KINDS = [["copy", "Duplicates"], ["background", "Backgrounds"], ["paint", "Filled areas"], ["seam", "Seams and breaks"]];
  function finish(list) {
    all = list; cur = 0;
    var odd = all.filter(function (m) { return !WHY[m.kind]; }), rest = all.length - odd.length, base = extra ? all : odd, n = {};
    base.forEach(function (m) { var y = group(m); n[y] = (n[y] || 0) + 1; });
    if (only && !n[only]) only = "";
    // With three or more images: a grid with one square for each pair, and the diagonal for what was found within one image.
    // A filled square has results and can be clicked to see only those.
    function ends(m) { var a = m.a !== undefined ? m.a : m.pic, b = m.b !== undefined ? m.b : m.pic; return a <= b ? [a, b] : [b, a]; }
    var grid = $(".io-matrix"), P = pics.length, tally = {}, kept = only ? base.filter(function (m) { return group(m) === only; }) : base;
    kept.forEach(function (m) { var e = ends(m), k = e[0] + "_" + e[1]; tally[k] = (tally[k] || 0) + 1; });
    if (pair && !tally[pair[0] + "_" + pair[1]]) pair = null;
    grid.hidden = P < 3 || !kept.length;
    if (!grid.hidden) {
      var h = '<div class="io-grid" style="grid-template-columns: repeat(' + (P + 1) + ', minmax(0, 1fr)); max-width: ' + Math.min(34, 1.45 * (P + 1)) + 'rem"><span></span>', i, j;
      for (j = 0; j < P; j++) h += '<span class="io-gh">' + (j + 1) + "</span>";
      for (i = 0; i < P; i++) {
        h += '<span class="io-gh">' + (i + 1) + "</span>";
        for (j = 0; j < P; j++) {
          var c = tally[i + "_" + j] || 0, what = i === j ? "Within image " + (i + 1) : "Images " + (i + 1) + " and " + (j + 1);
          h += j < i ? "<span></span>" : '<button type="button" data-i="' + i + '" data-j="' + j + '"' + (c ? "" : " disabled") + ' class="' + (c ? "is-hit" : "") + (pair && pair[0] === i && pair[1] === j ? " is-on" : "") + '" title="' + what + ": " + (c ? c + (c > 1 ? " results" : " result") : "nothing found") + '" aria-label="' + what + ": " + (c ? c + (c > 1 ? " results" : " result") : "nothing found") + '"></button>';
        }
      }
      grid.innerHTML = '<p class="io-hint">Each square is one pair of images. The diagonal is within one image. Filled squares have results: click one to see only those' + (pair ? ', or click it again to see all' : '') + ".</p>" + h + "</div>";
    }
    found = pair ? kept.filter(function (m) { var e = ends(m); return e[0] === pair[0] && e[1] === pair[1]; }) : kept;
    // one button for each kind of result, when there is more than one kind
    var bar = $(".io-kinds"), kinds = KINDS.filter(function (k) { return n[k[0]]; });
    bar.hidden = kinds.length < 2;
    bar.innerHTML = kinds.length < 2 ? "" : [["", "All"]].concat(kinds).map(function (k) { return '<button type="button" data-kind="' + k[0] + '" aria-pressed="' + (only === k[0]) + '">' + k[1] + " " + (k[0] ? n[k[0]] : base.length) + "</button>"; }).join("");
    var more = $(".io-more"); more.hidden = !rest; more.textContent = extra ? "Hide likely harmless results" : "Show " + rest + " likely harmless " + (rest > 1 ? "results" : "result");
    if (!found.length) { stop(); scene = null; app.classList.remove("has-match"); grid.hidden = true; }
    if (!found.length && rest) return say("Nothing suspicious was found. " + (rest > 1 ? rest + " repeated pieces look" : "One repeated piece looks") + " like text, plots, magnified insets, color channels of the same image, one microscope field, or smooth areas that only resemble each other.");
    // fine grain and exact values don't survive resampling, so say when an image was reduced on the way in
    var small = (does("blots") || does("splices")) && pics.some(function (p) { return p.shrunk; }) ? " Images larger than " + MAX.toLocaleString("en-US") + " pixels on a side were reduced before the search, which softens fine grain and faint lines. Cropping to the panel of interest keeps the original pixels." : "";
    var thin = blank && does("blots") ? " " + (blank === pics.length ? (blank > 1 ? "These images have" : "This image has") : blank + (blank > 1 ? " images have" : " image has")) + " too little background detail to compare." : "";
    if (!found.length) return say((run === "splices" ? "No seams, faint breaks, or filled areas found." : run === "blots" ? "No " + (pics.length > 1 ? "shared backgrounds" : "repeated background") + ", repeated bands, painted, low-grain, or blacked-out areas, seams, or faint breaks found." + thin : run === "copies" ? (scope === "boxes" ? "Nothing else matches the boxed area." : pics.length > 1 ? "No duplicates found within or between these images." : "No repeated pieces found in this image.") : "Nothing found: no duplicated pieces, " + (pics.length > 1 ? "shared backgrounds" : "repeated background") + ", repeated bands, filled areas, seams, or faint breaks." + thin) + small);
    say(""); app.classList.add("has-match"); show(0);
    if (scope === "boxes" || matchMedia("(max-width: 860px)").matches) $(".io-result").scrollIntoView({ behavior: still ? "auto" : "smooth" });
  }

  /* ---------- results ---------- */
  function sentence(m) { return line(m) + (WHY[m.kind] ? " " + WHY[m.kind] : ""); }
  // Lengths are shown in pixels of the file as it was added. A picture that was reduced on the way in has k > 1.
  function px(v, p) { return Math.round(v * (p.k || 1)); }
  // What has to be done to the magenta piece to lay it on the cyan one, which is what the animation shows.
  // m.T takes the cyan piece to the magenta one in canvas pixels, so it is rescaled to the original files and inverted.
  function back(m) {
    if (m.back) return m.back;
    var T = m.T, ka = pics[m.a].k || 1, kb = pics[m.b].k || 1, h = engine.describe(engine.invert([T[0] * kb / ka, T[1] * kb / ka, T[2] * kb, T[3] * kb / ka, T[4] * kb / ka, T[5] * kb]));
    h.long = h.scale * Math.sqrt(h.stretch); h.short = h.scale / Math.sqrt(h.stretch);      // the larger and the smaller of the two size factors
    return (m.back = h);
  }
  function moves(m) {
    var h = back(m), p = [], even = h.stretch < 1.02;
    if (h.flip) p.push("flipped " + (h.flip === "horizontal" ? "left to right" : "top to bottom"));
    if (Math.abs(h.angle) >= 0.5) p.push("rotated " + Math.abs(h.angle).toFixed(Math.abs(h.angle % 1) < 0.15 || Math.abs(h.angle % 1) > 0.85 ? 0 : 1) + "°" + (Math.abs(h.angle) > 179.5 ? "" : h.angle > 0 ? " clockwise" : " counterclockwise"));
    if (even) { if (Math.abs(h.scale - 1) >= 0.02) p.push("resized to " + Math.round(h.scale * 100) + "%"); }
    else if (Math.abs(h.short - 1) < 0.02) p.push("stretched " + h.stretch.toFixed(2) + "× in one direction");
    else if (Math.abs(h.long - 1) < 0.02) p.push("squeezed to " + Math.round(h.short * 100) + "% in one direction");
    else p.push("resized to " + Math.round(h.short * 100) + "%", "stretched " + h.stretch.toFixed(2) + "× in one direction");
    return p.length > 1 ? p.slice(0, -1).join(", ") + (p.length > 2 ? "," : "") + " and " + p[p.length - 1] : p[0] || "";
  }
  function line(m) {
    var t = moves(m);
    var where = m.a === m.b ? (pics.length > 1 ? " Both are in " + pics[m.a].name + "." : "") : " Cyan is in " + pics[m.a].name + " and magenta is in " + pics[m.b].name + ".";
    return (t ? "The magenta piece, " + t + ", matches the cyan piece." : "The magenta piece matches the cyan piece as it is, with no flip, rotation, resizing, or stretch.") + where;
  }
  // how far the second copy lies from the first, in words
  function shift(m) {
    var x = px(m.T[2], pics[m.a]), y = px(m.T[5], pics[m.a]), p = [];
    if (x) p.push(Math.abs(x) + " px " + (x > 0 ? "right" : "left")); if (y) p.push(Math.abs(y) + " px " + (y > 0 ? "down" : "up"));
    return p.join(", ") || "None";
  }
  function names(l) { l = l.map(function (k) { return pics[k].name; }); return l.length > 2 ? l.slice(0, -1).join(", ") + ", and " + l[l.length - 1] : l.join(" and "); }
  function shared(m) {
    var t = moves(m), k = m.group.length, s = m.a === m.b ? "The grain of the outlined background appears twice in " + (pics.length > 1 ? pics[m.a].name : "this image") + (back(m).flip ? ", the second time " + t + "." : ". The second copy lies " + shift(m).replace(", ", " and ") + " from the first.") : "The grain of the background inside the outlines matches in " + pics[m.a].name + " (cyan) and " + pics[m.b].name + " (magenta)" + (t ? ", once the magenta one is " + t : "") + ".";
    s += " That is " + Math.round(100 * m.share) + "% of the background that could be compared. The rest differs or is too smooth to tell.";
    return s + (k > 2 ? " These " + k + " images are linked by matching backgrounds: " + names(m.group) + "." : "");
  }
  function show(i) {
    cur = i;
    var m = found[i], what = type(m), seam = what === "seam", tiles, text, b = m.box, P = pics[m.pic === undefined ? m.a : m.pic], h = seam || what === "paint" ? null : back(m), span = b ? px(b[2] - b[0], P) + " × " + px(b[3] - b[1], P) + " px" : "";
    app.dataset.show = what;
    if (what === "paint" && m.hint) {
      tiles = [["Smooth area", (100 * m.share).toFixed(m.share < 0.1 ? 1 : 0) + "% of image"], ["Spans", span], ["Gray level", "about " + m.tones[0]], ["Strength", "Weak"]];
      text = "The cyan area" + (m.parts > 1 ? "s" : "") + (pics.length > 1 ? " of " + pics[m.pic].name : "") + " look" + (m.parts > 1 ? "" : "s") + " like background that was painted or smoothed over. This is a weak result. The area is not one exact value, and its grain was not low enough for the stricter checks. Areas that are smooth for ordinary reasons can look the same, such as an overexposed region, a blurred background, heavy compression, or a drawn shape. Look at the area in the Enhance tab before you read anything into it.";
    } else if (what === "paint" && m.dark) {
      tiles = [["Blacked-out area", (100 * m.share).toFixed(m.share < 0.1 ? 1 : 0) + "% of image"], ["Spans", span], ["Value inside", "0 (pure black)"], ["Background beside it", "about " + (m.level < 3 ? m.level.toFixed(1) : Math.round(m.level)) + " of 255"]];
      text = "The cyan area" + (pics.length > 1 ? " of " + pics[m.pic].name : "") + " is pure black, and it ends at a sharp edge. The background on the other side of that edge is dim but not black" + (m.low ? ", by only a level or two, so this is a weak result" : "") + ". A shape drawn around the cells, with everything outside it filled in black, looks like this. So does a picture that was cut out along a shape, or software that sets everything below a threshold to black, so check how the image was prepared.";
    } else if (what === "paint" && m.soft) {
      tiles = [["Low-grain area", (100 * m.share).toFixed(m.share < 0.1 ? 1 : 0) + "% of image"], ["Spans", span], ["Grain inside", (m.inside / m.beside < 0.01 ? "under 1" : Math.round(100 * m.inside / m.beside)) + "% of the film beside it"], ["Gray level", "about " + m.tones[0]]];
      text = "The cyan area" + (pics.length > 1 ? " of " + pics[m.pic].name : "") + " has much less grain than the film around it, and the grain comes back within a few pixels of its edge. The area is not one exact value, so this is a more cautious result than a painted area. A brush, a smoothing tool, or a patch of flat color that was compressed afterward can leave this. So can blur, heavy compression, and software that removes noise, so compare the area with the rest of the image.";
    } else if (what === "paint") {
      tiles = [["Painted area", (100 * m.share).toFixed(m.share < 0.1 ? 1 : 0) + "% of image"], ["Spans", span], [m.tones.length > 1 ? "Exact values" : "Exact value", m.tones.slice(0, 3).join(", ")], ["Grain inside", "None"], ["Grain beside it", m.sd ? "± " + m.sd.toFixed(1) + " levels" : "Little left"]];
      text = (m.tones.length > 1 ? "Each cyan area" + (pics.length > 1 ? " of " + pics[m.pic].name : "") + " holds one exact value in every pixel (gray levels " + m.tones.slice(0, 3).join(", ") + (m.tones.length > 3 ? ", and others" : "") + ")" : "Every pixel in the cyan area" + (pics.length > 1 ? " of " + pics[m.pic].name : "") + " has exactly the same value, gray level " + m.tones[0]) + ". Film and membranes have some grain, so an area with none can be a box or brush stroke of solid color. Software that subtracts the background or clips the contrast leaves the same thing, and so does a drawn shape.";
    } else if (seam) {
      tiles = [["Seam", m.turned ? "Horizontal" : "Vertical"], ["Position", (m.turned ? "y = " : "x = ") + px(m.at, P) + " px"], ["Length", px(m.to - m.from, P) + " px"], ["Share of panel", Math.round(100 * Math.min(1, m.full)) + "%"]];
      text = "The arrow follows a straight " + (m.turned ? "horizontal" : "vertical") + " line where the pixels on either side don't continue into each other" + (pics.length > 1 ? ", in " + pics[m.pic].name : "") + ".";
      if (m.faint) {
        var side = m.step ? (m.turned ? (m.step > 0 ? "Below" : "Above") : (m.step > 0 ? "Right" : "Left")) : "";
        tiles = [["Faint break", m.turned ? "Horizontal" : "Vertical"], ["Position", (m.turned ? "y = " : "x = ") + px(m.at, P) + " px"], ["Length", px(m.to - m.from, P) + " px"], ["Step", "about " + (m.amp < 2 ? m.amp.toFixed(1) : Math.round(m.amp)) + (m.dark ? " levels" : " gray levels")]].concat(side ? [["Lighter side", side]] : []);
        text = "The arrow follows a faint straight " + (m.turned ? "horizontal" : "vertical") + " line where the background shifts by about " + (m.amp < 2 ? m.amp.toFixed(1) : Math.round(m.amp)) + " gray levels" + (pics.length > 1 ? ", in " + pics[m.pic].name : "") + ". It shows only with the contrast raised. The edge of a pasted or painted patch looks like this, and so does a membrane that was cut.";
        if (m.dark) text = "The arrow follows a straight " + (m.turned ? "horizontal" : "vertical") + " line in a nearly black field where the brightest color channel shifts by about " + (m.amp < 2 ? m.amp.toFixed(1) : Math.round(m.amp)) + " levels" + (pics.length > 1 ? ", in " + pics[m.pic].name : "") + ". It shows only when the white point is lowered a long way. The edge of a pasted patch looks like this, and so does the edge of a tile in a stitched image.";
      }
    } else if (what === "band" && m.like) {
      var L = m.like, o = (m.T[0] < 0 ? 1 : 0) + (m.T[4] < 0 ? 2 : 0), pc = function (v) { return Math.round(100 * v) + "%"; };
      tiles = [["Shape difference", L.d.toFixed(3).replace(/^0/, "")], ["Against its own mirror", L.own.toFixed(2).replace(/^0/, "")], ["Nearest other band", L.next > 8 ? "None" : L.next.toFixed(2).replace(/^0/, "")], ["Flipped", o === 1 ? "Left to right" : o === 2 ? "Top to bottom" : o === 3 ? "Both ways" : "No"], ["Width and height", pc(L.wide) + ", " + pc(L.tall)]];
      text = "The magenta band has the same run as the cyan band" + (o ? " once it is " + (o === 1 ? "flipped left to right" : o === 2 ? "flipped top to bottom" : "turned upside down") : "") + ": from one end to the other, the line of its middle, its thickness, and its darkness rise and fall in the same places. It is " + pc(L.wide) + " as wide and " + pc(L.tall) + " as tall. Pixel for pixel the two are not close enough to count as an exact copy, which is what a stretch in height, a different exposure, or heavy compression leaves. No other band in either picture comes near. The same blot shown in two figures looks like this, and two smooth bands from different blots can also come out alike, so compare them closely." + (m.count > 2 ? " " + m.count + " bands match one another in this way." : "");
    } else if (what === "band") {
      tiles = [["Correlation", m.r > 0.9995 ? "> .999" : m.r.toFixed(3).replace(/^0/, "")], ["Outline that matches", Math.round(100 * m.outline) + "%"], ["Flipped", h.flip ? "Yes" : "No"], ["Rotated", Math.abs(Math.round(h.angle)) + "°"], ["Resized", Math.abs(h.scale - 1) < 0.02 ? "No" : Math.round(h.scale * 100) + "%"]];
      text = line(m).replace("The magenta piece matches the cyan piece", m.part ? "Most of the magenta band matches the cyan band" : "The magenta band matches the cyan band").replace("The magenta piece, ", m.part ? "Most of the magenta band, " : "The magenta band, ").replace(", matches the cyan piece.", ", matches the cyan band.") + (m.part ? " Part of it differs, so compare the two closely." : "") + (m.own ? " For comparison, at most " + Math.round(100 * m.own) + "% of the outline matches when one of these bands is laid over itself mirrored or turned upside down." : "") + (m.count > 2 ? " " + m.count + " bands match one another in this way." : "");
    } else if (what === "background") {
      tiles = [["Correlation", m.r.toFixed(2).replace(/^0/, "")], ["Background shared", Math.round(100 * m.share) + "%"], ["Above chance", m.z.toFixed(0) + " SD"]].concat(m.a === m.b && !h.flip ? [["Offset", shift(m)]] : [["Flipped", h.flip ? "Yes" : "No"], ["Resized", Math.abs(h.scale - 1) < 0.02 ? "No" : Math.round(h.scale * 100) + "%"]]);
      text = shared(m) + (WHY[m.kind] ? " " + WHY[m.kind] : "");
    } else {
      tiles = [["Correlation", m.r > 0.9995 ? "> .999" : m.r.toFixed(3).replace(/^0/, "")], ["Size of match", span], ["Flipped", h.flip ? "Yes" : "No"], ["Rotated", Math.abs(Math.round(h.angle)) + "°"], ["Stretched", h.stretch < 1.02 ? "No" : h.stretch.toFixed(2) + "×"]];
      text = sentence(m);
    }
    $(".as-stats").innerHTML = tiles.map(function (t, k) { return '<div class="as-stat"><div class="as-key">' + t[0] + '</div><div class="as-stat-val' + (k ? "" : " as-lead") + '">' + t[1] + "</div></div>"; }).join("");
    $(".io-say").textContent = text; canvas.setAttribute("aria-label", "Animation. " + text);
    $(".io-list").hidden = found.length < 2;
    var count = {};
    $(".io-list .as-seg").innerHTML = found.map(function (f, k) { var y = type(f), n = y === "seam" && f.faint ? "break" : y === "band" ? "copy" : y, c = count[n] = (count[n] || 0) + 1; return '<label><input type="radio" name="io-m" value="' + k + '"' + (k === i ? " checked" : "") + ">" + (y === "seam" ? (f.faint ? "Break " : "Seam ") + c : y === "paint" ? (f.hint ? "Smooth area" : f.dark ? "Blacked out" : f.soft ? "Low grain" : "Painted") + (pics.length > 1 ? " (image " + (f.pic + 1) + ")" : "") : y === "band" ? "Match " + c : y === "background" ? "Background " + (f.a === f.b ? (pics.length > 1 ? "within " + (f.a + 1) : c) : pics.length > 2 ? (f.a + 1) + " and " + (f.b + 1) : c) : "Match " + c) + "</label>"; }).join("");
    $(".io-whole").hidden = seam || what === "paint" || what === "band" || m.a === m.b;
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
    // A repeated band is a duplicate like any other: it is listed and filtered with them. Only its animation differs.
  function group(m) { var y = type(m); return y === "band" ? "copy" : y; }
  function type(m) { return m.kind === "paint" ? "paint" : m.turned !== undefined ? "seam" : m.kind === "band" ? "band" : m.kind === "background" || m.kind === "field" ? "background" : "copy"; }
  /* ---------- AI detection: what the file itself says about where it came from ---------- */
  var HEAD = { ai: "Labeled as AI-generated", edit: "Labeled as edited with AI", maker: "Matches the name of an AI tool, with no explicit AI label", cred: "Has Content Credentials, with no AI label", camera: "No AI label. Camera details present", none: "No AI label or provenance data found" };
  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]; }); }
  async function sourceTab() {
    var box = $(".io-prov"), files = [], seen = [], mine = pics.slice(); say("Reading the files…"); box.innerHTML = "";
    pics.forEach(function (p) { if (p.file ? seen.indexOf(p.file) < 0 : true) { files.push(p); if (p.file) seen.push(p.file); } });
    for (var i = 0; i < files.length; i++) {
      var p = files[i], R = null, html;
      if (p.file) { try { R = await Provenance.scan(await p.file.arrayBuffer(), p.file.name); } catch (e) { R = null; } }
      if (tab !== "source" || pics.length !== mine.length || pics[0] !== mine[0]) return;      // the user moved on
      var name = p.file && p.file.name && p.file.name !== "image.png" ? p.file.name : p.name;
      if (!p.file) html = "<h3>" + esc(name) + '</h3><p class="io-verdict">Nothing to read</p><p class="io-limit">This picture was drawn by the page, so it has no file to read.</p>';
      else if (!R) html = "<h3>" + esc(name) + '</h3><p class="io-verdict">The file could not be read</p>';
      else {
        html = "<h3>" + esc(name) + '</h3><p class="io-meta">' + esc(R.format) + ", " + (R.bytes > 1048576 ? (R.bytes / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(R.bytes / 1024)) + " KB") + '</p><p class="io-verdict is-' + R.verdict + '">' + HEAD[R.verdict] + "</p>";
        if (R.findings.length) html += "<ul>" + R.findings.map(function (f) { return "<li><b>" + esc(f.title) + "</b>" + esc(f.detail) + "</li>"; }).join("") + "</ul>";
        if (R.fields.length) html += "<details><summary>All " + R.fields.length + " metadata fields read</summary><table>" + R.fields.map(function (f) { return "<tr><td>" + esc(f[0]) + "</td><td>" + esc(f[1]) + "</td></tr>"; }).join("") + "</table></details>";
        html += '<p class="io-limit">' + ((R.verdict === "ai" || R.verdict === "edit") && !R.c2pa ? "A label is a claim made by whoever wrote the file. Plain metadata like this is easy to add, change, or remove."
          : R.verdict === "ai" || R.verdict === "edit" ? "A label is a claim made by whoever wrote the file. This page reads Content Credentials but doesn't check their signature. To check it, open the file at <a href=\"https://contentcredentials.org/verify\">contentcredentials.org/verify</a>."
          : R.verdict === "maker" && !R.c2pa ? "A program's name shows what saved the file, and not how the picture was made. Some of these names are also ordinary words."
          : R.verdict === "cred" || R.verdict === "maker" ? "This page reads Content Credentials but doesn't check their signature. To check it, open the file at <a href=\"https://contentcredentials.org/verify\">contentcredentials.org/verify</a>."
          : "This doesn't show that the image is real. Screenshots, messaging apps, most websites, and re-saving all strip these labels, and many generators never write them. Invisible watermarks can't be read here." + (/^Image \d+$/.test(p.name) ? " A pasted image never carries its metadata, so add the original file instead." : "")) + "</p>";
      }
      var d = document.createElement("div"); d.className = "io-card"; d.innerHTML = html; box.appendChild(d);
    }
    say("");
  }
  function build() { if (tab === "levels") return buildEnhance(); var y = type(found[cur]); if (y === "seam") buildSeam(); else if (y === "paint") buildPaint(); else buildCopy(); }
  function buildCopy() {
    var m = found[cur], two = m.a !== m.b, A = pics[m.a], B = pics[m.b], whole = two && opt.whole && m.kind !== "band";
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
    if (m.shape) S.edge = edges(m.shape); else if (type(m) === "background") S.edge = edges(m.cells);
    // the moving copy, with its brightness fitted to the other piece, and its negative
    var img = B.c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, B.w, B.h), d = img.data, bg = type(m) === "background", tone = opt.level && !(bg && opt.tight) ? curve(m, A, B, bg) : null, neg = new ImageData(B.w, B.h), n = neg.data;
    for (var i = 0; i < d.length; i++) {
      if ((i & 3) === 3) { n[i] = 255; continue; }
      if (tone) d[i] = tone[d[i]]; n[i] = 255 - d[i];
    }
    S.pos = newCanvas(B.w, B.h); S.pos.getContext("2d").putImageData(img, 0, 0);
    if (bg) {        // black point up and white point down, in gray, for both pieces
      S.tightA = leveled(A, opt.tight ? m.la : [0, 255], false); S.tightB = opt.tight ? leveled(B, m.lb, false) : leveled({ c: S.pos, w: B.w, h: B.h }, [0, 255], false);
      n.set((opt.tight ? leveled(B, m.lb, true) : leveled({ c: S.pos, w: B.w, h: B.h }, [0, 255], true)).getContext("2d").getImageData(0, 0, B.w, B.h).data);
    }
    if (bg) S.pos = B.c;           // the opening shows the originals
    S.neg = newCanvas(B.w, B.h); S.neg.getContext("2d").putImageData(neg, 0, 0);
    if (opt.mode === "color") {
      // red channel: negative of the still piece. Green and blue: the moving piece. Both on one contrast range.
      var ra = bg ? (opt.tight ? m.la : [0, 255]) : opt.level ? spread(A, m.box) : [0, 255], rb = bg && opt.tight ? m.lb : ra;
      S.red = coded(A.c, ra, true); S.cyan = coded(bg ? (opt.tight ? B.c : S.tightB) : S.pos, rb, false);
    }
    S.s0 = split(S.M0); S.s1 = split(S.M1);
    var turn = S.s1.th - S.s0.th; S.turn = Math.atan2(Math.sin(turn), Math.cos(turn));
    S.mid = [(S.boxB[0][0] + S.boxB[2][0]) / 2, (S.boxB[0][1] + S.boxB[2][1]) / 2];
    S.c0 = pt(S.M0, S.mid); S.c1 = pt(S.M1, S.mid);
    // steps: [milliseconds, from, to]; a step with equal ends is a still
    var a0 = { move: 0, neg: 0, alpha: 1, mark: 1, on: 1 }, flat = { move: 1, neg: 1, alpha: 0.5, mark: 0.4, on: 1 }, top = { move: 1, neg: 0, alpha: 1, mark: 0.4, on: 1 }, base = { move: 1, neg: 0, alpha: 1, mark: 0.4, on: 0 };
    var mix = Object.assign({}, top, { tint: 1 });
    [a0, top, base, flat].forEach(function (q) { q.tint = 0; });
    S.steps = opt.mode === "color" ? [[1100, a0, a0], [1900, a0, mix], [2800, mix, mix], [900, mix, a0]] : opt.mode === "subtract"
      ? [[1100, a0, a0], [500, a0, { move: 0, neg: 1, alpha: 1, mark: 1, on: 1, tint: 0 }], [1700, { move: 0, neg: 1, alpha: 1, mark: 1, on: 1, tint: 0 }, flat], [2400, flat, flat], [900, flat, a0]]
      : [[1100, a0, a0], [1700, a0, top], [600, top, top], [600, base, base], [600, top, top], [600, base, base], [600, top, top], [600, base, base], [600, top, top], [900, top, a0]];
    S.rest = opt.mode === "subtract" ? 4000 : 3000;
    if (bg) {
      S.steps.forEach(function (q) { q[1] = Object.assign({ hot: 1 }, q[1]); q[2] = q[1].move === q[2].move && q[1].neg === q[2].neg && q[1].on === q[2].on ? q[1] : Object.assign({ hot: 1 }, q[2]); });
      var cold = Object.assign({}, a0, { hot: 0 }), warm = Object.assign({}, a0, { hot: 1 });
      S.steps.splice(0, 1, [1100, cold, cold], [1100, cold, warm], [1500, warm, warm]); S.steps.push([800, warm, cold]); S.rest += 2600;
    }
    // open on the untouched picture, then outline one piece and the other, and only then move anything
    S.steps.forEach(function (q) { q[1].two = q[2].two = 1; });
    var marked = S.steps.shift(), bare = Object.assign({}, marked[1], { mark: 0.4, two: 0 }), one = Object.assign({}, marked[1], { two: 0 });
    S.steps.unshift([1300, bare, bare], [450, bare, one], [250, one, one], [450, one, marked[1]], [900, marked[1], marked[1]]);
    S.steps.push([450, marked[1], bare]); S.rest += 3350 - marked[0];
    start(S);
  }
  // Tone curve that makes the moving piece (B) look like the still one (A). It only ever maps darker to darker
  // and lighter to lighter, like Curves in a photo editor, so it can't create or hide a shape.
  function curve(m, A, B, bg) {
    var T = m.T, out = new Uint8ClampedArray(256), ga = gray(A), gb = gray(B), x0 = 0, y0 = 0, x1 = A.w, y1 = A.h, i, k, pairs = [];
    if (!bg) { if (m.gain <= 0) { for (i = 0; i < 256; i++) out[i] = i * m.gain + m.bias; return out; } x0 = m.box[0]; y0 = m.box[1]; x1 = m.box[2]; y1 = m.box[3]; }
    var st = Math.max(1, Math.sqrt((x1 - x0) * (y1 - y0) / 90000));
    for (var y = y0; y < y1; y += st) for (var x = x0; x < x1; x += st) {
      var q = pt(T, [x, y]), X = Math.round(q[0]), Y = Math.round(q[1]), xa = Math.floor(x), ya = Math.floor(y);
      if (X < 0 || Y < 0 || X >= B.w || Y >= B.h || xa >= A.w || ya >= A.h) continue; pairs.push([ga[ya * A.w + xa], gb[Y * B.w + X]]);
    }
    var n = pairs.length, knots = [];
    if (n < 200) { for (i = 0; i < 256; i++) out[i] = i; return out; }
    if (bg) {
      // the film range of one onto that of the other, then any large plain area beside it, such as a margin
      var a0 = m.la[0], a1 = m.la[1], b0 = m.lb[0], b1 = m.lb[1]; knots = [[0, 0], [b0, a0], [b1, a1]];
      var hist = new Float64Array(256), bins = []; pairs.forEach(function (p) { hist[Math.round(p[1])]++; });
      for (i = 0; i < 256; i++) if (hist[i] > 0.04 * n && (i > b1 + 3 || i < b0 - 3)) bins.push(i);
      bins.forEach(function (v) { var a = pairs.filter(function (p) { return Math.round(p[1]) === v; }).map(function (p) { return p[0]; }).sort(function (s, t) { return s - t; }); knots.push([v, a[a.length >> 1]]); });
      knots.push([255, 255]);
    } else {
      // equal ranks get equal grays
      var sa = pairs.map(function (p) { return p[0]; }).sort(function (s, t) { return s - t; }), sb = pairs.map(function (p) { return p[1]; }).sort(function (s, t) { return s - t; });
      for (i = 0; i < n;) { var v = Math.round(sb[i]), e = i, sum = 0; while (e < n && Math.round(sb[e]) === v) sum += sa[e++]; if (e - i >= Math.max(3, n * 0.0004)) knots.push([v, sum / (e - i)]); i = e; }
      if (!knots.length) knots.push([128, 128 * m.gain + m.bias]);
      if (knots[0][0] > 0) knots.unshift([0, Math.max(0, Math.min(knots[0][1], knots[0][1] - knots[0][0]))]);
      k = knots[knots.length - 1]; if (k[0] < 255) knots.push([255, Math.min(255, Math.max(k[1], k[1] + 255 - k[0]))]);
    }
    knots.sort(function (p, q) { return p[0] - q[0]; });
    for (i = 1; i < knots.length; i++) knots[i][1] = Math.max(knots[i][1], knots[i - 1][1]);
    for (i = 0, k = 0; i < 256; i++) { while (k < knots.length - 2 && knots[k + 1][0] <= i) k++; var p = knots[k], r = knots[k + 1] || p, w = r[0] > p[0] ? Math.max(0, Math.min(1, (i - p[0]) / (r[0] - p[0]))) : 0; out[i] = p[1] + (r[1] - p[1]) * w; }
    return out;
  }
  function gray(P) {
    if (P.gray) return P.gray; var d = pixels(P).data, g = P.gray = new Float32Array(P.w * P.h);
    for (var i = 0; i < g.length; i++) g[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2]; return g;
  }
  // the middle 96% of the grays in a box
  function spread(P, b) {
    var x = Math.max(0, Math.floor(b[0])), y = Math.max(0, Math.floor(b[1])), d = P.c.getContext("2d", { willReadFrequently: true }).getImageData(x, y, Math.max(1, Math.min(P.w - x, Math.ceil(b[2] - b[0]))), Math.max(1, Math.min(P.h - y, Math.ceil(b[3] - b[1])))).data, v = [], st = 4 * Math.max(1, Math.floor(d.length / 160000));
    for (var i = 0; i < d.length; i += st) v.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    v.sort(function (p, q) { return p - q; }); var lo = v[Math.floor(v.length * 0.02)], hi = v[Math.floor(v.length * 0.98)];
    return hi - lo < 8 ? [(lo + hi) / 2 - 4, (lo + hi) / 2 + 4] : [lo, hi];
  }
  function coded(src, lv, red) {
    var c = newCanvas(src.width, src.height), im = src.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, src.width, src.height), d = im.data, k = 255 / (lv[1] - lv[0]);
    for (var i = 0; i < d.length; i += 4) { var v = Math.max(0, Math.min(255, (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] - lv[0]) * k)); d[i] = red ? 255 - v : 0; d[i + 1] = d[i + 2] = red ? 0 : v; }
    c.getContext("2d").putImageData(im, 0, 0); return c;
  }
  function leveled(P, lv, neg) {
    var im = P.c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, P.w, P.h), d = im.data, k = 255 / (lv[1] - lv[0]), c = newCanvas(P.w, P.h);
    for (var i = 0; i < d.length; i += 4) { var v = ((0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) - lv[0]) * k; d[i] = d[i + 1] = d[i + 2] = neg ? 255 - Math.max(0, Math.min(255, v)) : v; }
    c.getContext("2d").putImageData(im, 0, 0); return c;
  }
  // outline of the shared cells, as line pieces
  function edges(c) {
    var e = [], at = function (x, y) { return x >= 0 && y >= 0 && x < c.w && y < c.h && c.on[y * c.w + x]; };
    for (var y = 0; y < c.h; y++) for (var x = 0; x < c.w; x++) if (at(x, y)) {
      var l = (c.x || 0) + x * c.sx, r = l + c.sx, t = (c.y || 0) + y * c.sy, b = t + c.sy;
      if (!at(x, y - 1)) e.push([[l, t], [r, t]]); if (!at(x, y + 1)) e.push([[l, b], [r, b]]);
      if (!at(x - 1, y)) e.push([[l, t], [l, b]]); if (!at(x + 1, y)) e.push([[r, t], [r, b]]);
    }
    return e;
  }
  function start(S) {
    S.total = S.steps.reduce(function (s, q) { return s + q[0]; }, 0);
    scene = S;
    canvas.width = 1280; canvas.height = Math.round(1280 / S.ar);
    clock = still ? S.rest : 0;
    if (still) { stop(); draw(ctx, canvas.width, canvas.height, clock); label(); } else play();
  }

  /* ---------- the scene for a seam: zoom in, raise the contrast, glide an arrow along it ---------- */
  function buildSeam() {
    var m = found[cur], A = pics[m.pic], S = { seam: m, A: A }, len = m.to - m.from, mid = (m.from + m.to) / 2;
    S.all = [0, 0, A.w, A.h];
    var ar = A.w / A.h;
    if (ar < 1) S.all = grow(S.all, (A.h - A.w) / 2, 0); else if (ar > 2.4) S.all = grow(S.all, 0, (A.w / 2.4 - A.h) / 2);
    // the cyan marks sit just past both ends of the line: leave room for them when the line runs to the edge of the image
    var room = 1.8 * (S.all[2] - S.all[0]) / 60;
    if (m.turned ? m.from - S.all[0] < room || S.all[2] - m.to < room : m.from - S.all[1] < room || S.all[3] - m.to < room) S.all = m.turned ? grow(S.all, room, 0) : grow(S.all, 0, room);
    S.ar = ar = (S.all[2] - S.all[0]) / (S.all[3] - S.all[1]);
    var along = Math.max(60, len * 1.35), w = m.turned ? along : along * ar, h = m.turned ? along / ar : along, cx = m.turned ? mid : m.at, cy = m.turned ? m.at : mid;
    if (w > S.all[2] - S.all[0]) { w = S.all[2] - S.all[0]; h = S.all[3] - S.all[1]; }
    S.near = opt.zoom ? [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2] : S.all;
    // contrast window: the middle tones right beside the seam
    var g = A.c.getContext("2d", { willReadFrequently: true }), r = 26, b = m.turned ? [m.from, m.at - r, len, 2 * r] : [m.at - r, m.from, 2 * r, len];
    b[0] = Math.max(0, b[0]); b[1] = Math.max(0, b[1]); b[2] = Math.min(b[2], A.w - b[0]); b[3] = Math.min(b[3], A.h - b[1]);
    var d = g.getImageData(b[0], b[1], Math.max(1, b[2]), Math.max(1, b[3])).data, v = [], i;
    for (i = 0; i < d.length; i += 4) v.push(m.dark ? Math.max(d[i], d[i + 1], d[i + 2]) : (d[i] + d[i + 1] + d[i + 2]) / 3);   // a dark field: the brightest channel
    v.sort(function (p, q) { return p - q; });
    var lo = v[Math.floor(v.length * 0.15)], hi = v[Math.floor(v.length * 0.85)], c = (lo + hi) / 2, half = Math.max(m.dark ? 3 : m.faint ? 4 : 9, (hi - lo) * 0.9), k = 127 / half;
    var x0 = Math.max(0, Math.floor(S.near[0])), y0 = Math.max(0, Math.floor(S.near[1])), x1 = Math.min(A.w, Math.ceil(S.near[2])), y1 = Math.min(A.h, Math.ceil(S.near[3]));
    var im = g.getImageData(x0, y0, x1 - x0, y1 - y0);
    for (i = 0; i < im.data.length; i++) if ((i & 3) !== 3) im.data[i] = 128 + (im.data[i] - c) * k;
    S.hot = newCanvas(x1 - x0, y1 - y0); S.hot.getContext("2d").putImageData(im, 0, 0); S.hotAt = [x0, y0];
    // the arrow comes from the roomier side
    S.side = (m.turned ? cy - m.box[1] < m.box[3] - cy : cx - m.box[0] < m.box[2] - cx) ? 1 : -1;
    var B = opt.boost ? 1 : 0, far = { move: 0, hot: 0, arrow: 0, go: 0 }, a = { move: 1, hot: 0, arrow: 0, go: 0 }, z = { move: 1, hot: B, arrow: 1, go: 0 }, e = { move: 1, hot: B, arrow: 1, go: 1 };
    S.steps = [[900, far, far], [1300, far, a], [700, a, z], [3000, z, e], [2600, e, z], [600, z, a], [900, a, far]];
    S.rest = 4200;
    start(S);
  }
  function drawSeam(g, W, H, t) {
    var S = scene, m = S.seam, s = stateAt(t), z = [0, 1, 2, 3].map(function (i) { return S.all[i] + (S.near[i] - S.all[i]) * s.move; }), k = W / (z[2] - z[0]);
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1;
    g.fillStyle = document.body.classList.contains("quarto-dark") ? "#363636" : "#ffffff"; g.fillRect(0, 0, W, H);
    g.setTransform(k, 0, 0, k, -z[0] * k, -z[1] * k); g.imageSmoothingQuality = "high"; g.imageSmoothingEnabled = k < 3;
    g.drawImage(S.A.c, 0, 0);
    if (s.hot > 0) { g.globalAlpha = s.hot; g.drawImage(S.hot, S.hotAt[0], S.hotAt[1]); g.globalAlpha = 1; }
    g.imageSmoothingEnabled = true;
    g.setTransform(1, 0, 0, 1, 0, 0); g.lineCap = "round"; g.lineJoin = "round";
    function to(u, v) { var x = m.turned ? u : m.at + v, y = m.turned ? m.at + v : u; return [(x - z[0]) * k, (y - z[1]) * k]; }
    function stroke(ps, col, w) { [["#111", w * 1.9], [col, w]].forEach(function (q) { g.beginPath(); ps.forEach(function (p, i) { g[i ? "lineTo" : "moveTo"](p[0], p[1]); }); g.strokeStyle = q[0]; g.lineWidth = q[1]; g.stroke(); }); }
    // ticks just past both ends, so the seam itself stays uncovered
    var u = W / 60 / k, w = W / 330;
    stroke([to(m.from - 0.4 * u, 0), to(m.from - 1.4 * u, 0)], "#03e5ff", w); stroke([to(m.to + 0.4 * u, 0), to(m.to + 1.4 * u, 0)], "#03e5ff", w);
    if (s.arrow > 0) {
      var at = m.from + (m.to - m.from) * (0.06 + 0.88 * s.go), tip = to(at, S.side * u * 0.45), dir = m.turned ? [0, S.side] : [S.side, 0], n = [dir[1], dir[0]], L = W / 13, hd = W / 48;
      g.globalAlpha = s.arrow;
      var tail = [tip[0] + dir[0] * L, tip[1] + dir[1] * L], q = function (o) { return [tip[0] + dir[0] * hd + n[0] * hd * 0.62 * o, tip[1] + dir[1] * hd + n[1] * hd * 0.62 * o]; };
      stroke([tail, tip], "#e262e2", W / 200); stroke([q(1), tip, q(-1)], "#e262e2", W / 200);
      g.globalAlpha = 1;
    }
  }
  /* ---------- the scene for a painted area: tighten the levels, then color it ---------- */
  function buildPaint() {
    var m = found[cur], A = pics[m.pic], S = { paint: m, A: A }, t = m.tones[0], half = Math.max(7, 4 * (m.sd || 1.5)), i, c;
    S.all = [0, 0, A.w, A.h];
    var ar = A.w / A.h; if (ar < 1) S.all = grow(S.all, (A.h - A.w) / 2, 0); else if (ar > 2.4) S.all = grow(S.all, 0, (A.w / 2.4 - A.h) / 2);
    S.ar = ar = (S.all[2] - S.all[0]) / (S.all[3] - S.all[1]);
    var w = 1.5 * (m.box[2] - m.box[0]) + 20, h = 1.5 * (m.box[3] - m.box[1]) + 20, cx = (m.box[0] + m.box[2]) / 2, cy = (m.box[1] + m.box[3]) / 2;
    if (w / h < ar) w = h * ar; else h = w / ar;
    S.near = !opt.zoom || w > 0.75 * (S.all[2] - S.all[0]) ? S.all : [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
    S.hot = leveled(A, opt.tight ? (m.dark ? [0, Math.max(6, 2.5 * m.level)] : [t - half, t + half]) : [0, 255], false);
    c = S.cover = newCanvas(m.w, m.h); var im = new ImageData(m.w, m.h), d = im.data;
    for (i = 0; i < m.mask.length; i++) if (m.mask[i]) { d[4 * i] = 3; d[4 * i + 1] = 229; d[4 * i + 2] = 255; d[4 * i + 3] = 255; }
    c.getContext("2d").putImageData(im, 0, 0);
    var o = { move: 0, hot: 0, fill: 0 }, z = { move: 1, hot: 0, fill: 0 }, l = { move: 1, hot: 1, fill: 0 }, f = { move: 1, hot: 1, fill: m.dark ? 0.85 : 0.62 };       // on black, the cyan needs to be nearly solid to show
    S.steps = [[1100, o, o]].concat(S.near === S.all ? [] : [[900, o, z]], [[1000, z, l], [1700, l, l], [500, l, f], [1500, f, f], [500, f, l], [900, l, l], [500, l, f], [1200, f, f], [1000, f, o]]);
    S.rest = 5600; start(S);
  }
  function drawPaint(g, W, H, t) {
    var S = scene, s = stateAt(t), z = [0, 1, 2, 3].map(function (i) { return S.all[i] + (S.near[i] - S.all[i]) * s.move; }), k = W / (z[2] - z[0]);
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1;
    g.fillStyle = document.body.classList.contains("quarto-dark") ? "#363636" : "#ffffff"; g.fillRect(0, 0, W, H);
    g.setTransform(k, 0, 0, k, -z[0] * k, -z[1] * k); g.imageSmoothingQuality = "high"; g.imageSmoothingEnabled = true;
    g.drawImage(S.A.c, 0, 0);
    if (s.hot > 0) { g.globalAlpha = s.hot; g.drawImage(S.hot, 0, 0); }
    if (s.fill > 0) { g.globalAlpha = s.fill; g.drawImage(S.cover, 0, 0); }
    g.globalAlpha = 1;
  }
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
    if (scene.seam) return drawSeam(g, W, H, t);
    if (scene.paint) return drawPaint(g, W, H, t);
    if (scene.enh) return drawEnhance(g, W, H, t);
    var S = scene, m = S.m, s = stateAt(t), v = s.move, z = [0, 1, 2, 3].map(function (i) { return S.all[i] + (S.near[i] - S.all[i]) * v; }), k = W / (z[2] - z[0]);
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1;
    g.fillStyle = document.body.classList.contains("quarto-dark") ? "#363636" : "#ffffff"; g.fillRect(0, 0, W, H);
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
    var view = [k, 0, -z[0] * k, 0, k, -z[1] * k], set = function (M) { var Q = mul(view, M); g.setTransform(Q[0], Q[3], Q[1], Q[4], Q[2], Q[5]); };
    var I = [1, 0, 0, 0, 1, 0];
    var hot = S.tightA ? s.hot : 0, lay = function (p, q) { g.drawImage(p, 0, 0); if (hot > 0) { g.globalAlpha = hot; g.drawImage(q, 0, 0); g.globalAlpha = 1; } };
    set(I); lay(S.A.c, S.tightA);
    if (S.two && !S.whole) { set(S.M0); lay(S.B.c, S.tightB); }
    // the moving copy
    var th = S.s0.th + S.turn * v, a = S.s0.a + (S.s1.a - S.s0.a) * v, b = S.s0.b + (S.s1.b - S.s0.b) * v, d = S.s0.d + (S.s1.d - S.s0.d) * v, c = Math.cos(th), n = Math.sin(th);
    var M = v === 0 ? S.M0.slice() : v === 1 ? S.M1.slice() : [c * a, c * b - n * d, 0, n * a, n * b + c * d, 0];
    if (v > 0 && v < 1) { var q = pt(M, S.mid); M[2] = S.c0[0] + (S.c1[0] - S.c0[0]) * v - q[0]; M[5] = S.c0[1] + (S.c1[1] - S.c0[1]) * v - q[1]; }
    if (s.on > 0.5) {
      set(M); g.save(); path(g, S.cut); g.clip();
      if (s.neg < 1) { g.globalAlpha = s.alpha; g.drawImage(S.pos, 0, 0); if (hot > 0) { g.globalAlpha = s.alpha * hot; g.drawImage(S.tightB, 0, 0); } }
      if (s.neg > 0) { g.globalAlpha = s.alpha * s.neg; g.drawImage(S.neg, 0, 0); }
      if (S.red && s.tint > 0) {
        g.globalAlpha = s.tint; g.fillStyle = "#000"; g.fillRect(0, 0, S.B.w, S.B.h); g.globalCompositeOperation = "lighter";
        g.drawImage(S.cyan, 0, 0); set(I); g.drawImage(S.red, 0, 0); g.globalCompositeOperation = "source-over";
      }
      g.restore();
    }
    // outlines
    g.setTransform(1, 0, 0, 1, 0, 0); g.lineJoin = "round";
    var line = function (T, ps, col, al) {
      if (S.edge) { var Q = mul(view, ps === S.boxB ? mul(T, m.T) : T); g.beginPath(); g.lineCap = "round"; S.edge.forEach(function (e) { var p = pt(Q, e[0]), q = pt(Q, e[1]); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); }); }
      else path(g, ps.map(function (p) { return pt(mul(view, T), p); }));
      g.globalAlpha = al * 0.6; g.strokeStyle = "#111"; g.lineWidth = W / 210; g.stroke();
      g.globalAlpha = al; g.strokeStyle = col; g.lineWidth = W / 370; g.stroke();
    };
    if (s.mark > 0.42) { line(I, S.boxA, "#03e5ff", (s.mark - 0.4) / 0.6); if (s.on > 0.5 && s.two > 0) line(M, S.boxB, "#e262e2", s.two * (s.mark - 0.4) / 0.6); }
    g.globalAlpha = 1;
  }

  /* ---------- playback ---------- */
  function label() { var b = $(".io-play"); b.innerHTML = '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="' + (playing ? "M2 1h3v10H2zM7 1h3v10H7z" : "M2 .8v10.4L11 6z") + '"/></svg><span>' + (playing ? "Pause" : "Play") + "</span>"; $(".io-time").value = scene ? Math.round(1000 * ((clock % scene.total) / scene.total)) : 0; }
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
  function fileName() { return "image-" + (scene.enh ? "enhanced" : scene.seam ? (scene.seam.faint ? "faint-break" : "seam") : scene.paint ? (scene.paint.hint ? "smooth-area" : scene.paint.dark ? "blacked-out-area" : scene.paint.soft ? "low-grain-area" : "painted-area") : (type(scene.m) === "band" ? "band-" : type(scene.m) === "background" ? "background-" : "duplicate-") + opt.mode) + (found.length > 1 ? "-" + (cur + 1) : ""); }
  function saveGif() {
    var b = $(".io-gif"), W = scene.enh ? 640 : 540, H = Math.round(W / scene.ar), c = newCanvas(W, H), g = c.getContext("2d", { willReadFrequently: true }), list = frames(), i = 0, me = scene, was = playing;
    function grab(t) { draw(g, W, H, t); return g.getImageData(0, 0, W, H).data; }
    b.disabled = true; stop();
    var gif = GifWriter(W, H, [0, Math.floor(list.length / 3), Math.floor(list.length * 0.7)].map(function (k) { return grab(list[k][0]); }));
    (function next() {
      if (me !== scene) { b.disabled = false; b.textContent = "Download GIF"; return; }     // changed while working
      for (var e = performance.now() + 40; i < list.length && performance.now() < e; i++) gif.add(grab(list[i][0]), list[i][1]);
      b.textContent = "Making GIF " + Math.round(100 * i / list.length) + "%";
      if (i < list.length) return setTimeout(next, 0);
      var a = document.createElement("a"), url = URL.createObjectURL(new Blob([gif.end()], { type: "image/gif" }));
      a.href = url; a.download = fileName() + ".gif"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      b.disabled = false; b.textContent = "Download GIF"; if (was) play();
    })();
  }

  // the frame on screen, drawn again at a larger size
  function saveFrame() {
    if (!scene) return; stop(); draw(ctx, canvas.width, canvas.height, clock);
    var W = 1920, c = newCanvas(W, W / scene.ar), name = fileName() + "-frame"; draw(c.getContext("2d", { willReadFrequently: true }), c.width, c.height, clock);
    c.toBlob(function (b) { var a = document.createElement("a"), url = URL.createObjectURL(b); a.href = url; a.download = name + ".png"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 5000); }, "image/png");
  }

  /* ---------- one finding as a PDF: what was found, the numbers, the files, and two still frames ---------- */
  var logo = null, NAMED = { copy: "Duplicated piece", background: "Shared background", band: "Repeated band", paint: "Filled area", seam: "Seam or break" };
  function jpeg(t) {
    var W = 1400, c = newCanvas(W, Math.round(W / scene.ar)), g = c.getContext("2d", { willReadFrequently: true }); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); draw(g, c.width, c.height, t);
    return new Promise(function (ok) { c.toBlob(async function (b) { ok({ bytes: new Uint8Array(await b.arrayBuffer()), w: c.width, h: c.height }); }, "image/jpeg", 0.9); });
  }
  async function digest(file) { try { var h = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())); return Array.prototype.map.call(h, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); } catch (e) { return ""; } }
  async function saveSheet() {
    if (!scene) return; var b = $(".io-sheet"), me = scene, name = fileName() + "-report", m = scene.m || scene.seam || scene.paint || {}, d = new Date(), two = function (v) { return ("0" + v).slice(-2); };
    stop(); b.disabled = true;
    try {
      if (logo === null) { try { var q = await fetch("excel-forensics/logo.jpg"); logo = q.ok ? { bytes: new Uint8Array(await q.arrayBuffer()), w: 420, h: 357 } : false; } catch (e) { logo = false; } }
      var used = [], B = [], k, shown = Math.min(clock, scene.total || clock), rest = scene.rest !== undefined ? scene.rest : shown;
      [m.a, m.b, m.pic].concat(scene.enh ? [pics.indexOf(lev.pic)] : []).forEach(function (i) { if (i !== undefined && i >= 0 && pics[i] && used.indexOf(pics[i]) < 0) used.push(pics[i]); });
      var label = app.querySelector(".io-list input:checked"); label = label && label.parentNode ? label.parentNode.textContent.trim() : "";
      B.push({ pair: ["Check", (tab === "levels" ? "Enhance" : NAMED[type(found[cur])]) + (label ? ", " + label : "")] });
      for (k = 0; k < used.length; k++) { var p = used[k], h = p.file ? await digest(p.file) : ""; B.push({ pair: [used.length > 1 ? "Image " + (k + 1) : "Image", p.name + (p.from ? " (" + p.from + (p.shrunk ? ", reduced to " + p.w + " × " + p.h + " for the check" : "") + ")" : "")] }); if (h) B.push({ pair: ["SHA-256", h] }); else B.push({ pair: ["SHA-256", "Not available. This picture did not come from a file."] }); }
      B.push({ pair: ["Report made", d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes())] });
      B.push({ p: "This sheet records one result of an automatic check. It has not been reviewed by a person. A result is a reason to look closely at the images and to ask the authors, and it does not show how or why the feature arose. Many such features have ordinary explanations. The SHA-256 value identifies the exact file that was read.", gray: 0.25 });
      B.push({ p: "Disclaimer. This report is provided as is, for information only, with no warranty of accuracy or completeness. It is not a finding of error or misconduct. Matthew B. Jan\u00e9 takes no responsibility for any decision or action taken on the basis of this report or of the tool that produced it. Anyone relying on it should check the results independently.", bold: true });
      B.push({ h: "What was found" }); B.push({ p: $(".io-say").textContent.trim() });
      var tiles = app.querySelectorAll(".as-stats .as-stat"); if (tiles.length) { B.push({ h: "Measurements" }); Array.prototype.forEach.call(tiles, function (t) { var v = t.querySelector(".as-stat-val"), l = t.querySelector(".as-key"); if (v && l) B.push({ pair: [l.textContent.trim(), v.textContent.trim()] }); }); }
      B.push({ img: await jpeg(0), note: "Frame 1. The start of the animation" });
      if (scene.m && rest > 2700) B.push({ img: await jpeg(2700), note: "Frame 2. The two areas outlined" });
      if (Math.abs(rest) > 1) B.push({ img: await jpeg(rest), note: scene.enh ? "With the chosen settings" : "The comparison, as the animation shows it" });
      if (Math.abs(shown - rest) > 250 && shown > 250) B.push({ img: await jpeg(shown), note: "The frame on screen when this sheet was made" });
      B.push({ p: "Frames are drawn by the Image Forensics Suite from the files named above. Outlines, arrows, and contrast changes are added by the tool and are not part of the original images.", small: true, gray: 0.4 });
      if (me !== scene) return;
      var bytes = FindingSheet.build({ title: "Image forensics finding", byline: "Image Forensics Suite by Matthew B. Jan\u00e9 \u00b7 matthewbjane.com/image-overlap.html", footer: "Image Forensics Suite \u00b7 Matthew B. Jan\u00e9 \u00b7 " + used.map(function (p) { return p.name; }).join(", ").slice(0, 70), logo: logo || null, blocks: B });
      var a = document.createElement("a"), url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })); a.href = url; a.download = name + ".pdf"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    } finally { b.disabled = false; }
  }

  /* ---------- enhance: black point, white point, gamma, and false color by hand, with an animation ---------- */
  var lev = { lo: 0, hi: 255, gamma: 1, neg: false, view: "gray", cycles: 3, soft: 0, equal: false, pic: null, hist: null, src: null, area: null }, lc = $(".io-lev"), hc = $(".io-hist"), due = 0, rub = null, picking = false;
  function levelsTab() {
    var p = pics[look = Math.min(look, pics.length - 1)]; say(""); app.classList.add("has-levels");
    if (lev.pic !== p) { lev.pic = p; lev.area = null; frameLevels(); auto(); } else { if (!lev.src) frameLevels(); paintLevels(); }
  }
  // read the part of the picture that is on view: all of it, or the area someone picked
  function frameLevels() {
    var p = lev.pic, a = lev.area || [0, 0, p.w, p.h], w = lev.w = a[2] - a[0], h = lev.h = a[3] - a[1], d, i, y;
    lev.src = p.c.getContext("2d", { willReadFrequently: true }).getImageData(a[0], a[1], w, h); lev.smooth = null; lev.noise = null; d = lev.src.data;
    var H = lev.hist = new Float64Array(256), f = lev.film = new Float64Array(256), w4 = 4 * w;
    for (i = 0; i < d.length; i += 4) {
      var v = Math.round((d[i] + d[i + 1] + d[i + 2]) / 3), x = Math.abs(d[i] - d[i + 4]); y = Math.abs(d[i] - d[i + w4]); H[v]++;
      if (x + y > 0 && x < 13 && y < 13) f[v]++;      // slight changes from pixel to pixel: grain
    }
    lc.width = w; lc.height = h; lc.classList.toggle("is-near", !!lev.area);
    lc.style.width = lev.area ? "min(100%, " + (78 * w / h).toFixed(2) + "vh)" : "";
    $(".io-out").hidden = !lev.area; setPicking(false);
  }
  // a window around the most common gray that has grain and isn't blank paper or solid black
  function auto() {
    var h = lev.hist, f = lev.film, best = 0, at = 128, i, k, v, n = 0, c = 0, lo, hi;
    for (i = 20; i < 248; i++) { v = 0; for (k = -6; k <= 6; k++) v += f[i + k] || 0; if (v > best) { best = v; at = i; } }
    for (i = Math.max(1, at - 18); i <= Math.min(254, at + 18); i++) n += h[i];
    for (i = Math.max(1, at - 18); i <= Math.min(254, at + 18); i++) { c += h[i]; if (lo === undefined && c > 0.04 * n) lo = i; if (hi === undefined && c > 0.96 * n) hi = i; }
    if (lo === undefined) { lo = 0; hi = 255; }
    lev.lo = Math.max(0, Math.min(lo - 1, at - 5)); lev.hi = Math.min(255, Math.max(hi + 1, at + 5)); lev.gamma = 1; paintLevels();
  }
  // gray in -> gray out
  function table(s) {
    var lut = new Uint8ClampedArray(256), i, v, sum = 0, run = 0;
    if (s.equal) for (i = Math.round(s.lo); i <= s.hi; i++) sum += s.hist[i];      // equalize using only the grays between the two points
    for (i = 0; i < 256; i++) {
      v = (i - s.lo) / Math.max(1, s.hi - s.lo);
      if (s.equal) { if (i >= s.lo && i <= s.hi) run += s.hist[i]; v = i <= s.lo ? 0 : i >= s.hi ? 1 : run / (sum || 1); }
      v = 255 * Math.pow(Math.max(0, Math.min(1, v)), 1 / s.gamma); lut[i] = s.neg ? 255 - v : v;
    }
    return lut;
  }
  function render(src, w, h, s, memo) {
    var lut = table(s), o = new ImageData(w, h), d = o.data, q = src.data;
    if (s.view === "gray" && !s.soft) for (var i = 0; i < d.length; i += 4) { d[i] = lut[q[i]]; d[i + 1] = lut[q[i + 1]]; d[i + 2] = lut[q[i + 2]]; d[i + 3] = 255; }
    else mapped(d, lut, q, w, h, s, memo);
    return o;
  }
  function paintLevels() {
    if (scene && scene.enh) leaveMovie();
    $(".io-lo").value = lev.lo; $(".io-hi").value = lev.hi; $(".io-gam").value = Math.round(100 * Math.log2(lev.gamma)); $(".io-neg").checked = lev.neg; $(".io-neg").nextElementSibling.textContent = lev.neg ? "On" : "Off";
    $(".io-lo-v").textContent = lev.lo; $(".io-hi-v").textContent = lev.hi; $(".io-gam-v").textContent = lev.gamma.toFixed(2);
    app.querySelectorAll("[name=io-view]").forEach(function (r) { r.checked = r.value === lev.view; }); app.dataset.view = lev.view;
    $(".io-cyc").value = lev.cycles; $(".io-cyc-v").textContent = lev.cycles; $(".io-soft").value = lev.soft; $(".io-soft-v").textContent = lev.soft ? lev.soft + " px" : "Off"; $(".io-equal").checked = lev.equal; $(".io-equal").nextElementSibling.textContent = lev.equal ? "On" : "Off";
    if (due) return; due = requestAnimationFrame(function () {
      due = 0; if (!lev.pic || !lev.src) return; var i;
      lc.getContext("2d").putImageData(render(lev.src, lev.w, lev.h, lev, lev), 0, 0);
      // histogram on a square-root scale, with the kept range shaded
      var g = hc.getContext("2d"), W = hc.width = 512, H = hc.height = 150, top = 0, css = getComputedStyle(app); for (i = 1; i < 255; i++) top = Math.max(top, Math.sqrt(lev.hist[i]));
      g.fillStyle = css.getPropertyValue("--mbj-accent-wash"); g.fillRect(lev.lo * 2, 0, (lev.hi - lev.lo) * 2, H);
      g.fillStyle = css.getPropertyValue("--mbj-text"); for (i = 0; i < 256; i++) { var b = Math.min(H, H * 0.95 * Math.sqrt(lev.hist[i]) / (top || 1)); g.fillRect(i * 2, H - b, 2, b); }
      g.fillStyle = css.getPropertyValue("--mbj-accent"); g.fillRect(lev.lo * 2 - 1, 0, 3, H); g.fillRect(lev.hi * 2 - 2, 0, 3, H);
    });
  }
  // one gray value per pixel, softened if asked, then shown as gray, repeating colors, contour lines, or edges
  function mapped(d, lut, s, w, h, L, memo) {
    var n = w * h, i, x, y;
    if (!memo.smooth || memo.smooth.key !== L.soft) {
      var a = new Float32Array(n); for (i = 0; i < n; i++) a[i] = 0.299 * s[4 * i] + 0.587 * s[4 * i + 1] + 0.114 * s[4 * i + 2];
      for (var r = 0; r < (L.soft ? 3 : 0); r++) a = boxed(a, w, h, L.soft);
      memo.smooth = { key: L.soft, a: a };
    }
    if (L.view === "noise") {
      var r = 3 + L.soft, key = r + "", N = memo.noise && memo.noise.key === key ? memo.noise : (memo.noise = { key: key, a: grain(s, w, h, r) }), m = N.a, pick = [];
      for (i = 0; i < n; i += 1 + ((n / 40000) | 0)) pick.push(m[i]);
      pick.sort(function (a, b) { return a - b; }); var hi = Math.max(0.25, pick[Math.floor(pick.length * 0.98)] || 0);
      // square-root scale, so that a little grain is told apart from none at all
      for (i = 0; i < n; i++) { var t = 255 * Math.sqrt(Math.min(1, m[i] / hi)); d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = L.neg ? 255 - t : t; d[4 * i + 3] = 255; }
      return;
    }
    var g = memo.smooth.a, u = new Float32Array(n), v, p, q;
    for (i = 0; i < n; i++) { v = Math.max(0, Math.min(254.999, g[i])); p = v | 0; u[i] = lut[p] + (lut[p + 1] - lut[p]) * (v - p); }
    if (L.view === "edges") {
      var E = new Float32Array(n), some = [];
      for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
        i = y * w + x; var l = x ? 1 : 0, t = x < w - 1 ? 1 : 0, o = y ? w : 0, b = y < h - 1 ? w : 0;
        p = u[i + t] - u[i - l] + 0.5 * (u[i + t + b] - u[i - l + b] + u[i + t - o] - u[i - l - o]); q = u[i + b] - u[i - o] + 0.5 * (u[i + b + t] - u[i - o + t] + u[i + b - l] - u[i - o - l]);
        E[i] = Math.sqrt(p * p + q * q); if (E[i] > 0.5 && i % 5 === 0) some.push(E[i]);
      }
      // scale to the stronger edges, on a square-root curve so that faint ones show
      some.sort(function (a, b) { return a - b; }); var top = Math.max(4, some[Math.floor(some.length * 0.95)] || 0);
      for (i = 0; i < n; i++) { d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = 255 * Math.sqrt(E[i] / top); d[4 * i + 3] = 255; }
      return;
    }
    // repeating colors: each cycle runs dark blue, cyan, white, orange, red, and back
    var C = [[20, 20, 70], [0, 130, 200], [90, 225, 225], [250, 250, 235], [250, 190, 60], [215, 60, 50], [90, 15, 75]], N = C.length, k = L.cycles;
    for (i = 0; i < n; i++) {
      p = 4 * i; v = u[i] / 255; d[p + 3] = 255;
      if (L.view === "gray") d[p] = d[p + 1] = d[p + 2] = u[i];
      else if (L.view === "color") { v = v * k; v = (v >= k ? 0.99999 : v - Math.floor(v)) * N; q = Math.floor(v); v -= q; var c0 = C[q], c1 = C[(q + 1) % N]; d[p] = c0[0] + (c1[0] - c0[0]) * v; d[p + 1] = c0[1] + (c1[1] - c0[1]) * v; d[p + 2] = c0[2] + (c1[2] - c0[2]) * v; }
      else {               // a line where the level changes from one pixel to the next
        q = Math.min(k * 2 - 1, Math.floor(v * k * 2)); x = i % w;
        var e = (x < w - 1 && Math.min(k * 2 - 1, Math.floor(u[i + 1] / 255 * k * 2)) !== q) || (i + w < n && Math.min(k * 2 - 1, Math.floor(u[i + w] / 255 * k * 2)) !== q);
        d[p] = d[p + 1] = d[p + 2] = e ? 0 : 200 + 55 * q / Math.max(1, k * 2 - 1);
      }
    }
  }
  // How much grain each small area has. Each pixel is compared with its three neighbors in a 2 x 2 square
  // (a - b - c + d), which cancels smooth shading and straight edges and leaves the grain. The result is
  // averaged over a window. Strong values are capped so that the rim of a band or a letter doesn't swamp it.
  function grain(s, w, h, r) {
    var n = w * h, g = new Float32Array(n), d = new Float32Array(n), i, x, y, some = [];
    for (i = 0; i < n; i++) g[i] = (s[4 * i] + s[4 * i + 1] + s[4 * i + 2]) / 3;
    for (y = 0; y < h - 1; y++) for (x = 0; x < w - 1; x++) { i = y * w + x; d[i] = Math.abs(g[i] - g[i + 1] - g[i + w] + g[i + w + 1]); if (d[i] > 0 && (x + y) % 9 === 0) some.push(d[i]); }
    for (y = 0; y < h; y++) d[y * w + w - 1] = w > 1 ? d[y * w + w - 2] : 0;
    for (x = 0; x < w; x++) d[(h - 1) * w + x] = h > 1 ? d[(h - 2) * w + x] : 0;
    some.sort(function (a, b) { return a - b; }); var cap = Math.max(3, 5 * (some[some.length >> 1] || 0));
    for (i = 0; i < n; i++) if (d[i] > cap) d[i] = cap;
    r = Math.max(1, Math.min(r, (Math.min(w, h) - 1) >> 1));
    return boxed(boxed(d, w, h, r), w, h, r);
  }
  function boxed(a, w, h, r) {
    var b = new Float32Array(a.length), c = new Float32Array(a.length), x, y, s, n = 2 * r + 1, m = Math.min, M = Math.max;
    for (y = 0; y < h; y++) { var o = y * w; s = 0; for (x = -r; x <= r; x++) s += a[o + M(0, m(w - 1, x))]; for (x = 0; x < w; x++) { b[o + x] = s / n; s += a[o + m(w - 1, x + r + 1)] - a[o + M(0, x - r)]; } }
    for (x = 0; x < w; x++) { s = 0; for (y = -r; y <= r; y++) s += b[M(0, m(h - 1, y)) * w + x]; for (y = 0; y < h; y++) { c[y * w + x] = s / n; s += b[m(h - 1, y + r + 1) * w + x] - b[M(0, y - r) * w + x]; } }
    return c;
  }
  app.querySelectorAll("[name=io-view]").forEach(function (r) { r.addEventListener("change", function () { lev.view = this.value; lev.soft = lev.view === "contours" ? 2 : 0; paintLevels(); }); });
  $(".io-cyc").addEventListener("input", function () { lev.cycles = +this.value; paintLevels(); });
  $(".io-soft").addEventListener("input", function () { lev.soft = +this.value; paintLevels(); });
  $(".io-equal").addEventListener("change", function () { lev.equal = this.checked; paintLevels(); });
  $(".io-lo").addEventListener("input", function () { lev.lo = Math.min(254, +this.value); if (lev.hi <= lev.lo) lev.hi = lev.lo + 1; paintLevels(); });
  $(".io-hi").addEventListener("input", function () { lev.hi = Math.max(1, +this.value); if (lev.lo >= lev.hi) lev.lo = lev.hi - 1; paintLevels(); });
  $(".io-gam").addEventListener("input", function () { lev.gamma = Math.pow(2, this.value / 100); paintLevels(); });
  $(".io-neg").addEventListener("change", function () { lev.neg = this.checked; paintLevels(); });
  $(".io-auto").addEventListener("click", function () { if (lev.pic) auto(); });
  $(".io-reset").addEventListener("click", function () { lev.lo = 0; lev.hi = 255; lev.gamma = 1; lev.neg = lev.equal = false; lev.view = "gray"; lev.soft = 0; lev.cycles = 3; if (lev.pic) paintLevels(); });
  $(".io-png").addEventListener("click", function () { lc.toBlob(function (b) { var a = document.createElement("a"), url = URL.createObjectURL(b); a.href = url; a.download = (lev.view === "gray" ? "enhanced-" : lev.view + "-") + lev.lo + "-" + lev.hi + ".png"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 5000); }, "image/png"); });

  /* zooming: drag a box on the picture (with touch, press the button first, so that scrolling still works) */
  function setPicking(v) { picking = v; $(".io-near").classList.toggle("is-on", v); $(".io-near").setAttribute("aria-pressed", v); lc.classList.toggle("is-picking", v); $(".io-lev-tip").textContent = v ? "Drag a box around the area you want." : matchMedia("(pointer: coarse)").matches ? "To zoom in, press Zoom to an area, then drag a box on the image." : lev.area ? "Drag another box to go closer." : "Drag a box on the image to zoom in."; }
  function levSpot(e) { var r = lc.getBoundingClientRect(); return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))]; }
  function levRub() { var b = $(".io-rub"), r = lc.getBoundingClientRect(), o = lc.parentNode.getBoundingClientRect(); b.hidden = !rub; if (!rub) return; var q = [Math.min(rub.from[0], rub.to[0]), Math.min(rub.from[1], rub.to[1]), Math.abs(rub.to[0] - rub.from[0]), Math.abs(rub.to[1] - rub.from[1])]; b.style.left = r.left - o.left + q[0] * r.width + "px"; b.style.top = r.top - o.top + q[1] * r.height + "px"; b.style.width = q[2] * r.width + "px"; b.style.height = q[3] * r.height + "px"; }
  lc.addEventListener("pointerdown", function (e) { if (e.button || !lev.pic || (e.pointerType !== "mouse" && !picking)) return; e.preventDefault(); lc.setPointerCapture(e.pointerId); var q = levSpot(e); rub = { from: q, to: q }; });
  lc.addEventListener("pointermove", function (e) { if (rub) { rub.to = levSpot(e); levRub(); } });
  lc.addEventListener("pointerup", function () {
    if (!rub) return; var a = lev.area || [0, 0, lev.pic.w, lev.pic.h], x = [rub.from[0], rub.to[0]].sort(function (p, q) { return p - q; }), y = [rub.from[1], rub.to[1]].sort(function (p, q) { return p - q; }); rub = null; levRub();
    var n = [Math.floor(a[0] + x[0] * lev.w), Math.floor(a[1] + y[0] * lev.h), Math.ceil(a[0] + x[1] * lev.w), Math.ceil(a[1] + y[1] * lev.h)];
    if (n[2] - n[0] < 12 || n[3] - n[1] < 12) return;
    lev.area = n; frameLevels(); paintLevels();
  });
  lc.addEventListener("pointercancel", function () { rub = null; levRub(); });
  $(".io-near").addEventListener("click", function () { setPicking(!picking); });
  $(".io-out").addEventListener("click", function () { lev.area = null; frameLevels(); paintLevels(); });

  /* the animation: original, zoom, slide the settings to their final values, hold, and back */
  function leaveMovie() { stop(); scene = null; app.classList.remove("has-match"); app.classList.add("has-levels"); }
  function buildEnhance() {
    var p = lev.pic, S = { enh: true, A: p, set: { lo: lev.lo, hi: lev.hi, gamma: lev.gamma, neg: lev.neg, view: lev.view, cycles: lev.cycles, soft: lev.soft, equal: lev.equal, hist: lev.hist } }, k = Math.min(1, 1700 / Math.max(p.w, p.h)), a = lev.area;
    // a copy small enough to redraw many times a second, and the picked area at full detail
    S.work = piece(p, [0, 0, p.w, p.h], k); if (a) { var pad = [Math.max(0, a[0] - (a[2] - a[0])), Math.max(0, a[1] - (a[3] - a[1])), Math.min(p.w, a[2] + a[2] - a[0]), Math.min(p.h, a[3] + a[3] - a[1])]; S.detail = piece(p, pad, Math.min(1, 1700 / Math.max(pad[2] - pad[0], pad[3] - pad[1]))); }
    S.all = [0, 0, p.w, p.h]; var ar = p.w / p.h, want = Math.max(1, Math.min(2.4, ar));
    if (ar < want) S.all = grow(S.all, (p.h * want - p.w) / 2, 0); else if (ar > want) S.all = grow(S.all, 0, (p.w / want - p.h) / 2);
    S.near = S.all;
    if (a) { var w = a[2] - a[0], h = a[3] - a[1]; S.near = w / h < want ? grow(a, (h * want - w) / 2, 0) : grow(a, 0, (w / want - h) / 2); [0, 1].forEach(function (i) { var lo = S.near[i], hi = S.near[i + 2], d = 0, L = S.all[i], R = S.all[i + 2]; if (lo < L) d = L - lo; else if (hi > R) d = R - hi; S.near[i] += d; S.near[i + 2] += d; }); }
    S.strip = opt.values ? 0.062 : 0; S.ar = 1 / (1 / want + S.strip);
    var last = S.set.view !== "gray" || S.set.neg || S.set.equal || S.set.soft, o = { move: 0, go: 0, last: 0 }, z = { move: 1, go: 0, last: 0 }, g = { move: 1, go: 1, last: 0 }, f = { move: 1, go: 1, last: 1 }, end = last ? f : g;
    S.steps = [[1200, o, o]].concat(a ? [[1300, o, z], [500, z, z]] : [], [[2600, z, g]], last ? [[500, g, g], [900, g, f]] : [], [[2800, end, end], [1300, end, o]]);
    S.rest = S.steps.slice(0, -1).reduce(function (s, q) { return s + q[0]; }, 0) - 100;
    app.classList.remove("has-levels"); app.classList.add("has-match"); app.dataset.show = "enhance";
    var gam = lev.gamma.toFixed(2) !== "1.00", ends = [{ gray: "", color: "in false color", contours: "as contour lines", edges: "as edges", noise: "on the Noise view, which doesn't use the two points" }[lev.view], lev.equal && lev.view !== "noise" ? "equalized" : "", lev.neg ? "inverted" : ""].filter(Boolean);
    var t = "The animation goes from the original image to a black point of " + lev.lo + (gam ? ", a white point of " + lev.hi + ", and a gamma of " + lev.gamma.toFixed(2) : " and a white point of " + lev.hi) + (a ? ", zoomed in on the area you picked." : ".") + (ends.length ? " It ends " + ends.join(", ") + "." : "");
    $(".io-say").textContent = t; canvas.setAttribute("aria-label", "Animation. " + t);
    start(S);
  }
  function piece(p, b, k) {
    var w = Math.max(1, Math.round((b[2] - b[0]) * k)), h = Math.max(1, Math.round((b[3] - b[1]) * k)), c = newCanvas(w, h), g = c.getContext("2d", { willReadFrequently: true });
    g.imageSmoothingQuality = "high"; g.drawImage(p.c, b[0], b[1], b[2] - b[0], b[3] - b[1], 0, 0, w, h);
    return { box: b, kx: w / (b[2] - b[0]), ky: h / (b[3] - b[1]), w: w, h: h, px: g.getImageData(0, 0, w, h), out: newCanvas(w, h), memo: {} };
  }
  function drawEnhance(g, W, H, t) {
    var S = scene, s = stateAt(t), z = [0, 1, 2, 3].map(function (i) { return S.all[i] + (S.near[i] - S.all[i]) * s.move; }), k = W / (z[2] - z[0]), dark = document.body.classList.contains("quarto-dark"), ih = Math.round(W / ((z[2] - z[0]) / (z[3] - z[1])));
    var v = [Math.max(0, z[0]), Math.max(0, z[1]), Math.min(S.A.w, z[2]), Math.min(S.A.h, z[3])], P = S.detail && v[0] >= S.detail.box[0] && v[1] >= S.detail.box[1] && v[2] <= S.detail.box[2] && v[3] <= S.detail.box[3] ? S.detail : S.work;
    // the kept range narrows at an even pace to the eye
    var e = S.set, full = 255, w1 = Math.max(1, e.hi - e.lo), wt = full * Math.pow(w1 / full, s.go), f = w1 >= full ? 0 : (full - wt) / (full - w1), now = { lo: e.lo * f, hi: 255 - (255 - e.hi) * f, gamma: Math.pow(e.gamma, s.go), neg: false, view: "gray", soft: 0, equal: false };
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.fillStyle = dark ? "#363636" : "#ffffff"; g.fillRect(0, 0, W, H);
    g.save(); g.beginPath(); g.rect(0, 0, W, ih); g.clip();
    g.setTransform(k / P.kx, 0, 0, k / P.ky, (P.box[0] - z[0]) * k, (P.box[1] - z[1]) * k); g.imageSmoothingQuality = "high"; g.imageSmoothingEnabled = k / P.kx < 3;
    var key = [now.lo, now.hi, now.gamma].join();
    if (P.key !== key) { P.out.getContext("2d").putImageData(render(P.px, P.w, P.h, now, P.memo), 0, 0); P.key = key; }
    if (s.last < 1) g.drawImage(P.out, 0, 0);
    if (s.last > 0) { if (!P.end) { P.end = newCanvas(P.w, P.h); P.end.getContext("2d").putImageData(render(P.px, P.w, P.h, e, P.memo), 0, 0); } g.globalAlpha = s.last; g.drawImage(P.end, 0, 0); }
    g.restore();
    if (S.strip) {
      var top = ih, h = H - ih, m = W * 0.012, ink = dark ? "#f2f2f2" : "#222", bw = W * 0.2, bx = W - m - bw, by = top + h * 0.34, bh = h * 0.32;
      g.fillStyle = dark ? "#222222" : "#f1ede4"; g.fillRect(0, top, W, h); g.fillStyle = ink; g.textBaseline = "middle"; g.font = "600 " + Math.round(W * 0.0225) + "px 'JetBrains Mono', ui-monospace, monospace";
      g.fillText("Black " + Math.round(now.lo) + "   White " + Math.round(now.hi) + (e.gamma.toFixed(2) !== "1.00" ? "   Gamma " + now.gamma.toFixed(2) : "") + (s.last > 0.5 ? { gray: "", color: "   False color", contours: "   Contours", edges: "   Edges", noise: "   Noise" }[e.view] + (e.equal ? "   Equalized" : "") + (e.neg ? "   Inverted" : "") : ""), m, top + h / 2);
      var gr = g.createLinearGradient(bx, 0, bx + bw, 0); gr.addColorStop(0, "#000"); gr.addColorStop(1, "#fff"); g.fillStyle = gr; g.fillRect(bx, by, bw, bh);
      g.strokeStyle = "#e262e2"; g.lineWidth = Math.max(1.5, W / 420); g.strokeRect(bx + bw * now.lo / 255, by - bh * 0.35, Math.max(2, bw * (now.hi - now.lo) / 255), bh * 1.7);
    }
  }
  $(".io-animate").addEventListener("click", function () { if (lev.pic) buildEnhance(); });
  $(".io-back").addEventListener("click", function () { leaveMovie(); paintLevels(); });

  /* ---------- events ---------- */
  function setTab(t) { tab = t; app.dataset.tab = t; app.querySelectorAll(".as-tab").forEach(function (b) { b.setAttribute("aria-selected", b.dataset.tab === t ? "true" : "false"); }); }
  function setScope(v) { scope = v; app.querySelectorAll("[name=io-scope]").forEach(function (r) { r.checked = r.value === v; }); }
  app.querySelectorAll(".as-tab").forEach(function (b) { b.addEventListener("click", function () { if (tab === b.dataset.tab || loading) return; setTab(b.dataset.tab); thumbs(); begin(); }); });
  var slot = $(".io-slot");
  slot.querySelector("input").addEventListener("change", function () { take(Array.prototype.slice.call(this.files)); this.value = ""; });
  ["dragenter", "dragover"].forEach(function (n) { slot.addEventListener(n, function (e) { e.preventDefault(); slot.classList.add("is-over"); }); });
  ["dragleave", "drop"].forEach(function (n) { slot.addEventListener(n, function (e) { e.preventDefault(); slot.classList.remove("is-over"); }); });
  slot.addEventListener("drop", function (e) { take(Array.prototype.slice.call(e.dataTransfer.files)); });
  // a file dropped beside the box should not replace the page
  ["dragover", "drop"].forEach(function (n) { window.addEventListener(n, function (e) { if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, "Files") >= 0) e.preventDefault(); }); });
  document.addEventListener("paste", function (e) { if (e.clipboardData && e.clipboardData.files.length) take(Array.prototype.slice.call(e.clipboardData.files)); });
  app.querySelectorAll("[data-ex]").forEach(function (b) { b.addEventListener("click", function () { example(+b.dataset.ex); }); });
  $(".io-more").addEventListener("click", function () { extra = !extra; finish(all); });
  $(".io-kinds").addEventListener("click", function (e) { var b = e.target.closest("button"); if (!b) return; only = b.dataset.kind; finish(all); });
  $(".io-matrix").addEventListener("click", function (e) { var b = e.target.closest("button"); if (!b || b.disabled) return; var i = +b.dataset.i, j = +b.dataset.j; pair = pair && pair[0] === i && pair[1] === j ? null : [i, j]; finish(all); });
  $(".io-run").addEventListener("change", function () { run = this.value; app.dataset.run = run; only = ""; thumbs(); if (!loading) begin(); });
  $(".io-all").addEventListener("click", function () { if (loading) return; cut = ""; pics = []; boxes = []; look = 0; thumbs(); begin(); });
  $(".io-go").addEventListener("click", search);
  $(".io-unbox").addEventListener("click", function () { boxes = []; begin(); });
  $(".io-stop").addEventListener("click", function () { var p = partial; halt(); drawPick(); if (p.length) finish(p); else say("Stopped. Nothing was found yet."); });
  $(".io-play").addEventListener("click", function () { if (playing) stop(); else play(); });
  $(".io-time").addEventListener("input", function () { if (!scene) return; var v = +this.value; clock = v / 1000 * scene.total * 0.9999; stop(); draw(ctx, canvas.width, canvas.height, clock); });      // the time first: stop() puts the slider where the clock is
  $(".io-gif").addEventListener("click", saveGif);
  $(".io-sheet").addEventListener("click", saveSheet);
  $(".io-shot").addEventListener("click", saveFrame);
  app.addEventListener("change", function (e) {
    var t = e.target;
    if (t.name === "io-m") return show(+t.value);
    if (t.name === "io-scope") { scope = t.value; thumbs(); if (!loading) begin(); return; }
    if (t.name === "io-mode") opt.mode = t.value;
    else if (t.name === "io-what") opt.whole = t.value === "whole";
    else if (t.dataset.opt) { opt[t.dataset.opt] = t.checked; t.nextElementSibling.textContent = t.checked ? "On" : "Off"; }
    else return;
    if (t.dataset.opt === "panels") { if (!loading) begin(); return; }
    if (scene) build();
  });
  new MutationObserver(function () { if (scene && !playing) draw(ctx, canvas.width, canvas.height, clock); if (app.classList.contains("has-levels")) paintLevels(); }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  setTab("all"); app.dataset.run = run; thumbs(); say("The animation will appear here.");
})();
