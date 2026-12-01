const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { open, save } = window.__TAURI__.dialog;

const $ = (s) => document.querySelector(s);
const S = { status: null, ctx: 8192, busy: false, quick: false, cancel: false, presetsDone: false };

const PRESETS = [
  { id: "12b", repo: "dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF", title: "DictaLM 3.0 · 12B", desc: "איכות גבוהה. כ-7.5GB, מתאים למחשב עם 16GB זיכרון ומעלה." },
  { id: "7b", repo: "dicta-il/dictalm2.0-instruct-GGUF", title: "DictaLM 2.0 · 7B", desc: "קל ומהיר יותר. כ-4.4GB, מתאים גם למחשב עם 8GB זיכרון." },
];

// ---------- עזרים ----------
const GB = 1024 ** 3;
const fmt = (b) => {
  if (!b) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (b >= 1024 && i < 3) { b /= 1024; i++; }
  return b.toFixed(i > 1 ? 2 : 0) + " " + u[i];
};

function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) e.append(k instanceof Node ? k : String(k));
  return e;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = String(msg);
  t.className = "toast" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), isErr ? 10000 : 3500);
}

function setProg(box, text, done, total) {
  const el = $(box);
  el.classList.remove("hidden");
  el.querySelector(".bar").classList.toggle("indet", !total);
  el.querySelector("i").style.width = total ? Math.min(100, (done / total) * 100) + "%" : "";
  el.querySelector("span").textContent = text;
}
const hideProg = (box) => $(box).classList.add("hidden");

// ---------- ניווט ----------
function showTab(name) {
  document.querySelectorAll(".nav").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "tab-" + name));
}
document.querySelectorAll(".nav").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

// בקרי בחירה (segmented)
document.querySelectorAll(".seg").forEach((seg) =>
  seg.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
  })
);
const segVal = (id) => document.querySelector(`#${id} button.on`).dataset.v;

// ---------- סטטוס ----------
async function refresh() {
  const st = await invoke("get_status");
  S.status = st;

  const pill = $("#pill");
  if (st.server_running && st.loaded_model) {
    pill.className = "pill on";
    pill.textContent = "מוכן: " + st.loaded_model.replace(/\.(q\d\w*|f16|bf16)?\.?gguf$/i, "").replace(/\.gguf$/i, "");
  } else {
    pill.className = "pill off";
    pill.textContent = "אין מודל טעון";
  }
  $("#ram").textContent = st.ram_total ? `זיכרון: ${(st.ram_total / GB).toFixed(0)}GB, פנוי ${(st.ram_free / GB).toFixed(1)}GB` : "";

  $("#engState").textContent = st.engine_installed ? "המנוע מותקן" : "המנוע עדיין לא מותקן";
  $("#engBtn").textContent = st.engine_installed ? "עדכן מנוע" : "הורד והתקן מנוע";
  $("#dataDir").textContent = "תיקיית נתונים: " + st.data_dir;
  $("#unloadBtn").classList.toggle("hidden", !st.server_running);

  const foreign = st.server_running && st.loaded_model && !/dicta/i.test(st.loaded_model);
  $("#modelWarn").classList.toggle("hidden", !foreign);
  if (foreign) $("#modelWarnMsg").textContent = "המודל הטעון אינו DictaLM. מודלים כלליים וקטנים כותבים עברית חלשה, עם חזרות ותווים בשפות אחרות. לתוצאה טובה כדאי להוריד DictaLM.";

  renderSetup();
  renderLocal();
}
$("#warnBtn").addEventListener("click", () => showTab("models"));

// ---------- הכנה ראשונית ----------
function renderPresets() {
  if (S.presetsDone) return;
  S.presetsDone = true;
  const big = (S.status.ram_total || 0) >= 15 * GB;
  const box = $("#presets");
  PRESETS.forEach((p) => {
    const checked = big ? p.id === "12b" : p.id === "7b";
    box.append(
      h("label", { class: "preset" },
        h("input", { type: "radio", name: "preset", value: p.id, checked: checked ? "" : null }),
        h("b", {}, p.title, checked ? " (מומלץ למחשב שלך)" : ""),
        h("span", { class: "muted" }, p.desc))
    );
  });
}

