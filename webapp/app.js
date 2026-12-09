/* ═══════════════════════════════════════════════════════════════════
   Epistylion Console — app.js
   Vanilla JS, no dependencies.
═══════════════════════════════════════════════════════════════════ */

"use strict";

// ── Config ────────────────────────────────────────────────────────
const DEFAULT_CFG = {
  url: "",
  key: "",
  model: "local-model",
  refresh: 10,
  llm_url: "",
  llm_model: "",
  llm_key: "",
  max_steps: 20,
};

// ── DIAGNOSTIC LOGS (temporanei) ─────────────────────────────────
console.log("[EPISTYLION] app.js caricato. readyState:", document.readyState);
console.log("[EPISTYLION] location:", location.href);
console.log(
  "[EPISTYLION] style.css caricato?",
  [...document.styleSheets].map((s) => s.href),
);

let cfg;
try {
  cfg = {
    ...DEFAULT_CFG,
    ...JSON.parse(localStorage.getItem("epistylion_cfg") || "{}"),
  };
} catch (e) {
  console.error("[EPISTYLION] localStorage 'epistylion_cfg' CORROTTO:", e);
  cfg = { ...DEFAULT_CFG };
}

function saveCfg() {
  localStorage.setItem("epistylion_cfg", JSON.stringify(cfg));
}

// ── Disabled tools ─────────────────────────────────────────────────
// Persisted as a JSON array in localStorage; used to exclude tools
// from the function-call array sent to the LLM on every request.
let disabledTools;
try {
  disabledTools = new Set(
    JSON.parse(localStorage.getItem("epistylion_disabled_tools") || "[]"),
  );
} catch (e) {
  console.error(
    "[EPISTYLION] localStorage 'epistylion_disabled_tools' CORROTTO:",
    e,
  );
  disabledTools = new Set();
}
function saveDisabledTools() {
  localStorage.setItem(
    "epistylion_disabled_tools",
    JSON.stringify([...disabledTools]),
  );
}
function isToolEnabled(name) {
  return !disabledTools.has(name);
}

