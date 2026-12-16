// REMOVE AI FILTER : moteur de nettoyage, commun aux modes « fichier par fichier » et « par lot ».
// Retire les Content Credentials (C2PA) et les métadonnées des MP4 / MOV / M4V, JPEG et PNG
// sans réencoder : les données d'image et de son sont recopiées telles quelles.
(() => {
"use strict";

/* ---------- Lecture des boîtes MP4 / MOV ---------- */
const C2PA_UUID = "d8fec3d61b0e483c92975828877ec481";
const XMP_UUID  = "be7acfcb97a942e89c71999491e3afac";
const CONTAINERS = new Set(["moov","trak","mdia","minf","stbl","edts","dinf","mvex"]);
const DROP_INNER = new Set(["udta","meta","uuid","free","skip","wide","XMP_","c2pa"]);
const DROP_TOP   = new Set(["free","skip","wide","udta","meta","c2pa","pnot","PICT","junk"]);
const FRAGMENTED = new Set(["moof","mfra","sidx","styp","ssix"]);

const fourcc = (u8, o) => String.fromCharCode(u8[o], u8[o+1], u8[o+2], u8[o+3]);
const hex = u8 => Array.from(u8, b => b.toString(16).padStart(2, "0")).join("");
const latin1 = u8 => { let s = ""; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };
const readBytes = async (file, start, len) => new Uint8Array(await file.slice(start, start + len).arrayBuffer());

async function topLevelBoxes(file) {
  const boxes = []; const N = file.size; let off = 0;
  while (N - off >= 8) {
    const h = await readBytes(file, off, 32);
    const dv = new DataView(h.buffer);
    let size = dv.getUint32(0), hdr = 8;
    const type = fourcc(h, 4);
    if (size === 1) { size = Number(dv.getBigUint64(8)); hdr = 16; }
    else if (size === 0) size = N - off;
    if (size < hdr || off + size > N) {
      if (boxes.length && N - off < 64) break;           // octets parasites en fin de fichier
      throw new Error("Fichier invalide ou tronqué.");
    }
    const box = { type, start: off, size, hdr };
    if (type === "uuid") box.uuid = hex(h.subarray(hdr, hdr + 16));
    boxes.push(box);
    off += size;
  }
  return boxes;
}

function children(u8, start, end) {
  const out = []; const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); let o = start;
  while (end - o >= 8) {
    let size = dv.getUint32(o), hdr = 8;
    const type = fourcc(u8, o + 4);
    if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) break;
    out.push({ type, start: o, size, hdr });
    o += size;
  }
  return out;
}

function makeBox(type, parts) {
  const len = 8 + parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, len);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const anyNonZero = (u8, a, b) => { for (let i = a; i < b && i < u8.length; i++) if (u8[i]) return true; return false; };

function trackHandler(u8, trak) {
  for (const m of children(u8, trak.start + trak.hdr, trak.start + trak.size))
    if (m.type === "mdia")
      for (const h of children(u8, m.start + m.hdr, m.start + m.size))
        if (h.type === "hdlr") return fourcc(u8, h.start + h.hdr + 8);
  return "";
}

function cleanContainer(u8, box, handler, rep) {
  if (box.type === "trak") handler = trackHandler(u8, box);
  const parts = [];
  for (const k of children(u8, box.start + box.hdr, box.start + box.size)) {
    if (DROP_INNER.has(k.type)) { noteDropped(u8.subarray(k.start, k.start + k.size), k.type, rep); continue; }
    parts.push(CONTAINERS.has(k.type) ? cleanContainer(u8, k, handler, rep) : cleanLeaf(u8, k, handler, rep));
  }
  return makeBox(box.type, parts);
}

