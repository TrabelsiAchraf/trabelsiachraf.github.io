(() => {
"use strict";
const $ = (id) => document.getElementById(id);
const enc = new TextEncoder(), dec = new TextDecoder();
const ITER = 600000, IDLE_MS = 5 * 60 * 1000, MIN_LEN = 8;
const ID_RE = /^[A-Za-z0-9_-]{1,60}$/, YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/, DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const FIRST_YM = "2026-11"; /* lines saved before start months existed count from here */
const CATS = ["Logement", "Auto et transport", "Assurances", "Énergie", "Banque", "Abonnements", "Épargne", "Courses", "Loisirs", "Santé", "Autre"];
const BANKS = ["Hello Bank", "Société Générale", "Revolut", "Fortuneo"], NO_BANK = "Banque non renseignée";
const VIEWS = ["mois", "fixes", "variables", "tendances"], OLD_VIEWS = { prelevements: "fixes", depenses: "variables" };

let store = null, meta = null, dek = null;
let unsubs = [], charges = [], spends = [];
const ready = { charges: false, spend: false }, tokens = { charges: 0, spend: 0 };
let sortBy = "day", view = "mois", selYM = "", nowYM = "", today = 1;
let idleTimer = null, slowTimer = null, listTimer = null, syncLost = false;
let editing = null, editingSpend = null, deleting = null, realFor = null, lastBank = "";
const dcache = new Map(), mcache = new Map();

try { const s = localStorage.getItem("echeancier.sort"); if (s === "day" || s === "amount" || s === "name" || s === "bank") sortBy = s; } catch (e) {}

/* ---------- helpers ---------- */
const b64 = (buf) => { const a = new Uint8Array(buf); let s = ""; for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const euro = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const euro0 = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const pct1 = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });
const money = (cents) => euro.format(cents / 100);
const dateFmt = new Intl.DateTimeFormat("fr-FR", { weekday: "short", day: "numeric", month: "short" });
const dayFmt = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "long" });
const mLong = new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric" });
const mName = new Intl.DateTimeFormat("fr-FR", { month: "long" });
const mShort = new Intl.DateTimeFormat("fr-FR", { month: "short" });
const ord = (d) => (d === 1 ? "1er" : String(d));
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const pad = (n) => String(n).padStart(2, "0");
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const withTimeout = (p, ms = 15000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej({ code: "timeout" }), ms))]);

const ymOf = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1);
const ymParts = (ym) => [Number(ym.slice(0, 4)), Number(ym.slice(5, 7))];
const ymDate = (ym, day) => { const [y, m] = ymParts(ym); return new Date(y, m - 1, day || 1); };
const addM = (ym, n) => { const [y, m] = ymParts(ym); return ymOf(new Date(y, m - 1 + n, 1)); };
const dimOf = (ym) => { const [y, m] = ymParts(ym); return new Date(y, m, 0).getDate(); };
const monthLong = (ym) => mLong.format(ymDate(ym));
const monthName = (ym) => mName.format(ymDate(ym));

function parseAmount(str) {
  const s = String(str).replace(/[\s  €]/g, "").replace(",", ".");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(parseFloat(s) * 100);
  return cents > 0 ? cents : null;
}
const amountText = (cents) => (cents / 100).toFixed(2).replace(".", ",");
function guessCat(name) {
  const s = name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  if (/assurance vie|epargne|livret|\bpea\b/.test(s)) return "Épargne";
  if (/mutuelle|pharmacie|medecin/.test(s)) return "Santé";
  if (/assurance/.test(s)) return "Assurances";
  if (/loyer|credit immo|copropriete|taxe fonciere/.test(s)) return "Logement";
  if (/volkswagen|renault|peugeot|toyota|leasing|\bloa\b|essence|carburant|navigo|sncf|peage|parking/.test(s)) return "Auto et transport";
  if (/\bedf\b|engie|\bgaz\b|electricite|\beau\b|totalenergies/.test(s)) return "Énergie";
  if (/bank|banque|revolut|societe g|sobrio|sorbio|boursorama|\bn26\b/.test(s)) return "Banque";
  if (/youtube|google|netflix|spotify|apple|icloud|disney|canal|\bfree\b|orange|\bsfr\b|bouygues|abonnement/.test(s)) return "Abonnements";
  if (/courses|carrefour|leclerc|auchan|lidl|monoprix|intermarche|supermarche/.test(s)) return "Courses";
  if (/restaurant|cinema|bar\b|sortie|concert/.test(s)) return "Loisirs";
  return "Autre";
}
function guessBank(name) {
  const s = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/hello ?bank/.test(s)) return "Hello Bank";
  if (/societe gen|sobrio|sorbio/.test(s)) return "Société Générale";
  if (/revolut/.test(s)) return "Revolut";
  if (/fortuneo/.test(s)) return "Fortuneo";
  return "";
}
/* a line saved before banks existed gets the bank its own name spells out, if any */
const bankOf = (o) => (BANKS.includes(o.b) ? o.b : o.b === "" ? "" : guessBank(o.n));
function writeError(e) {
  const code = e && e.code;
  if (code === "timeout") return "Pas de réponse du coffre. Vérifiez la connexion puis réessayez.";
  if (code === "quota_exceeded" || (e && e.name === "QuotaExceededError")) return "Le coffre est plein. Supprimez des lignes avant d'en ajouter.";
  if (code === "invalid_argument") return "Écriture refusée. Seul le propriétaire de cette page peut modifier le coffre.";
  return "Enregistrement impossible pour le moment. Réessayez dans un instant.";
}
let toastTimer = null;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.classList.add("on");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 2600);
}
function busy(btn, on, label) {
  btn.disabled = on;
  if (on) { btn.dataset.label = btn.textContent; btn.textContent = label; }
  else if (btn.dataset.label) { btn.textContent = btn.dataset.label; delete btn.dataset.label; }
}
function fillCats(sel) { sel.replaceChildren(); for (const c of CATS) { const o = el("option", "", c); o.value = c; sel.append(o); } }
fillCats($("f-cat")); fillCats($("s-cat"));
function fillBanks(sel) { const none = el("option", "", "Non renseignée"); none.value = ""; sel.replaceChildren(none); for (const b of BANKS) { const o = el("option", "", b); o.value = b; sel.append(o); } }
fillBanks($("f-bank")); fillBanks($("s-bank"));
document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));

