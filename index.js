import fs from "node:fs/promises";
import path from "node:path";
import express from "express";

const app = express();
app.use(express.json({ limit: "3mb" }));

const PORT = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
const STORE_ROOT = path.resolve(process.env.SNAPSHOT_STORE_DIR || "./data/sessions");
const MAX_SNAPSHOTS_PER_SESSION = Math.max(
  1,
  Number.parseInt(process.env.MAX_SNAPSHOTS_PER_SESSION || "30", 10) || 30
);
const MAX_SNAPSHOT_FILE_BYTES = Math.max(
  1024,
  Number.parseInt(process.env.MAX_SNAPSHOT_FILE_BYTES || String(512 * 1024), 10) || 512 * 1024
);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || "";

const SOCIAL_APPS_KNOWLEDGE = {
  platforms: [
    "TikTok: مقاطع عمودية قصيرة، Hook أول 3 ثوانٍ، CTA واضح، تتبع Retention.",
    "Instagram & Reels: هوية بصرية متماسكة، Stories للتفاعل اليومي، حفظ ومشاركة للمحتوى التعليمي.",
    "Snapchat: لقطات يومية عفوية، فلاتر/عدسات، روابط سريعة وتجربة جوال فورية.",
    "X (Twitter): خيوط تقنية مركزة، إطلاقات سريعة، نقاشات مجتمعية.",
    "YouTube & Shorts: عناوين واضحة، Shorts لجذب الجمهور وLong-form للشرح العميق.",
    "Twitch & Kick: بث مباشر، تنبيهات فورية، تفاعل شات، أدوات للمشاهدين.",
    "Discord: سيرفرات مجتمعات، صلاحيات أدوار، تذاكر، بوتات تلقائية."
  ],
  appPatterns: [
    "PWA / Mobile Web: تثبيت سريع، عمل أوفلاين جزئي، أزرار بإبهام واحد.",
    "Auth & Roles: صلاحيات دقيقة، مفاتيح اشتراك، عزل بيانات المستخدم.",
    "Realtime & OCR: بث منخفض التأخير، قراءة نصوص سريعة، طوابير مهام."
  ]
};

const TEAM_ROSTER = [
  { id: "ceo", name: "المدير التنفيذي (CEO)", track: "القيادة والهندسة", ownedPrefix: "docs/", prompt: "أنت المدير التنفيذي لشركة برمجية. حلل طلب العميل واختر أفضل تقنية واشرح التعديلات بدقة." },
  { id: "dev_frontend", name: "مبرمج 1 — الواجهات (Frontend)", track: "frontend/", ownedPrefix: "frontend/", prompt: "أنت المبرمج الأول المختص بالواجهات وPWA. ابنِ على الملفات الموجودة بذكاء." },
  { id: "dev_backend", name: "مبرمج 2 — الخوادم والبيانات (Backend)", track: "backend/", ownedPrefix: "backend/", prompt: "أنت المبرمج الثاني المختص بالخوادم والـ API والأمان." },
  { id: "dev_systems", name: "مبرمج 3 — الأنظمة والأتمتة (Systems)", track: "systems/", ownedPrefix: "systems/", prompt: "أنت المبرمج الثالث المختص بالبوتات والسكربتات وفحص التعارضات." },
  { id: "social_growth", name: "مختص السوشل والتطبيقات (Growth)", track: "growth/", ownedPrefix: "growth/", prompt: "أنت مختص السوشل والتطبيقات. اكتب خطة إطلاق ومؤشرات واضحة." },
  { id: "qa", name: "مراجع الجودة (QA)", track: "qa/", ownedPrefix: "qa/", prompt: "أنت مراجع الجودة. راجع التعديلات والحالات الحدية واكتب تقريراً واقعياً." }
];

const PROVIDER_CONFIG = {
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "gpt-4o-mini",
    inputPer1M: Number(process.env.OPENAI_INPUT_PER_1M || "0.15"),
    outputPer1M: Number(process.env.OPENAI_OUTPUT_PER_1M || "0.60")
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModel: "openrouter/free",
    inputPer1M: Number(process.env.OPENROUTER_INPUT_PER_1M || "0"),
    outputPer1M: Number(process.env.OPENROUTER_OUTPUT_PER_1M || "0")
  }
};

const sessionStore = new Map();
const writeLocks = new Map();

function sanitizeSessionKey(sessionId = "default") {
  return String(sessionId || "default").trim().replace(/[^a-zA-Z0-9_-]/g, "_") || "default";
}

function getSessionFilePath(sessionId = "default") {
  const safeKey = sanitizeSessionKey(sessionId);
  const target = path.resolve(STORE_ROOT, `${safeKey}.json`);
  if (!target.startsWith(`${STORE_ROOT}${path.sep}`)) {
    throw new Error("مسار جلسة غير مسموح.");
  }
  return target;
}