function stepState(id, state) {
  const li = $("#st-" + id);
  li.className = state;
}

function renderSetup() {
  const st = S.status;
  const card = $("#setup");
  card.classList.toggle("hidden", st.server_running);
  if (st.server_running) return;
  renderPresets();
  if (!S.quick) {
    stepState("engine", st.engine_installed ? "done" : "");
    stepState("model", st.models.length ? "done" : "");
    stepState("load", "");
    $("#quickBtn").textContent = st.engine_installed && st.models.length ? "טען את המודל" : "הכן הכול אוטומטית";
    $("#quickBtn").disabled = false;
  }
}

async function quickSetup() {
  if (S.quick || S.busy) return;
  S.quick = true; S.busy = true; S.cancel = false;
  $("#quickBtn").disabled = true;
  $("#setupMsg").textContent = "";
  const preset = PRESETS.find((p) => p.id === document.querySelector("input[name=preset]:checked").value);
  try {
    if (!S.status.engine_installed) {
      stepState("engine", "now");
      setProg("#setupProg", "מוריד מנוע…", 0, 0);
      await invoke("install_engine", { variant: "vulkan" });
      await refresh();
    }
    stepState("engine", "done");

    let have = S.status.models.find((m) => matchPreset(preset, m));
    let name = have ? have.name : null;
    if (!have) {
      stepState("model", "now");
      setProg("#setupProg", "מחפש את הגרסה המתאימה…", 0, 0);
      const files = await invoke("list_repo_files", { repo: preset.repo });
      const f = files.find((x) => /Q4_K_M/i.test(x.name)) || files[0];
      if (!f) throw new Error("לא נמצא קובץ מודל במאגר");
      name = f.name.replace(/\//g, "__");
      if (!S.status.models.some((m) => m.name === name)) {
        await invoke("download_model", { repo: preset.repo, file: f.name });
        await refresh();
      }
    }
    stepState("model", "done");

    stepState("load", "now");
    setProg("#setupProg", "טוען את המודל לזיכרון… (יכול לקחת דקה)", 0, 0);
    await doLoad(name);
    stepState("load", "done");
    toast("הכול מוכן. אפשר לסכם!");
  } catch (e) {
    $("#setupMsg").textContent = "ההכנה לא הושלמה. אפשר ללחוץ שוב כדי להמשיך.";
    toast(e, true);
  }
  S.quick = false; S.busy = false;
  hideProg("#setupProg");
  await refresh();
}

// האם קובץ מודל מקומי שייך לבחירה
function matchPreset(p, m) {
  const key = p.id === "12b" ? /nemotron/i : /dictalm2/i;
  return key.test(m.name);
}

$("#quickBtn").addEventListener("click", quickSetup);
$("#cancelSetup").addEventListener("click", () => invoke("cancel_download"));

// ---------- התקדמות הורדות ----------
listen("progress", (ev) => {
  const p = ev.payload;
  const txt = p.total ? `${p.phase}: ${fmt(p.downloaded)} מתוך ${fmt(p.total)}` : p.phase;
  if (S.quick) setProg("#setupProg", txt, p.downloaded, p.total);
  else setProg(p.id === "engine" ? "#engProg" : "#modProg", txt, p.downloaded, p.total);
});

// ---------- מנוע ----------
$("#engBtn").addEventListener("click", async () => {
  if (S.busy) return;
  S.busy = true;
  $("#engBtn").disabled = true;
  setProg("#engProg", "מתחיל…", 0, 0);
  try {
    const tag = await invoke("install_engine", { variant: $("#variant").value });
    toast("המנוע הותקן (" + tag + ")");
  } catch (e) { toast(e, true); }
  hideProg("#engProg");
  $("#engBtn").disabled = false;
  S.busy = false;
  refresh();
});

// ---------- חיפוש והורדת מודלים ----------
async function search() {
  const q = $("#q").value.trim();
  if (!q) return;
  const ul = $("#results");
  ul.replaceChildren(h("li", {}, h("span", { class: "muted" }, "מחפש…")));
  try {
    const res = await invoke("search_models", { query: q });
    ul.replaceChildren();
    if (!res.length) ul.append(h("li", {}, h("span", { class: "muted" }, "לא נמצאו תוצאות")));
    for (const r of res) {
      ul.append(
        h("li", { class: "pick", onclick: () => openRepo(r.id) },
          h("span", { class: "name", title: r.id }, r.id),
          h("span", { class: "meta" }, "הורדות: " + (r.downloads ?? 0).toLocaleString()))
      );
    }
  } catch (e) { ul.replaceChildren(); toast(e, true); }
}
$("#searchBtn").addEventListener("click", search);
$("#q").addEventListener("keydown", (e) => e.key === "Enter" && search());

async function openRepo(repo) {
  $("#repoTitle").textContent = repo;
  $("#repoTitle").style.direction = "ltr";
  const ul = $("#files");
  ul.replaceChildren(h("li", {}, h("span", { class: "muted" }, "טוען רשימת קבצים…")));
  try {
    const files = await invoke("list_repo_files", { repo });
    ul.replaceChildren();
    if (!files.length) ul.append(h("li", {}, h("span", { class: "muted" }, "אין קבצי GGUF במאגר הזה")));
    for (const f of files) {
      ul.append(
        h("li", {},
          h("span", { class: "name", title: f.name }, f.name),
          h("span", { class: "acts" },
            /Q4_K_M/i.test(f.name) ? h("span", { class: "tag" }, "מומלץ") : "",
            h("span", { class: "meta" }, fmt(f.size)),
            h("button", { class: "primary", onclick: () => downloadModel(repo, f.name) }, "הורד")))
      );
    }
  } catch (e) { ul.replaceChildren(); toast(e, true); }
}

async function downloadModel(repo, file) {
  if (S.busy) return;
  S.busy = true;
  setProg("#modProg", "מתחיל…", 0, 0);
  try {
    await invoke("download_model", { repo, file });
    toast("המודל הורד. אפשר לטעון אותו מהרשימה שלמטה");
  } catch (e) { toast(e, true); }
  S.busy = false;
  hideProg("#modProg");
  refresh();
}
$("#cancelDl").addEventListener("click", () => invoke("cancel_download"));

async function removeModel(name) {
  if (!confirm("למחוק את " + name + " מהמחשב?")) return;
  try { await invoke("delete_model", { name }); } catch (e) { toast(e, true); }
  refresh();
}

function renderLocal() {
  const ul = $("#local");
  ul.replaceChildren();
  const st = S.status;
  if (!st.models.length) {
    ul.append(h("li", {}, h("span", { class: "muted" }, "עדיין לא הורדו מודלים")));
    return;
  }
  for (const m of st.models) {
    const loaded = st.server_running && st.loaded_model === m.name;
    const tight = st.ram_total && m.size * 1.3 > st.ram_total;
    ul.append(
      h("li", { class: loaded ? "sel" : "" },
        h("span", { class: "name", title: m.name }, m.name),
        h("span", { class: "acts" },
          tight ? h("span", { class: "note" }, "ייתכן שאין מספיק זיכרון") : "",
          h("span", { class: "meta" }, fmt(m.size)),
          h("button", { class: "primary", onclick: () => loadModel(m.name) }, loaded ? "טען מחדש" : "טען"),
          h("button", { class: "danger", onclick: () => removeModel(m.name) }, "מחק")))
    );
  }
}

async function doLoad(name) {
  const ctx = +$("#ctx").value;
  const ngl = +$("#ngl").value;
  try {
    await invoke("start_server", { model: name, ctx, gpuLayers: ngl });
  } catch (e) {
    if (ngl === 0) throw e;
    toast("הטעינה עם כרטיס המסך נכשלה. מנסה במעבד בלבד…");
    await invoke("start_server", { model: name, ctx, gpuLayers: 0 });
  }
  S.ctx = ctx;
}
async function loadModel(name) {
  if (S.busy) return;
  S.busy = true;
  $("#pill").className = "pill off";
  $("#pill").textContent = "טוען מודל… (יכול לקחת דקה)";
  try { await doLoad(name); toast("המודל נטען ומוכן לסיכום"); } catch (e) { toast(e, true); }
  S.busy = false;
  refresh();
}
$("#unloadBtn").addEventListener("click", async () => { await invoke("stop_server"); refresh(); });

// ---------- מסמך ----------
function updateCount() {
  const n = $("#docText").value.length;
  $("#docCount").textContent = n.toLocaleString() + " תווים";
  $("#docWarn").textContent = n > 60000
    ? `המסמך ארוך מאוד (כ-${Math.round(n / 5000)} עמודים). הסיכום ייקח זמן, ומודל קטן עלול להתבלבל. כדאי לסכם פרקים בנפרד.`
    : "";
}
$("#docText").addEventListener("input", updateCount);

async function loadPath(path) {
  try {
    const text = await invoke("read_document", { path });
    $("#docText").value = text.replace(/\n{3,}/g, "\n\n").trim();
    const name = String(path).split(/[\\/]/).pop();
    S.docName = name;
    $("#dropTitle").textContent = name;
    $("#fileInfo").textContent = "נטען. אפשר להחליף קובץ בלחיצה";
    $("#drop").classList.add("has");
    updateCount();
  } catch (e) { toast(e, true); }
}

async function pickFile() {
  const path = await open({ multiple: false, filters: [{ name: "מסמכים", extensions: ["docx", "txt", "md"] }] });
  if (path) loadPath(path);
}
$("#drop").addEventListener("click", pickFile);
$("#drop").addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && pickFile());