// ── API helpers ───────────────────────────────────────────────────
async function apiFetch(path, opts = {}) {
  const headers = { "Content-Type": "application/json" };
  if (cfg.key) headers["X-Api-Key"] = cfg.key;
  const res = await fetch(cfg.url + path, { headers, ...opts });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// ── Toast ─────────────────────────────────────────────────────────
function toast(msg, type = "info", ms = 3000) {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById("toast-container").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

// ── Tabs ──────────────────────────────────────────────────────────
function switchTab(id) {
  document
    .querySelectorAll(".nav-btn")
    .forEach((b) => b.classList.toggle("active", b.dataset.tab === id));
  document
    .querySelectorAll(".tab")
    .forEach((t) => t.classList.toggle("active", t.id === `tab-${id}`));
  if (id === "metrics") loadMetrics();
  if (id === "tools") loadTools();
  if (id === "chat") loadSkills();
}

function initTabs() {
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
}

// ── Status strip ──────────────────────────────────────────────────
function setStatus(state, label) {
  const dot = document.getElementById("status-dot");
  const lbl = document.getElementById("status-label");
  const url = document.getElementById("status-url");
  dot.className =
    { ok: "dot-ok", err: "dot-err", warn: "dot-warn" }[state] ?? "dot-unknown";
  lbl.textContent = label;
  url.textContent = cfg.url || "—";
}

// ── Helpers ───────────────────────────────────────────────────────
function normalizeUrl(url) {
  // Ensure URL has a protocol (http:// or https://)
  if (!url) return "";
  url = url.trim().replace(/\/$/, "");
  if (!/^https?:\/\//i.test(url)) {
    url = "http://" + url;
  }
  return url;
}

function fmt(n) {
  if (n == null || n === -1) return "—";
  if (n >= 3600)
    return `${Math.floor(n / 3600)}h ${Math.floor((n % 3600) / 60)}m`;
  if (n >= 60) return `${Math.floor(n / 60)}m ${Math.floor(n % 60)}s`;
  return `${Math.round(n)}s`;
}

function fmtMs(n) {
  if (n == null || n <= 0) return "—";
  return `${n.toFixed(1)} ms`;
}

function el(id) {
  return document.getElementById(id);
}

// ══════════════════════════════════════════════════════════════════
// DASHBOARD
// ══════════════════════════════════════════════════════════════════

let dashRefreshTimer = null;

async function loadDashboard() {
  const btn = el("refresh-btn");
  btn.classList.add("spinning");

  try {
    const [health, status] = await Promise.all([
      apiFetch("/health"),
      apiFetch("/v1/status"),
    ]);

    const isOk = health.status === "ok";
    setStatus(isOk ? "ok" : "warn", health.status.toUpperCase());

    el("kpi-status-val").textContent = health.status.toUpperCase();
    el("kpi-status-val").style.color = isOk ? "var(--green)" : "var(--amber)";
    el("kpi-uptime-val").textContent = fmt(status.uptime_s);
    el("kpi-tools-val").textContent = status.total_tools ?? "—";
    el("kpi-servers-val").textContent =
      `${health.servers_connected}/${health.servers_total}`;

    el("llm-url").textContent = cfg.url ? cfg.url : status.llm_backend || "—";
    el("dashboard-llm-url").textContent = cfg.llm_url ? cfg.llm_url : status.llm_backend || "—";
    el("llm-model").textContent = cfg.llm_model
      ? cfg.llm_model
      : status.llm_model || "—";
    el("llm-steps").textContent = cfg.max_steps
      ? cfg.max_steps
      : (status.max_steps ?? "—");
    el("llm-auth").textContent = cfg.llm_key
      ? "✓ enabled"
      : status.auth_enabled
        ? "✓ enabled"
        : "✗ disabled";
    el("llm-rl").textContent = status.rate_limit_rpm
      ? `${status.rate_limit_rpm} req/min`
      : "disabled";

    // skills
    const skillsEl = el("llm-skills");
    if (status.skills && status.skills.length) {
      skillsEl.innerHTML = status.skills
        .map(
          (s) =>
            `<span class="tool-tag" style="color:var(--amber)">${s}</span>`,
        )
        .join(" ");
    } else {
      skillsEl.textContent = "—";
    }
    // refresh skill selector with latest list
    if (status.skills) {
      const sel = el("skill-select");
      const current = sel.value;
      sel.innerHTML = '<option value="">none</option>';
      for (const name of status.skills) {
        const opt = document.createElement("option");
        opt.value = name;
        opt.textContent = name;
        sel.appendChild(opt);
      }
      if (current && status.skills.includes(current)) sel.value = current;
    }

    const servers = status.servers || {};
    const listEl = el("servers-list");
    listEl.innerHTML = "";

    if (!Object.keys(servers).length) {
      listEl.innerHTML = '<div class="empty-state">No servers connected</div>';
    } else {
      for (const [name, info] of Object.entries(servers)) {
        const row = document.createElement("div");
        row.className = "server-row";
        const tags = (info.tools || [])
          .slice(0, 8)
          .map((t) => `<span class="tool-tag">${t}</span>`)
          .join("");
        const more =
          info.tool_count > 8
            ? `<span class="tool-tag">+${info.tool_count - 8} more</span>`
            : "";
        row.innerHTML = `
          <div class="dot-${info.connected ? "ok" : "err"}" style="flex-shrink:0"></div>
          <div style="flex:1">
            <div class="server-name">${name}</div>
            <div class="server-tools-list">${tags}${more}</div>
          </div>
          <span class="server-tool-count">${info.tool_count} tools</span>
        `;
        listEl.appendChild(row);
      }
    }

    el("last-refresh").textContent =
      "Updated " + new Date().toLocaleTimeString();
  } catch (e) {
    setStatus("err", "Unreachable");
    toast(`${e.message}`, "err");
  } finally {
    btn.classList.remove("spinning");
  }
}

function initDashboard() {
  el("refresh-btn").addEventListener("click", loadDashboard);

  el("auto-refresh-toggle").addEventListener("change", (e) => {
    clearInterval(dashRefreshTimer);
    if (e.target.checked) {
      dashRefreshTimer = setInterval(loadDashboard, cfg.refresh * 1000);
    }
  });

  if (cfg.url) loadDashboard();
}

// ══════════════════════════════════════════════════════════════════
// CHAT
// ══════════════════════════════════════════════════════════════════

let chatHistory = [];

function appendMsg(role, content, streaming = false, skillUsed = "") {
  const wrap = el("chat-messages");
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  const labels = {
    user: "You",
    assistant: "Assistant",
    tool: "Tool",
    error: "Error",
  };
  const skillBadge =
    role === "assistant" && skillUsed
      ? `<span class="skill-badge">⬡ ${skillUsed}</span>`
      : "";
  div.innerHTML = `
    <div class="msg-role">${labels[role] ?? role}${skillBadge}</div>
    <div class="msg-body${role === "assistant" ? " md" : ""}${streaming ? " typing-cursor" : ""}">${role === "assistant" ? renderMd(content) : escHtml(content)}</div>
  `;
  wrap.appendChild(div);
  wrap.scrollTop = wrap.scrollHeight;
  return div.querySelector(".msg-body");
}

// ── Markdown renderer (vanilla, sicuro: tutto l'input viene escapato) ──
function mdEsc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function mdInline(s) {
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0001${codes.length - 1}\u0001`;
  });
  s = s.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  s = s.replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, (m, a, b) => `<strong>${a || b}</strong>`);
  s = s.replace(/(^|[^*])\*([^*\s][^*\n]*?)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^\w])_([^_\s][^_\n]*?)_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  return s.replace(/\u0001(\d+)\u0001/g, (_, i) => `<code>${codes[i]}</code>`);
}

function mdList(items) {
  let html = "";
  const stack = [];
  for (const it of items) {
    while (stack.length && it.indent < stack[stack.length - 1].indent) {
      html += `</li></${stack.pop().type}>`;
    }
    const top = stack[stack.length - 1];
    if (!top || it.indent > top.indent) {
      html += `<${it.type}><li>`;
      stack.push({ indent: it.indent, type: it.type });
    } else {
      html += "</li><li>";
    }
    html += mdInline(it.text);
  }
  while (stack.length) html += `</li></${stack.pop().type}>`;
  return html;
}

function mdTableCells(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

function renderMd(src) {
  const codeBlocks = [];
  let text = String(src).replace(/\r\n/g, "\n");

  // blocchi di codice (anche non ancora chiusi, durante lo streaming)
  text = text.replace(/```([\w+#.-]*)[^\n]*\n([\s\S]*?)(```|$)/g, (_, lang, code) => {
    codeBlocks.push(
      `<pre class="md-code"><div class="md-code-head"><span>${mdEsc(lang || "code")}</span>` +
        `<button type="button" class="md-copy">Copy</button></div>` +
        `<code>${mdEsc(code.replace(/\n$/, ""))}</code></pre>`,
    );
    return `\n\u0000${codeBlocks.length - 1}\u0000\n`;
  });

  const lines = mdEsc(text).split("\n");
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(mdInline).join("<br>")}</p>`);
    para = [];
  };

  const listRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const sepRe = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!line.trim()) { flush(); continue; }

    let m;
    if ((m = line.match(/^\u0000(\d+)\u0000$/))) {
      flush(); out.push(codeBlocks[m[1]]); continue;
    }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flush(); out.push(`<h${m[1].length}>${mdInline(m[2])}</h${m[1].length}>`); continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush(); out.push("<hr>"); continue;
    }
    if (/^\s*&gt;/.test(line)) {
      flush();
      const q = [];
      while (i < lines.length && /^\s*&gt;/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*&gt;\s?/, ""));
        i++;
      }
      i--;
      out.push(`<blockquote>${q.map(mdInline).join("<br>")}</blockquote>`);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && sepRe.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      flush();
      const head = mdTableCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(mdTableCells(lines[i]));
        i++;
      }
      i--;
      out.push(
        `<div class="md-table-wrap"><table><thead><tr>${head.map((c) => `<th>${mdInline(c)}</th>`).join("")}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${mdInline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`,
      );
      continue;
    }
    if ((m = line.match(listRe))) {
      flush();
      const items = [];
      while (i < lines.length && (m = lines[i].match(listRe))) {
        items.push({
          indent: m[1].replace(/\t/g, "    ").length,
          type: /\d/.test(m[2]) ? "ol" : "ul",
          text: m[3],
        });
        i++;
      }
      i--;
      out.push(mdList(items));
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join("");
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

// ── Thought helpers ───────────────────────────────────────────────
// Separa <think>…</think> (anche non chiuso, in streaming) dalla risposta.
function splitThink(text) {
  let thought = "";
  let answer = String(text);
  const re = /<think>([\s\S]*?)(<\/think>|$)/gi;
  answer = answer.replace(re, (_, t) => {
    thought += (thought ? "\n" : "") + t.trim();
    return "";
  });
  return { thought, answer: answer.trim() };
}

// Crea (una sola volta) il blocco <details> del thought sopra il body.
function ensureThoughtEl(bodyEl) {
  const msg = bodyEl.parentElement;
  let pre = msg.querySelector(".thought-body");
  if (!pre) {
    const d = document.createElement("details");
    d.className = "thought";
    d.innerHTML = "<summary>Thought</summary><div class=\"thought-body\"></div>";
    msg.insertBefore(d, bodyEl);
    pre = d.querySelector(".thought-body");
  }
  return pre;
}

function renderThought(bodyEl, thought) {
  if (!thought || !el("show-thought-toggle").checked) return;
  ensureThoughtEl(bodyEl).textContent = thought;
}

// ── Saved system prompts ──────────────────────────────────────────
let savedPrompts = [];
try {
  savedPrompts = JSON.parse(localStorage.getItem("epistylion_prompts") || "[]");
} catch {
  savedPrompts = [];
}
function persistPrompts() {
  localStorage.setItem("epistylion_prompts", JSON.stringify(savedPrompts));
}
function loadChatPrefs() {
  try {
    return JSON.parse(localStorage.getItem("epistylion_chatprefs") || "{}");
  } catch {
    return {};
  }
}
function saveChatPrefs() {
  localStorage.setItem(
    "epistylion_chatprefs",
    JSON.stringify({
      prompt: el("prompt-select").value,
      text: el("system-prompt").value,
      think: el("think-level").value,
      show: el("show-thought-toggle").checked,
    }),
  );
}
function renderPromptSelect(selected = "") {
  const sel = el("prompt-select");
  sel.innerHTML = '<option value="">— custom —</option>';
  for (const p of savedPrompts) {
    const o = document.createElement("option");
    o.value = p.name;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  sel.value = savedPrompts.some((p) => p.name === selected) ? selected : "";
}

async function sendChat() {
  const input = el("chat-input");
  const sendBtn = el("chat-send-btn");
  const text = input.value.trim();
  if (!text) return;

  const useStream = el("stream-toggle").checked;
  const sysPrompt = el("system-prompt").value.trim();
  const activeSkill = el("skill-select").value;

  input.value = "";
  sendBtn.disabled = true;
  el("send-label").textContent = "Sending…";

  appendMsg("user", text);
  chatHistory.push({ role: "user", content: text });

  const messages = [];
  if (sysPrompt) messages.push({ role: "system", content: sysPrompt });
  messages.push(...chatHistory);

  const payload = {
    model: cfg.model,
    messages,
    stream: useStream,
    max_steps: cfg.max_steps,
  };
  if (activeSkill) payload.skill = activeSkill;
  // Always send current disabled set (empty array = no filter; server must handle both)
  payload.disabled_tools = [...disabledTools];
  const think = el("think-level").value;
  if (think) {
    payload.reasoning_effort = think; // OpenAI-style
    payload.reasoning = { effort: think }; // OpenRouter-style
  }
  // Send current LLM base_url so server can update if it drifts from env var
  if (cfg.llm_url) payload.base_url = cfg.llm_url;

  const body = JSON.stringify(payload);
  const headers = { "Content-Type": "application/json" };
  if (cfg.key) headers["X-Api-Key"] = cfg.key;

  try {
    const chatUrl = cfg.url + "/v1/chat/completions";
    console.log("[EPISTYLION] POST →", chatUrl);
    console.log("[EPISTYLION] cfg.url =", JSON.stringify(cfg.url));
    if (useStream) {
      const resp = await fetch(chatUrl, {
        method: "POST",
        headers,
        body,
      });
      if (!resp.ok) throw new Error(`${resp.status} ${resp.statusText}`);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let bodyEl = null,
        fullText = "",
        fullThought = "",
        histAnswer = "",
        buf = "";

      const startBubble = () => {
        bodyEl = appendMsg("assistant", "", true, activeSkill);
        fullText = "";
        fullThought = "";
      };
      const endBubble = () => {
        if (!bodyEl) return;
        bodyEl.classList.remove("typing-cursor");
        const { thought, answer } = splitThink(fullText);
        if (answer) histAnswer += (histAnswer ? "\n\n" : "") + answer;
        if (!answer && !thought && !fullThought) bodyEl.parentElement.remove();
        bodyEl = null;
      };
      const paint = () => {
        const { thought, answer } = splitThink(fullText);
        bodyEl.innerHTML = renderMd(answer);
        bodyEl.classList.add("typing-cursor");
        renderThought(bodyEl, [fullThought, thought].filter(Boolean).join("\n"));
        el("chat-messages").scrollTop = 99999;
      };

      startBubble();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();
          if (data === "[DONE]") break;
          try {
            const chunk = JSON.parse(data);
            if (chunk.error) throw new Error(chunk.error.message);
            if (chunk._mcp_tool) {
              // un tool è stato eseguito: chiudo la bolla, mostro il tool
              endBubble();
              const t = chunk._mcp_tool;
              appendMsg(
                "tool",
                `${t.tool}(${JSON.stringify(t.args).slice(0, 120)}) → ${String(t.result).slice(0, 200)}`,
              );
              continue;
            }
            const d = chunk.choices?.[0]?.delta || {};
            const txt = d.content || "";
            const th = d.reasoning_content || d.reasoning || "";
            if (!txt && !th) continue;
            if (!bodyEl) startBubble();
            fullText += txt;
            fullThought += th;
            paint();
          } catch (err) {
            if (err instanceof SyntaxError) continue;
            throw err;
          }
        }
      }
      endBubble();
      if (histAnswer) chatHistory.push({ role: "assistant", content: histAnswer });
    } else {
      const resp = await fetch(cfg.url + "/v1/chat/completions", {
        method: "POST",
        headers,
        body,
      });
      const data = await resp.json();
      if (data.error) throw new Error(data.error.message);
      const m = data.choices?.[0]?.message || {};
      const { thought, answer } = splitThink(m.content || "");
      const bodyEl = appendMsg("assistant", answer, false, activeSkill);
      renderThought(
        bodyEl,
        [m.reasoning_content || m.reasoning || data._reasoning, thought]
          .filter(Boolean)
          .join("\n"),
      );
      chatHistory.push({ role: "assistant", content: answer });
      if (data._mcp_tool_calls?.length) {
        for (const tc of data._mcp_tool_calls) {
          appendMsg(
            "tool",
            `${tc.tool}(${JSON.stringify(tc.args).slice(0, 120)}) → ${String(tc.result).slice(0, 200)}`,
          );
        }
      }
    }
  } catch (e) {
    appendMsg("error", e.message);
  } finally {
    sendBtn.disabled = false;
    el("send-label").textContent = "Send";
    input.focus();
  }
}

async function loadSkills() {
  try {
    const data = await apiFetch("/v1/skills");
    const skills = data.skills || [];
    const sel = el("skill-select");
    // preserve current selection
    const current = sel.value;
    // rebuild options
    sel.innerHTML = '<option value="">none</option>';
    for (const name of skills) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      sel.appendChild(opt);
    }
    if (current && skills.includes(current)) sel.value = current;
    sel.title = skills.length
      ? "Active skill"
      : "Nessuna skill trovata sul server (cartella skills/ con */SKILL.md, o EPISTYLION_SKILLS_DIR)";
  } catch (e) {
    el("skill-select").title = `Skills non caricate: ${e.message}`;
    // /v1/skills not available yet — leave selector with only "none"
  }
}

function initChat() {
  el("chat-send-btn").addEventListener("click", sendChat);
  el("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendChat();
  });
  el("clear-chat-btn").addEventListener("click", () => {
    chatHistory = [];
    el("chat-messages").innerHTML = "";
    toast("Conversation cleared", "info", 1500);
  });
  loadSkills();

  // pulsante Copy sui blocchi di codice
  el("chat-messages").addEventListener("click", (e) => {
    const btn = e.target.closest(".md-copy");
    if (!btn) return;
    const code = btn.closest("pre").querySelector("code").textContent;
    navigator.clipboard.writeText(code).then(() => {
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = "Copy"), 1200);
    });
  });

  // system prompts salvabili + livello thought
  const prefs = loadChatPrefs();
  renderPromptSelect(prefs.prompt || "");
  el("system-prompt").value = prefs.text || "";
  el("think-level").value = prefs.think || "";
  el("show-thought-toggle").checked = prefs.show !== false;

  el("prompt-select").addEventListener("change", () => {
    const p = savedPrompts.find((x) => x.name === el("prompt-select").value);
    if (p) el("system-prompt").value = p.text;
    saveChatPrefs();
  });
  el("system-prompt").addEventListener("input", saveChatPrefs);
  el("think-level").addEventListener("change", saveChatPrefs);
  el("show-thought-toggle").addEventListener("change", saveChatPrefs);

  el("prompt-save-btn").addEventListener("click", () => {
    const text = el("system-prompt").value.trim();
    if (!text) return toast("Prompt vuoto", "err", 1800);
    let name = el("prompt-select").value;
    if (!name) {
      name = (window.prompt("Nome del system prompt:") || "").trim();
      if (!name) return;
    }
    const i = savedPrompts.findIndex((x) => x.name === name);
    if (i >= 0) savedPrompts[i].text = text;
    else savedPrompts.push({ name, text });
    persistPrompts();
    renderPromptSelect(name);
    saveChatPrefs();
    toast(`Prompt "${name}" salvato`, "info", 1500);
  });

  el("prompt-del-btn").addEventListener("click", () => {
    const name = el("prompt-select").value;
    if (!name) return toast("Seleziona un prompt salvato", "err", 1800);
    if (!window.confirm(`Eliminare "${name}"?`)) return;
    savedPrompts = savedPrompts.filter((x) => x.name !== name);
    persistPrompts();
    renderPromptSelect("");
    saveChatPrefs();
    toast("Prompt eliminato", "info", 1500);
  });

  el("skill-select").addEventListener("change", () => {
    el("skill-select").classList.toggle(
      "has-skill",
      !!el("skill-select").value,
    );
  });
}

// ══════════════════════════════════════════════════════════════════
// TOOLS
// ══════════════════════════════════════════════════════════════════

let allTools = [],
  activeServer = "all",
  byServerMap = {};

async function loadTools() {
  const qualified = el("qualified-toggle").checked;
  try {
    const data = await apiFetch(
      `/v1/tools${qualified ? "?qualified=true" : ""}`,
    );
    allTools = data.tools || [];
    byServerMap = data.by_server || {};
    buildServerTabs(byServerMap);
    renderTools(allTools);
  } catch (e) {
    toast(`Tools error: ${e.message}`, "err");
    el("tools-grid").innerHTML =
      '<div class="empty-state">Failed to load tools</div>';
  }
}

// ── server-level helpers ──────────────────────────────────────────

function _toolsOfServer(serverName) {
  // by_server contains tool name arrays
  return byServerMap[serverName] || [];
}

function _isServerFullyDisabled(serverName) {
  const tools = _toolsOfServer(serverName);
  return tools.length > 0 && tools.every((n) => disabledTools.has(n));
}

function _setServerDisabled(serverName, disable) {
  for (const name of _toolsOfServer(serverName)) {
    if (disable) disabledTools.add(name);
    else disabledTools.delete(name);
  }
  saveDisabledTools();
}

// ── disabled badge (shown in Tools header) ────────────────────────

function _updateDisabledBadge() {
  let badge = el("tools-disabled-badge");
  if (!badge) {
    badge = document.createElement("span");
    badge.id = "tools-disabled-badge";
    badge.className = "disabled-badge";
    const hdr = document.querySelector("#tab-tools .header-actions");
    if (hdr) hdr.prepend(badge);
  }
  const count = disabledTools.size;
  badge.textContent = `${count} disabled`;
  badge.style.display = count ? "" : "none";

  // keep server tab toggles in sync when individual cards changed
  document.querySelectorAll(".srv-toggle-inp").forEach((inp) => {
    const s = inp.dataset.server;
    const dis = _isServerFullyDisabled(s);
    inp.checked = !dis;
    const pill = inp.closest(".server-tab-wrap");
    if (pill) pill.classList.toggle("all-disabled", dis);
  });
}

// ── server tabs ───────────────────────────────────────────────────

function buildServerTabs(byServer) {
  const container = el("tools-server-tabs");
  container.innerHTML = "";

  for (const s of ["all", ...Object.keys(byServer)]) {
    const isAll = s === "all";
    const count = isAll ? allTools.length : (byServer[s] || []).length;
    const fullyD = !isAll && _isServerFullyDisabled(s);

    if (isAll) {
      // plain pill, no toggle
      const btn = document.createElement("button");
      btn.className = `server-tab-btn${s === activeServer ? " active" : ""}`;
      btn.textContent = `All (${count})`;
      btn.addEventListener("click", () => {
        activeServer = s;
        document
          .querySelectorAll(".server-tab-btn")
          .forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        filterTools();
      });
      container.appendChild(btn);
      continue;
    }

    // server pill = [filter btn] + [enable toggle]
    const wrap = document.createElement("div");
    wrap.className = `server-tab-wrap${fullyD ? " all-disabled" : ""}`;

    const btn = document.createElement("button");
    btn.className = `server-tab-btn${s === activeServer ? " active" : ""}`;
    btn.textContent = `${s} (${count})`;
    btn.addEventListener("click", () => {
      activeServer = s;
      document
        .querySelectorAll(".server-tab-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      filterTools();
    });

    const tog = document.createElement("label");
    tog.className = "srv-toggle";
    tog.title = fullyD ? `Enable all ${s} tools` : `Disable all ${s} tools`;
    tog.addEventListener("click", (e) => e.stopPropagation());

    const inp = document.createElement("input");
    inp.type = "checkbox";
    inp.className = "srv-toggle-inp";
    inp.dataset.server = s;
    inp.checked = !fullyD;
    inp.addEventListener("change", (e) => {
      _setServerDisabled(s, !e.target.checked);
      _updateDisabledBadge();
      wrap.classList.toggle("all-disabled", !e.target.checked);
      tog.title = e.target.checked
        ? `Disable all ${s} tools`
        : `Enable all ${s} tools`;
      filterTools();
      toast(
        e.target.checked ? `${s}: tools enabled` : `${s}: tools disabled`,
        "info",
        1500,
      );
    });

    const track = document.createElement("span");
    track.className = "srv-toggle-track";

    tog.appendChild(inp);
    tog.appendChild(track);
    wrap.appendChild(btn);
    wrap.appendChild(tog);
    container.appendChild(wrap);
  }
}

function filterTools() {
  const query = el("tools-search").value.toLowerCase();
  const filtered = allTools.filter((t) => {
    const name = t.function?.name || "",
      desc = t.function?.description || "";
    const matchQ =
      !query ||
      name.toLowerCase().includes(query) ||
      desc.toLowerCase().includes(query);
    const matchSrv =
      activeServer === "all" ||
      name.startsWith(activeServer + "__") ||
      name.startsWith(activeServer + "_");
    return matchQ && matchSrv;
  });
  renderTools(filtered);
}

function renderTools(tools) {
  const grid = el("tools-grid");
  grid.innerHTML = "";
  if (!tools.length) {
    grid.innerHTML =
      '<div class="empty-state" style="grid-column:1/-1">No tools found</div>';
    return;
  }
  for (const t of tools) {
    const fn = t.function || {};
    const name = fn.name || "?";
    const desc = fn.description || "—";
    const props = fn.parameters?.properties || {};
    const req = fn.parameters?.required || [];
    const serverMatch = name.match(/^(.+?)__/);
    const serverLabel = serverMatch ? serverMatch[1] : "unknown";
    const enabled = isToolEnabled(name);

    const propRows = Object.entries(props)
      .map(
        ([k, v]) =>
          `<tr>
        <td style="padding:3px 0;color:var(--amber-bright);font-size:11px">${k}${req.includes(k) ? ' <span style="color:var(--red)">*</span>' : ""}</td>
        <td style="padding:3px 0 3px 12px;color:var(--muted-2);font-size:10px">${v.type || ""}${v.description ? " — " + v.description : ""}</td>
      </tr>`,
      )
      .join("");

    const card = document.createElement("div");
    card.className = `tool-card${enabled ? "" : " tool-disabled"}`;
    card.innerHTML = `
      <div class="tool-card-header">
        <div style="flex:1;min-width:0">
          <div class="tool-card-name">${name}</div>
          <div class="tool-card-server">${serverLabel}</div>
        </div>
        <label class="tool-card-toggle" title="${enabled ? "Enabled — click to disable" : "Disabled — click to enable"}">
          <input type="checkbox" ${enabled ? "checked" : ""} data-tool="${name}">
          <span class="tool-card-toggle-track"></span>
        </label>
        <span class="tool-card-chevron">▶</span>
      </div>
      <div class="tool-card-body">
        <div class="tool-desc">${desc}</div>
        ${
          propRows
            ? `<div style="font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin-bottom:6px">Parameters</div>
             <table style="width:100%;border-collapse:collapse">${propRows}</table>`
            : '<div class="tool-desc" style="font-size:11px">No parameters</div>'
        }
        <div class="tool-card-actions">
          <button class="btn-ghost copy-json-btn" style="font-size:10px">Copy JSON</button>
        </div>
      </div>
    `;

    const toggleLabel = card.querySelector(".tool-card-toggle");
    const toggleInput = card.querySelector(".tool-card-toggle input");

    toggleLabel.addEventListener("click", (e) => e.stopPropagation());
    toggleInput.addEventListener("change", (e) => {
      const on = e.target.checked;
      if (on) disabledTools.delete(name);
      else disabledTools.add(name);
      saveDisabledTools();
      card.classList.toggle("tool-disabled", !on);
      toggleLabel.title = on
        ? "Enabled — click to disable"
        : "Disabled — click to enable";
      _updateDisabledBadge();
    });

    card
      .querySelector(".tool-card-header")
      .addEventListener("click", () => card.classList.toggle("open"));
    card.querySelector(".copy-json-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      navigator.clipboard
        .writeText(JSON.stringify(t, null, 2))
        .then(() => toast(`Copied ${name}`, "ok", 1500));
    });
    grid.appendChild(card);
  }
  _updateDisabledBadge();
}

function initTools() {
  el("tools-search").addEventListener("input", filterTools);
  el("qualified-toggle").addEventListener("change", loadTools);
  el("reload-tools-btn").addEventListener("click", loadTools);
}

// ══════════════════════════════════════════════════════════════════
// METRICS + CHARTS
// ══════════════════════════════════════════════════════════════════

let metricsTimer = null;

async function loadMetrics() {
  try {
    const m = await apiFetch("/metrics");

    el("m-req-total").textContent = m.requests_total ?? "—";
    el("m-req-ok").textContent = m.requests_ok ?? "—";
    el("m-req-err").textContent = m.requests_error ?? "—";
    el("m-tool-total").textContent = m.tool_calls_total ?? "—";

    drawLatencyChart(
      el("chart-latency"),
      el("latency-legend"),
      m.latency_ms || {},
    );
    drawLatencyChart(
      el("chart-tool-latency"),
      el("tool-latency-legend"),
      m.tool_latency_ms || {},
    );
    drawBarChart(el("chart-by-path"), m.by_path || {}, "var(--blue)");
    drawBarChart(el("chart-by-tool"), m.by_tool || {}, "var(--amber)");

    const pillGrid = el("extra-metrics-grid");
    pillGrid.innerHTML = "";
    const extras = {
      "Stream requests": m.stream_requests,
      "Auth failures": m.requests_auth_fail,
      "Rate limited": m.requests_rate_limit,
      "Tool errors": m.tool_calls_error,
      Uptime: fmt(m.uptime_s),
    };
    for (const [k, v] of Object.entries(extras)) {
      const pill = document.createElement("div");
      pill.className = "metrics-pill";
      pill.innerHTML = `<span class="pill-key">${k}</span><span class="pill-val">${v ?? "—"}</span>`;
      pillGrid.appendChild(pill);
    }
  } catch (e) {
    toast(`Metrics error: ${e.message}`, "err");
  }
}

function drawLatencyChart(canvas, legendEl, data) {
  const keys = ["min", "p50", "p95", "p99", "max"];
  const colors = ["#4a566e", "#5b8dee", "#f0a000", "#ff4d4d", "#6a7a96"];
  const values = keys.map((k) => data[k] || 0);
  const maxVal = Math.max(...values, 1);
  const W = canvas.offsetWidth || 400,
    H = parseInt(canvas.getAttribute("height")) || 180;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, W, H);
  const barW = Math.floor((W - 60) / keys.length) - 8,
    padL = 40,
    padB = 28,
    chartH = H - padB - 10;

  ctx.strokeStyle = "#1f2638";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = 10 + chartH - (chartH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(W, y);
    ctx.stroke();
    ctx.fillStyle = "#4a566e";
    ctx.font = "9px IBM Plex Mono,monospace";
    ctx.textAlign = "right";
    ctx.fillText(fmtMs((maxVal * i) / 4), padL - 4, y + 3);
  }
  for (let i = 0; i < keys.length; i++) {
    const x = padL + i * (barW + 8) + 8,
      h = Math.max(2, (values[i] / maxVal) * chartH),
      y = 10 + chartH - h;
    ctx.fillStyle = colors[i] + "33";
    ctx.fillRect(x, y, barW, h);
    ctx.fillStyle = colors[i];
    ctx.fillRect(x, y, barW, 3);
    ctx.fillStyle = "#6a7a96";
    ctx.font = "9px IBM Plex Mono,monospace";
    ctx.textAlign = "center";
    ctx.fillText(keys[i], x + barW / 2, H - 8);
    if (values[i] > 0) {
      ctx.fillStyle = "#d8e0f0";
      ctx.font = "8px IBM Plex Mono,monospace";
      ctx.fillText(values[i].toFixed(0), x + barW / 2, y - 4);
    }
  }
  if (legendEl) {
    legendEl.innerHTML = keys
      .map(
        (k, i) =>
          `<div class="legend-item"><div class="legend-dot" style="background:${colors[i]}"></div><span>${k}: ${fmtMs(values[i])}</span></div>`,
      )
      .join("");
  }
}

function drawBarChart(canvas, data, color = "var(--amber)") {
  const entries = Object.entries(data)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12);
  const W = canvas.offsetWidth || 400,
    H = parseInt(canvas.getAttribute("height")) || 200;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, W, H);
  if (!entries.length) {
    ctx.fillStyle = "#4a566e";
    ctx.font = "12px IBM Plex Mono,monospace";
    ctx.textAlign = "center";
    ctx.fillText("No data", W / 2, H / 2);
    return;
  }
  const maxVal = Math.max(...entries.map((e) => e[1]), 1);
  const barH = Math.floor((H - 20) / entries.length) - 4;
  const padL = Math.min(160, W * 0.4),
    chartW = W - padL - 50;
  for (let i = 0; i < entries.length; i++) {
    const [key, val] = entries[i],
      y = 10 + i * (barH + 4),
      w = Math.max(2, (val / maxVal) * chartW);
    ctx.fillStyle = "#1a1f2e";
    ctx.fillRect(padL, y, chartW, barH);
    ctx.fillStyle = color + "55";
    ctx.fillRect(padL, y, w, barH);
    ctx.fillStyle = color;
    ctx.fillRect(padL + w - 3, y, 3, barH);
    const shortKey = key.length > 22 ? "…" + key.slice(-20) : key;
    ctx.fillStyle = "#8897b5";
    ctx.font = "10px IBM Plex Mono,monospace";
    ctx.textAlign = "right";
    ctx.fillText(shortKey, padL - 6, y + barH / 2 + 3);
    ctx.fillStyle = "#d8e0f0";
    ctx.textAlign = "left";
    ctx.fillText(val, padL + w + 6, y + barH / 2 + 3);
  }
}

function initMetrics() {
  el("reload-metrics-btn").addEventListener("click", loadMetrics);
  el("metrics-auto-toggle").addEventListener("change", (e) => {
    clearInterval(metricsTimer);
    if (e.target.checked) metricsTimer = setInterval(loadMetrics, 5000);
  });
}

// ══════════════════════════════════════════════════════════════════
// SETTINGS
// ══════════════════════════════════════════════════════════════════

function _fillSettings() {
  el("cfg-url").value = cfg.url;
  el("cfg-key").value = cfg.key;
  el("settings-llm-url").value = cfg.llm_url;
  el("cfg-llm-model").value = cfg.llm_model;
  el("cfg-llm-key").value = cfg.llm_key;
  el("cfg-max-steps").value = cfg.max_steps;
  el("cfg-model").value = cfg.model;
  el("cfg-refresh").value = cfg.refresh;
}

// ── Model combobox: dropdown editabile con lista dall'API ─────────
let _llmModels = [];

async function fetchLlmModels() {
  const server = normalizeUrl(el("cfg-url").value);
  if (!server) throw new Error("imposta prima il Server Base URL");
  const headers = { "Content-Type": "application/json" };
  const apiKey = el("cfg-key").value.trim();
  if (apiKey) headers["X-Api-Key"] = apiKey;
  const body = {};
  const llmUrl = normalizeUrl(el("settings-llm-url").value);
  if (llmUrl) body.base_url = llmUrl;
  const llmKey = el("cfg-llm-key").value.trim();
  if (llmKey) body.api_key = llmKey;
  const res = await fetch(server + "/v1/llm/models", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `${res.status} ${res.statusText}`);
  }
  return data.models || [];
}

function initModelCombos() {
  const combos = [...document.querySelectorAll(".combo")];
  const closeAll = (except) =>
    combos.forEach((c) => c !== except && c.classList.remove("open"));

  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest(".combo")) closeAll();
  });

  for (const combo of combos) {
    const input = combo.querySelector("input");
    const btn = combo.querySelector(".combo-btn");
    const list = combo.querySelector(".combo-list");
    let status = "",
      statusErr = false,
      filtering = false,
      active = -1,
      reqId = 0;

    const items = () => [...list.querySelectorAll(".combo-item")];

    const choose = (id) => {
      input.value = id;
      filtering = false;
      combo.classList.remove("open");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    const render = () => {
      list.innerHTML = "";
      if (status) {
        const s = document.createElement("div");
        s.className = "combo-status" + (statusErr ? " err" : "");
        s.textContent = status;
        list.appendChild(s);
      }
      const q = filtering ? input.value.trim().toLowerCase() : "";
      const shown = _llmModels.filter(
        (m) =>
          !q ||
          m.id.toLowerCase().includes(q) ||
          (m.name || "").toLowerCase().includes(q),
      );
      for (const m of shown) {
        const it = document.createElement("div");
        it.className = "combo-item" + (m.id === input.value ? " selected" : "");
        const left = document.createElement("span");
        left.textContent = m.id;
        it.appendChild(left);
        if (m.context_length) {
          const meta = document.createElement("span");
          meta.className = "combo-meta";
          meta.textContent = `${fmt(m.context_length)} ctx`;
          it.appendChild(meta);
        }
        it.addEventListener("mousedown", (e) => e.preventDefault());
        it.addEventListener("click", () => choose(m.id));
        list.appendChild(it);
      }
      if (!shown.length && !statusErr && !status) {
        const e = document.createElement("div");
        e.className = "combo-empty";
        e.textContent = q
          ? "Nessun modello corrisponde — il testo scritto verrà usato così com'è"
          : "Nessun modello restituito — scrivi il nome a mano";
        list.appendChild(e);
      }
      active = -1;
    };

    // apre la lista e fa SEMPRE una chiamata API per aggiornarla
    const open = async () => {
      closeAll(combo);
      combo.classList.add("open");
      const id = ++reqId;
      statusErr = false;
      status = _llmModels.length ? "Aggiornamento…" : "Caricamento modelli…";
      render();
      try {
        const models = await fetchLlmModels();
        if (id !== reqId) return;
        _llmModels = models;
        status = "";
      } catch (e) {
        if (id !== reqId) return;
        statusErr = true;
        status = `Impossibile caricare i modelli: ${e.message} — puoi scrivere il nome a mano`;
      }
      render();
    };

    const isOpen = () => combo.classList.contains("open");

    input.addEventListener("focus", () => {
      filtering = false;
      if (!isOpen()) open();
    });
    input.addEventListener("click", () => {
      if (!isOpen()) {
        filtering = false;
        open();
      }
    });
    input.addEventListener("input", () => {
      filtering = true;
      if (isOpen()) render();
      else open();
    });
    input.addEventListener("blur", () => combo.classList.remove("open"));

    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => {
      if (isOpen()) combo.classList.remove("open");
      else {
        filtering = false;
        input.focus();
        if (!isOpen()) open();
      }
    });

    input.addEventListener("keydown", (e) => {
      const its = items();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!isOpen()) return open();
        if (!its.length) return;
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + its.length) % its.length;
        its.forEach((x, i) => x.classList.toggle("active", i === active));
        its[active].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && isOpen() && active >= 0) {
        e.preventDefault();
        its[active].click();
      } else if (e.key === "Escape") {
        combo.classList.remove("open");
      }
    });
  }
}

function initSettings() {
  initModelCombos();
  _fillSettings();

  el("save-settings-btn").addEventListener("click", async () => {
    cfg.url = normalizeUrl(el("cfg-url").value);
    el("cfg-url").value = cfg.url; // Update input field with normalized URL
    cfg.key = el("cfg-key").value.trim();
    cfg.llm_url = normalizeUrl(el("settings-llm-url").value);
    el("settings-llm-url").value = cfg.llm_url; // Update input field with normalized URL
    cfg.llm_model = el("cfg-llm-model").value.trim();
    cfg.llm_key = el("cfg-llm-key").value.trim();
    cfg.max_steps = parseInt(el("cfg-max-steps").value) || 20;
    cfg.model = el("cfg-model").value.trim() || cfg.llm_model || "";
    cfg.refresh = parseInt(el("cfg-refresh").value) || 10;
    saveCfg();

    el("status-url").textContent = cfg.url || "—";

    // Push LLM backend config to server (best-effort, server may not be up yet)
    if (cfg.url) {
      const patch = { model: cfg.model };
      if (cfg.llm_url) patch.base_url = cfg.llm_url;
      if (cfg.llm_key) patch.llm_api_key = cfg.llm_key;
      if (cfg.max_steps) patch.max_steps = cfg.max_steps;
      try {
        await apiFetch("/v1/config", {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
      } catch (_) {}
    }

    const msg = el("settings-saved-msg");
    msg.classList.remove("hidden");
    setTimeout(() => msg.classList.add("hidden"), 2000);
    toast("Saved — connecting…", "ok", 2000);
    loadDashboard();
    loadSkills();
    switchTab("dashboard");
  });

  el("reset-settings-btn").addEventListener("click", () => {
    cfg = { ...DEFAULT_CFG };
    saveCfg();
    _fillSettings();
    toast("Reset to defaults", "info", 2000);
  });

  el("toggle-key-vis").addEventListener("click", () => {
    const inp = el("cfg-key");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    el("toggle-key-vis").textContent = show ? "Hide" : "Show";
  });

  el("toggle-llm-key-vis").addEventListener("click", () => {
    const inp = el("cfg-llm-key");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    el("toggle-llm-key-vis").textContent = show ? "Hide" : "Show";
  });
}

// ══════════════════════════════════════════════════════════════════
// INIT
// ══════════════════════════════════════════════════════════════════

document.addEventListener("DOMContentLoaded", () => {
  console.log("[EPISTYLION] DOMContentLoaded — avvio init");
  initTabs();
  initSettings();
  initDashboard();
  initChat();
  initTools();
  initMetrics();

  el("status-url").textContent = cfg.url || "—";

  // Se non c'è URL configurata, vai dritto alle Settings
  if (!cfg.url) {
    switchTab("settings");
    el("cfg-url").focus();
  }
});

window.addEventListener("resize", () => {
  const tab = document.querySelector(".tab.active");
  if (tab?.id === "tab-metrics") loadMetrics();
});
