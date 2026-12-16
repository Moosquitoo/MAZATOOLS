// REMOVE AI FILTER : onglets et mode « traitement par lot ».
// Lit un dossier entier (sous-dossiers compris), repère les fichiers qui portent des Content Credentials
// ou une mention d'IA, écrit leur version nettoyée dans un seul dossier de sortie et produit un rapport CSV.
// L'écriture se fait directement sur le disque (File System Access API, Chrome / Edge), en flux :
// les vidéos ne sont jamais chargées entières en mémoire, quelle que soit leur taille.
(() => {
"use strict";

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/* ---------- Thème et onglets ---------- */

$("theme").addEventListener("click", () => window.mazaTheme && window.mazaTheme.toggle());

const tabs = [...document.querySelectorAll(".tabs [role=tab]")];
function setTab(tab) {
  document.body.dataset.tab = tab;
  for (const t of tabs) {
    const on = t.dataset.tab === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
  }
  try { localStorage.setItem("raf:tab", tab); } catch (e) { /* ignore */ }
}
tabs.forEach(t => t.addEventListener("click", () => setTab(t.dataset.tab)));
document.querySelector(".tabs").addEventListener("keydown", e => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  const i = tabs.findIndex(t => t.dataset.tab === document.body.dataset.tab);
  const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
  setTab(next.dataset.tab); next.focus();
});
setTab(document.body.dataset.tab === "batch" ? "batch" : "single");

/* ---------- Utilitaires ---------- */

const SUPPORTED = /\.(mp4|mov|m4v|jpe?g|png)$/i;
const canWrite = typeof window.showDirectoryPicker === "function";

const fmt = n => n >= 1e12 ? (n / 1e12).toFixed(2).replace(".", ",") + " To"
  : n >= 1e9 ? (n / 1e9).toFixed(2).replace(".", ",") + " Go"
  : n >= 1e6 ? (n / 1e6).toFixed(1).replace(".", ",") + " Mo"
  : n >= 1e3 ? Math.round(n / 1e3) + " Ko" : n + " o";
const int = n => n.toLocaleString("fr-FR");
const plural = (n, one, many) => `${int(n)} ${n > 1 ? many : one}`;
const duration = s => {
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
};
const splitName = name => { const i = name.lastIndexOf("."); return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ""]; };
const byPath = (a, b) => a.path.localeCompare(b.path, "fr", { numeric: true, sensitivity: "base" });

/* ---------- État ---------- */

const state = {
  src: null,        // { name, handle | null, files: [{ path, dir, name, size, file }], ignored }
  dst: null,        // FileSystemDirectoryHandle
  running: false,
  controller: null,
  results: [],
  filter: "all",
  startedAt: 0,
  report: null,     // { csv, name }
};

/* ---------- Lecture d'un dossier ---------- */

function keep(name) {
  if (name.startsWith(".")) return false;          // fichiers cachés, dont les « ._video.mp4 » créés par macOS
  return SUPPORTED.test(name);
}

/** Parcourt un dossier choisi avec showDirectoryPicker ou glissé (Chrome, Edge). */
async function scanHandle(root, exclude, onProgress) {
  const files = []; let ignored = 0;
  async function walk(dir, prefix) {
    for await (const [name, h] of dir.entries()) {
      if (h.kind === "directory") {
        if (name.startsWith(".")) continue;
        if (exclude && await h.isSameEntry(exclude)) continue;   // le dossier de sortie, s'il est à l'intérieur
        await walk(h, prefix + name + "/");
      } else if (keep(name)) {
        const file = await h.getFile();
        files.push({ path: prefix + name, dir: prefix.slice(0, -1), name, size: file.size, file });
        if (files.length % 100 === 0) onProgress(files.length);
      } else if (!name.startsWith(".")) ignored++;
    }
  }
  await walk(root, "");
  files.sort(byPath);
  return { files, ignored };
}