/* ---------- storage: Claude's store when the page runs inside Claude, this browser's storage anywhere else ---------- */
function claudeStore(db) {
  return {
    kind: "claude",
    watchMeta: (cb, err) => db.doc("vault/meta").onSnapshot((s) => cb(s.exists ? s.data() : null, !s.metadata.fromCache), err),
    getMeta: async () => { const s = await db.doc("vault/meta").get(); return { data: s.exists ? s.data() : null, sure: !s.metadata.fromCache }; },
    setMeta: (m) => db.doc("vault/meta").set(m),
    watch: (col, cb, err) => db.collection(col).onSnapshot((s) => cb(s.docs.map((d) => ({ id: d.id, body: d.data() })), !s.metadata.fromCache), err),
    list: async (col) => { const s = await db.collection(col).get(); return { rows: s.docs.map((d) => ({ id: d.id, body: d.data() })), sure: !s.metadata.fromCache }; },
    put: (col, id, body) => db.doc(col + "/" + id).set(body),
    del: (col, id) => db.doc(col + "/" + id).delete(),
    newId: (col) => db.collection(col).doc().id,
  };
}
function localStore() {
  const P = "budget.v1.", subs = [];
  const read = (k) => { try { return JSON.parse(localStorage.getItem(P + k) || "null"); } catch (e) { return null; } };
  const fire = (k) => subs.filter((s) => s.k === k).forEach((s) => s.run());
  const raw = (k, v) => { localStorage.setItem(P + k, JSON.stringify(v)); fire(k); };
  const write = (k, v) => { raw(k, v); touchSync(); };
  const rows = (col) => { const o = read(col) || {}; return Object.keys(o).sort().map((id) => ({ id, body: o[id] })); };
  const sub = (k, run) => { const s = { k, run }; subs.push(s); setTimeout(run, 0); return () => { const i = subs.indexOf(s); if (i >= 0) subs.splice(i, 1); }; };
  const snapshot = () => ({ meta: read("meta"), charges: read("charges") || {}, spend: read("spend") || {}, deleted: read("deleted") || {} });
  window.addEventListener("storage", (e) => { if (e.key && e.key.startsWith(P)) fire(e.key.slice(P.length)); });
  return {
    kind: "local",
    watchMeta: (cb) => sub("meta", () => cb(read("meta"), true)),
    getMeta: async () => ({ data: read("meta"), sure: true }),
    setMeta: async (m) => write("meta", Object.assign({}, m, { u: Date.now() })),
    watch: (col, cb) => sub(col, () => cb(rows(col), true)),
    list: async (col) => ({ rows: rows(col), sure: true }),
    put: async (col, id, body) => { const o = read(col) || {}; o[id] = Object.assign({}, body, { u: Date.now() }); write(col, o); },
    del: async (col, id) => { const o = read(col) || {}; delete o[id]; const d = read("deleted") || {}; d[col + "/" + id] = Date.now(); raw("deleted", d); write(col, o); },
    newId: () => b64(rand(12)).replace(/\+/g, "-").replace(/\//g, "_"),
    snapshot,
    /* writes a merged vault without marking it as a local change */
    apply: (v) => { const cur = snapshot(); for (const k of ["meta", "charges", "spend", "deleted"]) { const nv = v[k] || (k === "meta" ? null : {}); if (JSON.stringify(nv) !== JSON.stringify(cur[k])) raw(k, nv); } },
  };
}

/* ---------- crypto ---------- */
async function deriveKek(pass, salt, iter) {
  const base = await crypto.subtle.importKey("raw", enc.encode(pass.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]);
}
async function wrapDek(key, pass) {
  const salt = rand(16), iv = rand(12);
  const kek = await deriveKek(pass, salt, ITER);
  const wrapped = await crypto.subtle.wrapKey("raw", key, kek, { name: "AES-GCM", iv });
  return Object.assign({ v: 1, kdf: "PBKDF2-SHA256", iter: ITER, salt: b64(salt), wrapIv: b64(iv), wrapped: b64(wrapped) }, await keyCheck(key));
}
/* a small value encrypted with the data key: lets a device verify that another copy of the vault uses the same key */
async function keyCheck(key) {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode("key-check") }, key, enc.encode("budget"));
  return { kcIv: b64(iv), kc: b64(ct) };
}
async function sameKey(m, key) {
  if (!m || typeof m.kc !== "string" || typeof m.kcIv !== "string") return false;
  try { await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(m.kcIv), additionalData: enc.encode("key-check") }, key, unb64(m.kc)); return true; } catch (e) { return false; }
}
/* same vault: the key check opens with our key, or, for a copy written before key checks existed, the wrapped key is identical */
async function sameVault(remoteMeta, localMeta, key) {
  if (await sameKey(remoteMeta, key)) return true;
  return !!remoteMeta && !!localMeta && typeof remoteMeta.kc !== "string" && remoteMeta.wrapped === localMeta.wrapped && remoteMeta.salt === localMeta.salt;
}
function cleanMeta(m) {
  const o = { v: 1, kdf: "PBKDF2-SHA256", iter: m.iter, salt: m.salt, wrapIv: m.wrapIv, wrapped: m.wrapped };
  if (typeof m.kc === "string" && typeof m.kcIv === "string") { o.kc = m.kc; o.kcIv = m.kcIv; }
  if (Number.isFinite(m.u)) o.u = m.u;
  return o;
}
function metaOk(m) {
  return !!m && typeof m.salt === "string" && typeof m.wrapIv === "string" && typeof m.wrapped === "string"
    && Number.isInteger(m.iter) && m.iter >= 100000 && m.iter <= 5000000;
}
async function unwrapDek(m, pass) {
  const kek = await deriveKek(pass, unb64(m.salt), m.iter);
  return crypto.subtle.unwrapKey("raw", unb64(m.wrapped), kek, { name: "AES-GCM", iv: unb64(m.wrapIv) }, { name: "AES-GCM" }, true, ["encrypt", "decrypt"]);
}
const aadOf = (col, id) => enc.encode(col === "charges" ? id : col + "/" + id);
async function encryptBody(col, id, obj) {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadOf(col, id) }, dek, enc.encode(JSON.stringify(obj)));
  return { v: 1, iv: b64(iv), ct: b64(ct) };
}
async function decryptBody(col, id, body, key) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(body.iv), additionalData: aadOf(col, id) }, key, unb64(body.ct));
  return JSON.parse(dec.decode(pt));
}
function toCharge(id, o) {
  if (typeof o.n !== "string" || !Number.isInteger(o.d) || o.d < 1 || o.d > 31) throw new Error("shape");
  const since = YM_RE.test(o.s) ? o.s : FIRST_YM;
  let amounts = Array.isArray(o.a) ? o.a.filter((a) => Array.isArray(a) && YM_RE.test(a[0]) && Number.isInteger(a[1]) && a[1] > 0).map((a) => [a[0], a[1]]) : [];
  if (!amounts.length) { if (!Number.isInteger(o.c) || o.c <= 0) throw new Error("shape"); amounts = [[since, o.c]]; }
  amounts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const real = {};
  if (o.r && typeof o.r === "object") for (const k of Object.keys(o.r)) if (YM_RE.test(k) && Number.isInteger(o.r[k]) && o.r[k] > 0) real[k] = o.r[k];
  return { id, name: o.n, day: o.d, cat: CATS.includes(o.g) ? o.g : guessCat(o.n), since, end: YM_RE.test(o.e) ? o.e : null, amounts, cents: amounts[amounts.length - 1][1], kind: o.k === "v" ? "v" : "f", real, bank: bankOf(o) };
}
function toSpend(id, o) {
  if (typeof o.n !== "string" || !Number.isInteger(o.c) || o.c <= 0 || !DATE_RE.test(o.t)) throw new Error("shape");
  return { id, name: o.n, cents: o.c, date: o.t, cat: CATS.includes(o.g) ? o.g : guessCat(o.n), bank: bankOf(o) };
}
async function decodeAll(col, rows, key, shape) {
  const out = [];
  for (const r of rows) {
    const k = col + "/" + r.id, hit = dcache.get(k);
    let item;
    if (hit && hit.ct === (r.body && r.body.ct)) item = hit.item;
    else {
      try { item = shape(r.id, await decryptBody(col, r.id, r.body, key)); } catch (e) { item = { id: r.id, broken: true }; }
      dcache.set(k, { ct: r.body && r.body.ct, item });
    }
    out.push(item);
  }
  return out;
}

/* ---------- sync, hosted site only: the encrypted vault is mirrored in one file of a private GitHub repository ---------- */
const SYNC_KEY = "budget.v1.sync", SYNC_FILE = "vault.json", REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const sync = { repo: "", token: "", pending: null, busy: false, again: false, timer: null, state: "off", code: "", last: 0 };
const SYNC_ERR = {
  offline: "Hors ligne : les changements partiront à la prochaine connexion.",
  token: "Jeton GitHub refusé ou expiré. Reconnectez la synchronisation avec un nouveau jeton.",
  denied: "GitHub refuse l'accès. Le jeton doit avoir le droit Contents en lecture et écriture sur ce dépôt.",
  repo: "Dépôt introuvable, ou jeton sans accès à ce dépôt.",
  other: "Ce dépôt contient un autre coffre. Rien n'a été modifié.",
  format: "Le fichier du dépôt n'est pas un coffre lisible.",
  empty: "Ce dépôt ne contient pas encore de coffre. Activez d'abord la synchronisation sur l'appareil qui a vos données.",
  conflict: "Un autre appareil écrivait au même moment. Nouvel essai à la prochaine modification.",
};
const syncMsg = (code) => SYNC_ERR[code] || "Synchronisation impossible pour le moment.";
function syncCfg() {
  try { const c = JSON.parse(localStorage.getItem(SYNC_KEY) || "null"); return c && REPO_RE.test(c.repo) && typeof c.iv === "string" && typeof c.ct === "string" ? c : null; } catch (e) { return null; }
}
function setSync(state, code) {
  sync.state = state; sync.code = code || "";
  const p = $("sync-status"); if (!p) return;
  p.hidden = !store || store.kind !== "local";
  p.textContent = state === "busy" ? "Synchronisation en cours…"
    : state === "ok" ? "Synchronisé avec " + sync.repo + " à " + new Date(sync.last).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) + "."
    : state === "error" ? syncMsg(code)
    : "Synchronisation entre appareils non activée : les données restent dans ce navigateur.";
}
async function ghFetch(repo, token, method, path, body) {
  let r;
  try { r = await fetch("https://api.github.com/repos/" + repo + path, { method, cache: "no-store", headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" }, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { throw { sync: "offline" }; }
  if (r.status === 401) throw { sync: "token" };
  if (r.status === 403 || r.status === 429) throw { sync: "denied" };
  return r;
}
const bodyOk = (b) => !!b && typeof b.iv === "string" && typeof b.ct === "string";
function vaultOk(v) {
  if (!v || v.format !== "budget-coffre" || !metaOk(v.meta)) return false;
  for (const col of ["charges", "spend"]) {
    const o = v[col]; if (!o || typeof o !== "object") return false;
    for (const id of Object.keys(o)) if (!ID_RE.test(id) || !bodyOk(o[id])) return false;
  }
  return true;
}
async function pullRemote(repo, token) {
  const r = await ghFetch(repo, token, "GET", "/contents/" + SYNC_FILE);
  if (r.status === 404) {
    const rr = await ghFetch(repo, token, "GET", "");
    if (!rr.ok) throw { sync: "repo" };
    return { vault: null, sha: null };
  }
  if (!r.ok) throw { sync: "server" };
  let vault, sha;
  try { const j = await r.json(); sha = j.sha; vault = JSON.parse(dec.decode(unb64(String(j.content || "").replace(/\s/g, "")))); } catch (e) { throw { sync: "format" }; }
  if (!vaultOk(vault)) throw { sync: "format" };
  if (!vault.spend) vault.spend = {};
  return { vault, sha };
}
async function pushRemote(repo, token, vault, sha) {
  const body = { message: "Mise à jour du coffre", content: b64(enc.encode(JSON.stringify(vault))) };
  if (sha) body.sha = sha;
  const r = await ghFetch(repo, token, "PUT", "/contents/" + SYNC_FILE, body);
  if (r.status === 409 || r.status === 422) throw { sync: "conflict" };
  if (r.status === 404) throw { sync: "repo" };
  if (!r.ok) throw { sync: "server" };
}
/* line by line, the most recently written copy wins; a deletion wins over an older write */
function mergeVault(L, R) {
  const out = { meta: !R.meta ? L.meta : !L.meta ? R.meta : (R.meta.u || 0) > (L.meta.u || 0) ? R.meta : L.meta, charges: {}, spend: {}, deleted: {} };
  const del = Object.assign({}, R.deleted || {});
  for (const k of Object.keys(L.deleted || {})) del[k] = Math.max(del[k] || 0, L.deleted[k]);
  const yearAgo = Date.now() - 366 * 86400000;
  for (const k of Object.keys(del)) if (Number.isFinite(del[k]) && del[k] > yearAgo) out.deleted[k] = del[k];
  for (const col of ["charges", "spend"]) {
    const a = L[col] || {}, b = R[col] || {};
    for (const id of new Set(Object.keys(a).concat(Object.keys(b)))) {
      const pick = !a[id] ? b[id] : !b[id] ? a[id] : (b[id].u || 0) > (a[id].u || 0) ? b[id] : a[id];
      const t = del[col + "/" + id];
      if (t && t >= (pick.u || 0)) continue;
      out[col][id] = pick;
    }
  }
  return out;
}
function vaultSig(v) {
  const part = (o) => Object.keys(o || {}).sort().map((k) => k + ":" + (typeof o[k] === "number" ? o[k] : (o[k].u || 0) + "." + o[k].ct)).join("|");
  return [v.meta ? (v.meta.u || 0) + "." + v.meta.wrapped : "", part(v.charges), part(v.spend), part(v.deleted)].join("#");
}
const vaultFile = (v) => ({ format: "budget-coffre", v: 1, exported: new Date().toISOString(), meta: v.meta, charges: v.charges, spend: v.spend, deleted: v.deleted });
function touchSync() {
  if (!dek || !sync.repo || !sync.token) return;
  clearTimeout(sync.timer); sync.timer = setTimeout(syncNow, 1200);
}
async function syncNow() {
  if (!dek || !store || store.kind !== "local" || !sync.repo || !sync.token) return;
  if (sync.busy) { sync.again = true; return; }
  sync.busy = true; setSync("busy");
  const key = dek;
  try {
    for (let attempt = 0; ; attempt++) {
      const remote = await pullRemote(sync.repo, sync.token);
      if (dek !== key) throw { sync: "locked" };
      let local = store.snapshot();
      if (!local.meta) throw { sync: "locked" };
      if (remote.vault && !(await sameVault(remote.vault.meta, local.meta, key))) throw { sync: "other" };
      if (typeof local.meta.kc !== "string") { await store.setMeta(Object.assign({}, local.meta, await keyCheck(key))); local = store.snapshot(); }
      const merged = remote.vault ? mergeVault(local, remote.vault) : local;
      if (vaultSig(merged) !== vaultSig(local)) store.apply(merged);
      if (!remote.vault || vaultSig(merged) !== vaultSig(remote.vault)) {
        try { await pushRemote(sync.repo, sync.token, vaultFile(merged), remote.sha); }
        catch (e) { if (e && e.sync === "conflict" && attempt < 3) continue; throw e; }
      }
      break;
    }
    sync.last = Date.now(); setSync("ok");
  } catch (e) { if (!(e && e.sync === "locked")) setSync("error", e && e.sync); }
  sync.busy = false;
  if (sync.again) { sync.again = false; touchSync(); }
}
async function saveSyncCfg() {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode("sync-token") }, dek, enc.encode(sync.token));
  localStorage.setItem(SYNC_KEY, JSON.stringify({ repo: sync.repo, iv: b64(iv), ct: b64(ct) }));
}
/* after unlock: the token is kept encrypted with the data key, so it is only usable once the vault is open */
async function startSync() {
  $("btn-sync").hidden = store.kind !== "local";
  if (store.kind !== "local") return;
  if (sync.pending) { sync.repo = sync.pending.repo; sync.token = sync.pending.token; sync.pending = null; try { await saveSyncCfg(); } catch (e) {} }
  else {
    const c = syncCfg();
    if (!c) { sync.repo = ""; sync.token = ""; setSync("off"); return; }
    sync.repo = c.repo;
    try { sync.token = dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(c.iv), additionalData: enc.encode("sync-token") }, dek, unb64(c.ct))); }
    catch (e) { sync.token = ""; setSync("error", "token"); return; }
  }
  syncNow();
}
setInterval(() => { if (dek && !document.hidden && sync.repo && Date.now() - sync.last > 110000) syncNow(); }, 120000);