function cleanLeaf(u8, k, handler, rep) {
  let b = u8.slice(k.start, k.start + k.size);
  const h = k.hdr;
  if (k.type === "mvhd" || k.type === "tkhd" || k.type === "mdhd") {
    const n = b[h] === 1 ? 8 : 4;
    if (anyNonZero(b, h + 4, h + 4 + 2 * n)) rep.dates = true;
    b.fill(0, h + 4, h + 4 + 2 * n);
  } else if (k.type === "hdlr") {
    const nameAt = h + 24;
    if (b.length > nameAt + 1 && anyNonZero(b, nameAt, b.length)) {
      rep.encoder = true;
      b = makeBox("hdlr", [b.slice(h, nameAt), new Uint8Array(1)]);
    }
  } else if (k.type === "stsd" && handler === "vide") {
    const dv = new DataView(b.buffer);
    const count = dv.getUint32(h + 4); let o = h + 8;
    for (let i = 0; i < count && o + 8 <= b.length; i++) {
      const es = dv.getUint32(o);
      if (es >= 86 && o + es <= b.length) {
        if (anyNonZero(b, o + 50, o + 82)) rep.encoder = true;
        b.fill(0, o + 50, o + 82);   // nom du compresseur
        b.fill(0, o + 20, o + 24);   // code du fabricant / logiciel
      }
      if (es < 8) break;
      o += es;
    }
  }
  return b;
}

const AI_TYPES = [
  ["compositeWithTrainedAlgorithmicMedia", "Contient des éléments générés par IA"],
  ["trainedAlgorithmicMedia", "Généré par IA"],
  ["compositeSynthetic", "Composite synthétique"],
  ["algorithmicMedia", "Média algorithmique"],
];

const GENERATORS = /\b(OpenAI|DALL[·\-]?E ?\d?|ChatGPT|Midjourney|Stable Diffusion|ComfyUI|Google (?:Gemini|Imagen)|Microsoft Designer|Bing Image Creator|Leonardo\.Ai|Ideogram|Runway|Sora)\b/g;

/** Repère les mentions d'IA et les logiciels dans un texte de métadonnées. */
function scanText(s, rep) {
  let rest = s;
  for (const [key, label] of AI_TYPES) {
    if (rest.includes(key)) { rep.ai.add(label); rest = rest.split(key).join(""); }
  }
  for (const m of s.matchAll(/Adobe (Firefly|Premiere Pro|After Effects|Photoshop|Media Encoder|Express|Illustrator|Lightroom)/g))
    rep.tools.add("Adobe " + m[1]);
  for (const m of s.matchAll(GENERATORS)) rep.tools.add(m[1]);
  const tool = s.match(/<xmp:CreatorTool>([^<]{1,80})</) || s.match(/xmp:CreatorTool="([^"]{1,80})"/);
  if (tool) rep.tools.add(tool[1].trim());
}

function noteDropped(bytes, type, rep) {
  const s = latin1(bytes);
  if (type === "c2pa" || s.includes("c2pa")) rep.c2pa = (rep.c2pa || 0) + bytes.length;
  if (s.includes("xmpmeta") || s.includes("ns.adobe.com/xap") || type === "XMP_") rep.xmp = true;
  if (type === "udta" || type === "meta") rep.meta = true;
  scanText(s, rep);
}

function inspectC2PA(s, size, rep) {
  rep.c2pa = (rep.c2pa || 0) + size;
  scanText(s, rep);
}

function* offsetTables(u8, start, end) {
  for (const k of children(u8, start, end)) {
    if (k.type === "stco" || k.type === "co64") yield k;
    else if (CONTAINERS.has(k.type)) yield* offsetTables(u8, k.start + k.hdr, k.start + k.size);
  }
}

function layout(kept, moovSize, faststart) {
  const order = faststart
    ? [...kept.filter(b => b.type === "ftyp"), ...kept.filter(b => b.type === "moov"), ...kept.filter(b => b.type !== "ftyp" && b.type !== "moov")]
    : kept;
  let pos = 0;
  return { order: order.map(b => { const m = { b, newStart: pos }; pos += b.type === "moov" ? moovSize : b.size; return m; }), total: pos };
}