/** Parcourt un dossier glissé dans un navigateur sans File System Access (Firefox, Safari). */
async function scanEntry(root, onProgress) {
  const files = []; let ignored = 0;
  const readAll = dir => new Promise((resolve, reject) => {
    const reader = dir.createReader(); const out = [];
    const step = () => reader.readEntries(batch => { if (!batch.length) resolve(out); else { out.push(...batch); step(); } }, reject);
    step();
  });
  async function walk(dir, prefix) {
    for (const entry of await readAll(dir)) {
      if (entry.isDirectory) { if (!entry.name.startsWith(".")) await walk(entry, prefix + entry.name + "/"); }
      else if (keep(entry.name)) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        files.push({ path: prefix + entry.name, dir: prefix.slice(0, -1), name: entry.name, size: file.size, file });
        if (files.length % 100 === 0) onProgress(files.length);
      } else if (!entry.name.startsWith(".")) ignored++;
    }
  }
  await walk(root, "");
  files.sort(byPath);
  return { files, ignored };
}

/** Dossier choisi avec <input webkitdirectory> (navigateurs sans File System Access). */
function scanInput(fileList) {
  const files = []; let ignored = 0; let rootName = "";
  for (const file of fileList) {
    const parts = (file.webkitRelativePath || file.name).split("/");
    rootName = rootName || (parts.length > 1 ? parts[0] : "");
    const rel = parts.slice(1);
    if (rel.some(p => p.startsWith("."))) continue;
    const name = parts[parts.length - 1];
    if (!keep(name)) { ignored++; continue; }
    files.push({ path: rel.join("/"), dir: rel.slice(0, -1).join("/"), name, size: file.size, file });
  }
  files.sort(byPath);
  return { files, ignored, name: rootName || "Dossier" };
}

/* ---------- Choix des dossiers ---------- */

async function setSource(src) {
  state.src = src;
  state.results = []; state.report = null;
  renderSource(); renderRun(); renderResults(true);
}

async function chooseSourceHandle(handle) {
  $("src-info").replaceChildren(el("span", null, "Lecture du dossier…"));
  try {
    const { files, ignored } = await scanHandle(handle, state.dst, n => { $("src-info").textContent = `Lecture du dossier… ${int(n)} fichiers trouvés`; });
    await setSource({ name: handle.name, handle, files, ignored });
  } catch (e) {
    $("src-info").textContent = "Impossible de lire ce dossier : " + (e.message || e);
  }
}

$("pick-src").addEventListener("click", async () => {
  try {
    const handle = await window.showDirectoryPicker({ id: "raf-src", mode: "read" });
    await chooseSourceHandle(handle);
  } catch (e) { if (e.name !== "AbortError") $("src-info").textContent = e.message || String(e); }
});

$("src-input").addEventListener("change", () => {
  const input = $("src-input");
  if (!input.files.length) return;
  setSource({ ...scanInput(input.files), handle: null });
  input.value = "";
});

$("pick-dst").addEventListener("click", async () => {
  try {
    const handle = await window.showDirectoryPicker({ id: "raf-out", mode: "readwrite" });
    if (state.src && state.src.handle && await handle.isSameEntry(state.src.handle)) {
      $("dst-info").replaceChildren(el("span", "res-err", "Choisissez un dossier différent du dossier à traiter : les originaux ne doivent pas être écrasés."));
      state.dst = null; renderRun();
      return;
    }
    state.dst = handle;
    renderDest(); renderRun();
    // Si la sortie est à l'intérieur du dossier source, on la relit pour l'exclure
    if (state.src && state.src.handle && await state.src.handle.resolve(handle)) await chooseSourceHandle(state.src.handle);
  } catch (e) { if (e.name !== "AbortError") $("dst-info").textContent = e.message || String(e); }
});