/* ---------- gate ---------- */
function showGate(mode, msg) {
  $("app").hidden = true; $("gate").hidden = false;
  $("form-unlock").hidden = mode !== "unlock";
  $("form-setup").hidden = mode !== "setup";
  const st = $("gate-status");
  if (mode === "loading") { st.hidden = false; st.textContent = msg || "Connexion au coffre…"; }
  else if (mode === "error") { st.hidden = false; st.textContent = msg; }
  else { st.hidden = !msg; st.textContent = msg || ""; }
}
function onMeta(data, sure) {
  if (data) {
    meta = data; clearTimeout(slowTimer);
    if (!dek && $("form-unlock").hidden) showGate("unlock");
  } else if (sure && !dek) {
    meta = null; clearTimeout(slowTimer);
    if ($("form-setup").hidden) showGate("setup");
  }
}
function onMetaError() {
  clearTimeout(slowTimer);
  if (!dek) showGate("error", "Le coffre est injoignable. Rouvrez la page dans quelques minutes.");
}
$("form-unlock").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const input = $("pass"), err = $("unlock-err"), btn = $("btn-unlock");
  err.textContent = "";
  if (!metaOk(meta)) { err.textContent = "Le coffre enregistré est illisible. Rouvrez la page."; return; }
  busy(btn, true, "Déverrouillage…");
  try { dek = await unwrapDek(meta, input.value); }
  catch (e) { dek = null; err.textContent = "Code incorrect."; input.value = ""; busy(btn, false); input.focus(); return; }
  input.value = ""; busy(btn, false);
  enterApp();
});
$("form-setup").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const p1 = $("new-pass").value, p2 = $("new-pass2").value, err = $("setup-err"), btn = $("btn-setup");
  err.textContent = "";
  if (p1.length < MIN_LEN) { err.textContent = "Le code doit compter au moins " + MIN_LEN + " caractères."; return; }
  if (p1 !== p2) { err.textContent = "Les deux codes ne sont pas identiques."; return; }
  busy(btn, true, "Création du coffre…");
  try {
    const cur = await withTimeout(store.getMeta());
    if (cur.data) { meta = cur.data; busy(btn, false); showGate("unlock", "Un coffre existe déjà. Saisissez son code."); return; }
    if (!cur.sure) { err.textContent = "Impossible de vérifier le coffre hors ligne. Réessayez une fois connecté."; busy(btn, false); return; }
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const m = await wrapDek(key, p1);
    await withTimeout(store.setMeta(m));
    meta = m; dek = key;
  } catch (e) {
    err.textContent = e && e.code === "invalid_argument" ? "Seul le propriétaire de cette page peut créer le coffre." : writeError(e);
    busy(btn, false); return;
  }
  $("new-pass").value = ""; $("new-pass2").value = ""; busy(btn, false);
  enterApp();
});

