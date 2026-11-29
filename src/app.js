const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { open, save } = window.__TAURI__.dialog;

const $ = (s) => document.querySelector(s);
const S = { status: null, ctx: 8192, running: false, cancel: false, repo: "", busy: false };

// ---------- עזרים ----------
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
  toastTimer = setTimeout(() => t.classList.add("hidden"), isErr ? 9000 : 3500);
}

function setProg(box, text, done, total) {
  const el = $(box);
  el.classList.remove("hidden");
  const bar = el.querySelector(".bar");
  bar.classList.toggle("indet", !total);
  el.querySelector("i").style.width = total ? Math.min(100, (done / total) * 100) + "%" : "";
  el.querySelector("span").textContent = text;
}
const hideProg = (box) => $(box).classList.add("hidden");

// ---------- טאבים ----------
function showTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "tab-" + name));
}
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
$("#goModels").addEventListener("click", () => showTab("models"));

// ---------- סטטוס ----------
async function refresh() {
  const st = await invoke("get_status");
  S.status = st;
  const pill = $("#pill");
  if (st.server_running && st.loaded_model) {
    pill.className = "pill on";
    pill.textContent = "טעון: " + st.loaded_model.replace(/\.gguf$/i, "");
  } else {
    pill.className = "pill off";
    pill.textContent = "אין מודל טעון";
  }
  $("#banner").classList.toggle("hidden", st.server_running);
  $("#engState").textContent = st.engine_installed ? "המנוע מותקן" : "המנוע עדיין לא מותקן";
  $("#engBtn").textContent = st.engine_installed ? "עדכן מנוע" : "הורד והתקן מנוע";
  $("#dataDir").textContent = "תיקיית נתונים: " + st.data_dir;
  $("#unloadBtn").classList.toggle("hidden", !st.server_running);
  renderLocal();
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
    ul.append(
      h("li", { class: loaded ? "sel" : "" },
        h("span", { class: "name", title: m.name }, m.name),
        h("span", { class: "meta" }, fmt(m.size)),
        h("span", { class: "acts" },
          h("button", { class: "primary", disabled: S.busy ? "" : null, onclick: () => loadModel(m.name) }, loaded ? "טען מחדש" : "טען"),
          h("button", { class: "danger", onclick: () => removeModel(m.name) }, "מחק"))
      )
    );
  }
}

// ---------- התקדמות הורדות ----------
listen("progress", (ev) => {
  const p = ev.payload;
  const box = p.id === "engine" ? "#engProg" : "#modProg";
  const txt = p.total ? `${p.phase}: ${fmt(p.downloaded)} / ${fmt(p.total)}` : p.phase;
  setProg(box, txt, p.downloaded, p.total);
});

// ---------- מנוע ----------
$("#engBtn").addEventListener("click", async () => {
  $("#engBtn").disabled = true;
  setProg("#engProg", "מתחיל…", 0, 0);
  try {
    const tag = await invoke("install_engine", { variant: $("#variant").value });
    toast("המנוע הותקן (" + tag + ")");
  } catch (e) {
    toast(e, true);
  }
  hideProg("#engProg");
  $("#engBtn").disabled = false;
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
          h("span", { class: "meta" }, "↓ " + (r.downloads ?? 0).toLocaleString()))
      );
    }
  } catch (e) {
    ul.replaceChildren();
    toast(e, true);
  }
}
$("#searchBtn").addEventListener("click", search);
$("#q").addEventListener("keydown", (e) => e.key === "Enter" && search());
$("#presetBtn").addEventListener("click", () => openRepo("dicta-il/DictaLM-3.0-Nemotron-12B-Instruct-GGUF"));

async function openRepo(repo) {
  S.repo = repo;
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
          h("span", { class: "meta" }, fmt(f.size)),
          h("span", { class: "acts" },
            h("button", { class: "primary", onclick: () => downloadModel(repo, f.name) }, "הורד")))
      );
    }
  } catch (e) {
    ul.replaceChildren();
    toast(e, true);
  }
}