// גרירת קובץ לחלון
try {
  window.__TAURI__.webview.getCurrentWebview().onDragDropEvent((ev) => {
    const t = ev.payload.type;
    if (t === "over" || t === "enter") $("#drop").classList.add("over");
    else if (t === "drop") {
      $("#drop").classList.remove("over");
      if (ev.payload.paths?.length) { showTab("summary"); loadPath(ev.payload.paths[0]); }
    } else $("#drop").classList.remove("over");
  });
} catch (_) { /* הגרירה אינה חובה */ }

// ---------- סיכום (Map-Reduce) ----------
const LEN = {
  short: { ins: "הסיכום יהיה קצר: עד 5 משפטים.", tok: 500 },
  medium: { ins: "הסיכום יהיה באורך בינוני: כ-10 משפטים.", tok: 1000 },
  long: { ins: "הסיכום יהיה מפורט ויכסה את כל הנושאים החשובים.", tok: 2000 },
};
const PART = {
  short: { ins: "סכם ב-2 עד 3 משפטים.", tok: 230 },
  medium: { ins: "סכם ב-4 עד 6 משפטים.", tok: 420 },
  long: { ins: "סכם בפירוט, 8 עד 10 משפטים.", tok: 700 },
};
const STYLE = {
  paragraph: "כתוב בפסקאות רציפות.",
  bullets: "כתוב כרשימת נקודות.",
  key: "כתוב כרשימת נקודות מפתח, לכל נקודה כותרת קצרה ואחריה הסבר.",
  actions: "הצג רק משימות לביצוע, החלטות שהתקבלו ונושאים פתוחים, ברשימה.",
};
const SYSTEM =
  "אתה עוזר מקצועי המסכם מסמכים בעברית. כתוב בעברית בלבד, בלי מילים או תווים בשפות אחרות. היצמד לתוכן המסמך בלבד, אל תמציא עובדות, ושמור על שמות, מספרים ותאריכים בדיוק כפי שהם. אל תחזור על אותו משפט או רעיון פעמיים. אם המסמך הוא תמלול של שיחה, סכם את הנושאים שנדונו, העמדות השונות והמסקנות.";