/* ---------- app lifecycle ---------- */
function watchList(col, shape, assign) {
  const key = dek;
  return store.watch(col, async (rows, sure) => {
    const token = ++tokens[col];
    const out = await decodeAll(col, rows, key, shape);
    if (token !== tokens[col] || dek !== key) return;
    assign(out);
    if (sure) { ready[col] = true; if (ready.charges && ready.spend) clearTimeout(listTimer); }
    render();
  }, () => { syncLost = true; clearTimeout(listTimer); render(); });
}
function enterApp() {
  $("gate").hidden = true; $("app").hidden = false;
  charges = []; spends = []; ready.charges = ready.spend = false; syncLost = false; dcache.clear();
  selYM = ymOf(new Date());
  $("vault-text").textContent = store.kind === "local"
    ? "Les données sont chiffrées sur cet appareil (AES-256) avant tout enregistrement ou envoi. Verrouillage automatique après 5 minutes sans activité."
    : "Chaque ligne est chiffrée sur cet appareil (AES-256) avant d'être enregistrée. Verrouillage automatique après 5 minutes sans activité.";
  route(); resetIdle();
  clearTimeout(listTimer);
  listTimer = setTimeout(() => { if (dek) { syncLost = syncLost || "slow"; render(); } }, 10000);
  unsubs = [
    watchList("charges", toCharge, (out) => { charges = out; }),
    watchList("spend", toSpend, (out) => { spends = out; }),
  ];
  startSync();
}
function lock(msg) {
  dek = null; tokens.charges++; tokens.spend++;
  unsubs.forEach((u) => { try { u(); } catch (e) {} }); unsubs = [];
  clearTimeout(idleTimer); clearTimeout(listTimer); clearTimeout(sync.timer); sync.token = "";
  charges = []; spends = []; dcache.clear(); mcache.clear(); editing = editingSpend = deleting = null;
  document.querySelectorAll("dialog").forEach((d) => { if (d.open) d.close(); });
  document.querySelectorAll("dialog input, dialog textarea").forEach((i) => { i.value = ""; });
  for (const id of ["ch-rows", "vr-rows", "sp-rows", "next-list", "cum-chart", "cum-table", "cum-legend", "cat-bars", "bank-bars", "yr-chart", "yr-table", "cat-table"]) $(id).replaceChildren();
  for (const id of ["h-total", "h-fix", "h-var", "t1", "t2", "t4", "a1", "a2", "a3", "a4"]) $(id).textContent = "–";
  hideTip();
  showGate(meta ? "unlock" : "setup", msg);
  if (meta) $("pass").focus();
}
function resetIdle() {
  clearTimeout(idleTimer);
  if (dek) idleTimer = setTimeout(() => lock("Verrouillé après 5 minutes sans activité."), IDLE_MS);
}
for (const evName of ["pointerdown", "keydown", "scroll"]) window.addEventListener(evName, () => { if (dek) resetIdle(); }, { passive: true, capture: true });
document.addEventListener("visibilitychange", () => { if (!document.hidden && dek) { render(); if (sync.repo && Date.now() - sync.last > 30000) syncNow(); } });
let resizeTimer = null;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (dek) render(); }, 150); });
function route() {
  const h = (location.hash || "").replace(/^#/, "");
  const hh = OLD_VIEWS[h] || h;
  view = VIEWS.includes(hh) ? hh : "mois";
  if (dek) render();
}
window.addEventListener("hashchange", route);
$("m-prev").addEventListener("click", () => { selYM = addM(selYM, -1); render(); });
$("m-next").addEventListener("click", () => { selYM = addM(selYM, 1); render(); });
$("m-today").addEventListener("click", () => { selYM = nowYM; render(); });

/* ---------- month maths ---------- */
function baseFor(c, ym) {
  let v = c.amounts[0][1];
  for (const a of c.amounts) if (a[0] <= ym) v = a[1];
  return v;
}
/* A fixed charge costs its set amount. A variable one costs what was entered for that month, else an estimate:
   the mean of its last three entered months, or its usual amount while nothing has been entered. */
function valueFor(c, ym) {
  if (ym < c.since || (c.end && ym > c.end)) return null;
  if (c.kind !== "v") return { cents: baseFor(c, ym), est: false };
  if (c.real[ym]) return { cents: c.real[ym], est: false };
  const past = Object.keys(c.real).filter((k) => k < ym).sort().slice(-3);
  return { cents: past.length ? Math.round(past.reduce((a, k) => a + c.real[k], 0) / past.length) : baseFor(c, ym), est: true };
}
const amountFor = (c, ym) => { const v = valueFor(c, ym); return v ? v.cents : null; };
function monthData(ym) {
  let d = mcache.get(ym);
  if (d) return d;
  const dim = dimOf(ym), rec = [], cum = new Array(dim + 1).fill(0), byCat = new Map();
  let fixedTotal = 0, varTotal = 0, estTotal = 0, estCount = 0;
  const addCat = (cat, kind, cents) => { const e = byCat.get(cat) || { f: 0, v: 0 }; e[kind] += cents; byCat.set(cat, e); };
  for (const c of charges) {
    if (c.broken) continue;
    const v = valueFor(c, ym); if (!v) continue;
    const eff = Math.min(c.day, dim);
    rec.push({ c, cents: v.cents, eff, est: v.est });
    if (c.kind === "v") { varTotal += v.cents; if (v.est) { estTotal += v.cents; estCount++; } } else fixedTotal += v.cents;
    cum[eff] += v.cents; addCat(c.cat, c.kind, v.cents);
  }
  const spend = [];
  for (const s of spends) {
    if (s.broken || s.date.slice(0, 7) !== ym) continue;
    spend.push(s); varTotal += s.cents; cum[Math.min(Number(s.date.slice(8, 10)), dim)] += s.cents;
    addCat(s.cat, "v", s.cents);
  }
  for (let i = 1; i <= dim; i++) cum[i] += cum[i - 1];
  d = { ym, dim, rec, fixed: rec.filter((r) => r.c.kind !== "v"), varRec: rec.filter((r) => r.c.kind === "v"), spend,
    fixedTotal, varTotal, estTotal, estCount, total: fixedTotal + varTotal, byCat, cum };
  mcache.set(ym, d);
  return d;
}
function firstYM() {
  let f = nowYM;
  for (const c of charges) if (!c.broken && c.since < f) f = c.since;
  for (const s of spends) if (!s.broken && s.date.slice(0, 7) < f) f = s.date.slice(0, 7);
  const floor = addM(nowYM, -240);
  return f < floor ? floor : f;
}
function observedMonths() {
  const out = [];
  for (let ym = firstYM(); ym <= nowYM; ym = addM(ym, 1)) { const d = monthData(ym); if (d.total > 0) out.push(d); }
  return out;
}
function nextOccurrence(c) {
  const dim = dimOf(nowYM), eff = Math.min(c.day, dim), v0 = valueFor(c, nowYM);
  if (eff >= today && v0) return { date: ymDate(nowYM, eff), cents: v0.cents, est: v0.est, inDays: eff - today };
  const nx = addM(nowYM, 1), v = valueFor(c, nx);
  if (!v) return null;
  const d = ymDate(nx, Math.min(c.day, dimOf(nx)));
  return { date: d, cents: v.cents, est: v.est, inDays: Math.round((d - ymDate(nowYM, today)) / 86400000) };
}
const soonChip = (n) => (n === 0 ? el("span", "chip now", "Aujourd'hui") : el("span", "chip soon", n === 1 ? "Demain" : "Dans " + n + " j"));

/* ---------- tooltip ---------- */
const tip = $("tip");
function showTip(x, y, title, rows) {
  tip.replaceChildren(el("div", "tip-t", title));
  for (const r of rows) { const row = el("div", "tip-r"); row.append(el("i", r.key || "none"), el("b", "", r.value), el("span", "", r.name)); tip.append(row); }
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let left = x + 14; if (left + w > innerWidth - 8) left = x - w - 14; left = Math.max(8, left);
  let top = y - h - 12; if (top < 8) top = y + 18;
  tip.style.left = left + "px"; tip.style.top = top + "px";
}
function hideTip() { tip.hidden = true; }
function bindTip(node, fn) {
  node.addEventListener("pointermove", (e) => { const t = fn(); showTip(e.clientX, e.clientY, t.title, t.rows); });
  node.addEventListener("pointerleave", hideTip);
  node.addEventListener("focus", () => { const r = node.getBoundingClientRect(), t = fn(); showTip(r.left + r.width / 2, r.top, t.title, t.rows); });
  node.addEventListener("blur", hideTip);
}

/* ---------- charts ---------- */
const NS = "http://www.w3.org/2000/svg";
function S(tag, attrs, parent, text) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text != null) e.textContent = text;
  if (parent) parent.append(e);
  return e;
}
function axis(maxEuros) {
  const raw = Math.max(maxEuros, 1) / 3, p = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / p;
  const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
  const top = Math.max(step, Math.ceil(maxEuros / step) * step), ticks = [];
  for (let v = 0; v <= top + step / 1000; v += step) ticks.push(v);
  return { top, ticks, fmt: (v) => (top >= 10000 ? pct1.format(v / 1000) + " k€" : euro0.format(v)) };
}
function table(head, rows) {
  const t = el("table"), thead = el("thead"), hr = el("tr"), tb = el("tbody");
  for (const h of head) hr.append(el("th", "", h));
  thead.append(hr); t.append(thead, tb);
  for (const r of rows) { const tr = el("tr"); for (const c of r) tr.append(el("td", "", c)); tb.append(tr); }
  return t;
}
function stepPath(cum, from, to, x, y, fromZero) {
  let d = "M" + x(Math.max(from, 1)).toFixed(1) + "," + y(fromZero ? 0 : cum[from]).toFixed(1);
  if (fromZero) d += "V" + y(cum[1]).toFixed(1);
  for (let i = Math.max(from, 1) + 1; i <= to; i++) d += "H" + x(i).toFixed(1) + "V" + y(cum[i]).toFixed(1);
  return d;
}
function drawCum(md, prev, rel) {
  const box = $("cum-chart"), lg = $("cum-legend"); box.replaceChildren(); lg.replaceChildren();
  const hasPrev = prev.total > 0;
  if (md.total <= 0 && !hasPrev) { box.append(el("p", "empty", "Rien à tracer pour " + monthLong(md.ym) + ".")); $("cum-table").replaceChildren(); return; }
  const W = Math.max(box.clientWidth, 280), H = 230, m = { l: 56, r: 14, t: 22, b: 26 };
  const days = Math.max(md.dim, hasPrev ? prev.dim : 0);
  const ax = axis(Math.max(md.total, hasPrev ? prev.total : 0) / 100);
  const x = (d) => m.l + ((d - 1) / (days - 1)) * (W - m.l - m.r);
  const y = (cents) => H - m.b - (cents / 100 / ax.top) * (H - m.t - m.b);
  const solidEnd = rel === "past" ? md.dim : rel === "now" ? Math.min(today, md.dim) : 0;
  const svg = S("svg", { viewBox: "0 0 " + W + " " + H, role: "img", tabindex: "0",
    "aria-label": "Cumul des dépenses de " + monthLong(md.ym) + " jour après jour, total " + money(md.total) + ". Flèches gauche et droite pour lire chaque jour." }, box);
  for (const v of ax.ticks) {
    S("line", { class: v === 0 ? "g-base" : "g-grid", x1: m.l, x2: W - m.r, y1: y(v * 100), y2: y(v * 100) }, svg);
    S("text", { x: m.l - 8, y: y(v * 100) + 4, "text-anchor": "end" }, svg, ax.fmt(v));
  }
  const marks = new Set([1, 5, 10, 15, 20, 25, days]);
  for (const d of marks) S("text", { x: x(d), y: H - 8, "text-anchor": d === days ? "end" : d === 1 ? "start" : "middle" }, svg, String(d));
  if (hasPrev) S("path", { class: "l-prev", d: stepPath(prev.cum, 1, prev.dim, x, y, true) }, svg);
  if (md.total > 0) {
    S("path", { class: "a-cur", d: stepPath(md.cum, 1, md.dim, x, y, true) + "V" + y(0).toFixed(1) + "H" + x(1).toFixed(1) + "Z" }, svg);
    if (solidEnd >= 1) S("path", { class: "l-cur", d: stepPath(md.cum, 1, solidEnd, x, y, true) }, svg);
    if (solidEnd < md.dim) S("path", { class: "l-proj", d: stepPath(md.cum, solidEnd, md.dim, x, y, solidEnd === 0) }, svg);
    const dotDay = solidEnd >= 1 ? solidEnd : md.dim;
    S("circle", { class: "dot", cx: x(dotDay), cy: y(md.cum[dotDay]), r: 5 }, svg);
    S("text", { class: "t-strong", x: W - m.r, y: Math.max(12, y(md.total) - 9), "text-anchor": "end" }, svg, money(md.total));
  }
  const cross = S("line", { class: "cross", y1: m.t - 6, y2: H - m.b, x1: 0, x2: 0, visibility: "hidden" }, svg);
  let kd = solidEnd >= 1 ? solidEnd : 1;
  const readout = (d, px, py) => {
    cross.setAttribute("x1", x(d)); cross.setAttribute("x2", x(d)); cross.setAttribute("visibility", "visible");
    const rows = [];
    if (d <= md.dim) rows.push({ key: "", value: money(md.cum[d]), name: monthName(md.ym) + (d > solidEnd ? ", prévu" : "") });
    if (hasPrev && d <= prev.dim) rows.push({ key: "prev", value: money(prev.cum[d]), name: monthName(prev.ym) });
    showTip(px, py, "Au " + ord(d) + " du mois", rows);
  };
  const leave = () => { cross.setAttribute("visibility", "hidden"); hideTip(); };
  svg.addEventListener("pointermove", (e) => {
    const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * (W / r.width);
    kd = Math.max(1, Math.min(days, Math.round(((px - m.l) / (W - m.l - m.r)) * (days - 1)) + 1));
    readout(kd, e.clientX, e.clientY);
  });
  svg.addEventListener("pointerleave", leave);
  const atKey = () => { const r = svg.getBoundingClientRect(); readout(kd, r.left + x(kd) * (r.width / W), r.top + m.t); };
  svg.addEventListener("focus", atKey); svg.addEventListener("blur", leave);
  svg.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault(); kd = Math.max(1, Math.min(days, kd + (e.key === "ArrowLeft" ? -1 : 1))); atKey();
  });
  const key = (cls, text) => { const s = el("span"); s.append(el("i", cls), text); lg.append(s); };
  if (md.total > 0 && solidEnd >= 1) key("k-line", cap(monthLong(md.ym)));
  if (md.total > 0 && solidEnd < md.dim) key("k-line dash", solidEnd >= 1 ? "Prévu d'ici la fin du mois" : cap(monthLong(md.ym)) + ", prévu");
  if (hasPrev) key("k-line prev", cap(monthLong(prev.ym)));
  const rows = [];
  for (let d = 1; d <= days; d++) {
    const a = d <= md.dim ? md.cum[d] - md.cum[d - 1] : 0, b = hasPrev && d <= prev.dim ? prev.cum[d] - prev.cum[d - 1] : 0;
    if (!a && !b && d !== days) continue;
    const r = [ord(d), a ? money(a) : "", d <= md.dim ? money(md.cum[d]) : ""];
    if (hasPrev) r.push(d <= prev.dim ? money(prev.cum[d]) : "");
    rows.push(r);
  }
  const head = ["Jour", "Mouvements", "Cumul " + monthName(md.ym)];
  if (hasPrev) head.push("Cumul " + monthName(prev.ym));
  $("cum-table").replaceChildren(table(head, rows));
}
function colPath(x, yTop, w, yBot, r) {
  r = Math.max(0, Math.min(r, yBot - yTop, w / 2));
  return "M" + x + "," + yBot + "V" + (yTop + r) + "Q" + x + "," + yTop + " " + (x + r) + "," + yTop + "H" + (x + w - r) + "Q" + (x + w) + "," + yTop + " " + (x + w) + "," + (yTop + r) + "V" + yBot + "Z";
}
function drawYear(months, avg) {
  const box = $("yr-chart"); box.replaceChildren();
  const maxTotal = Math.max(...months.map((mo) => mo.total), avg || 0);
  if (maxTotal <= 0) { box.append(el("p", "empty", "Pas encore de mois suivi sur cette période.")); $("yr-table").replaceChildren(); return; }
  const W = Math.max(box.clientWidth, 280), H = 250, m = { l: 56, r: 14, t: 26, b: 40 };
  const ax = axis(maxTotal / 100), slot = (W - m.l - m.r) / months.length, bw = Math.min(24, slot * 0.56);
  const y = (cents) => H - m.b - (cents / 100 / ax.top) * (H - m.t - m.b), base = y(0);
  const svg = S("svg", { viewBox: "0 0 " + W + " " + H, role: "group", "aria-label": "Dépenses par mois, prélèvements fixes et dépenses variables empilés." }, box);
  for (const v of ax.ticks) {
    S("line", { class: v === 0 ? "g-base" : "g-grid", x1: m.l, x2: W - m.r, y1: y(v * 100), y2: y(v * 100) }, svg);
    S("text", { x: m.l - 8, y: y(v * 100) + 4, "text-anchor": "end" }, svg, ax.fmt(v));
  }
  months.forEach((mo, i) => {
    const x0 = m.l + slot * i, bx = x0 + (slot - bw) / 2, sel = mo.ym === selYM;
    if (sel) S("rect", { class: "c-band", x: x0 + 2, y: m.t - 8, width: slot - 4, height: H - m.b - m.t + 8, rx: 8 }, svg);
    const g = S("g", { class: mo.projected ? "c-proj" : "" }, svg);
    let top = base;
    if (mo.fixed > 0) {
      const h = Math.max(2, base - y(mo.fixed)); top = base - h;
      S("path", { class: "c-fix", d: colPath(bx, top, bw, base, mo.variable > 0 ? 0 : 4) }, g);
    }
    if (mo.variable > 0) {
      const h = Math.max(2, base - y(mo.variable)), bot = mo.fixed > 0 ? top - 2 : base; top = bot - h;
      S("path", { class: "c-var", d: colPath(bx, top, bw, bot, 4) }, g);
    }
    if (sel && mo.total > 0) S("text", { class: "t-strong", x: x0 + slot / 2, y: top - 7, "text-anchor": "middle" }, svg, euro0.format(mo.total / 100));
    const [yy, mm] = ymParts(mo.ym);
    S("text", { class: sel ? "t-strong" : "", x: x0 + slot / 2, y: H - m.b + 16, "text-anchor": "middle" }, svg, mShort.format(ymDate(mo.ym)).replace(".", ""));
    if (mm === 1 || i === 0) S("text", { x: x0 + slot / 2, y: H - m.b + 31, "text-anchor": "middle" }, svg, String(yy));
    const hit = S("rect", { class: "hit", x: x0, y: m.t - 8, width: slot, height: H - m.b - m.t + 8, tabindex: "0", role: "button",
      "aria-label": cap(monthLong(mo.ym)) + (mo.projected ? ", prévision" : "") + " : total " + money(mo.total) + ", fixes " + money(mo.fixed) + ", variables " + money(mo.variable) + ". Ouvrir ce mois." }, svg);
    S("rect", { class: "lift", x: bx - 3, y: Math.min(top, base - 4) - 3, width: bw + 6, height: base - Math.min(top, base - 4) + 3, rx: 5 }, svg);
    bindTip(hit, () => ({ title: cap(monthLong(mo.ym)) + (mo.projected ? ", prévision" : ""), rows: [
      { key: "none", value: money(mo.total), name: "total" },
      { key: "", value: money(mo.fixed), name: "fixes" },
      { key: "s2", value: money(mo.variable), name: "variables" } ] }));
    const open = () => { selYM = mo.ym; hideTip(); render(); };
    hit.addEventListener("click", open);
    hit.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
  });
  if (avg > 0) {
    S("line", { class: "ref", x1: m.l, x2: W - m.r, y1: y(avg), y2: y(avg) }, svg);
    S("text", { class: "t-halo", x: W - m.r, y: y(avg) - 6, "text-anchor": "end" }, svg, "Moyenne " + euro0.format(avg / 100));
  }
  $("yr-table").replaceChildren(table(["Mois", "Fixes", "Variables", "Total"],
    months.map((mo) => [cap(monthLong(mo.ym)) + (mo.projected ? " (prévision)" : ""), money(mo.fixed), money(mo.variable), money(mo.total)])));
}