function patchOffsets(moov, map) {
  const out = moov.slice();
  const dv = new DataView(out.buffer);
  const ranges = map.filter(m => m.b.type !== "moov");
  const remap = o => {
    for (const m of ranges) if (o >= m.b.start && o < m.b.start + m.b.size) return o - m.b.start + m.newStart;
    throw new Error("Index d'échantillons incohérent.");
  };
  for (const t of offsetTables(out, 8, out.length)) {
    const h = t.start + t.hdr, n = dv.getUint32(h + 4);
    if (t.type === "stco") {
      for (let i = 0; i < n; i++) {
        const p = h + 8 + i * 4, v = remap(dv.getUint32(p));
        if (v > 0xFFFFFFFF) return null;
        dv.setUint32(p, v);
      }
    } else {
      for (let i = 0; i < n; i++) {
        const p = h + 8 + i * 8;
        dv.setBigUint64(p, BigInt(remap(Number(dv.getBigUint64(p)))));
      }
    }
  }
  return out;
}

async function cleanFile(file) {
  const rep = { c2pa: 0, xmp: false, meta: false, dates: false, encoder: false, otherUuid: 0, ai: new Set(), tools: new Set() };
  const boxes = await topLevelBoxes(file);
  if (boxes.some(b => FRAGMENTED.has(b.type))) throw new Error("Vidéo fragmentée (streaming) : format non pris en charge.");
  const moovBox = boxes.find(b => b.type === "moov");
  if (!moovBox || !boxes.some(b => b.type === "mdat")) throw new Error("Ce fichier n'est pas une vidéo MP4 / MOV lisible.");

  const kept = [];
  for (const b of boxes) {
    if (b.type === "uuid") {
      const bytes = await readBytes(file, b.start, b.size);
      if (b.uuid === C2PA_UUID) inspectC2PA(latin1(bytes), b.size, rep);
      else if (b.uuid === XMP_UUID) noteDropped(bytes, "XMP_", rep);
      else { rep.otherUuid++; noteDropped(bytes, "uuid", rep); }
    } else if (DROP_TOP.has(b.type)) {
      if (b.size < 50e6) noteDropped(await readBytes(file, b.start, b.size), b.type, rep);
    } else kept.push(b);
  }

  const moovIn = await readBytes(file, moovBox.start, moovBox.size);
  const moovClean = cleanContainer(moovIn, { type: "moov", start: 0, size: moovIn.length, hdr: moovBox.hdr }, "", rep);

  let plan = layout(kept, moovClean.length, true);
  let moovOut = patchOffsets(moovClean, plan.order);
  if (!moovOut) { plan = layout(kept, moovClean.length, false); moovOut = patchOffsets(moovClean, plan.order); }
  if (!moovOut) throw new Error("Fichier trop volumineux pour être réorganisé.");

  const parts = plan.order.map(m => m.b.type === "moov" ? moovOut : file.slice(m.b.start, m.b.start + m.b.size));
  const blob = new Blob(parts, { type: file.type || "video/mp4" });

  // Vérification : plus aucune trace dans les en-têtes du fichier produit
  const headerText = latin1(moovOut) + latin1(await readBytes(file, kept[0].start, Math.min(kept[0].size, 4096)));
  const leftover = /c2pa|jumbf|xmpmeta|Firefly|contentauth/i.test(headerText);
  return { blob, rep, leftover };
}

/* ---------- Images : EXIF ---------- */