function splitChunks(text, max) {
  const paras = text.split(/\n+/).filter((p) => p.trim());
  const chunks = [];
  let cur = "";
  const push = () => { if (cur.trim()) chunks.push(cur.trim()); cur = ""; };
  for (let p of paras) {
    while (p.length > max) {
      let cut = p.lastIndexOf(". ", max);
      if (cut < max * 0.5) cut = max;
      push();
      chunks.push(p.slice(0, cut + 1).trim());
      p = p.slice(cut + 1);
    }
    if (cur.length + p.length + 1 > max) push();
    cur += p + "\n";
  }
  push();
  return chunks;
}
function check() { if (S.cancel) throw new Error("__cancel__"); }

function setOut(text, empty) {
  const o = $("#out");
  o.textContent = text;
  o.classList.toggle("empty", !!empty);
  const has = !empty && !!text;
  $("#copyBtn").disabled = $("#saveBtn").disabled = $("#saveDocxBtn").disabled = !has;
}

// מבצע יצירה אחת בסטרימינג. הטקסט מופיע בזמן אמת אחרי S.base
async function streamPart(user, maxTokens, extra = {}) {
  S.live = ""; S.looped = false;
  const out = await invoke("chat", { system: SYSTEM, user, maxTokens, stream: true, ...extra });
  S.live = "";
  return out;
}