/* ---------- rendering ---------- */
const ICON_EDIT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M11.2 2.6l2.2 2.2L5.5 12.7l-3 .8.8-3z"/></svg>';
const ICON_DEL = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>';
function actions(name, onEdit, onDel) {
  const acts = el("div", "acts");
  const be = el("button", "icon"); be.type = "button"; be.innerHTML = ICON_EDIT; be.setAttribute("aria-label", "Modifier " + name); be.addEventListener("click", onEdit);
  const bd = el("button", "icon del"); bd.type = "button"; bd.innerHTML = ICON_DEL; bd.setAttribute("aria-label", "Supprimer " + name); bd.addEventListener("click", onDel);
  acts.append(be, bd); return acts;
}
function dayBadge(top, bottom) { const d = el("div", "day"); d.append(el("b", "", top), el("small", "", bottom)); return d; }

function render() {
  if (!dek) return;
  const now = new Date(); nowYM = ymOf(now); today = now.getDate();
  if (!selYM) selYM = nowYM;
  mcache.clear(); hideTip();
  $("m-label").textContent = cap(monthLong(selYM));
  $("m-today").hidden = selYM === nowYM;
  document.querySelectorAll("#nav a").forEach((a) => { if (a.dataset.view === view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
  for (const v of VIEWS) $("v-" + v).hidden = v !== view;
  const broken = charges.filter((c) => c.broken).length + spends.filter((s) => s.broken).length;
  const note = $("list-note");
  const msg = syncLost === true ? "Le coffre ne répond plus. Verrouillez puis rouvrez la page pour retrouver des données à jour."
    : syncLost === "slow" && !(ready.charges && ready.spend) ? "Le coffre tarde à répondre. Les chiffres affichés peuvent être incomplets."
    : broken ? broken + (broken > 1 ? " lignes sont illisibles" : " ligne est illisible") + " avec ce code et ne sont pas comptées." : "";
  note.hidden = !msg; note.textContent = msg;
  if (view === "mois") renderMois();
  else if (view === "fixes") renderFixes();
  else if (view === "variables") renderVariables();
  else renderTrends();
}

function renderMois() {
  const md = monthData(selYM), prev = monthData(addM(selYM, -1));
  const rel = selYM < nowYM ? "past" : selYM === nowYM ? "now" : "future", name = monthLong(selYM);
  $("h-label").textContent = rel === "past" ? "Dépensé en " + name : rel === "now" ? "Budget de " + name : "Prévu en " + name;
  $("h-total").textContent = money(md.total);
  const hd = $("h-delta");
  if (prev.total > 0 && md.total > 0) {
    const diff = md.total - prev.total;
    hd.textContent = diff === 0 ? "Identique à " + monthName(prev.ym)
      : (diff > 0 ? "↑ " : "↓ ") + pct1.format(Math.abs(diff / prev.total * 100)) + " % par rapport à " + monthName(prev.ym) + " (" + money(prev.total) + ")";
  } else hd.textContent = rel === "future" ? "Charges attendues à ce jour" : "Charges du mois et dépenses saisies";
  const segF = $("h-seg-f"), segV = $("h-seg-v");
  $("h-split").hidden = !md.total; segF.hidden = !md.fixedTotal; segV.hidden = !md.varTotal;
  segF.style.flexGrow = String(md.fixedTotal); segV.style.flexGrow = String(md.varTotal);
  $("h-split").setAttribute("aria-label", "Charges fixes " + money(md.fixedTotal) + ", charges variables " + money(md.varTotal) + ".");
  $("h-fix").textContent = money(md.fixedTotal); $("h-var").textContent = money(md.varTotal);

  const done = rel === "now" ? md.cum[Math.min(today, md.dim)] : rel === "past" ? md.total : 0;
  $("t1").textContent = money(md.total - done);
  $("t1s").textContent = rel === "now" ? "déjà passé au " + ord(today) + " : " + money(done) : rel === "past" ? "mois terminé" : "mois pas encore commencé";
  $("t2").textContent = money(md.estTotal);
  $("t2s").textContent = md.estCount ? md.estCount + (md.estCount > 1 ? " charges variables à saisir" : " charge variable à saisir") : "Aucune estimation ce mois-ci";
  $("t4").textContent = money(md.fixedTotal * 12);
  $("t4s").textContent = "si elles restent à ce niveau";

  const bars = $("cat-bars"); bars.replaceChildren();
  const cats = [...md.byCat.entries()].map(([cat, e]) => ({ cat, f: e.f, v: e.v, t: e.f + e.v })).sort((a, b) => b.t - a.t);
  if (!cats.length) bars.append(el("p", "empty", "Aucune charge pour " + name + "."));
  const maxCat = cats.length ? cats[0].t : 1;
  for (const k of cats) {
    const row = el("div", "hb"), track = el("span", "hb-track");
    for (const kind of ["f", "v"]) if (k[kind]) { const seg = el("i", kind); seg.style.width = (k[kind] / maxCat * 100).toFixed(1) + "%"; track.append(seg); }
    row.append(el("span", "hb-n", k.cat), track, el("span", "hb-v", money(k.t)));
    row.tabIndex = 0;
    bindTip(row, () => ({ title: k.cat + ", " + pct1.format(k.t / md.total * 100) + " % du mois", rows: [
      { key: "none", value: money(k.t), name: "total" }, { key: "", value: money(k.f), name: "fixes" }, { key: "s2", value: money(k.v), name: "variables" } ] }));
    bars.append(row);
  }

  const bb = $("bank-bars"); bb.replaceChildren();
  const banks = new Map(), isLeft = (day) => rel === "future" || (rel === "now" && day > today);
  const addBank = (bank, kind, cents, day) => { const e = banks.get(bank) || { f: 0, v: 0, left: 0 }; e[kind] += cents; if (isLeft(day)) e.left += cents; banks.set(bank, e); };
  for (const it of md.rec) addBank(it.c.bank, it.c.kind === "v" ? "v" : "f", it.cents, it.eff);
  for (const sp of md.spend) addBank(sp.bank, "v", sp.cents, Number(sp.date.slice(8, 10)));
  const bankRows = [...banks.entries()].map(([bank, e]) => ({ bank, f: e.f, v: e.v, left: e.left, t: e.f + e.v })).sort((a, b) => (a.bank === "") - (b.bank === "") || b.t - a.t);
  if (!bankRows.length) bb.append(el("p", "empty", "Aucune charge pour " + name + "."));
  const maxBank = bankRows.reduce((m, k) => Math.max(m, k.t), 1);
  for (const k of bankRows) {
    const row = el("div", "hb"), track = el("span", "hb-track"), label = el("span", "hb-n", k.bank || NO_BANK);
    if (rel !== "past") label.append(el("small", "", k.left ? "reste à venir : " + money(k.left) : "plus rien à venir ce mois-ci"));
    for (const kind of ["f", "v"]) if (k[kind]) { const seg = el("i", kind); seg.style.width = (k[kind] / maxBank * 100).toFixed(1) + "%"; track.append(seg); }
    row.append(label, track, el("span", "hb-v", money(k.t)));
    row.tabIndex = 0;
    bindTip(row, () => ({ title: (k.bank || NO_BANK) + ", " + pct1.format(k.t / md.total * 100) + " % du mois", rows: [
      { key: "none", value: money(k.t), name: "total" }, { key: "", value: money(k.f), name: "fixes" }, { key: "s2", value: money(k.v), name: "variables" } ] }));
    bb.append(row);
  }

  const card = $("next-card"), list = $("next-list"); list.replaceChildren();
  const next = rel === "now" ? charges.filter((c) => !c.broken).map((c) => ({ c, o: nextOccurrence(c) })).filter((n) => n.o).sort((a, b) => a.o.date - b.o.date || a.c.name.localeCompare(b.c.name, "fr")).slice(0, 4) : [];
  card.hidden = !next.length; $("duo").classList.toggle("solo", !next.length);
  for (const n of next) {
    const li = el("li", "row"), what = el("div", "what"), metaRow = el("div", "meta");
    metaRow.append(el("span", "", (n.c.kind === "v" ? "Variable" : "Fixe") + (n.c.bank ? " · " + n.c.bank : "") + " · " + cap(dateFmt.format(n.o.date))), soonChip(n.o.inDays));
    what.append(el("span", "name", n.c.name), metaRow);
    li.append(dayBadge(String(n.o.date.getDate()), mShort.format(n.o.date)), what, el("div", "amt", (n.o.est ? "≈ " : "") + money(n.o.cents)), el("span"));
    list.append(li);
  }
  drawCum(md, prev, rel);
}

const delText = (c) => c.name + ", " + money(c.cents) + " le " + ord(c.day) + " de chaque mois. La ligne disparaît aussi de l'historique. Pour une charge arrêtée, renseignez plutôt son dernier mois.";
function offChip(c) { return el("span", "chip", selYM < c.since ? "Démarre en " + monthLong(c.since) : "Terminée en " + monthLong(c.end)); }

function renderFixes() {
  const md = monthData(selYM), isNow = selYM === nowYM;
  document.querySelectorAll(".seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === sortBy)));
  const cmp = (a, b) => {
    if (sortBy === "amount") return b.cents - a.cents || a.c.name.localeCompare(b.c.name, "fr");
    if (sortBy === "name") return a.c.name.localeCompare(b.c.name, "fr") || a.c.day - b.c.day;
    if (sortBy === "bank") return (a.c.bank || "~").localeCompare(b.c.bank || "~", "fr") || a.c.day - b.c.day || a.c.name.localeCompare(b.c.name, "fr");
    return a.c.day - b.c.day || a.c.name.localeCompare(b.c.name, "fr");
  };
  const active = md.fixed.slice().sort(cmp);
  const off = charges.filter((c) => !c.broken && c.kind !== "v" && valueFor(c, selYM) === null).map((c) => ({ c, cents: c.cents })).sort(cmp);
  $("ch-sub").textContent = active.length ? active.length + (active.length > 1 ? " lignes en " : " ligne en ") + monthLong(selYM) + ", " + money(md.fixedTotal) : "";
  const rows = $("ch-rows"); rows.replaceChildren();
  if (!active.length && !off.length) rows.append(el("li", "empty", ready.charges ? "Aucune charge fixe enregistrée. Ajoutez la première." : "Chargement des charges fixes…"));
  else if (!active.length) rows.append(el("li", "empty", "Aucune charge fixe active en " + monthLong(selYM) + "."));
  const build = (it, isOff) => {
    const c = it.c, li = el("li", "row" + (isOff ? " off" : "")), what = el("div", "what"), metaRow = el("div", "meta");
    metaRow.append(el("span", "", c.cat + (c.bank ? " · " + c.bank : "")));
    if (isOff) metaRow.append(offChip(c));
    else if (isNow) metaRow.append(it.eff < today ? el("span", "chip", "Passé") : soonChip(it.eff - today));
    what.append(el("span", "name", c.name), metaRow);
    li.append(dayBadge(String(c.day), "du mois"), what, el("div", "amt", money(it.cents)), actions(c.name, () => openItem(c), () => openDelete("charges", c.id, delText(c))));
    return li;
  };
  for (const it of active) rows.append(build(it, false));
  if (off.length) { rows.append(el("li", "grp", "Hors période")); for (const it of off) rows.append(build(it, true)); }
}

function renderVariables() {
  const md = monthData(selYM), isNow = selYM === nowYM;
  const byDay = (a, b) => a.c.day - b.c.day || a.c.name.localeCompare(b.c.name, "fr");
  const active = md.varRec.slice().sort(byDay), recSum = active.reduce((a, it) => a + it.cents, 0);
  const off = charges.filter((c) => !c.broken && c.kind === "v" && valueFor(c, selYM) === null).map((c) => ({ c, cents: c.cents })).sort(byDay);
  $("vr-sub").textContent = active.length ? active.length + (active.length > 1 ? " lignes en " : " ligne en ") + monthLong(selYM) + ", " + money(recSum) + (md.estCount ? ", dont " + money(md.estTotal) + " estimés" : "") : "";
  const rows = $("vr-rows"); rows.replaceChildren();
  if (!active.length && !off.length) rows.append(el("li", "empty", ready.charges ? "Aucune charge variable récurrente. Ajoutez par exemple l'eau, l'essence ou le téléphone, ou passez une charge fixe en variable depuis sa fiche." : "Chargement des charges variables…"));
  else if (!active.length) rows.append(el("li", "empty", "Aucune charge variable active en " + monthLong(selYM) + "."));
  const build = (it, isOff) => {
    const c = it.c, li = el("li", "row" + (isOff ? " off" : "")), what = el("div", "what"), metaRow = el("div", "meta");
    metaRow.append(el("span", "", c.cat + (c.bank ? " · " + c.bank : "")));
    if (isOff) metaRow.append(offChip(c));
    else {
      metaRow.append(el("span", "chip" + (it.est ? " now" : ""), it.est ? "Estimé" : "Saisi"));
      if (isNow && it.est && it.eff >= today) metaRow.append(soonChip(it.eff - today));
      const b = el("button", "linkbtn", it.est ? "Saisir le montant" : "Corriger"); b.type = "button";
      b.setAttribute("aria-label", (it.est ? "Saisir le montant de " : "Corriger le montant de ") + c.name + " pour " + monthLong(selYM));
      b.addEventListener("click", () => openReal(c, selYM)); metaRow.append(b);
    }
    what.append(el("span", "name", c.name), metaRow);
    li.append(dayBadge(String(c.day), "du mois"), what, el("div", "amt", (!isOff && it.est ? "≈ " : "") + money(it.cents)), actions(c.name, () => openItem(c), () => openDelete("charges", c.id, delText(c))));
    return li;
  };
  for (const it of active) rows.append(build(it, false));
  if (off.length) { rows.append(el("li", "grp", "Hors période")); for (const it of off) rows.append(build(it, true)); }

  const title = $("sp-title"); title.replaceChildren(el("i", "sw v"), "Dépenses ponctuelles de " + monthLong(selYM));
  const spendSum = md.spend.reduce((a, s) => a + s.cents, 0);
  $("sp-sub").textContent = md.spend.length ? md.spend.length + (md.spend.length > 1 ? " dépenses, " : " dépense, ") + money(spendSum) : "";
  const list = $("sp-rows"); list.replaceChildren();
  if (!md.spend.length) list.append(el("li", "empty", ready.spend ? "Aucune dépense ponctuelle ce mois-ci. Le bouton Dépense ajoute courses, restaurant ou achats isolés." : "Chargement des dépenses…"));
  const sorted = md.spend.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name, "fr")));
  for (const s of sorted) {
    const d = new Date(Number(s.date.slice(0, 4)), Number(s.date.slice(5, 7)) - 1, Number(s.date.slice(8, 10)));
    const li = el("li", "row"), what = el("div", "what"), metaRow = el("div", "meta");
    metaRow.append(el("span", "", s.cat + (s.bank ? " · " + s.bank : "")));
    what.append(el("span", "name", s.name), metaRow);
    li.append(dayBadge(String(d.getDate()), mShort.format(d)), what, el("div", "amt", money(s.cents)), actions(s.name, () => openSpend(s), () => openDelete("spend", s.id, s.name + ", " + money(s.cents) + " le " + dayFmt.format(d) + ". Cette suppression est définitive.")));
    list.append(li);
  }
}

function renderTrends() {
  const md = monthData(selYM), obs = observedMonths();
  const sum = obs.reduce((a, d) => a + d.total, 0), fixedSum = obs.reduce((a, d) => a + d.fixedTotal, 0), varSum = sum - fixedSum;
  const n = obs.length, avg = n ? Math.round(sum / n) : 0;
  $("a1").textContent = n ? money(avg) : "–";
  $("a1s").textContent = n ? "sur " + n + (n > 1 ? " mois suivis" : " mois suivi") : "Aucun mois suivi";
  $("a2").textContent = n ? money(Math.round(fixedSum / n)) : "–";
  $("a2s").textContent = sum ? pct1.format(fixedSum / sum * 100) + " % du total suivi" : "";
  $("a3").textContent = n ? money(Math.round(varSum / n)) : "–";
  $("a3s").textContent = sum ? pct1.format(varSum / sum * 100) + " % du total suivi" : "";
  const year = selYM.slice(0, 4), inYear = obs.filter((d) => d.ym.slice(0, 4) === year);
  $("a4l").textContent = "Total " + year;
  $("a4").textContent = money(inYear.reduce((a, d) => a + d.total, 0));
  $("a4s").textContent = inYear.length + (inYear.length > 1 ? " mois comptés" : " mois compté");
  $("yr-anchor").textContent = monthLong(selYM);
  const months = [];
  for (let i = -8; i <= 3; i++) { const ym = addM(selYM, i), d = monthData(ym); months.push({ ym, fixed: d.fixedTotal, variable: d.varTotal, total: d.total, projected: ym > nowYM }); }
  drawYear(months, avg);
  const none = { f: 0, v: 0 }, rows = [];
  for (const cat of CATS) {
    const e = md.byCat.get(cat) || none;
    const mean = n ? Math.round(obs.reduce((a, d) => { const x = d.byCat.get(cat) || none; return a + x.f + x.v; }, 0) / n) : 0;
    if (e.f || e.v || mean) rows.push({ cat, f: e.f, v: e.v, mean });
  }
  rows.sort((a, b) => (b.f + b.v) - (a.f + a.v) || b.mean - a.mean);
  const box = $("cat-table");
  if (!rows.length) box.replaceChildren(el("p", "empty", "Aucune catégorie à comparer pour l'instant."));
  else box.replaceChildren(table(["Catégorie", "Fixes", "Variables", "Total " + monthName(selYM), "Moyenne par mois"],
    rows.map((r) => [r.cat, money(r.f), money(r.v), money(r.f + r.v), money(r.mean)])));
}

document.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
  sortBy = b.dataset.sort; try { localStorage.setItem("echeancier.sort", sortBy); } catch (e) {}
  render();
}));