// Glisser un dossier sur la page, en mode « par lot »
let dragDepth = 0;
const srcCard = $("src-card");
window.addEventListener("dragenter", e => {
  if (document.body.dataset.tab !== "batch" || state.running) return;
  if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) { dragDepth++; srcCard.classList.add("over"); }
});
window.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) srcCard.classList.remove("over"); });
window.addEventListener("drop", e => {
  dragDepth = 0; srcCard.classList.remove("over");
  if (document.body.dataset.tab !== "batch" || state.running) return;
  e.preventDefault();
  const item = [...(e.dataTransfer ? e.dataTransfer.items : [])].find(i => i.kind === "file");
  if (!item) return;
  if (item.getAsFileSystemHandle) {
    // à appeler pendant l'événement, avant tout « await »
    item.getAsFileSystemHandle().then(h => {
      if (h && h.kind === "directory") chooseSourceHandle(h);
      else $("src-info").textContent = "Glissez un dossier, pas un fichier. Pour quelques fichiers, utilisez l'onglet « Fichier par fichier ».";
    });
  } else {
    const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
    if (entry && entry.isDirectory) {
      $("src-info").textContent = "Lecture du dossier…";
      scanEntry(entry, n => { $("src-info").textContent = `Lecture du dossier… ${int(n)} fichiers trouvés`; })
        .then(r => setSource({ ...r, name: entry.name, handle: null }));
    }
  }
});

$("include-clean").addEventListener("change", renderRun);

/* ---------- Affichage des étapes ---------- */

function renderSource() {
  const info = $("src-info");
  if (!state.src) { info.replaceChildren(); return; }
  const { files, ignored, name } = state.src;
  const total = files.reduce((s, f) => s + f.size, 0);
  const videos = files.filter(f => /\.(mp4|mov|m4v)$/i.test(f.name)).length;
  const parts = [];
  if (videos) parts.push(plural(videos, "vidéo", "vidéos"));
  if (files.length - videos) parts.push(plural(files.length - videos, "image", "images"));
  if (!files.length) parts.push("aucun fichier pris en charge");
  parts.push(fmt(total));
  if (ignored) parts.push(`${plural(ignored, "autre fichier ignoré", "autres fichiers ignorés")}`);
  info.replaceChildren(el("b", null, name), el("span", null, " · " + parts.join(", ")));
}

function renderDest() {
  const info = $("dst-info");
  if (!state.dst) { info.replaceChildren(); return; }
  info.replaceChildren(el("b", null, state.dst.name), el("span", null, " · les fichiers déjà présents sont ignorés, vous pouvez relancer après un arrêt"));
}

function renderRun() {
  const run = $("run"), hint = $("run-hint");
  run.hidden = state.running; $("stop").hidden = !state.running;
  $("pick-src").disabled = state.running;
  $("pick-dst").disabled = state.running || !canWrite;
  if (state.running) { hint.textContent = ""; return; }
  const n = state.src ? state.src.files.length : 0;
  run.disabled = !n;
  if (!state.src) { run.textContent = "Choisissez un dossier à traiter"; hint.textContent = ""; return; }
  if (!n) { run.textContent = "Aucun fichier à traiter"; hint.textContent = ""; return; }
  if (state.dst) {
    run.textContent = `Analyser et nettoyer ${plural(n, "fichier", "fichiers")}`;
    hint.textContent = $("include-clean").checked
      ? `Tous les fichiers seront écrits dans « ${state.dst.name} ».`
      : `Seuls les fichiers avec Content Credentials seront écrits dans « ${state.dst.name} ».`;
  } else {
    run.textContent = `Analyser ${plural(n, "fichier", "fichiers")}`;
    hint.textContent = "Sans dossier de sortie : analyse et rapport seulement.";
  }
}

/* ---------- Écriture d'un fichier nettoyé ---------- */

let reserved = new Set();   // noms de sortie attribués à chaque fichier source, en minuscules
let claimed = new Set();    // noms réellement pris pendant ce traitement

/** Donne à chaque fichier un nom de sortie unique, toujours le même d'un lancement à l'autre. */
function assignNames(files) {
  reserved = new Set(); claimed = new Set();
  for (const f of files) {
    let name = f.name;
    if (reserved.has(name.toLowerCase())) {
      const [base, ext] = splitName(f.name);
      let n = 2;
      while (reserved.has(`${base} (${n})${ext}`.toLowerCase())) n++;
      name = `${base} (${n})${ext}`;
    }
    reserved.add(name.toLowerCase());
    f.outName = name;
  }
}