async function summarize() {
  const text = $("#docText").value.trim();
  if (!text) return toast("אין טקסט לסיכום. בחר קובץ או הדבק טקסט", true);
  if (!S.status?.server_running) return toast("קודם צריך להכין ולטעון מודל (ההכנה מופיעה בראש המסך)", true);

  const lenKey = segVal("optLen");
  const L = LEN[lenKey], P = PART[lenKey];
  const style = STYLE[segVal("optStyle")];
  const focus = $("#optFocus").value.trim();
  const focusTxt = focus ? " שים דגש מיוחד על: " + focus + "." : "";
  const singleChars = Math.max(3000, Math.floor((S.ctx - 1800 - L.tok) * 1.8));
  const partChars = Math.min(6000, Math.max(3000, Math.floor((S.ctx - 1500 - P.tok) * 1.8)));

  const t0 = Date.now();
  S.cancel = false; S.busy = true; S.base = ""; S.live = ""; S.looped = false;
  let loops = 0;
  $("#runBtn").disabled = true;
  $("#stopBtn").classList.remove("hidden");
  setOut("", true);
  $("#out").classList.remove("empty");
  $("#out").classList.add("live");
  $("#outMeta").textContent = "";
  let sections = 1;

  try {
    if (text.length <= singleChars) {
      // מסמך קצר: סיכום אחד, מוצג בזמן אמת
      setProg("#sumProg", "מנסח את הסיכום…", 0, 0);
      const prompt = (extra = "") => "סכם את המסמך הבא. " + L.ins + " " + style + focusTxt + extra + "\n\n" + text;
      let out = await streamPart(prompt(), L.tok);
      if (S.looped && !S.cancel) {
        toast("המודל התחיל לחזור על עצמו. מנסה שוב בהגדרות אחרות…");
        const first = out;
        const second = await streamPart(prompt(" כתוב בקצרה, כל משפט פעם אחת בלבד."), Math.min(L.tok, 700), { temperature: 0.7, repeatPenalty: 1.25 });
        out = S.looped && first.length > second.length ? first : second;
        if (S.looped) loops++;
      } else if (S.looped) loops++;
      S.base = out;
    } else {
      // מסמך ארוך: כל חלק מסוכם ומוצג מיד כשהוא מוכן
      const chunks = splitChunks(text, partChars);
      sections = chunks.length;
      const parts = [];
      const tr = Date.now();
      for (let i = 0; i < chunks.length; i++) {
        if (S.cancel) break;
        let eta = "";
        if (i > 0) {
          const left = Math.round(((Date.now() - tr) / i) * (chunks.length - i) / 60000);
          eta = left >= 1 ? ` · נותרו בערך ${left} דקות` : " · פחות מדקה לסיום";
        }
        setProg("#sumProg", `מסכם חלק ${i + 1} מתוך ${chunks.length}${eta}`, i, chunks.length);
        S.base += `— חלק ${i + 1} מתוך ${chunks.length} —\n`;
        renderLive();
        const part = await streamPart(
          `זה קטע ${i + 1} מתוך ${chunks.length} ממסמך ארוך. ${P.ins} ${style}${focusTxt} כתוב רק על מה שנאמר בקטע הזה.\n\n${chunks[i]}`,
          P.tok
        );
        if (S.looped) loops++;
        parts.push(part);
        S.base += part + "\n\n";
        renderLive();
      }
      if (!S.cancel && parts.length > 1 && $("#optOverview").checked) {
        const joined = parts.join("\n\n");
        if (joined.length <= singleChars * 0.9) {
          setProg("#sumProg", "מנסח תקציר כללי…", 0, 0);
          S.base += "— תקציר כללי —\n";
          renderLive();
          const ov = await streamPart(
            "להלן סיכומים של חלקי מסמך אחד, לפי הסדר. כתוב תקציר כללי קצר של כל המסמך ב-5 עד 7 משפטים, בלי לחזור על עצמך.\n\n" + joined,
            320
          );
          S.base += ov;
        }
      }
    }
    const final = S.base.trim();
    $("#out").classList.remove("live");
    setOut(final, !final);
    const mins = Math.round((Date.now() - t0) / 60000);
    const took = mins >= 1 ? `${mins} דקות` : `${Math.round((Date.now() - t0) / 1000)} שניות`;
    $("#outMeta").textContent =
      (S.cancel ? "הסיכום הופסק, והטקסט שנוצר עד כה נשמר." : `הסיכום הושלם תוך ${took}${sections > 1 ? ` (${sections} חלקים)` : ""}. כדאי לבדוק מספרים ושמות מול המקור.`) +
      (loops ? ` ב-${loops} מקומות המודל התחיל לחזור על עצמו והטקסט נחתך.` : "");
    if (final) addHistory(final);
  } catch (e) {
    $("#out").classList.remove("live");
    const partial = (S.base || "").trim();
    if (partial) { setOut(partial, false); $("#outMeta").textContent = "אירעה שגיאה, והטקסט שנוצר עד כה נשמר."; }
    else setOut("", true);
    toast(e, true);
  }
  S.base = "";
  hideProg("#sumProg");
  S.busy = false;
  $("#runBtn").disabled = false;
  $("#stopBtn").classList.add("hidden");
}
$("#runBtn").addEventListener("click", summarize);
$("#stopBtn").addEventListener("click", () => { S.cancel = true; invoke("cancel_chat"); toast("עוצר…"); });