/* ---------- charges: add / edit ---------- */
function syncKind() {
  const v = $("f-kind").value === "v";
  $("f-amount-l").textContent = v ? "Montant habituel, en euros" : "Montant en euros";
  $("f-scope-wrap").hidden = !editing || v;
}
$("f-kind").addEventListener("change", syncKind);
function openItem(c, kind) {
  editing = c || null;
  const k = c ? c.kind : kind === "v" ? "v" : "f";
  $("dlg-item-title").textContent = c ? "Modifier la charge" : k === "v" ? "Nouvelle charge variable" : "Nouvelle charge fixe";
  $("f-name").value = c ? c.name : "";
  $("f-kind").value = k;
  $("f-cat").value = c ? c.cat : "Autre";
  $("f-bank").value = c ? c.bank : "";
  $("f-amount").value = c ? amountText(c.cents) : "";
  $("f-day").value = c ? String(c.day) : "";
  $("f-since").value = c ? c.since : nowYM;
  $("f-end").value = c && c.end ? c.end : "";
  $("f-scope").value = "from";
  $("f-scope").options[0].textContent = "à partir de " + monthLong(nowYM) + ", l'historique reste tel quel";
  syncKind();
  $("f-err").textContent = ""; $("f-del").hidden = !c;
  $("dlg-item").showModal(); $("f-name").focus();
}
$("btn-add").addEventListener("click", () => openItem(null, "f"));
$("btn-add-var").addEventListener("click", () => openItem(null, "v"));
$("f-name").addEventListener("change", () => { if (!editing && $("f-cat").value === "Autre") $("f-cat").value = guessCat($("f-name").value); });
$("f-del").addEventListener("click", () => { const c = editing; $("dlg-item").close(); if (c) openDelete("charges", c.id, delText(c)); });
$("form-item").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("f-err"), btn = $("f-save"); err.textContent = "";
  const name = $("f-name").value.trim();
  if (!name) { err.textContent = "Donnez un libellé à cette charge."; return; }
  const cents = parseAmount($("f-amount").value);
  if (cents === null) { err.textContent = "Montant invalide. Écrivez par exemple 236,76."; return; }
  const day = Number($("f-day").value);
  if (!Number.isInteger(day) || day < 1 || day > 31) { err.textContent = "Le jour doit être un nombre entre 1 et 31."; return; }
  const since = $("f-since").value.trim(), end = $("f-end").value.trim();
  if (!YM_RE.test(since)) { err.textContent = "Premier mois invalide. Écrivez par exemple 2026-11."; return; }
  if (end && (!YM_RE.test(end) || end < since)) { err.textContent = "Le dernier mois doit s'écrire comme 2027-03 et ne pas précéder le premier."; return; }
  const cat = CATS.includes($("f-cat").value) ? $("f-cat").value : "Autre", kind = $("f-kind").value === "v" ? "v" : "f";
  const bank = BANKS.includes($("f-bank").value) ? $("f-bank").value : "";
  let amounts;
  if (!editing) amounts = [[since, cents]];
  else if (cents === editing.cents) amounts = editing.amounts.map((a) => [a[0], a[1]]);
  else if (kind === "v" || $("f-scope").value === "all") amounts = [[since, cents]];
  else { const from = nowYM > since ? nowYM : since; amounts = editing.amounts.filter((a) => a[0] < from).map((a) => [a[0], a[1]]); amounts.push([from, cents]); }
  if (!dek) return;
  busy(btn, true, "Enregistrement…");
  try {
    const id = editing ? editing.id : store.newId("charges");
    await withTimeout(store.put("charges", id, await encryptBody("charges", id, { n: name, d: day, g: cat, s: since, e: end || null, a: amounts, c: cents, k: kind, r: editing ? editing.real : {}, b: bank })));
    $("dlg-item").close();
    toast(editing ? "Charge modifiée." : "Charge ajoutée.");
  } catch (e) { err.textContent = writeError(e); }
  busy(btn, false);
});