/** Lit l'essentiel d'un bloc EXIF (format TIFF) : sens de la photo, GPS, appareil, logiciel. */
function readExif(t) {
  const info = { orientation: 1, gps: false, camera: "", software: "" };
  try {
    const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
    const le = t[0] === 0x49; // "II" = petit-boutiste, "MM" = gros-boutiste
    const u16 = o => dv.getUint16(o, le), u32 = o => dv.getUint32(o, le);
    const ifd = u32(4), n = u16(ifd);
    const ascii = (count, at) => {
      const start = count <= 4 ? at : u32(at);
      return latin1(t.subarray(start, start + count)).replace(/\0.*$/s, "").trim();
    };
    let make = "", model = "";
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12, tag = u16(e), count = u32(e + 4);
      if (tag === 0x0112) info.orientation = u16(e + 8);
      else if (tag === 0x8825) info.gps = true;
      else if (tag === 0x010F) make = ascii(count, e + 8);
      else if (tag === 0x0110) model = ascii(count, e + 8);
      else if (tag === 0x0131) info.software = ascii(count, e + 8);
    }
    info.camera = model.toLowerCase().startsWith(make.toLowerCase()) ? model : [make, model].filter(Boolean).join(" ");
  } catch (e) { /* EXIF abîmé : on le retire quand même */ }
  if (!(info.orientation >= 1 && info.orientation <= 8)) info.orientation = 1;
  return info;
}

function noteExif(info, rep) {
  rep.exif = true;
  if (info.gps) rep.gps = true;
  if (info.camera) rep.camera = info.camera;
  if (info.software) { rep.tools.add(info.software.slice(0, 60)); scanText(info.software, rep); }
}

/** Segment EXIF minimal qui ne garde que le sens de la photo. */
function orientationSegment(orientation) {
  const b = new Uint8Array(36);
  const dv = new DataView(b.buffer);
  b.set([0xFF, 0xE1]); dv.setUint16(2, 34);
  b.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4);                 // "Exif\0\0"
  b.set([0x4D, 0x4D, 0x00, 0x2A, 0, 0, 0, 8], 10);          // en-tête TIFF "MM"
  dv.setUint16(18, 1);                                      // une seule entrée
  dv.setUint16(20, 0x0112); dv.setUint16(22, 3); dv.setUint32(24, 1); dv.setUint16(28, orientation);
  dv.setUint32(32, 0);                                      // pas d'autre IFD
  return b;
}

/* ---------- Images : JPEG ---------- */

async function cleanJpeg(file, rep) {
  const u8 = new Uint8Array(await file.arrayBuffer());
  const parts = [u8.subarray(0, 2)];
  const header = [];       // segments conservés, pour la vérification finale
  let orientation = 1, exifAt = 1, o = 2, ended = false;
  const bad = () => new Error("Image JPEG invalide ou tronquée.");

  while (o < u8.length) {
    if (u8[o] !== 0xFF) throw bad();
    const m = u8[o + 1];
    if (m === 0xFF) { o++; continue; }                                 // octet de remplissage
    if (m === 0xD9) { parts.push(u8.subarray(o, o + 2)); o += 2; ended = true; break; }
    if ((m >= 0xD0 && m <= 0xD7) || m === 0x01) { parts.push(u8.subarray(o, o + 2)); o += 2; continue; }
    if (o + 4 > u8.length) throw bad();
    const end = o + 2 + ((u8[o + 2] << 8) | u8[o + 3]);
    if (end > u8.length || end < o + 4) throw bad();
    const seg = u8.subarray(o, end), data = u8.subarray(o + 4, end);
    const id = latin1(data.subarray(0, 40));
    let keep = true;

    if (m === 0xE0) {                                    // APP0 : JFIF gardé, miniature JFXX retirée
      keep = id.startsWith("JFIF\0");
      if (!keep) rep.thumb = true;
    } else if (m === 0xE1) {                             // APP1 : EXIF ou XMP
      keep = false;
      if (id.startsWith("Exif\0")) {
        const info = readExif(data.subarray(6));
        orientation = info.orientation;
        noteExif(info, rep);
        scanText(latin1(data), rep);
      } else noteDropped(data, "XMP_", rep);
    } else if (m === 0xE2) {                             // APP2 : profil de couleur gardé
      keep = id.startsWith("ICC_PROFILE\0");
      if (!keep) noteDropped(data, "app", rep);
    } else if (m === 0xEB) {                             // APP11 : JUMBF = Content Credentials
      keep = false;
      inspectC2PA(latin1(data), data.length, rep);
    } else if (m === 0xED) {                             // APP13 : Photoshop / IPTC
      keep = false; rep.iptc = true; noteDropped(data, "iptc", rep);
    } else if (m === 0xEE) {                             // APP14 « Adobe » : nécessaire au décodage des couleurs
      keep = id.startsWith("Adobe");
      if (!keep) noteDropped(data, "app", rep);
    } else if (m >= 0xE3 && m <= 0xEF) {                 // autres APPn
      keep = false; rep.other = true; noteDropped(data, "app", rep);
    } else if (m === 0xFE) {                             // commentaire
      keep = false; rep.comment = true; scanText(latin1(data), rep);
    }

    if (keep) {
      parts.push(seg);
      if (m !== 0xDA) header.push(seg);
      if (m === 0xE0) exifAt = parts.length;             // l'EXIF minimal se place après JFIF
    }
    o = end;

    if (m === 0xDA) {                                    // données d'image : copiées telles quelles
      let p = o;
      while (p < u8.length) {
        if (u8[p] === 0xFF) {
          const n = u8[p + 1];
          if (n === 0x00 || (n >= 0xD0 && n <= 0xD7)) { p += 2; continue; }
          if (n === 0xFF) { p++; continue; }
          break;
        }
        p++;
      }
      parts.push(u8.subarray(o, p));
      o = p;
    }
  }
  if (!ended && !parts.length) throw bad();
  if (o < u8.length) {                                   // données après la fin de l'image (photo animée, etc.)
    rep.trailer = u8.length - o;
    noteDropped(u8.subarray(o, Math.min(u8.length, o + 2e6)), "trailer", rep);
  }
  if (orientation !== 1) parts.splice(exifAt, 0, orientationSegment(orientation));

  return { blob: new Blob(parts, { type: "image/jpeg" }), headerText: header.map(latin1).join("") };
}