listen("loop", () => { S.looped = true; });

// הצגה חיה של הטקסט בזמן יצירה
function cleanThink(t) {
  const i = t.indexOf("</think>");
  if (i >= 0) return t.slice(i + 8).trimStart();
  return t.trimStart().startsWith("<think>") ? "המודל חושב…" : t;
}
function renderLive() {
  const o = $("#out");
  const near = o.scrollHeight - o.scrollTop - o.clientHeight < 90;
  o.textContent = (S.base || "") + cleanThink(S.live || "");
  if (near) o.scrollTop = o.scrollHeight;
}
listen("token", (ev) => {
  if (S.live === undefined) return;
  S.live += ev.payload;
  renderLive();
});

// ---------- ייצוא ----------
$("#copyBtn").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#out").textContent);
  toast("הסיכום הועתק");
});
$("#saveBtn").addEventListener("click", async () => {
  try {
    const path = await save({ defaultPath: "סיכום.txt", filters: [{ name: "קובץ טקסט", extensions: ["txt"] }] });
    if (!path) return;
    await invoke("save_text", { path, content: $("#out").textContent });
    toast("נשמר");
  } catch (e) { toast(e, true); }
});
$("#saveDocxBtn").addEventListener("click", async () => {
  try {
    const path = await save({ defaultPath: "סיכום.docx", filters: [{ name: "מסמך Word", extensions: ["docx"] }] });
    if (!path) return;
    await invoke("save_docx", { path, content: $("#out").textContent });
    toast("נשמר כקובץ Word");
  } catch (e) { toast(e, true); }
});

// ---------- היסטוריה ----------
const HKEY = "history.v1";
const loadHist = () => { try { return JSON.parse(localStorage.getItem(HKEY) || "[]"); } catch { return []; } };
const saveHist = (a) => { try { localStorage.setItem(HKEY, JSON.stringify(a.slice(0, 30))); } catch {} };

function addHistory(text) {
  const doc = $("#docText").value.trim();
  const title = S.docName || doc.slice(0, 40).replace(/\s+/g, " ") || "ללא שם";
  const a = loadHist();
  a.unshift({ id: Date.now(), title, date: new Date().toLocaleString("he-IL"), text });
  saveHist(a);
  renderHist();
}

