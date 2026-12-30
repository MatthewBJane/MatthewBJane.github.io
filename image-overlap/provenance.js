/* Image Forensics Suite: labels that AI image tools leave in a file.
   Reads the file's own bytes (not its pixels): C2PA Content Credentials, IPTC and XMP fields,
   Exif, and the text notes that image generators write. Nothing here checks a signature or
   looks for an invisible watermark. Works in the browser and in Node. */
var Provenance = (function () {
  "use strict";
  function ascii(b, i, n) { var s = "", e = Math.min(b.length, i + n); for (; i < e; i++) s += String.fromCharCode(b[i]); return s; }
  function utf8(b) { try { return new TextDecoder("utf-8").decode(b); } catch (e) { return ascii(b, 0, b.length); } }
  function u16(b, i, le) { return le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]; }
  function u32(b, i, le) { return (le ? (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 16777216 : b[i] * 16777216 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3])); }
  function join(list) { var n = 0, o = 0, out; list.forEach(function (a) { n += a.length; }); out = new Uint8Array(n); list.forEach(function (a) { out.set(a, o); o += a.length; }); return out; }
  function clean(s) { return String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/\s+/g, " ").trim(); }
  function clip(s, n) { s = clean(s); return s.length > n ? s.slice(0, n) + "…" : s; }

  /* ---------- CBOR, as much as a C2PA manifest uses ---------- */
  function cbor(b, at) {
    var p = at || 0, depth = 0;
    function len(ai) { var v; if (ai < 24) return ai; if (ai === 24) return b[p++]; if (ai === 25) { v = u16(b, p); p += 2; return v; } if (ai === 26) { v = u32(b, p); p += 4; return v; } if (ai === 27) { v = u32(b, p) * 4294967296 + u32(b, p + 4); p += 8; return v; } if (ai === 31) return -1; throw new Error("cbor"); }
    function item() {
      if (p >= b.length || ++depth > 64) throw new Error("cbor");
      var h = b[p++], mt = h >> 5, ai = h & 31, n, i, out, k;
      if (mt === 7) { depth--; if (ai === 20) return false; if (ai === 21) return true; if (ai === 22 || ai === 23) return null; if (ai === 24) { p++; return null; } if (ai === 25) { p += 2; return 0; } if (ai === 26) { p += 4; return 0; } if (ai === 27) { p += 8; return 0; } if (ai === 31) return cbor.stop; return null; }
      n = len(ai);
      if (mt === 0) out = n; else if (mt === 1) out = -1 - n;
      else if (mt === 2 || mt === 3) {
        if (n < 0) { var parts = []; for (;;) { var c = item(); if (c === cbor.stop) break; parts.push(typeof c === "string" ? new TextEncoder().encode(c) : c); } out = join(parts); if (mt === 3) out = utf8(out); }
        else { if (p + n > b.length) throw new Error("cbor"); out = b.subarray(p, p + n); p += n; if (mt === 3) out = utf8(out); }
      } else if (mt === 4) { out = []; for (i = 0; n < 0 || i < n; i++) { var v = item(); if (v === cbor.stop) break; out.push(v); } }
      else if (mt === 5) { out = {}; for (i = 0; n < 0 || i < n; i++) { k = item(); if (k === cbor.stop) break; out[typeof k === "object" ? "?" : k] = item(); } }
      else out = { tag: n, value: item() };
      depth--; return out;
    }
    return item();
  }
  cbor.stop = {};

  /* ---------- JUMBF boxes ---------- */
  function boxes(b, from, to, out, path) {
    var p = from, guard = 0;
    if (path.length > 24) return out;                    // boxes nested deeper than any real manifest
    while (p + 8 <= to && guard++ < 4000) {
      var n = u32(b, p), t = ascii(b, p + 4, 4), h = 8; if (n === 1) { n = u32(b, p + 8) * 4294967296 + u32(b, p + 12); h = 16; } else if (n === 0) n = to - p;
      if (n < h || p + n > to) break;
      if (t === "jumb") {
        var label = "", q = p + h;
        if (ascii(b, q + 4, 4) === "jumd") { var dn = u32(b, q), s = q + 8 + 16 + 1, e = s; if (b[q + 24] & 2) { while (e < q + dn && b[e]) e++; label = ascii(b, s, e - s); } }
        boxes(b, p + h, p + n, out, path.concat(label));
      } else if (t !== "jumd") out.push({ type: t, path: path, data: b.subarray(p + h, p + n) });
      p += n;
    }
    return out;
  }
  // names inside X.509 certificates: organization (2.5.4.10) and common name (2.5.4.3)
  function names(b) {
    var out = [], i, n, s;
    for (i = 0; i + 6 < b.length; i++) if (b[i] === 0x55 && b[i + 1] === 0x04 && (b[i + 2] === 0x0a || b[i + 2] === 0x03) && (b[i + 3] === 0x0c || b[i + 3] === 0x13 || b[i + 3] === 0x16) && b[i + 4] < 0x80) {
      n = b[i + 4]; s = clean(utf8(b.subarray(i + 5, i + 5 + n))); if (s && out.indexOf(s) < 0) out.push(s);
    }
    return out;
  }
  function agent(a) { if (!a) return ""; if (typeof a === "string") return a; return [a.name, a.version].filter(Boolean).join(" "); }
  function c2pa(b, R) {
    var list = boxes(b, 0, b.length, [], []), stores = {}, order = [];
    if (!list.length) return;
    list.forEach(function (x) {
      var m = x.path[1] || x.path[0] || "manifest", M = stores[m] || (order.push(m), stores[m] = { claim: null, actions: [], sources: [], signers: [], ingredients: 0, other: [] });
      var label = x.path[x.path.length - 1] || "", v = null;
      if (x.type === "cbor") { try { v = cbor(x.data); } catch (e) {} } else if (x.type === "json") { try { v = JSON.parse(utf8(x.data)); } catch (e) {} }
      if (/^c2pa\.claim/.test(label) && v) M.claim = v;
      else if (/^c2pa\.signature/.test(label)) names(x.data).forEach(function (n) { if (M.signers.indexOf(n) < 0) M.signers.push(n); });
      else if (/^c2pa\.actions/.test(label) && v && v.actions) v.actions.forEach(function (a) { M.actions.push(a); });
      else if (/^c2pa\.ingredient/.test(label)) M.ingredients++;
      else if (v && label) M.other.push([label, v]);
      // the same field can sit in other assertions (IPTC, schema.org), so read it wherever it is
      var t = x.type === "cbor" || x.type === "json" ? utf8(x.data) : "", re = /digitalsourcetype\/([A-Za-z]+)/g, g;
      while ((g = re.exec(t))) if (M.sources.indexOf(g[1]) < 0) M.sources.push(g[1]);
    });
    R.c2pa = order.map(function (m) {
      var M = stores[m], c = M.claim || {}, gen = [];
      if (c.claim_generator) gen.push(String(c.claim_generator).replace(/_/g, " "));
      [].concat(c.claim_generator_info || []).forEach(function (g) { var s = agent(g); if (s && gen.indexOf(s) < 0) gen.push(s); });
      return { generator: gen, title: c["dc:title"] || "", actions: M.actions.map(function (a) { return { action: String(a.action || ""), agent: agent(a.softwareAgent), source: String(a.digitalSourceType || "").replace(/^.*\//, ""), note: a.description || (a.parameters && a.parameters.description) || "" }; }), sources: M.sources, signers: M.signers, ingredients: M.ingredients };
    });
  }

  /* ---------- Exif ---------- */
  function exif(b, R) {
    if (b.length < 8) return; var le = ascii(b, 0, 2) === "II"; if (!le && ascii(b, 0, 2) !== "MM") return;
    var NAME = { 0x10e: "Description", 0x10f: "Camera make", 0x110: "Camera model", 0x131: "Software", 0x132: "Changed", 0x13b: "Artist", 0x9003: "Taken", 0x9286: "User comment", 0xa434: "Lens" };
    function dir(o, depth) {
      if (o + 2 > b.length || depth > 3) return; var n = u16(b, o, le), i;
      for (i = 0; i < n; i++) {
        var e = o + 2 + i * 12; if (e + 12 > b.length) return; var tag = u16(b, e, le), type = u16(b, e + 2, le), cnt = u32(b, e + 4, le), off = cnt * (type === 3 ? 2 : type === 4 ? 4 : 1) <= 4 ? e + 8 : u32(b, e + 8, le);
        if (tag === 0x8769) dir(u32(b, e + 8, le), depth + 1);
        else if (NAME[tag] && off + cnt <= b.length && cnt < 200000) {
          var s;
          if (tag === 0x9286) { var head = ascii(b, off, 8), body = b.subarray(off + 8, off + cnt); s = /^UNICODE/.test(head) ? new TextDecoder(body.length > 1 && body[0] === 0 ? "utf-16be" : "utf-16le").decode(body) : utf8(body); }
          else s = utf8(b.subarray(off, off + cnt));
          s = clean(s); if (s) R.exif[NAME[tag]] = s;
        }
      }
    }
    dir(u32(b, 4, le), 0);
  }

  /* ---------- containers ---------- */
  async function inflate(b) {
    if (typeof DecompressionStream === "undefined") return null;
    // read in pieces and stop at 8 MB, so a few bytes that unpack to gigabytes can't fill the memory
    try {
      var r = new Blob([b]).stream().pipeThrough(new DecompressionStream("deflate")).getReader(), parts = [], n = 0, q;
      for (;;) { q = await r.read(); if (q.done) break; parts.push(q.value); n += q.value.length; if (n > 8388608) { try { r.cancel(); } catch (e) {} break; } }
      return join(parts);
    } catch (e) { return null; }
  }
  function jpeg(b, R) {
    var p = 2, jumb = {}, xmp = [];
    while (p + 4 <= b.length && b[p] === 0xff) {
      var m = b[p + 1]; if (m === 0xda || m === 0xd9) break; if (m >= 0xd0 && m <= 0xd7) { p += 2; continue; }
      var n = u16(b, p + 2), d = b.subarray(p + 4, p + 2 + n);
      if (n < 2) break;                                  // not a real segment
      if (m === 0xe1 && ascii(d, 0, 6) === "Exif\0\0") { try { exif(d.subarray(6), R); } catch (e) {} }      // a broken Exif block should not hide what follows it
      else if (m === 0xe1 && ascii(d, 0, 29) === "http://ns.adobe.com/xap/1.0/\0") xmp.push(d.subarray(29));
      else if (m === 0xe1 && ascii(d, 0, 35) === "http://ns.adobe.com/xmp/extension/\0") xmp.push(d.subarray(75));
      else if (m === 0xeb && ascii(d, 0, 2) === "JP") { var en = u16(d, 2), z = u32(d, 4), skip = z > 1 ? (u32(d, 8) === 1 ? 16 : 8) : 0; (jumb[en] = jumb[en] || []).push({ z: z, d: d.subarray(8 + skip) }); }
      else if (m === 0xed) R.iptc = R.iptc || /8BIM/.test(ascii(d, 0, 40));
      else if (m === 0xfe) R.text.push(["Comment", clean(utf8(d))]);
      p += 2 + n;
    }
    if (xmp.length) R.xmp = utf8(join(xmp));
    Object.keys(jumb).forEach(function (k) { c2pa(join(jumb[k].sort(function (a, c) { return a.z - c.z; }).map(function (s) { return s.d; })), R); });
  }
  async function png(b, R) {
    var p = 8;
    while (p + 12 <= b.length) {
      var n = u32(b, p), t = ascii(b, p + 4, 4), d = b.subarray(p + 8, p + 8 + n), i, k;
      if (t === "tEXt") { i = d.indexOf(0); R.text.push([ascii(d, 0, i), utf8(d.subarray(i + 1))]); }
      else if (t === "zTXt") { i = d.indexOf(0); var u = await inflate(d.subarray(i + 2)); if (u) R.text.push([ascii(d, 0, i), utf8(u)]); }
      else if (t === "iTXt") {
        i = d.indexOf(0); k = ascii(d, 0, i); var packed = d[i + 1], j = d.indexOf(0, i + 3); j = d.indexOf(0, j + 1); var body = d.subarray(j + 1); if (packed) body = await inflate(body);
        if (body) { if (k === "XML:com.adobe.xmp") R.xmp = utf8(body); else R.text.push([k, utf8(body)]); }
      }
      else if (t === "eXIf") { try { exif(d, R); } catch (e) {} }
      else if (t === "caBX") { try { c2pa(d, R); } catch (e) {} }
      else if (t === "IEND") break;
      p += 12 + n;
    }
  }
  function riff(b, R) {
    var p = 12;
    while (p + 8 <= b.length) {
      var t = ascii(b, p, 4), n = u32(b, p + 4, true), d = b.subarray(p + 8, p + 8 + n);
      try { if (t === "EXIF") exif(ascii(d, 0, 6) === "Exif\0\0" ? d.subarray(6) : d, R); else if (t === "XMP ") R.xmp = utf8(d); else if (t === "C2PA") c2pa(d, R); } catch (e) {}
      p += 8 + n + (n & 1);
    }
  }
  // any other file: find the pieces by their signatures
  function loose(b, R) {
    if (b.length > 40e6) b = b.subarray(0, 40e6);
    var i = find(b, "<x:xmpmeta", 0), j, tries = 0;
    if (i >= 0 && !R.xmp) { j = find(b, "</x:xmpmeta>", i); if (j > i) R.xmp = utf8(b.subarray(i, Math.min(j + 12, i + 4e6))); }
    if (!R.c2pa) { i = find(b, "jumb", 0); while (i >= 0 && !R.c2pa && tries++ < 200) { if (i >= 4) { var n = u32(b, i - 4); if (n > 16 && i - 4 + n <= b.length && ascii(b, i + 8, 4) === "jumd") { try { c2pa(b.subarray(i - 4, i - 4 + n), R); } catch (e) {} } } i = find(b, "jumb", i + 4); } }
    if (!R.c2pa) for (i = find(b, "c2pa", 0), tries = 0; i >= 0 && tries++ < 2000; i = find(b, "c2pa", i + 4)) if (/^c2pa(?:[:.]manifest|\.claim)/.test(ascii(b, i, 13))) { R.c2paRaw = true; break; }
  }
  // where a short piece of text first appears in the bytes, without turning the whole file into a string
  function find(b, s, from) {
    var c = s.charCodeAt(0), n = s.length, i = from, k;
    for (;;) { i = b.indexOf(c, i); if (i < 0 || i + n > b.length) return -1; for (k = 1; k < n && b[i + k] === s.charCodeAt(k); k++); if (k === n) return i; i++; }
  }
  function svg(b, R) {
    var s = utf8(b), m = /<c2pa:manifest[^>]*>([A-Za-z0-9+\/=\s]+)<\/c2pa:manifest>/.exec(s);
    if (m) { try { var bin = atob(m[1].replace(/\s+/g, "")), d = new Uint8Array(bin.length), i; for (i = 0; i < bin.length; i++) d[i] = bin.charCodeAt(i); c2pa(d, R); } catch (e) {} }
    var x = s.indexOf("<x:xmpmeta"), g = /<!--\s*(Generator:[^>]{0,120}?)\s*-->/.exec(s); if (x >= 0) R.xmp = s.slice(x, s.indexOf("</x:xmpmeta>", x) + 12);
    if (g) R.text.push(["Generator", g[1].replace(/^Generator:\s*/, "")]);
  }

  /* ---------- reading the result ---------- */
  var SOURCE = {
    trainedAlgorithmicMedia: ["ai", "made by a generative AI model"],
    compositeWithTrainedAlgorithmicMedia: ["edit", "edited with generative AI, or a composite that includes AI-generated parts"],
    compositeSynthetic: ["edit", "a composite that includes synthetic parts"],
    algorithmicMedia: ["note", "made by an algorithm that is not a trained AI model"],
    algorithmicallyEnhanced: ["note", "enhanced by an algorithm"],
    digitalCapture: ["camera", "captured by a camera"], computationalCapture: ["camera", "captured by a camera with computational processing"],
    digitalCreation: ["note", "drawn or made by a person in software"], digitalArt: ["note", "drawn or made by a person in software"],
    compositeCapture: ["note", "a composite of captured images"], minorHumanEdits: ["note", "captured, with minor edits by a person"], screenCapture: ["note", "a screen capture"],
    negativeFilm: ["camera", "scanned from film"], positiveFilm: ["camera", "scanned from film"], print: ["camera", "scanned from a print"]
  };
  var MAKERS = /\b(openai|chatgpt|dall[-·. ]?e|sora|gpt-image|gemini|imagen|google ai|made with google|firefly|generative fill|copilot|bing image creator|microsoft designer|midjourney|stable ?diffusion|stability ?ai|sdxl|flux|black forest labs|titan image|nova canvas|meta ai|imagine with meta|anthropic|claude|leonardo|ideogram|grok|xai|novelai|comfyui|automatic1111|invokeai|fooocus|recraft|runway|pika|kling|playground ?ai|dreamstudio|krea)\b/i;
  // Names that are also ordinary words, given names, or instrument names. In a credit, source, or comment field
  // they are more likely to be one of those than a program, so there only the unmistakable names count.
  var PLAIN = /\b(openai|chatgpt|dall[-·. ]?e|gpt-image|google ai|made with google|adobe firefly|generative fill|bing image creator|microsoft designer|midjourney|stable ?diffusion|stability ?ai|sdxl|black forest labs|titan image|nova canvas|meta ai|imagine with meta|novelai|comfyui|automatic1111|invokeai|fooocus|playground ?ai|dreamstudio)\b/i;
  function attr(x, name) { var m = new RegExp(name + "\\s*=\\s*\"([^\"]*)\"").exec(x) || new RegExp("<" + name + "[^>]*>\\s*(?:<rdf:(?:Alt|Seq|Bag)>\\s*<rdf:li[^>]*>)?([^<]+)").exec(x); return m ? clean(m[1].replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/&#x?[0-9A-Fa-f]+;/g, " ")) : ""; }
  function read(R) {
    var F = R.findings, seen = {};
    function add(level, title, detail) { var k = level + title + detail; if (!seen[k]) { seen[k] = 1; F.push({ level: level, title: title, detail: detail || "" }); } }
    function source(code, where) { var s = SOURCE[code]; if (!s) return add("note", "Source type: " + code, where); add(s[0], s[0] === "ai" ? "Labeled as AI-generated" : s[0] === "edit" ? "Labeled as edited with AI" : s[0] === "camera" ? "Labeled as a capture" : "Source type given", where + " says the image was " + s[1] + " (" + code + ")."); }
    (R.c2pa || []).forEach(function (m, i) {
      var who = m.signers.length ? "signing certificates name " + m.signers.slice(0, 4).join(", ") : "signer not readable", made = m.generator.length ? "written by " + m.generator.join(", ") : "";
      add("cred", "Content Credentials found", "Manifest " + (i + 1) + ((R.c2pa.length > 1) ? " of " + R.c2pa.length : "") + ": " + [made, who].filter(Boolean).join("; ") + (m.ingredients ? "; built from " + m.ingredients + " earlier file" + (m.ingredients > 1 ? "s" : "") : "") + ".");
      m.sources.forEach(function (c) { source(c, "The Content Credentials manifest"); });
      m.actions.forEach(function (a) { if (a.source && m.sources.indexOf(a.source) < 0) source(a.source, "The Content Credentials manifest"); });
      var acts = m.actions.map(function (a) { return a.action.replace(/^c2pa\./, "") + (a.agent ? " (" + a.agent + ")" : ""); }).filter(function (s, i, l) { return l.indexOf(s) === i; });
      if (acts.length) add("note", "Recorded steps", acts.slice(0, 12).join(", ") + ".");
      var hit = MAKERS.exec(m.generator.concat(m.signers, m.actions.map(function (a) { return a.agent; })).join(" | "));
      if (hit) add("maker", "Matches the name of an AI tool or its maker", "\"" + hit[0] + "\" appears in the Content Credentials, and an AI image tool or its maker goes by that name. Some of these tools also edit photos, so check the source type.");
    });
    if (R.c2paRaw && !R.c2pa) add("cred", "Content Credentials found", "The file holds a C2PA manifest, but this page could not read its contents.");
    if (R.xmp) {
      var x = R.xmp, st = /[Dd]igital[Ss]ource[Tt]ype[^A-Za-z]{1,6}(?:https?:\/\/cv\.iptc\.org\/newscodes\/digitalsourcetype\/)?([A-Za-z]+)/.exec(x), fs = /[Dd]igital[Ss]ourcefile[Tt]ype[^A-Za-z]{1,6}([A-Za-z:\/._-]+)/.exec(x);
      if (st && st[1] !== "http" && st[1] !== "https") source(st[1], "The IPTC field in the XMP metadata");
      [["Creator tool", "xmp:CreatorTool"], ["Credit", "photoshop:Credit"], ["Software agent", "stEvt:softwareAgent"], ["Description", "dc:description"], ["Creator", "dc:creator"], ["AI system", "Iptc4xmpExt:AISystemUsed"], ["AI prompt", "Iptc4xmpExt:AIPromptInformation"], ["Image ID", "DigImageGUID"]].forEach(function (f) { var v = attr(x, f[1]); if (v) R.fields.push([f[0] + " (XMP)", clip(v, 400)]); });
      if (fs) R.fields.push(["Source file type (XMP)", fs[1]]);
    }
    Object.keys(R.exif).forEach(function (k) { R.fields.push([k + " (Exif)", clip(R.exif[k], 400)]); });
    R.text.forEach(function (t) { if (t[1] && clean(t[1])) R.fields.push([t[0] || "Text", clip(t[1], 600)]); });
    // notes that image generators write
    var T = {}; R.text.forEach(function (t) { T[t[0].toLowerCase()] = t[1]; });
    var uc = R.exif["User comment"] || "", par = T.parameters || (/Steps: \d+/.test(uc) ? uc : "");
    if (par && /Steps: \d+|Sampler:|CFG scale/.test(par)) add("ai", "Generation settings found", "The file carries the settings a Stable Diffusion program saves with its output (prompt, steps, sampler, seed).");
    if (T.prompt && /class_type|inputs/.test(T.prompt) || T.workflow && /nodes/.test(T.workflow)) add("ai", "Generation settings found", "The file carries a ComfyUI node graph, which that program saves with the images it generates.");
    if (T.invokeai_metadata || T["sd-metadata"] || T.dream) add("ai", "Generation settings found", "The file carries InvokeAI generation settings.");
    if (/novelai/i.test(T.software || "") || /novelai/i.test(T.source || "")) add("ai", "Generation settings found", "The file names NovelAI as the software and carries its generation settings.");
    var desc = [T.description, attr(R.xmp || "", "dc:description"), R.exif.Description, uc].filter(Boolean).join(" ");
    if (/Job ID:\s*[0-9a-f-]{20,}/i.test(desc) || /--(?:v|ar|niji|stylize|chaos)\s+[\d.:]+/.test(desc) && /midjourney/i.test([T.author, attr(R.xmp || "", "dc:creator"), desc].join(" "))) add("ai", "Midjourney job details found", "The description holds a prompt and a Midjourney job ID, which Midjourney writes into the images it makes.");
    var tool = R.fields.filter(function (f) { return /^(Creator tool|Software|AI system|Generator)/i.test(f[0]); }).map(function (f) { return f[1]; }).join(" | "), said = R.fields.filter(function (f) { return /^(Credit|Source|Comment)/i.test(f[0]); }).map(function (f) { return f[1]; }).join(" | "), hit = MAKERS.exec(tool) || PLAIN.exec(said);
    if (hit && !F.some(function (f) { return f.level === "maker"; })) add("maker", "Matches the name of an AI tool or its maker", "\"" + hit[0] + "\" appears in the metadata, and an AI image tool or its maker goes by that name. The same word can mean something else. Even when it is the tool, a name shows which program saved the file, not how the picture was made.");
    if (R.exif["Camera make"] || R.exif["Camera model"]) add("camera", "Camera details present", "The Exif data names " + clean([R.exif["Camera make"], R.exif["Camera model"]].filter(Boolean).join(" ")) + ". Exif is plain text that any program can write, so it supports a camera origin without proving it.");
    R.verdict = F.some(function (f) { return f.level === "ai"; }) ? "ai" : F.some(function (f) { return f.level === "edit"; }) ? "edit" : F.some(function (f) { return f.level === "maker"; }) ? "maker" : F.some(function (f) { return f.level === "cred"; }) ? "cred" : F.some(function (f) { return f.level === "camera"; }) ? "camera" : "none";
  }

  async function scan(buf, name) {
    var b = buf instanceof Uint8Array ? buf : new Uint8Array(buf), R = { name: name || "", bytes: b.length, format: "", findings: [], fields: [], text: [], exif: {}, xmp: "", c2pa: null };
    try {
      if (b[0] === 0xff && b[1] === 0xd8) { R.format = "JPEG"; jpeg(b, R); }
      else if (ascii(b, 1, 3) === "PNG") { R.format = "PNG"; await png(b, R); }
      else if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") { R.format = "WebP"; riff(b, R); }
      else if (ascii(b, 0, 4) === "%PDF") { R.format = "PDF"; loose(b, R); }
      else if (/<svg[\s>]/.test(ascii(b, 0, 4000))) { R.format = "SVG"; svg(b, R); }
      else { R.format = ascii(b, 4, 4) === "ftyp" ? clean(ascii(b, 8, 4)).toUpperCase() : ascii(b, 0, 3) === "GIF" ? "GIF" : /^(II\*\0|MM\0\*)/.test(ascii(b, 0, 4)) ? "TIFF" : "File"; if (R.format === "TIFF") exif(b, R); loose(b, R); }
      if (!R.c2pa && !R.c2paRaw && (R.format === "JPEG" || R.format === "PNG" || R.format === "WebP")) loose(b, R);
    } catch (e) { R.error = String(e && e.message || e); }
    read(R); delete R.text;
    return R;
  }
  return { scan: scan };
})();
if (typeof module !== "undefined") module.exports = Provenance;