/* ---------- Images : PNG ---------- */

// Blocs utiles à l'affichage : tout le reste (textes, EXIF, dates, C2PA…) est retiré.
const PNG_KEEP = new Set(["IHDR","PLTE","IDAT","IEND","tRNS","gAMA","cHRM","sRGB","iCCP","sBIT","bKGD","pHYs","hIST","acTL","fcTL","fdAT","cICP","mDCv","cLLi"]);
const PROMPT_KEYS = new Set(["parameters","prompt","workflow","negative_prompt","sd-metadata","invokeai_metadata","Dream"]);

async function inflateText(bytes) {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return latin1(new Uint8Array(await new Response(stream).arrayBuffer()));
  } catch (e) { return ""; }
}

async function pngText(type, data) {
  const z = data.indexOf(0);
  const key = latin1(data.subarray(0, z < 0 ? 0 : z));
  if (type === "tEXt") return { key, text: latin1(data.subarray(z + 1)) };
  if (type === "zTXt") return { key, text: await inflateText(data.subarray(z + 2)) };
  // iTXt : mot-clé, compression, méthode, langue, mot-clé traduit, texte
  const compressed = data[z + 1] === 1;
  let p = z + 3;
  p = data.indexOf(0, p) + 1;   // après la langue
  p = data.indexOf(0, p) + 1;   // après le mot-clé traduit
  const body = data.subarray(p);
  return { key, text: compressed ? await inflateText(body) : new TextDecoder().decode(body) };
}