function enqueueSessionWrite(sessionId, task) {
  const key = sanitizeSessionKey(sessionId);
  const prev = writeLocks.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  writeLocks.set(key, next.catch(() => {}));
  return next;
}

function createEmptyState() {
  return { loaded: false, files: {}, messages: [], ledger: [], seenEventIds: [], snapshots: new Map() };
}

function serializeState(state) {
  return {
    updatedAt: new Date().toISOString(),
    files: state.files || {},
    messages: (state.messages || []).slice(-120),
    ledger: (state.ledger || []).slice(0, 300),
    seenEventIds: (state.seenEventIds || []).slice(-500),
    snapshots: Array.from(state.snapshots.values())
  };
}

function hydrateState(state, raw) {
  state.files = raw?.files && typeof raw.files === "object" ? structuredClone(raw.files) : {};
  state.messages = Array.isArray(raw?.messages) ? raw.messages.slice(-120) : [];
  state.ledger = Array.isArray(raw?.ledger) ? raw.ledger.slice(0, 300) : [];
  state.seenEventIds = Array.isArray(raw?.seenEventIds) ? raw.seenEventIds.slice(-500) : [];
  state.snapshots = new Map();
  if (Array.isArray(raw?.snapshots)) {
    for (const snap of raw.snapshots) {
      if (snap && typeof snap.id === "string") {
        state.snapshots.set(snap.id, {
          id: snap.id,
          agent: snap.agent || "ceo",
          createdAt: snap.createdAt || null,
          files: snap.files && typeof snap.files === "object" ? structuredClone(snap.files) : {}
        });
      }
    }
  }
}

async function persistSessionToDisk(sessionId, state) {
  const filePath = getSessionFilePath(sessionId);
  const tmpPath = `${filePath}.tmp`;
  const payload = JSON.stringify(serializeState(state), null, 2);
  await enqueueSessionWrite(sessionId, async () => {
    await fs.mkdir(STORE_ROOT, { recursive: true });
    await fs.writeFile(tmpPath, payload, "utf8");
    await fs.rename(tmpPath, filePath);
  });
}

async function getSessionStateAsync(sessionId = "default") {
  const key = sanitizeSessionKey(sessionId);
  let state = sessionStore.get(key);
  if (!state) {
    state = createEmptyState();
    sessionStore.set(key, state);
  }
  if (!state.loaded) {
    try {
      const raw = await fs.readFile(getSessionFilePath(key), "utf8");
      hydrateState(state, JSON.parse(raw));
    } catch (err) {
      if (err?.code !== "ENOENT") console.error(`[sessionStore] ${key}:`, err.message);
    } finally {
      state.loaded = true;
    }
  }
  return state;
}

function computeLedgerSummary(ledger = []) {
  let income = 0;
  let expense = 0;
  for (const item of ledger) {
    const amt = Number(item?.amount) || 0;
    if (item?.type === "income") income += amt;
    if (item?.type === "expense") expense += amt;
  }
  return {
    income: Number(income.toFixed(6)),
    expense: Number(expense.toFixed(6)),
    net: Number((income - expense).toFixed(6))
  };
}