/* ---------- variable charges: the month's real amount ---------- */
function openReal(c, ym) {
  realFor = { c, ym };
  const rest = Object.assign({}, c.real); delete rest[ym];
  const est = valueFor(Object.assign({}, c, { real: rest }), ym);
  $("dlg-real-title").textContent = "Montant de " + monthLong(ym);
  $("real-text").textContent = c.name + ". Sans saisie, " + money(est ? est.cents : c.cents) + " sont comptés comme estimation.";
  $("real-amount").value = c.real[ym] ? amountText(c.real[ym]) : "";
  $("real-err").textContent = ""; $("real-clear").hidden = !c.real[ym];
  $("dlg-real").showModal(); $("real-amount").focus();
}
async function saveReal(cents, btn, label) {
  if (!realFor || !dek) return;
  const { c, ym } = realFor, real = Object.assign({}, c.real);
  if (cents === null) delete real[ym]; else real[ym] = cents;
  busy(btn, true, label);
  try {
    await withTimeout(store.put("charges", c.id, await encryptBody("charges", c.id, { n: c.name, d: c.day, g: c.cat, s: c.since, e: c.end, a: c.amounts, c: c.cents, k: c.kind, r: real, b: c.bank })));
    $("dlg-real").close(); toast(cents === null ? "Retour à l'estimation." : "Montant enregistré.");
  } catch (e) { $("real-err").textContent = writeError(e); }
  busy(btn, false);
}
$("form-real").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const cents = parseAmount($("real-amount").value);
  if (cents === null) { $("real-err").textContent = "Montant invalide. Écrivez par exemple 97,40."; return; }
  saveReal(cents, $("real-save"), "Enregistrement…");
});
$("real-clear").addEventListener("click", () => saveReal(null, $("real-clear"), "Retour…"));

/* ---------- dépenses: add / edit ---------- */
function openSpend(s) {
  editingSpend = s || null;
  $("dlg-spend-title").textContent = s ? "Modifier la dépense" : "Nouvelle dépense";
  $("s-name").value = s ? s.name : "";
  $("s-amount").value = s ? amountText(s.cents) : "";
  $("s-date").value = s ? s.date : selYM === nowYM ? nowYM + "-" + pad(today) : selYM + "-01";
  $("s-cat").value = s ? s.cat : "Courses";
  $("s-bank").value = s ? s.bank : lastBank;
  $("s-err").textContent = ""; $("s-del").hidden = !s;
  $("dlg-spend").showModal(); $("s-name").focus();
}
$("btn-spend").addEventListener("click", () => openSpend(null));
$("s-name").addEventListener("change", () => { if (!editingSpend) { const g = guessCat($("s-name").value); if (g !== "Autre") $("s-cat").value = g; } });
$("s-del").addEventListener("click", () => { const s = editingSpend; $("dlg-spend").close(); if (s) openDelete("spend", s.id, s.name + ", " + money(s.cents) + ". Cette suppression est définitive."); });
$("form-spend").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("s-err"), btn = $("s-save"); err.textContent = "";
  const name = $("s-name").value.trim();
  if (!name) { err.textContent = "Donnez un libellé à cette dépense."; return; }
  const cents = parseAmount($("s-amount").value);
  if (cents === null) { err.textContent = "Montant invalide. Écrivez par exemple 42,50."; return; }
  const date = $("s-date").value.trim();
  if (!DATE_RE.test(date) || Number(date.slice(8, 10)) > dimOf(date.slice(0, 7))) { err.textContent = "Date invalide. Écrivez par exemple 2026-12-16."; return; }
  const cat = CATS.includes($("s-cat").value) ? $("s-cat").value : "Autre", bank = BANKS.includes($("s-bank").value) ? $("s-bank").value : "";
  if (!dek) return;
  busy(btn, true, "Enregistrement…");
  try {
    const id = editingSpend ? editingSpend.id : store.newId("spend");
    await withTimeout(store.put("spend", id, await encryptBody("spend", id, { n: name, c: cents, t: date, g: cat, b: bank })));
    lastBank = bank;
    $("dlg-spend").close();
    if (date.slice(0, 7) !== selYM) { selYM = date.slice(0, 7); render(); }
    toast(editingSpend ? "Dépense modifiée." : "Dépense ajoutée.");
  } catch (e) { err.textContent = writeError(e); }
  busy(btn, false);
});

