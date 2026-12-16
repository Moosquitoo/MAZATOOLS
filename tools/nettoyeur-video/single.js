// REMOVE AI FILTER : mode « fichier par fichier ».
(() => {
"use strict";

/* ---------- Interface ---------- */
const $ = id => document.getElementById(id);
const list = $("list"), drop = $("drop"), input = $("input");
const items = [];

const fmt = n => n >= 1e9 ? (n / 1e9).toFixed(2).replace(".", ",") + " Go"
  : n >= 1e6 ? (n / 1e6).toFixed(1).replace(".", ",") + " Mo"
  : n >= 1e3 ? Math.round(n / 1e3) + " Ko" : n + " o";

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

function refreshToolbar() {
  const ready = items.filter(i => i.url);
  $("toolbar").hidden = items.length === 0;
  $("count").textContent = items.length === 1 ? "1 fichier" : items.length + " fichiers";
  $("all").disabled = ready.length === 0;
  $("all").style.display = items.length > 1 ? "" : "none";
}

function download(item) {
  const a = document.createElement("a");
  a.href = item.url; a.download = item.name;
  document.body.appendChild(a); a.click(); a.remove();
}

async function handle(file) {
  const li = el("li", "item");
  const row = el("div", "row");
  const name = el("div", "name", file.name);
  const status = el("span", "status work", "Analyse…");
  row.append(name, status);
  const sizes = el("div", "sizes mono", fmt(file.size));
  const chips = el("div", "chips");
  const actions = el("div", "actions");
  li.append(row, sizes, chips, actions);
  list.prepend(li);
  const item = { name: file.name, li, url: null };
  items.push(item); refreshToolbar();

  try {
    const res = await RAF.clean(file);
    if (!res) {
      status.className = "status err"; status.textContent = "Format non pris en charge";
      li.append(el("p", "note", "Formats acceptés : MP4, MOV, M4V, JPG et PNG."));
      refreshToolbar();
      return;
    }
    const { blob, leftover, info } = res;
    item.url = URL.createObjectURL(blob);
    const removed = file.size - blob.size;
    sizes.textContent = `${fmt(file.size)} → ${fmt(blob.size)}` + (removed > 0 ? ` · ${fmt(removed)} de métadonnées retirées` : "");

    const add = (text, ai) => chips.append(el("span", "chip" + (ai ? " ai" : ""), text));
    if (info.c2pa) add("Content Credentials (C2PA)");
    info.ai.forEach(a => add("IA : " + a, true));
    info.tools.forEach(t => add(t));
    info.others.forEach(t => add(t));

    const found = info.found;
    if (leftover) { status.className = "status warn"; status.textContent = "À vérifier"; li.append(el("p", "note", "Une trace possible subsiste dans l'en-tête du fichier.")); }
    else if (found) { status.className = "status ok"; status.textContent = "Nettoyé"; }
    else { status.className = "status ok"; status.textContent = "Déjà propre"; }

    const btn = el("button", "primary", "Télécharger");
    btn.addEventListener("click", () => download(item));
    actions.append(btn);
  } catch (e) {
    status.className = "status err"; status.textContent = "Erreur";
    li.append(el("p", "note", e.message || String(e)));
  }
  refreshToolbar();
}

function take(files) { for (const f of files) handle(f); }

input.addEventListener("change", () => { take(input.files); input.value = ""; });
["dragenter", "dragover"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", e => take(e.dataTransfer.files));
window.addEventListener("dragover", e => e.preventDefault());
window.addEventListener("drop", e => {
  e.preventDefault();
  if (document.body.dataset.tab === "batch") return;
  if (!drop.contains(e.target)) take(e.dataTransfer.files);
});

$("all").addEventListener("click", async () => {
  for (const i of items.filter(i => i.url)) { download(i); await new Promise(r => setTimeout(r, 500)); }
});
$("clear").addEventListener("click", () => {
  items.forEach(i => i.url && URL.revokeObjectURL(i.url));
  items.length = 0; list.replaceChildren(); refreshToolbar();
});
})();