async function cleanPng(file, rep) {
  const u8 = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(u8.buffer);
  const parts = [u8.subarray(0, 8)];
  const header = [];
  let o = 8, ended = false;
  while (o + 12 <= u8.length) {
    const len = dv.getUint32(o), type = fourcc(u8, o + 4), end = o + 12 + len;
    if (end > u8.length) throw new Error("Image PNG invalide ou tronquée.");
    const chunk = u8.subarray(o, end), data = u8.subarray(o + 8, o + 8 + len);
    const critical = type.charCodeAt(0) < 97;   // majuscule = bloc indispensable
    if (PNG_KEEP.has(type) || critical) {
      parts.push(chunk);
      if (type !== "IDAT" && type !== "fdAT") header.push(chunk);
    } else if (type === "caBX") {
      inspectC2PA(latin1(data), len, rep);
    } else if (type === "eXIf") {
      noteExif(readExif(data), rep);
    } else if (type === "tIME") {
      rep.dates = true;
    } else if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
      const { key, text } = await pngText(type, data);
      if (key === "XML:com.adobe.xmp") { rep.xmp = true; scanText(text, rep); }
      else {
        rep.text = true;
        if (PROMPT_KEYS.has(key)) rep.ai.add("Prompt de génération enregistré");
        scanText(key + " " + text, rep);
      }
    } else {
      rep.other = true; noteDropped(data, type, rep);
    }
    o = end;
    if (type === "IEND") { ended = true; break; }
  }
  if (!ended) throw new Error("Image PNG invalide ou tronquée.");
  if (o < u8.length) { rep.trailer = u8.length - o; noteDropped(u8.subarray(o, Math.min(u8.length, o + 2e6)), "trailer", rep); }
  return { blob: new Blob(parts, { type: "image/png" }), headerText: header.map(latin1).join("") };
}

async function cleanImage(file, kind) {
  const rep = { c2pa: 0, xmp: false, meta: false, dates: false, encoder: false, otherUuid: 0, ai: new Set(), tools: new Set() };
  const { blob, headerText } = kind === "jpeg" ? await cleanJpeg(file, rep) : await cleanPng(file, rep);
  const leftover = /c2pa|jumbf|xmpmeta|contentauth/i.test(headerText);
  return { blob, rep, leftover };
}

/** Reconnaît le type réel du fichier à ses premiers octets. */
async function sniff(file) {
  const h = await readBytes(file, 0, 12);
  if (h[0] === 0xFF && h[1] === 0xD8 && h[2] === 0xFF) return "jpeg";
  if (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4E && h[3] === 0x47) return "png";
  if (fourcc(h, 4) === "ftyp" || /\.(mp4|mov|m4v)$/i.test(file.name) || /^video\/(mp4|quicktime)/.test(file.type)) return "video";
  return null;
}

/* ---------- Résumé lisible d'un rapport ---------- */

/** Transforme le rapport brut en libellés : Content Credentials, mentions IA, outils, autres blocs retirés. */
function summary(rep) {
  const tools = [...rep.tools];
  const others = [];
  if (rep.xmp) others.push("XMP Adobe");
  if (rep.meta) others.push("Métadonnées udta / meta");
  if (rep.otherUuid) others.push("Blocs uuid");
  if (rep.exif) others.push("EXIF");
  if (rep.camera) others.push("Appareil : " + rep.camera);
  if (rep.gps) others.push("Position GPS");
  if (rep.iptc) others.push("IPTC / Photoshop");
  if (rep.text) others.push("Textes PNG");
  if (rep.comment) others.push("Commentaire");
  if (rep.thumb) others.push("Miniature");
  if (rep.trailer) others.push("Données après l'image");
  if (rep.other) others.push("Autres blocs");
  if (rep.dates) others.push("Dates de création");
  if (rep.encoder) others.push("Nom de l'encodeur");
  return {
    c2pa: rep.c2pa > 0,
    ai: [...rep.ai],
    // « Adobe Firefly » est redondant si « Adobe Firefly Image 3 » est déjà présent
    tools: tools.filter(t => !tools.some(u => u !== t && u.toLowerCase().startsWith(t.toLowerCase() + " "))),
    others,
    found: Boolean(rep.c2pa || rep.ai.size || others.length),
  };
}

/** Nettoie un fichier, quel que soit son type. Renvoie null si le format n'est pas pris en charge. */
async function clean(file) {
  const kind = await sniff(file);
  if (!kind) return null;
  const res = kind === "video" ? await cleanFile(file) : await cleanImage(file, kind);
  return { ...res, kind, info: summary(res.rep) };
}

window.RAF = { clean, summary, sniff };
})();