/* ---------- delete ---------- */
function openDelete(col, id, text) {
  deleting = { col, id }; $("del-err").textContent = ""; $("del-text").textContent = text;
  $("dlg-del").showModal();
}
$("form-del").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!deleting || !dek) return;
  const btn = $("del-ok"); busy(btn, true, "Suppression…");
  try {
    await withTimeout(store.del(deleting.col, deleting.id));
    dcache.delete(deleting.col + "/" + deleting.id);
    $("dlg-del").close(); toast("Ligne supprimée.");
  } catch (e) { $("del-err").textContent = writeError(e); }
  busy(btn, false);
});

/* ---------- lock, code, backup ---------- */
$("btn-lock").addEventListener("click", () => lock());
$("btn-code").addEventListener("click", () => {
  for (const id of ["c-cur", "c-new", "c-new2"]) $(id).value = "";
  $("c-err").textContent = ""; $("dlg-code").showModal(); $("c-cur").focus();
});
$("form-code").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("c-err"), btn = $("c-save"); err.textContent = "";
  const cur = $("c-cur").value, n1 = $("c-new").value, n2 = $("c-new2").value;
  if (n1.length < MIN_LEN) { err.textContent = "Le nouveau code doit compter au moins " + MIN_LEN + " caractères."; return; }
  if (n1 !== n2) { err.textContent = "Les deux nouveaux codes ne sont pas identiques."; return; }
  if (!dek || !metaOk(meta)) return;
  busy(btn, true, "Changement…");
  try {
    try { await unwrapDek(meta, cur); } catch (e) { err.textContent = "Code actuel incorrect."; busy(btn, false); return; }
    const m = await wrapDek(dek, n1);
    await withTimeout(store.setMeta(m));
    meta = m; $("dlg-code").close(); toast("Code d'accès changé.");
  } catch (e) { err.textContent = writeError(e); }
  busy(btn, false);
});

$("btn-backup").addEventListener("click", async () => {
  $("b-err").textContent = ""; $("b-text").value = ""; $("b-dl").hidden = store.kind !== "local";
  $("dlg-backup").showModal();
  try {
    const m = await withTimeout(store.getMeta()), ch = await withTimeout(store.list("charges")), sp = await withTimeout(store.list("spend"));
    if (!m.sure || !ch.sure || !sp.sure) { $("b-err").textContent = "Coffre hors ligne : la sauvegarde serait peut-être incomplète. Réessayez une fois connecté."; return; }
    const pack = (r) => Object.fromEntries(r.rows.map((x) => [x.id, x.body]));
    $("b-text").value = JSON.stringify({ format: "budget-coffre", v: 1, exported: new Date().toISOString(), meta: m.data, charges: pack(ch), spend: pack(sp) });
  } catch (e) { $("b-err").textContent = "Lecture du coffre impossible pour le moment. Réessayez dans un instant."; }
});
$("b-copy").addEventListener("click", async () => {
  const t = $("b-text"); if (!t.value) return;
  try { await navigator.clipboard.writeText(t.value); $("b-err").textContent = "Sauvegarde copiée. Collez-la dans un fichier texte."; }
  catch (e) { t.focus(); t.select(); $("b-err").textContent = "Copie refusée par le navigateur. Le texte est sélectionné : copiez-le à la main."; }
});
$("b-dl").addEventListener("click", () => {
  const t = $("b-text").value; if (!t) return;
  const a = el("a"); a.href = URL.createObjectURL(new Blob([t], { type: "application/json" }));
  a.download = "budget-sauvegarde-" + ymOf(new Date()) + "-" + pad(new Date().getDate()) + ".json";
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

$("btn-restore").addEventListener("click", () => { $("r-err").textContent = ""; $("r-text").value = ""; $("r-file").value = ""; $("dlg-restore").showModal(); });
$("r-file").addEventListener("change", async () => { const f = $("r-file").files[0]; if (f) { try { $("r-text").value = await f.text(); } catch (e) { $("r-err").textContent = "Fichier illisible."; } } });
$("form-restore").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("r-err"), btn = $("r-ok"); err.textContent = "";
  let data;
  try { data = JSON.parse($("r-text").value); } catch (e) { err.textContent = "Ce contenu n'est pas une sauvegarde lisible."; return; }
  const cols = { charges: data && data.charges, spend: (data && data.spend) || {} };
  if (!data || data.format !== "budget-coffre" || !metaOk(data.meta) || !cols.charges || typeof cols.charges !== "object"
    || !Object.keys(cols.charges).concat(Object.keys(cols.spend)).every((id) => ID_RE.test(id))
    || !Object.values(cols.charges).concat(Object.values(cols.spend)).every(bodyOk)) { err.textContent = "Ce contenu n'est pas une sauvegarde de ce coffre."; return; }
  busy(btn, true, "Restauration…");
  try {
    const cur = await withTimeout(store.getMeta());
    if (cur.data || !cur.sure) { err.textContent = cur.data ? "Un coffre existe déjà ici. La restauration ne remplace pas un coffre existant." : "Impossible de vérifier le coffre hors ligne. Réessayez une fois connecté."; busy(btn, false); return; }
    for (const col of ["charges", "spend"]) for (const id of Object.keys(cols[col])) await withTimeout(store.put(col, id, { v: 1, iv: cols[col][id].iv, ct: cols[col][id].ct }));
    const m = cleanMeta(data.meta);
    await withTimeout(store.setMeta(m));
    meta = m; $("dlg-restore").close(); showGate("unlock", "Sauvegarde restaurée. Saisissez le code de ce coffre.");
  } catch (e) { err.textContent = writeError(e); }
  busy(btn, false);
});

/* ---------- sync dialog ---------- */
let syncMode = "app";
function openSync(mode) {
  syncMode = mode;
  const on = mode === "app" && !!sync.repo && !!sync.token;
  $("y-fields").hidden = on; $("y-off").hidden = !on; $("y-err").textContent = "";
  $("y-repo").value = mode === "app" && sync.repo ? sync.repo : ""; $("y-token").value = "";
  $("y-ok").textContent = on ? "Synchroniser maintenant" : mode === "gate" ? "Récupérer le coffre" : "Connecter";
  $("y-intro").textContent = on ? "Cet appareil est relié au dépôt " + sync.repo + ". Chaque modification y est envoyée chiffrée, et les autres appareils reliés la récupèrent."
    : mode === "gate" ? "Indiquez le dépôt et un jeton d'accès pour récupérer ici le coffre déjà synchronisé depuis un autre appareil. Vous l'ouvrirez ensuite avec son code."
    : "Le coffre chiffré sera copié dans un dépôt GitHub privé. Chaque appareil relié au même dépôt retrouve les mêmes données, ouvertes avec le même code.";
  $("dlg-sync").showModal();
  if (!on) $("y-repo").focus();
}
$("btn-sync").addEventListener("click", () => openSync("app"));
$("btn-online").addEventListener("click", () => openSync("gate"));
$("y-off").addEventListener("click", () => {
  try { localStorage.removeItem(SYNC_KEY); } catch (e) {}
  clearTimeout(sync.timer); sync.repo = ""; sync.token = ""; setSync("off"); $("dlg-sync").close(); toast("Appareil déconnecté de la synchronisation.");
});
$("form-sync").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("y-err"), btn = $("y-ok"); err.textContent = "";
  if (syncMode === "app" && sync.repo && sync.token) { $("dlg-sync").close(); syncNow(); return; }
  const repo = $("y-repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, ""), token = $("y-token").value.trim();
  if (!REPO_RE.test(repo)) { err.textContent = "Écrivez le dépôt sous la forme utilisateur/nom-du-depot."; return; }
  if (token.length < 20) { err.textContent = "Collez le jeton d'accès créé pour ce dépôt."; return; }
  busy(btn, true, "Connexion…");
  try {
    const remote = await pullRemote(repo, token);
    if (syncMode === "gate") {
      if (!remote.vault) throw { sync: "empty" };
      const cur = await store.getMeta();
      if (cur.data) { err.textContent = "Un coffre existe déjà dans ce navigateur."; busy(btn, false); return; }
      store.apply({ meta: cleanMeta(remote.vault.meta), charges: remote.vault.charges, spend: remote.vault.spend, deleted: remote.vault.deleted || {} });
      sync.pending = { repo, token };
      $("dlg-sync").close(); showGate("unlock", "Coffre récupéré. Saisissez son code."); $("pass").focus();
    } else {
      if (!dek) { busy(btn, false); return; }
      if (remote.vault && !(await sameVault(remote.vault.meta, meta, dek))) throw { sync: "other" };
      sync.repo = repo; sync.token = token;
      await saveSyncCfg();
      $("dlg-sync").close(); toast("Synchronisation activée."); syncNow();
    }
  } catch (e) { err.textContent = syncMsg(e && e.sync); }
  busy(btn, false);
});

/* ---------- boot ---------- */
(async function boot() {
  if (!(window.crypto && crypto.subtle)) { showGate("error", "Ce navigateur ne fournit pas le chiffrement nécessaire. Ouvrez la page dans un navigateur récent, en HTTPS."); return; }
  slowTimer = setTimeout(() => { if (!dek && $("form-unlock").hidden && $("form-setup").hidden) showGate("loading", "Le coffre tarde à répondre. La page continue d'essayer."); }, 10000);
  if (window.claude && window.claude.use) {
    let db = null;
    try { db = await window.claude.use("db"); } catch (e) { db = null; }
    if (!db) { clearTimeout(slowTimer); showGate("error", "Le coffre n'est pas disponible dans cette vue. Ouvrez la page en étant connecté à votre compte Claude."); return; }
    store = claudeStore(db);
  } else {
    try { localStorage.setItem("budget.v1.probe", "1"); localStorage.removeItem("budget.v1.probe"); }
    catch (e) { clearTimeout(slowTimer); showGate("error", "Ce navigateur bloque le stockage local. Quittez la navigation privée ou autorisez le stockage pour ce site."); return; }
    store = localStore();
    $("btn-online").hidden = false;
    /* hosted site: keep the app's own files available offline */
    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  store.watchMeta(onMeta, onMetaError);
})();
})();