function addLedgerEntry(state, { type, amount, label, source = "manual", note = "", eventId = "" }) {
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount <= 0) return null;
  if (eventId) {
    state.seenEventIds = Array.isArray(state.seenEventIds) ? state.seenEventIds : [];
    if (state.seenEventIds.includes(eventId)) return { duplicate: true };
    state.seenEventIds.push(eventId);
    state.seenEventIds = state.seenEventIds.slice(-500);
  }
  state.ledger = Array.isArray(state.ledger) ? state.ledger : [];
  const entry = {
    id: `led-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type: type === "income" ? "income" : "expense",
    amount: Number(numAmount.toFixed(6)),
    source,
    label: String(label || (type === "income" ? "إيراد حقيقي" : "تكلفة API")).trim(),
    note: String(note || "").trim(),
    createdAt: new Date().toISOString()
  };
  state.ledger.unshift(entry);
  state.ledger = state.ledger.slice(0, 300);
  return { entry };
}

function trimSnapshotsMap(map, maxCount = MAX_SNAPSHOTS_PER_SESSION) {
  const entries = Array.from(map.entries()).sort(
    ([, a], [, b]) => (a?.createdAt ? Date.parse(a.createdAt) : 0) - (b?.createdAt ? Date.parse(b.createdAt) : 0)
  );
  while (entries.length > maxCount) {
    const [id] = entries.shift();
    map.delete(id);
  }
}

function filterSnapshotFiles(files = {}) {
  const kept = {};
  for (const [k, v] of Object.entries(files || {})) {
    const text = typeof v === "string" ? v : String(v ?? "");
    if (Buffer.byteLength(text, "utf8") <= MAX_SNAPSHOT_FILE_BYTES) kept[k] = text;
  }
  return kept;
}

async function saveSessionSnapshot(sessionId, meta, files, messages, stateRef) {
  const state = stateRef || (await getSessionStateAsync(sessionId));
  const kept = filterSnapshotFiles(files);
  state.snapshots.set(meta.id, {
    id: meta.id,
    agent: meta.agent || "ceo",
    createdAt: meta.createdAt || new Date().toISOString(),
    files: structuredClone(kept)
  });
  trimSnapshotsMap(state.snapshots, MAX_SNAPSHOTS_PER_SESSION);
  state.files = structuredClone(kept);
  state.messages = (messages || state.messages || []).slice(-120);
  await persistSessionToDisk(sessionId, state);
}

function detectBestStack(prompt = "") {
  const text = String(prompt).toLowerCase();
  if (text.includes("roblox") || text.includes("lua")) return { primaryLanguage: "Luau (Lua)", stack: "Roblox Studio + DataStoreService", reason: "الأنسب للأنظمة التفاعلية داخل Roblox." };
  if (text.includes("discord") || text.includes("بوت")) return { primaryLanguage: "JavaScript (Node.js)", stack: "discord.js + REST API", reason: "الأسرع في بناء البوتات والصلاحيات." };
  if (text.includes("ocr") || text.includes("ai") || text.includes("python")) return { primaryLanguage: "Python + TypeScript", stack: "FastAPI + Mobile PWA", reason: "الأقوى في المعالجة والذكاء الاصطناعي." };
  return { primaryLanguage: "TypeScript / JavaScript", stack: "PWA Mobile Web + Node.js API", reason: "الأسرع للنشر وتشغيل الجوال." };
}

function summarizeExistingFiles(files = {}) {
  return Object.entries(files || {})
    .slice(-12)
    .map(([filePath, content]) => ({ path: filePath, preview: String(content || "").slice(0, 350) }));
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== "string") return null;
  const fenced = raw.trim().match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  try { return JSON.parse(candidate); } catch {
    const s = candidate.indexOf("{");
    const e = candidate.lastIndexOf("}");
    if (s !== -1 && e > s) {
      try { return JSON.parse(candidate.slice(s, e + 1)); } catch { return null; }
    }
    return null;
  }
}

function extractApiCostUSD(provider, data, cfg) {
  if (typeof data?.usage?.cost === "number" && Number.isFinite(data.usage.cost)) return data.usage.cost;
  if (typeof data?.cost === "number" && Number.isFinite(data.cost)) return data.cost;
  const promptTok = Number(data?.usage?.prompt_tokens || 0);
  const compTok = Number(data?.usage?.completion_tokens || 0);
  const est = (promptTok / 1_000_000) * (cfg?.inputPer1M || 0) + (compTok / 1_000_000) * (cfg?.outputPer1M || 0);
  return Number.isFinite(est) ? est : 0;
}

async function callLLMAgent({ provider, systemPrompt, userPayload, allowFreeform = false, usageAcc }) {
  const cfg = PROVIDER_CONFIG[provider];
  const apiKey = cfg ? process.env[cfg.apiKeyEnv] : "";
  if (!cfg || !apiKey) return null;

  const model = process.env[`${provider.toUpperCase()}_MODEL`] || cfg.defaultModel;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    const body = {
      model,
      temperature: allowFreeform ? 0.55 : 0.35,
      max_tokens: 2400,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify(userPayload) }
      ]
    };
    if (!allowFreeform && provider === "openai") body.response_format = { type: "json_object" };

    const res = await fetch(cfg.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...(provider === "openrouter" ? { "HTTP-Referer": "https://founder-studio.local", "X-Title": "Founder Studio" } : {})
      },
      signal: ctrl.signal,
      body: JSON.stringify(body)
    });
    if (!res.ok) return null;
    const data = await res.json();

    const costUSD = extractApiCostUSD(provider, data, cfg);
    const totalTokens = Number(data?.usage?.total_tokens || 0);
    if (usageAcc) {
      usageAcc.calls += 1;
      usageAcc.tokens += totalTokens;
      usageAcc.costUSD += costUSD;
      usageAcc.model = model;
    }

    const rawText = data?.choices?.[0]?.message?.content || "";
    return safeParseJson(rawText) || { rawText };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function orchestrateCompanyRun({ prompt, provider, targetAgent, existingFiles }) {
  const stackInfo = detectBestStack(prompt);
  const fileContext = summarizeExistingFiles(existingFiles);
  const knowledgeBlock = `${SOCIAL_APPS_KNOWLEDGE.platforms.join(" | ")} // ${SOCIAL_APPS_KNOWLEDGE.appPatterns.join(" | ")}`;
  const usageAcc = { provider, model: "", calls: 0, tokens: 0, costUSD: 0 };

  const ceoFallback = {
    reply: `تمام، استلمت طلبك: "${prompt}". اخترت ${stackInfo.primaryLanguage} (${stackInfo.stack}) لأنها ${stackInfo.reason}`,
    briefs: {
      dev_frontend: `طوّر واجهة الجوال للطلب (${prompt}) في frontend/ui.ts.`,
      dev_backend: `جهّز منطق الخادم والـ API في backend/service.ts.`,
      dev_systems: `أضف سكربت الأتمتة وفحص التعارضات في systems/automation.ts.`,
      social_growth: `اكتب خطة إطلاق لـ TikTok وReels وDiscord في growth/launch-playbook.md.`
    }
  };

  const ceoLLM =
    provider !== "mock"
      ? await callLLMAgent({
          provider,
          allowFreeform: true,
          usageAcc,
          systemPrompt: `${TEAM_ROSTER[0].prompt}\nمرجع: ${knowledgeBlock}\nإذا أمكن أعد JSON بمفاتيح reply وbriefs.`,
          userPayload: { prompt, stackInfo, targetAgent, existingFiles: fileContext }
        })
      : null;

  const ceoPlan = {
    reply: String(ceoLLM?.reply || ceoLLM?.rawText || ceoFallback.reply),
    briefs: {
      dev_frontend: String(ceoLLM?.briefs?.dev_frontend || ceoFallback.briefs.dev_frontend),
      dev_backend: String(ceoLLM?.briefs?.dev_backend || ceoFallback.briefs.dev_backend),
      dev_systems: String(ceoLLM?.briefs?.dev_systems || ceoFallback.briefs.dev_systems),
      social_growth: String(ceoLLM?.briefs?.social_growth || ceoFallback.briefs.social_growth)
    }
  };

  const activeDevs =
    targetAgent && targetAgent !== "ceo" && targetAgent !== "all"
      ? TEAM_ROSTER.filter((r) => r.id === targetAgent || r.id === "qa")
      : TEAM_ROSTER.filter((r) => ["dev_frontend", "dev_backend", "dev_systems", "social_growth", "qa"].includes(r.id));

  const nextFiles = { ...existingFiles };
  const thread = [{
    id: `msg-ceo-${Date.now()}`,
    from: "ceo",
    fromName: "المدير التنفيذي (CEO)",
    to: "all",
    text: `${ceoPlan.reply}\n\n• اللغة: ${stackInfo.primaryLanguage}\n• البنية: ${stackInfo.stack}`
  }];
  const changedFiles = [];

  for (const member of activeDevs) {
    const brief = ceoPlan.briefs[member.id] || `راجع الطلب: ${prompt}`;
    let filePath = `${member.ownedPrefix}module.txt`;
    let fileContent = `// ${member.name}\n${JSON.stringify({ prompt, brief, stackInfo }, null, 2)}\n`;
    let report = `حدّثت ${filePath} بناءً على توجيه المدير.`;

    if (member.id === "dev_frontend") filePath = "frontend/ui.ts";
    else if (member.id === "dev_backend") filePath = "backend/service.ts";
    else if (member.id === "dev_systems") filePath = "systems/automation.ts";
    else if (member.id === "social_growth") filePath = "growth/launch-playbook.md";
    else filePath = "qa/checklist.md";

    if (provider !== "mock") {
      const llm = await callLLMAgent({
        provider,
        allowFreeform: true,
        usageAcc,
        systemPrompt: `${member.prompt}\nإذا أمكن أعد JSON بمفاتيح filePath وcontent وreport.`,
        userPayload: { prompt, brief, stackInfo, suggestedPath: filePath, existingFiles: fileContext }
      });
      if (llm?.filePath && typeof llm.content === "string") {
        const cleanPath = String(llm.filePath).replace(/^\/+/, "").replace(/\.\./g, "");
        if (cleanPath) { filePath = cleanPath; fileContent = llm.content; }
      } else if (llm?.rawText) {
        fileContent = `${fileContent}\n/* ${String(llm.rawText).slice(0, 1500)} */\n`;
      }
      if (llm?.report) report = String(llm.report);
    }

    const wasUpdate = Object.prototype.hasOwnProperty.call(existingFiles, filePath);
    nextFiles[filePath] = fileContent;
    changedFiles.push({ path: filePath, owner: member.id, action: wasUpdate ? "تحديث" : "إنشاء", summary: report });
    thread.push({
      id: `msg-${member.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      from: member.id,
      fromName: member.name,
      to: "ceo",
      text: `النتيجة: ${report}\nالملف: ${filePath}`
    });
  }

  return { stackInfo, ceoPlan, thread, changedFiles, nextFiles, usageAcc };
}

app.get("/api/state", async (req, res) => {
  try {
    const sessionId = sanitizeSessionKey(req.query?.sessionId || "default");
    const state = await getSessionStateAsync(sessionId);
    const snapshots = Array.from(state.snapshots.values())
      .map((s) => ({ id: s.id, agent: s.agent, createdAt: s.createdAt, filesCount: Object.keys(s.files || {}).length }))
      .sort((a, b) => (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0));
    res.json({
      ok: true,
      sessionId,
      roster: TEAM_ROSTER,
      knowledge: SOCIAL_APPS_KNOWLEDGE,
      messages: state.messages || [],
      files: state.files || {},
      ledger: state.ledger || [],
      ledgerSummary: computeLedgerSummary(state.ledger || []),
      snapshots
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/ledger", async (req, res) => {
  try {
    const { sessionId = "default", type = "income", amount = 0, label = "", note = "" } = req.body || {};
    const cleanSession = sanitizeSessionKey(sessionId);
    const state = await getSessionStateAsync(cleanSession);
    const added = addLedgerEntry(state, { type, amount, label, source: "manual", note });
    if (!added) return res.status(400).json({ ok: false, error: "أدخل مبلغاً أكبر من صفر." });
    await persistSessionToDisk(cleanSession, state);
    res.json({ ok: true, entry: added.entry, ledger: state.ledger, ledgerSummary: computeLedgerSummary(state.ledger) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/webhooks/payment", async (req, res) => {
  try {
    if (WEBHOOK_SECRET && req.headers["x-webhook-secret"] !== WEBHOOK_SECRET) {
      return res.status(401).json({ ok: false, error: "Unauthorized webhook" });
    }
    const { sessionId = "default", amount = 0, currency = "USD", label = "دفعة عميل", eventId = "", note = "" } = req.body || {};
    const cleanSession = sanitizeSessionKey(sessionId);
    const state = await getSessionStateAsync(cleanSession);
    const added = addLedgerEntry(state, {
      type: "income",
      amount,
      label: `${label} (${currency})`,
      source: "webhook",
      note,
      eventId: String(eventId || "").trim()
    });
    if (!added) return res.status(400).json({ ok: false, error: "مبلغ غير صالح." });
    if (added.duplicate) return res.json({ ok: true, duplicate: true, ledgerSummary: computeLedgerSummary(state.ledger) });
    await persistSessionToDisk(cleanSession, state);
    res.json({ ok: true, entry: added.entry, ledgerSummary: computeLedgerSummary(state.ledger) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/company-run", async (req, res) => {
  try {
    const { sessionId = "default", provider = "openrouter", targetAgent = "all", prompt = "" } = req.body || {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return res.status(400).json({ ok: false, error: "اكتب طلبك أولاً." });

    const cleanSession = sanitizeSessionKey(sessionId);
    const cleanProvider = ["mock", "openai", "openrouter"].includes(String(provider).toLowerCase())
      ? String(provider).toLowerCase()
      : "openrouter";

    const state = await getSessionStateAsync(cleanSession);
    const userMsg = { id: `msg-user-${Date.now()}`, from: "founder", fromName: "أنت (المؤسس)", to: targetAgent, text: cleanPrompt };

    const result = await orchestrateCompanyRun({
      prompt: cleanPrompt,
      provider: cleanProvider,
      targetAgent,
      existingFiles: state.files || {}
    });

    let costEntry = null;
    if (result.usageAcc.costUSD > 0) {
      const added = addLedgerEntry(state, {
        type: "expense",
        amount: result.usageAcc.costUSD,
        label: `تكلفة ${result.usageAcc.provider} (${result.usageAcc.model || "api"})`,
        source: "api_usage",
        note: `calls=${result.usageAcc.calls}, tokens=${result.usageAcc.tokens}`
      });
      costEntry = added?.entry || null;
    }

    const allMessages = [...(state.messages || []), userMsg, ...result.thread].slice(-120);
    const snapshot = { id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, agent: targetAgent, createdAt: new Date().toISOString() };
    await saveSessionSnapshot(cleanSession, snapshot, result.nextFiles, allMessages, state);

    const detailedReport = {
      summary: result.ceoPlan.reply,
      stack: `${result.stackInfo.primaryLanguage} — ${result.stackInfo.stack}`,
      usage: result.usageAcc,
      changes: result.changedFiles.map((f) => ({
        path: f.path,
        owner: f.owner,
        action: f.action,
        summary: f.summary,
        bytes: Buffer.byteLength(result.nextFiles[f.path] || "", "utf8")
      })),
      nextSteps: [
        "راجع ملفات المسارات أو افتح /preview لو وُجد frontend/index.html.",
        "راقب تكلفة التشغيل في تبويب المالية (P&L) واربط /api/webhooks/payment للإيرادات."
      ]
    };

    res.json({
      ok: true,
      sessionId: cleanSession,
      stackInfo: result.stackInfo,
      ceoReply: result.ceoPlan.reply,
      detailedReport,
      costEntry,
      ledger: state.ledger || [],
      ledgerSummary: computeLedgerSummary(state.ledger || []),
      messages: allMessages,
      changedFiles: result.changedFiles,
      files: result.nextFiles,
      snapshot
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/rollback", async (req, res) => {
  try {
    const { sessionId = "default", snapshotId = "" } = req.body || {};
    const cleanSession = sanitizeSessionKey(sessionId);
    const state = await getSessionStateAsync(cleanSession);
    const snap = state.snapshots.get(String(snapshotId || "").trim());
    if (!snap) return res.status(404).json({ ok: false, error: "اللقطة غير موجودة." });
    state.files = structuredClone(snap.files || {});
    await persistSessionToDisk(cleanSession, state);
    res.json({ ok: true, restoredSnapshot: { id: snap.id, createdAt: snap.createdAt }, files: state.files });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/preview", async (req, res) => {
  try {
    const sessionId = sanitizeSessionKey(req.query?.sessionId || "default");
    const state = await getSessionStateAsync(sessionId);
    const html = state.files?.["frontend/index.html"];
    if (!html) return res.status(404).type("text/plain; charset=utf-8").send("لا يوجد ملف frontend/index.html في هذه الجلسة بعد.");
    res.type("html").send(html);
  } catch (err) {
    res.status(500).type("text/plain; charset=utf-8").send(err.message);
  }
});

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>Founder Studio — شركة البرمجة والمالية</title>
  <style>
    :root{--bg:#0b0c10;--panel:#13161d;--panel2:#191d27;--line:#272d3b;--text:#f5f7fa;--muted:#9aa4b2;--accent:#9e1b24;--accent2:#c62833}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    header{position:sticky;top:0;z-index:10;background:rgba(11,12,16,.92);backdrop-filter:blur(10px);border-bottom:1px solid var(--line);padding:12px 14px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
    .brand{display:flex;align-items:center;gap:10px}
    .badge{width:34px;height:34px;border-radius:10px;background:linear-gradient(135deg,var(--accent),var(--accent2));display:grid;place-items:center;font-weight:800}
    .pnl{display:flex;gap:8px;flex-wrap:wrap;font-size:12px}
    .pnl span{padding:4px 9px;border-radius:999px;border:1px solid var(--line);background:var(--panel2)}
    .pos{color:#6ee7b7;border-color:#24543d!important}
    .neg{color:#fca5a5;border-color:#7f1d1d!important}
    .wrap{max-width:1040px;margin:0 auto;padding:14px;display:grid;gap:12px}
    .grid{display:grid;grid-template-columns:280px 1fr;gap:12px}
    @media(max-width:820px){.grid{grid-template-columns:1fr}}
    .card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px}
    .controls{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:8px}
    @media(max-width:600px){.controls{grid-template-columns:1fr}}
    input,select,textarea,button{width:100%;border-radius:10px;border:1px solid var(--line);background:#0d1016;color:var(--text);padding:10px;font-size:13.5px}
    textarea{min-height:88px;resize:vertical}
    .actions{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
    button{cursor:pointer;font-weight:700}
    .btn-primary{background:linear-gradient(135deg,var(--accent),var(--accent2));border-color:#d1343f;flex:2}
    .btn-ghost{background:var(--panel2);flex:1}
    .chat{display:flex;flex-direction:column;gap:8px;max-height:420px;overflow:auto}
    .msg{padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:var(--panel2);font-size:13px;line-height:1.55;white-space:pre-wrap}
    .msg.founder{background:#231217;border-color:#5a1d26}
    .msg.ceo{background:#151b28;border-color:#2d3d5c}
    .msg-head{font-size:11px;color:var(--muted);margin-bottom:4px;font-weight:700}
    .tabs{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap}
    .tab{padding:7px 10px;border-radius:9px;background:var(--panel2);font-size:12px;border:1px solid var(--line);width:auto}
    .tab.active{background:var(--accent);border-color:var(--accent2)}
    .list-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--line);border-radius:10px;margin-bottom:6px;font-size:12px;background:#0f1218}
    pre{margin:0;background:#090b0f;border:1px solid var(--line);border-radius:10px;padding:10px;font-size:11.5px;overflow:auto;max-height:280px}
    .sub{font-size:11.5px;color:var(--muted)}
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="badge">FS</div>
      <div>
        <div style="font-weight:700;font-size:15px">Founder Studio</div>
        <div class="sub" id="statusSub">جاهز</div>
      </div>
    </div>
    <div class="pnl">
      <span class="pos" id="pnlIncome">دخل: 0</span>
      <span class="neg" id="pnlExpense">مصروف: 0</span>
      <span id="pnlNet">صافي: 0</span>
    </div>
  </header>

  <div class="wrap">
    <div class="grid">
      <aside class="card">
        <div style="font-weight:700;margin-bottom:8px">فريق الشركة</div>
        <div id="roster"></div>
        <div style="margin-top:10px">
          <a id="previewLink" href="/preview?sessionId=default" target="_blank" style="color:#93c5fd;font-size:12.5px">فتح معاينة /preview</a>
        </div>
      </aside>

      <main class="card">
        <div class="controls">
          <input id="sessionId" value="default" placeholder="اسم الجلسة" />
          <select id="provider">
            <option value="openrouter">OpenRouter (حقيقي / مجاني حسب الموديل)</option>
            <option value="openai">OpenAI (حقيقي)</option>
            <option value="mock">محاكاة (mock)</option>
          </select>
          <select id="targetAgent">
            <option value="all">الشركة كاملة</option>
            <option value="ceo">المدير التنفيذي فقط</option>
            <option value="dev_frontend">مبرمج 1 — الواجهات</option>
            <option value="dev_backend">مبرمج 2 — الخوادم</option>
            <option value="dev_systems">مبرمج 3 — الأنظمة</option>
            <option value="social_growth">مختص السوشل</option>
          </select>
        </div>

        <textarea id="prompt" placeholder="اطلب مشروعاً أو ميزة، وسيشرح المدير التعديلات ويسجل تكلفة التشغيل الحقيقية..."></textarea>
        <div class="actions">
          <button class="btn-primary" id="sendBtn">إرسال وتنفيذ</button>
          <button class="btn-ghost" id="refreshBtn">تحديث</button>
        </div>

        <div id="reportBox" style="margin-top:10px"></div>

        <div style="margin-top:14px">
          <div class="tabs">
            <button class="tab active" data-tab="chatTab">غرفة التنفيذ</button>
            <button class="tab" data-tab="pnlTab">المالية (P&L)</button>
            <button class="tab" data-tab="filesTab">الملفات</button>
            <button class="tab" data-tab="snapsTab">اللقطات</button>
          </div>

          <div id="chatTab"><div class="chat" id="chat"></div></div>

          <div id="pnlTab" style="display:none">
            <div class="controls" style="grid-template-columns:1fr 1fr 2fr auto">
              <select id="ledType">
                <option value="income">إيراد (+)</option>
                <option value="expense">مصروف (-)</option>
              </select>
              <input id="ledAmount" type="number" step="any" placeholder="المبلغ" />
              <input id="ledLabel" placeholder="البيان (مثال: اشتراك / هوست)" />
              <button class="btn-ghost" id="ledAddBtn" style="width:auto">إضافة</button>
            </div>
            <div class="sub" style="margin-bottom:8px">رابط Webhook للإيرادات الحقيقية: <code>POST /api/webhooks/payment</code> (هيدر <code>x-webhook-secret</code> إن وُجد).</div>
            <div id="ledgerList"></div>
          </div>

          <div id="filesTab" style="display:none">
            <div id="fileList" style="margin-bottom:8px"></div>
            <pre id="fileViewer">اختر ملفاً لعرضه.</pre>
          </div>

          <div id="snapsTab" style="display:none">
            <div id="snapList"></div>
          </div>
        </div>
      </main>
    </div>
  </div>

  <script>
    let currentFiles = {};
    const sid = () => (document.getElementById("sessionId").value.trim() || "default");

    document.querySelectorAll(".tab").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        ["chatTab", "pnlTab", "filesTab", "snapsTab"].forEach((id) => {
          document.getElementById(id).style.display = id === btn.dataset.tab ? "block" : "none";
        });
      };
    });

    function renderPNL(summary = {}, ledger = []) {
      const inc = Number(summary.income || 0);
      const exp = Number(summary.expense || 0);
      const net = Number(summary.net || 0);
      document.getElementById("pnlIncome").textContent = "دخل: " + inc;
      document.getElementById("pnlExpense").textContent = "مصروف: " + exp;
      const netEl = document.getElementById("pnlNet");
      netEl.textContent = "صافي: " + net;
      netEl.className = net >= 0 ? "pos" : "neg";

      const list = document.getElementById("ledgerList");
      list.innerHTML = ledger.length
        ? ledger.map((x) => '<div class="list-row"><span><b>' + (x.type === "income" ? "+" : "-") + x.amount + '</b> — ' + escapeHtml(x.label) + ' <span class="sub">(' + escapeHtml(x.source || "") + ')</span></span><span class="sub">' + escapeHtml((x.createdAt || "").slice(0, 16)) + '</span></div>').join("")
        : '<div class="sub">لا توجد قيود بعد.</div>';
    }

    function renderReport(report) {
      const el = document.getElementById("reportBox");
      if (!el || !report) return;
      const u = report.usage || {};
      const rows = (report.changes || []).map((c) => "<li><b>" + escapeHtml(c.path) + "</b> [" + escapeHtml(c.action) + "] — " + escapeHtml(c.summary) + "</li>").join("");
      el.innerHTML = '<div class="msg ceo"><div class="msg-head">تقرير التنفيذ</div>' + escapeHtml(report.summary || "") +
        '<div class="sub" style="margin-top:6px">التقنية: ' + escapeHtml(report.stack || "") + ' | استدعاءات: ' + (u.calls || 0) + ' | توكنز: ' + (u.tokens || 0) + ' | تكلفة: ' + (u.costUSD || 0) + '</div>' +
        (rows ? '<ul style="margin:6px 0 0;padding-right:18px">' + rows + "</ul>" : "") + "</div>";
    }

    function renderRoster(roster = []) {
      document.getElementById("roster").innerHTML = roster.map((r) => '<div class="list-row" style="flex-direction:column;align-items:flex-start"><b>' + escapeHtml(r.name) + '</b><span class="sub">' + escapeHtml(r.ownedPrefix) + '</span></div>').join("");
    }

    function renderChat(messages = []) {
      const box = document.getElementById("chat");
      box.innerHTML = messages.length
        ? messages.map((m) => '<div class="msg ' + (m.from === "founder" ? "founder" : (m.from === "ceo" ? "ceo" : "")) + '"><div class="msg-head">' + escapeHtml(m.fromName || m.from) + '</div>' + escapeHtml(m.text || "") + '</div>').join("")
        : '<div class="msg">اكتب طلبك للبدء.</div>';
      box.scrollTop = box.scrollHeight;
    }

    function renderFiles(files = {}) {
      currentFiles = files || {};
      const keys = Object.keys(currentFiles);
      document.getElementById("fileList").innerHTML = keys.length
        ? keys.map((k) => '<div class="list-row"><span>' + escapeHtml(k) + '</span><button class="btn-ghost" style="width:auto;padding:5px 10px" onclick="viewFile(\\'' + escapeJs(k) + '\\')">عرض</button></div>').join("")
        : '<div class="sub">لا توجد ملفات بعد.</div>';
      if (keys[0]) viewFile(keys[0]);
    }
    window.viewFile = (k) => { document.getElementById("fileViewer").textContent = currentFiles[k] || ""; };

    function renderSnaps(snaps = []) {
      document.getElementById("snapList").innerHTML = snaps.length
        ? snaps.map((s) => '<div class="list-row"><span>' + escapeHtml(s.id) + ' (' + (s.filesCount || 0) + ')</span><button class="btn-ghost" style="width:auto;padding:5px 10px" onclick="rollbackSnap(\\'' + escapeJs(s.id) + '\\')">تراجع</button></div>').join("")
        : '<div class="sub">لا توجد لقطات.</div>';
    }
    window.rollbackSnap = async (snapshotId) => {
      const res = await fetch("/api/rollback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: sid(), snapshotId }) });
      const data = await res.json();
      if (data.ok) renderFiles(data.files || {});
    };

    function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
    function escapeJs(s) { return String(s).replace(/\\\\/g, "\\\\").replace(/'/g, "\\'"); }

    async function loadState() {
      const res = await fetch("/api/state?sessionId=" + encodeURIComponent(sid()));
      const data = await res.json();
      if (!data.ok) return;
      document.getElementById("previewLink").href = "/preview?sessionId=" + encodeURIComponent(sid());
      renderRoster(data.roster);
      renderChat(data.messages);
      renderFiles(data.files);
      renderSnaps(data.snapshots);
      renderPNL(data.ledgerSummary, data.ledger);
    }

    document.getElementById("ledAddBtn").onclick = async () => {
      const amount = Number(document.getElementById("ledAmount").value);
      if (!amount) return;
      const res = await fetch("/api/ledger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sid(), type: document.getElementById("ledType").value, amount, label: document.getElementById("ledLabel").value })
      });
      const data = await res.json();
      if (data.ok) {
        document.getElementById("ledAmount").value = "";
        document.getElementById("ledLabel").value = "";
        renderPNL(data.ledgerSummary, data.ledger);
      }
    };

    document.getElementById("sendBtn").onclick = async () => {
      const prompt = document.getElementById("prompt").value.trim();
      if (!prompt) return;
      const btn = document.getElementById("sendBtn");
      btn.disabled = true;
      document.getElementById("statusSub").textContent = "جاري التنفيذ...";
      try {
        const res = await fetch("/api/company-run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: sid(), provider: document.getElementById("provider").value, targetAgent: document.getElementById("targetAgent").value, prompt })
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || "فشل");
        renderReport(data.detailedReport);
        renderChat(data.messages);
        renderFiles(data.files);
        renderPNL(data.ledgerSummary, data.ledger);
        document.getElementById("statusSub").textContent = "تم";
        await loadState();
      } catch (e) {
        document.getElementById("statusSub").textContent = "خطأ: " + e.message;
      } finally {
        btn.disabled = false;
      }
    };

    document.getElementById("refreshBtn").onclick = loadState;
    loadState();
  </script>
</body>
</html>`);
});

app.listen(PORT, () => console.log("[founder-studio] running on port", PORT));