async function downloadModel(repo, file) {
  if (S.busy) return;
  S.busy = true;
  setProg("#modProg", "מתחיל…", 0, 0);
  try {
    await invoke("download_model", { repo, file });
    toast("המודל הורד. אפשר לטעון אותו מהרשימה למטה");
  } catch (e) {
    toast(e, true);
  }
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

async function loadModel(name) {
  if (S.busy) return;
  S.busy = true;
  renderLocal();
  const ctx = +$("#ctx").value;
  $("#pill").className = "pill off";
  $("#pill").textContent = "טוען מודל… (יכול לקחת דקה)";
  try {
    await invoke("start_server", { model: name, ctx, gpuLayers: +$("#ngl").value });
    S.ctx = ctx;
    toast("המודל נטען ומוכן לסיכום");
  } catch (e) {
    toast(e, true);
  }
  S.busy = false;
  refresh();
}
$("#unloadBtn").addEventListener("click", async () => { await invoke("stop_server"); refresh(); });

// ---------- מסמך ----------
function updateCount() {
  $("#docCount").textContent = $("#docText").value.length.toLocaleString() + " תווים";
}
$("#docText").addEventListener("input", updateCount);

$("#pickFile").addEventListener("click", async () => {
  try {
    const path = await open({
      multiple: false,
      filters: [{ name: "מסמכים", extensions: ["docx", "txt", "md"] }],
    });
    if (!path) return;
    const text = await invoke("read_document", { path });
    $("#docText").value = text.replace(/\n{3,}/g, "\n\n").trim();
    $("#fileInfo").textContent = String(path).split(/[\\/]/).pop();
    updateCount();
  } catch (e) {
    toast(e, true);
  }
});

// ---------- סיכום (Map-Reduce) ----------
const LEN = {
  short: { ins: "הסיכום יהיה קצר: עד 5 משפטים.", tok: 500 },
  medium: { ins: "הסיכום יהיה באורך בינוני: כ-10 משפטים.", tok: 1000 },
  long: { ins: "הסיכום יהיה מפורט ויכסה את כל הנושאים החשובים.", tok: 2000 },
};
const STYLE = {
  paragraph: "כתוב בפסקאות רציפות.",
  bullets: "כתוב כרשימת נקודות.",
  key: "כתוב כרשימת נקודות מפתח, לכל נקודה כותרת קצרה ואחריה הסבר.",
  actions: "הצג רק משימות לביצוע, החלטות שהתקבלו ונושאים פתוחים, ברשימה.",
};
const SYSTEM =
  "אתה עוזר מקצועי המסכם מסמכים בעברית. היצמד לתוכן המסמך בלבד, אל תמציא עובדות, ושמור על שמות, מספרים ותאריכים בדיוק כפי שהם.";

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

async function summarize() {
  const text = $("#docText").value.trim();
  if (!text) return toast("אין טקסט לסיכום", true);
  if (!S.status?.server_running) return toast("קודם צריך לטעון מודל", true);

  const len = LEN[$("#optLen").value];
  const style = STYLE[$("#optStyle").value];
  const focus = $("#optFocus").value.trim();
  const finalRules = `${len.ins} ${style}${focus ? " שים דגש מיוחד על: " + focus + "." : ""}`;

  // מספר התווים שנכנס בחלון ההקשר (עברית ≈ 1.8 תווים לטוקן, בזהירות)
  const chunkChars = Math.max(3000, Math.floor((S.ctx - 1800 - len.tok) * 1.8));

  S.running = true; S.cancel = false;
  $("#runBtn").disabled = true;
  $("#stopBtn").classList.remove("hidden");
  $("#copyBtn").disabled = $("#saveBtn").disabled = true;
  $("#out").textContent = "";

  try {
    let work = text;
    let round = 0;
    while (work.length > chunkChars && round < 4) {
      round++;
      const chunks = splitChunks(work, chunkChars);
      const partial = [];
      for (let i = 0; i < chunks.length; i++) {
        check();
        setProg("#sumProg", `סבב ${round}: מסכם חלק ${i + 1} מתוך ${chunks.length}`, i, chunks.length + 1);
        const r = await invoke("chat", {
          system: SYSTEM,
          user: `סכם בקצרה ובדיוק את קטע המסמך הבא (חלק ${i + 1} מתוך ${chunks.length}). שמור על כל העובדות, השמות והמספרים החשובים.\n\n${chunks[i]}`,
          maxTokens: 700,
        });
        partial.push(r);
      }
      work = partial.join("\n\n");
    }

    check();
    setProg("#sumProg", "מנסח את הסיכום הסופי…", 0, 0);
    const final = await invoke("chat", {
      system: SYSTEM,
      user:
        (round > 0
          ? "להלן סיכומי ביניים של חלקים שונים ממסמך אחד. אחד אותם לסיכום אחד קוהרנטי, ללא כפילויות. "
          : "סכם את המסמך הבא. ") +
        finalRules +
        "\n\n" + work,
      maxTokens: len.tok,
    });
    $("#out").textContent = final;
    $("#copyBtn").disabled = $("#saveBtn").disabled = !final;
  } catch (e) {
    if (String(e).includes("__cancel__") || String(e.message || "").includes("__cancel__")) toast("הסיכום הופסק");
    else toast(e, true);
  }
  hideProg("#sumProg");
  S.running = false;
  $("#runBtn").disabled = false;
  $("#stopBtn").classList.add("hidden");
}

$("#runBtn").addEventListener("click", summarize);
$("#stopBtn").addEventListener("click", () => { S.cancel = true; toast("עוצר בסיום השלב הנוכחי…"); });

$("#copyBtn").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#out").textContent);
  toast("הועתק");
});
$("#saveBtn").addEventListener("click", async () => {
  try {
    const path = await save({ defaultPath: "סיכום.txt", filters: [{ name: "טקסט", extensions: ["txt"] }] });
    if (!path) return;
    await invoke("save_text", { path, content: $("#out").textContent });
    toast("נשמר");
  } catch (e) {
    toast(e, true);
  }
});

refresh();