async function existingSize(dir, name) {
  try { return (await (await dir.getFileHandle(name)).getFile()).size; }
  catch (e) {
    if (e.name === "NotFoundError") return null;
    if (e.name === "TypeMismatchError") return -1;     // un dossier porte ce nom
    throw e;
  }
}

/** Écrit le blob dans le dossier de sortie, sans jamais écraser un fichier existant. */
async function writeOut(dir, wanted, blob, signal, onBytes) {
  const [base, ext] = splitName(wanted);
  let name = wanted, n = 1;
  for (;;) {
    const key = name.toLowerCase();
    const taken = claimed.has(key) || (name !== wanted && reserved.has(key));
    if (!taken) {
      const size = await existingSize(dir, name);
      if (size === blob.size) { claimed.add(key); return { name, skipped: true }; }   // déjà fait lors d'un lancement précédent
      if (size === null || size === 0) break;                                        // libre (ou reste vide d'un arrêt)
    }
    n++; name = `${base} (${n})${ext}`;
  }
  claimed.add(name.toLowerCase());
  const fh = await dir.getFileHandle(name, { create: true });
  const writable = await fh.createWritable();
  const counter = new TransformStream({ transform(chunk, ctl) { onBytes(chunk.byteLength); ctl.enqueue(chunk); } });
  try {
    await blob.stream().pipeThrough(counter).pipeTo(writable, { signal });
  } catch (e) {
    try { await writable.abort(); } catch (x) { /* déjà fermé */ }
    try { if ((await fh.getFile()).size === 0) await dir.removeEntry(name); } catch (x) { /* ignore */ }
    throw e;
  }
  return { name, skipped: false };
}

/* ---------- Traitement ---------- */

const stats = { done: 0, total: 0, cc: 0, clean: 0, error: 0, written: 0, bytes: 0, bytesDone: 0 };

async function processOne(f, opts) {
  const r = { path: f.path, dir: f.dir, name: f.name, size: f.size, kind: "", cc: false, ai: [], tools: [], others: [], status: "", outName: "", outSize: null, error: "", warn: false };
  try {
    const res = await RAF.clean(f.file);
    if (!res) { r.status = "unsupported"; return r; }
    r.kind = res.kind === "video" ? "Vidéo" : "Image";
    const info = res.info;
    r.cc = info.c2pa || info.ai.length > 0;
    r.c2pa = info.c2pa;
    r.ai = info.ai; r.tools = info.tools; r.others = info.others;
    r.warn = res.leftover;
    if (opts.signal.aborted) { r.status = "stopped"; return r; }
    if (opts.dst && (r.cc || opts.includeClean)) {
      const out = await writeOut(opts.dst, f.outName, res.blob, opts.signal, b => { stats.bytes += b; scheduleRender(); });
      r.outName = out.name; r.outSize = res.blob.size;
      r.status = out.skipped ? "present" : r.cc ? "cleaned" : "copied";
      if (!out.skipped) { stats.written++; stats.bytesDone += res.blob.size; }
    } else {
      r.status = opts.dst ? (r.cc ? "analysed" : "not-copied") : "analysed";
    }
  } catch (e) {
    if (opts.signal.aborted && (e.name === "AbortError" || !e.message)) r.status = "stopped";
    else { r.status = "error"; r.error = (e && e.message) || String(e); }
  }
  return r;
}

async function pool(items, concurrency, fn, signal) {
  let i = 0;
  const worker = async () => { while (i < items.length && !signal.aborted) await fn(items[i++]); };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

let wakeLock = null;
async function keepAwake() {
  try { if (navigator.wakeLock && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); } }
  catch (e) { /* refusé : sans importance */ }
}
document.addEventListener("visibilitychange", () => { if (state.running && document.visibilityState === "visible") keepAwake(); });