function renderHist() {
  const ul = $("#histList");
  ul.replaceChildren();
  const a = loadHist();
  if (!a.length) { ul.append(h("li", {}, h("span", { class: "muted" }, "עדיין אין סיכומים שמורים"))); return; }
  for (const it of a) {
    ul.append(
      h("li", {},
        h("span", { class: "title" }, h("b", {}, it.title), h("span", { class: "muted small" }, it.date)),
        h("span", { class: "acts" },
          h("button", { class: "primary", onclick: () => { setOut(it.text, false); $("#outMeta").textContent = "מהיסטוריה: " + it.date; showTab("summary"); } }, "הצג"),
          h("button", { onclick: async () => { await navigator.clipboard.writeText(it.text); toast("הועתק"); } }, "העתק"),
          h("button", { class: "danger", onclick: () => { saveHist(loadHist().filter((x) => x.id !== it.id)); renderHist(); } }, "מחק")))
    );
  }
}
$("#clearHist").addEventListener("click", () => { if (confirm("למחוק את כל ההיסטוריה?")) { saveHist([]); renderHist(); } });

// ---------- זכירת העדפות ----------
const PKEY = "prefs.v1";
function applyPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PKEY) || "{}");
    for (const id of ["optLen", "optStyle"]) {
      const b = document.querySelector(`#${id} button[data-v="${p[id]}"]`);
      if (b) document.querySelectorAll(`#${id} button`).forEach((x) => x.classList.toggle("on", x === b));
    }
  } catch {}
}
document.querySelectorAll(".seg").forEach((seg) =>
  seg.addEventListener("click", () => {
    try { localStorage.setItem(PKEY, JSON.stringify({ optLen: segVal("optLen"), optStyle: segVal("optStyle") })); } catch {}
  })
);

// ---------- בדיקת עדכון ----------
const newer = (a, b) => {
  const f = (v) => String(v).replace(/^v/, "").split(".").map(Number);
  const [x, y] = [f(a), f(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
async function checkUpdate() {
  try {
    const u = await invoke("check_update");
    if (u.latest && newer(u.latest, u.current)) {
      $("#updateMsg").textContent = `יצאה גרסה חדשה: \u2066${u.latest}\u2069 · הגרסה שלך: \u2066${u.current}\u2069`;
      $("#updateBtn").onclick = () => invoke("open_url", { url: u.url });
      $("#update").classList.remove("hidden");
    }
  } catch (_) { /* אין אינטרנט: מתעלמים */ }
}

// ---------- ייבוא ידני (למקרה של חסימת רשת) ----------
$("#manualBtn").addEventListener("click", () => {
  showTab("models");
  toast("כאן אפשר לייבא קבצים שהורדו ידנית בדפדפן");
});
$("#engPage").addEventListener("click", () => invoke("open_url", { url: "https://github.com/ggml-org/llama.cpp/releases/latest" }).catch((e) => toast(e, true)));
$("#engImport").addEventListener("click", async () => {
  if (S.busy) return;
  const path = await open({ multiple: false, filters: [{ name: "חבילת מנוע (zip)", extensions: ["zip"] }] });
  if (!path) return;
  S.busy = true;
  setProg("#engProg", "מחלץ את המנוע…", 0, 0);
  try { await invoke("import_engine_zip", { path }); toast("המנוע יובא בהצלחה"); } catch (e) { toast(e, true); }
  hideProg("#engProg");
  S.busy = false;
  refresh();
});
$("#modImport").addEventListener("click", async () => {
  if (S.busy) return;
  const path = await open({ multiple: false, filters: [{ name: "מודל GGUF", extensions: ["gguf"] }] });
  if (!path) return;
  S.busy = true;
  setProg("#modProg", "מעתיק את המודל לתיקיית התוכנה… (יכול לקחת דקה)", 0, 0);
  try { await invoke("import_model_file", { path }); toast("המודל יובא בהצלחה. אפשר לטעון אותו מהרשימה"); } catch (e) { toast(e, true); }
  hideProg("#modProg");
  S.busy = false;
  refresh();
});

applyPrefs();
renderHist();
refresh();
checkUpdate();