async function start() {
  if (state.running || !state.src || !state.src.files.length) return;
  const dst = state.dst;
  if (dst) {
    try {
      let perm = await dst.queryPermission({ mode: "readwrite" });
      if (perm !== "granted") perm = await dst.requestPermission({ mode: "readwrite" });
      if (perm !== "granted") { $("run-hint").textContent = "L'accès en écriture au dossier de sortie a été refusé."; return; }
    } catch (e) { /* navigateurs sans ces méthodes : l'écriture dira ce qui ne va pas */ }
  }
  // Relire le dossier source juste avant de commencer, pour partir d'une liste à jour
  if (state.src.handle) {
    $("run-hint").textContent = "Lecture du dossier…";
    try {
      const fresh = await scanHandle(state.src.handle, dst, () => {});
      state.src.files = fresh.files; state.src.ignored = fresh.ignored; renderSource();
    } catch (e) { /* on garde la liste déjà lue */ }
  }

  const files = state.src.files;
  assignNames(files);
  state.running = true;
  state.controller = new AbortController();
  state.results = []; state.report = null;
  Object.assign(stats, { done: 0, total: files.length, cc: 0, clean: 0, error: 0, written: 0, bytes: 0, bytesDone: 0 });
  state.startedAt = performance.now();
  $("progress").hidden = false;
  renderRun(); renderResults(true); renderProgress();
  keepAwake();

  const opts = { dst, includeClean: $("include-clean").checked, signal: state.controller.signal };
  // L'analyse ne lit que l'en-tête des fichiers : on en traite plusieurs à la fois.
  // Avec écriture, deux à la fois suffisent à occuper le disque.
  await pool(files, dst ? 2 : 6, async f => {
    const r = await processOne(f, opts);
    state.results.push(r);
    stats.done++;
    const c = category(r);
    if (c === "error") stats.error++;
    else if (c === "cc") stats.cc++;
    else if (c === "clean") stats.clean++;
    queueRow(r);
    scheduleRender();
  }, state.controller.signal);

  const stopped = state.controller.signal.aborted;
  if (stopped) {
    const seen = new Set(state.results.map(r => r.path));
    for (const f of files) if (!seen.has(f.path)) state.results.push({ path: f.path, dir: f.dir, name: f.name, size: f.size, kind: "", cc: false, ai: [], tools: [], others: [], status: "stopped", outName: "", outSize: null, error: "" });
  }
  state.running = false;
  state.controller = null;
  if (wakeLock) { try { await wakeLock.release(); } catch (e) { /* ignore */ } wakeLock = null; }

  state.report = buildReport();
  let savedIn = "";
  if (dst) {
    try {
      const fh = await dst.getFileHandle(state.report.name, { create: true });
      const w = await fh.createWritable(); await w.write(state.report.blob); await w.close();
      savedIn = dst.name;
    } catch (e) { /* le bouton « Télécharger le rapport » reste disponible */ }
  }
  renderRun(); renderResults(true); renderProgress(true, stopped, savedIn);
}

$("run").addEventListener("click", start);
$("stop").addEventListener("click", () => { if (state.controller) { state.controller.abort(); $("stop").disabled = true; $("progress-main").textContent = "Arrêt en cours…"; } });
window.addEventListener("beforeunload", e => { if (state.running) { e.preventDefault(); e.returnValue = ""; } });

/* ---------- Progression ---------- */

let renderPending = false;
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  setTimeout(() => { renderPending = false; if (state.running) { renderProgress(); flushRows(); renderCounts(); } }, 200);
}

function renderProgress(finished = false, stopped = false, savedIn = "") {
  $("stop").disabled = false;
  const { done, total, cc, error, written, bytes } = stats;
  const pct = total ? Math.round((done / total) * 100) : 0;
  $("bar").firstElementChild.style.width = `${finished && !stopped ? 100 : pct}%`;
  $("bar").setAttribute("aria-valuenow", String(pct));
  const elapsed = (performance.now() - state.startedAt) / 1000;

  if (finished) {
    const head = stopped ? `Arrêté après ${plural(done, "fichier", "fichiers")} sur ${int(total)}` : `Terminé : ${plural(total, "fichier analysé", "fichiers analysés")} en ${duration(elapsed)}`;
    $("progress-main").textContent = `${head}. ${plural(cc, "avec Content Credentials", "avec Content Credentials")}${error ? `, ${plural(error, "erreur", "erreurs")}` : ""}.`;
    const sub = [];
    if (state.dst) sub.push(`${plural(written, "fichier écrit", "fichiers écrits")} dans « ${state.dst.name} » (${fmt(stats.bytesDone)})`);
    if (savedIn) sub.push(`rapport enregistré dans « ${savedIn} »`);
    if (stopped && state.dst) sub.push("relancez pour reprendre : les fichiers déjà écrits seront ignorés");
    $("progress-sub").textContent = sub.join(" · ");
    return;
  }
  $("progress-main").textContent = `${int(done)} / ${int(total)} fichiers · ${plural(cc, "avec Content Credentials", "avec Content Credentials")}${error ? ` · ${plural(error, "erreur", "erreurs")}` : ""}`;
  const sub = [];
  if (state.dst) sub.push(`${fmt(bytes)} écrits${elapsed > 2 ? ` (${fmt(bytes / elapsed)}/s)` : ""}`);
  if (done >= 3 && elapsed > 3 && done < total) sub.push(`environ ${duration((elapsed / done) * (total - done))} restantes`);
  $("progress-sub").textContent = sub.join(" · ");
}

/* ---------- Tableau des résultats ---------- */

const MAX_ROWS = 3000;   // au-delà, le tableau à l'écran s'arrête ; le rapport CSV contient tout
let pendingRows = [];
let shownRows = 0;

/** Catégorie d'une ligne : avec Content Credentials, sans, erreur, ou non traitée. */
const category = r => r.status === "error" || r.status === "unsupported" ? "error"
  : r.status === "stopped" ? "stopped"
  : r.cc ? "cc" : "clean";
const matches = r => state.filter === "all" || category(r) === state.filter;

const RESULT = {
  cleaned: ["Nettoyé", "res-ok"],
  copied: ["Copié (sans Content Credentials)", "res-ok"],
  present: ["Déjà dans la sortie", "muted"],
  "not-copied": ["Non copié", "muted"],
  analysed: ["Analysé", "muted"],
  unsupported: ["Format non reconnu", "res-warn"],
  stopped: ["Non traité (arrêté)", "muted"],
  error: ["Erreur", "res-err"],
};

function ccLabel(r) {
  if (r.status === "error" || r.status === "stopped" || r.status === "unsupported") return "";
  if (r.ai.length) return "IA : " + r.ai.join(", ");
  if (r.c2pa) return "Oui, sans mention d'IA";
  return "Non";
}

function rowFor(r) {
  const tr = document.createElement("tr");
  const c1 = document.createElement("td");
  c1.append(el("div", "fname", r.name));
  if (r.dir) c1.append(el("div", "fdir", r.dir));
  const c2 = document.createElement("td");
  if (r.ai.length) r.ai.forEach(a => c2.append(el("span", "badge ai", "IA : " + a)));
  else if (r.c2pa) c2.append(el("span", "badge", "C2PA, sans mention d'IA"));
  else if (r.status !== "error" && r.status !== "stopped") c2.append(el("span", "muted", "Non"));
  const c3 = el("td", "muted", r.tools.join(", "));
  const c4 = document.createElement("td");
  const [label, cls] = RESULT[r.status] || ["", ""];
  c4.append(el("span", cls, label + (r.warn ? " (à vérifier)" : "")));
  if (r.status === "error") c4.append(el("span", "out", r.error));
  else if (r.outName && r.outName !== r.name) c4.append(el("span", "out", "→ " + r.outName));
  tr.append(c1, c2, c3, c4);
  return tr;
}

function queueRow(r) { pendingRows.push(r); }

function flushRows() {
  if (!pendingRows.length) return;
  const frag = document.createDocumentFragment();
  for (const r of pendingRows) {
    if (!matches(r) || shownRows >= MAX_ROWS) continue;
    frag.append(rowFor(r)); shownRows++;
  }
  pendingRows = [];
  $("rows").append(frag);
  $("results").hidden = false;
  renderMore();
}

function renderMore() {
  const total = state.results.filter(matches).length;
  $("rows-more").hidden = total <= shownRows;
  $("rows-more").textContent = `Le tableau affiche les ${int(shownRows)} premières lignes sur ${int(total)}. Le rapport (.csv) contient toutes les lignes.`;
}

function renderCounts() {
  const res = state.results;
  $("n-all").textContent = int(res.length);
  const count = c => int(res.filter(r => category(r) === c).length);
  $("n-cc").textContent = count("cc");
  $("n-clean").textContent = count("clean");
  $("n-error").textContent = count("error");
}

function renderResults(full) {
  if (!full) return;
  pendingRows = [];
  shownRows = 0;
  $("rows").replaceChildren();
  const list = state.running ? state.results : [...state.results].sort(byPath);
  // Après le traitement : d'abord les fichiers avec Content Credentials, puis les erreurs, puis le reste
  const rank = r => ({ cc: 0, error: 1, clean: 2, stopped: 3 })[category(r)];
  if (!state.running) list.sort((a, b) => rank(a) - rank(b) || byPath(a, b));
  const frag = document.createDocumentFragment();
  for (const r of list) {
    if (!matches(r)) continue;
    if (shownRows >= MAX_ROWS) break;
    frag.append(rowFor(r)); shownRows++;
  }
  $("rows").append(frag);
  $("results").hidden = state.results.length === 0;
  renderCounts();
  renderMore();
}

for (const b of document.querySelectorAll(".filters button")) {
  b.addEventListener("click", () => {
    state.filter = b.dataset.filter;
    for (const x of document.querySelectorAll(".filters button")) x.setAttribute("aria-pressed", String(x === b));
    renderResults(true);
  });
}

/* ---------- Rapport ---------- */

const COLUMNS = ["Fichier", "Dossier", "Type", "Taille (Mo)", "Content Credentials", "Mention IA", "Outils détectés", "Autres métadonnées retirées", "Résultat", "Fichier de sortie", "Taille après (Mo)", "Détail"];

function reportRows() {
  const mo = n => n == null ? "" : (n / 1e6).toFixed(n < 10e6 ? 3 : 1).replace(".", ",");
  return [...state.results].sort(byPath).map(r => [
    r.name, r.dir, r.kind, mo(r.size),
    r.status === "error" || r.status === "stopped" || r.status === "unsupported" ? "" : r.c2pa ? "Oui" : "Non",
    r.ai.join(", "), r.tools.join(", "), r.others.join(", "),
    (RESULT[r.status] || [""])[0] + (r.warn ? " (à vérifier)" : ""),
    r.outName, mo(r.outSize), r.error,
  ]);
}

function buildReport() {
  const esc = v => { v = String(v ?? ""); return /[";\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
  // Point-virgule et BOM UTF-8 : Excel en français l'ouvre directement, Google Sheets aussi
  const csv = "﻿" + [COLUMNS, ...reportRows()].map(row => row.map(esc).join(";")).join("\r\n") + "\r\n";
  const d = new Date(), p = n => String(n).padStart(2, "0");
  const name = `rapport-remove-ai-filter-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}h${p(d.getMinutes())}.csv`;
  return { csv, name, blob: new Blob([csv], { type: "text/csv;charset=utf-8" }) };
}

$("dl-report").addEventListener("click", () => {
  const report = state.report || buildReport();
  const url = URL.createObjectURL(report.blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: report.name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});

$("copy-table").addEventListener("click", async () => {
  const tsv = [COLUMNS, ...reportRows()].map(row => row.map(v => String(v ?? "").replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");
  const btn = $("copy-table");
  try { await navigator.clipboard.writeText(tsv); btn.textContent = "Copié : collez-le dans Excel ou Google Sheets"; }
  catch (e) { btn.textContent = "Copie impossible : téléchargez le rapport"; }
  setTimeout(() => { btn.textContent = "Copier le tableau"; }, 3500);
});

/* ---------- Démarrage ---------- */

if (!canWrite) {
  $("batch-support").hidden = false;
  $("pick-src").hidden = true;
  $("pick-src-fallback").hidden = false;
  $("pick-dst").disabled = true;
  $("include-clean").disabled = true;
}
renderRun();
})();
