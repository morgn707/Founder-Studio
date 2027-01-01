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
  {
    id: "ceo",
    name: "المدير التنفيذي (CEO)",
    track: "القيادة والهندسة",
    ownedPrefix: "docs/",
    prompt:
      "أنت المدير التنفيذي لشركة برمجية. تفهم جميع لغات البرمجة والتطبيقات ومنصات السوشل ميديا. حلل طلب العميل، اختر أفضل لغة وتقنية، واكتب شرحاً تفصيلياً دقيقاً لكل مبرمج مع توضيح ما تم تعديله في المشروع ولماذا."
  },
  {
    id: "dev_frontend",
    name: "مبرمج 1 — الواجهات (Frontend)",
    track: "frontend/",
    ownedPrefix: "frontend/",
    prompt:
      "أنت المبرمج الأول المختص بالواجهات والتطبيقات وPWA. ركّز على frontend/ وابنِ على الملفات الموجودة بذكاء ووضوح."
  },
  {
    id: "dev_backend",
    name: "مبرمج 2 — الخوادم والبيانات (Backend)",
    track: "backend/",
    ownedPrefix: "backend/",
    prompt:
      "أنت المبرمج الثاني المختص بالخوادم، APIs، قواعد البيانات، والأمان. ركّز على backend/ وادعم العقود المطلوبة للواجهة."
  },
  {
    id: "dev_systems",
    name: "مبرمج 3 — الأنظمة والأتمتة (Systems)",
    track: "systems/",
    ownedPrefix: "systems/",
    prompt:
      "أنت المبرمج الثالث المختص بالبوتات، الألعاب، السكربتات، والاختبارات. ركّز على systems/ واكشف أي تعارضات محتملة."
  },
  {
    id: "social_growth",
    name: "مختص السوشل والتطبيقات (Growth)",
    track: "growth/",
    ownedPrefix: "growth/",
    prompt:
      "أنت مختص السوشل ميديا والتطبيقات. اربط المنتج بسلوك الجمهور في TikTok/Reels/X/Discord/Twitch واكتب خطة إطلاق ومؤشرات واضحة."
  },
  {
    id: "qa",
    name: "مراجع الجودة (QA)",
    track: "qa/",
    ownedPrefix: "qa/",
    prompt:
      "أنت مراجع الجودة. راجع التعديلات الجديدة، الحالات الحدية، وتجربة الجوال واكتب تقريراً واقعياً ومباشراً."
  }
];

const PROVIDER_CONFIG = {
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "gpt-4o-mini"
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModel: "openai/gpt-4o-mini"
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
  return { loaded: false, files: {}, messages: [], snapshots: new Map() };
}

function serializeState(state) {
  return {
    updatedAt: new Date().toISOString(),
    files: state.files || {},
    messages: (state.messages || []).slice(-120),
    snapshots: Array.from(state.snapshots.values())
  };
}

function hydrateState(state, raw) {
  state.files = raw?.files && typeof raw.files === "object" ? structuredClone(raw.files) : {};
  state.messages = Array.isArray(raw?.messages) ? raw.messages.slice(-120) : [];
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
      if (err?.code !== "ENOENT") {
        console.error(`[sessionStore] ${key}:`, err.message);
      }
    } finally {
      state.loaded = true;
    }
  }
  return state;
}

function trimSnapshotsMap(map, maxCount = MAX_SNAPSHOTS_PER_SESSION) {
  const entries = Array.from(map.entries()).sort(
    ([, a], [, b]) => (a?.createdAt ? Date.parse(a.createdAt) : 0) - (b?.createdAt ? Date.parse(b.createdAt) : 0)
  );
  const removed = [];
  while (entries.length > maxCount) {
    const [id] = entries.shift();
    map.delete(id);
    removed.push(id);
  }
  return removed;
}

function filterSnapshotFiles(files = {}) {
  const kept = {};
  for (const [k, v] of Object.entries(files || {})) {
    const text = typeof v === "string" ? v : String(v ?? "");
    if (Buffer.byteLength(text, "utf8") <= MAX_SNAPSHOT_FILE_BYTES) {
      kept[k] = text;
    }
  }
  return kept;
}

async function saveSessionSnapshot(sessionId, meta, files, messages) {
  const state = await getSessionStateAsync(sessionId);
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
  if (text.includes("roblox") || text.includes("lua")) {
    return { primaryLanguage: "Luau (Lua)", stack: "Roblox Studio + RemoteEvents + DataStoreService", reason: "الأنسب للأنظمة التفاعلية داخل Roblox." };
  }
  if (text.includes("discord") || text.includes("بوت")) {
    return { primaryLanguage: "JavaScript (Node.js)", stack: "discord.js + REST API + JSON/DB", reason: "الأسرع في بناء البوتات والصلاحيات والتذاكر." };
  }
  if (text.includes("ocr") || text.includes("ai") || text.includes("python") || text.includes("تحليل")) {
    return { primaryLanguage: "Python + TypeScript", stack: "FastAPI / Worker + Mobile PWA", reason: "الأقوى في المعالجة والذكاء الاصطناعي مع واجهة جوال." };
  }
  if (text.includes("sql") || text.includes("قاعدة") || text.includes("اشتراك")) {
    return { primaryLanguage: "TypeScript + SQL", stack: "Node/Express + PostgreSQL", reason: "الأكثر أماناً وتنظيماً للصلاحيات والاشتراكات." };
  }
  return {
    primaryLanguage: "TypeScript / JavaScript",
    stack: "PWA Mobile Web + Node.js REST API",
    reason: "الأسرع للنشر وتشغيل الجوال والربط البرمجي."
  };
}

function summarizeExistingFiles(files = {}) {
  return Object.entries(files || {})
    .slice(-12)
    .map(([filePath, content]) => ({
      path: filePath,
      preview: String(content || "").slice(0, 350)
    }));
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== "string") return null;
  const fenced = raw.trim().match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const s = candidate.indexOf("{");
    const e = candidate.lastIndexOf("}");
    if (s !== -1 && e > s) {
      try { return JSON.parse(candidate.slice(s, e + 1)); } catch { return null; }
    }
    return null;
  }
}

async function callLLMAgent({ provider, systemPrompt, userPayload, allowFreeform = false }) {
  const cfg = PROVIDER_CONFIG[provider];
  const apiKey = cfg ? process.env[cfg.apiKeyEnv] : "";
  if (!cfg || !apiKey) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    const body = {
      model: process.env[`${provider.toUpperCase()}_MODEL`] || cfg.defaultModel,
      temperature: allowFreeform ? 0.55 : 0.35,
      max_tokens: 2400,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify(userPayload) }
      ]
    };
    if (!allowFreeform) body.response_format = { type: "json_object" };

    const res = await fetch(cfg.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      signal: ctrl.signal,
      body: JSON.stringify(body)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const rawText = data?.choices?.[0]?.message?.content || "";
    const parsed = safeParseJson(rawText);
    return parsed || { rawText };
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

  const ceoFallback = {
    reply: `تمام، استلمت طلبك: "${prompt}". اخترت ${stackInfo.primaryLanguage} (${stackInfo.stack}) لأنها ${stackInfo.reason} وزّعت الشرح على المبرمجين الثلاثة مع بناءً على الملفات الحالية في الجلسة.`,
    briefs: {
      dev_frontend: `طوّر واجهة الجوال للطلب (${prompt}) في frontend/ui.ts ووضّح الربط المتوقع مع الخادم.`,
      dev_backend: `جهّز منطق الخادم والـ API والتحقق وحفظ الحالة في backend/service.ts.`,
      dev_systems: `أضف سكربت الأتمتة والاختبارات وفحص التعارضات في systems/automation.ts.`,
      social_growth: `اكتب خطة إطلاق لـ TikTok وReels وDiscord تناسب (${prompt}) في growth/launch-playbook.md.`
    }
  };

  const ceoLLM =
    provider !== "mock"
      ? await callLLMAgent({
          provider,
          allowFreeform: true,
          systemPrompt: `${TEAM_ROSTER[0].prompt}\nمرجع السوشل والتطبيقات: ${knowledgeBlock}\nإذا أمكن أعد JSON بمفاتيح reply وbriefs، وإلا اكتب شرحاً واضحاً.`,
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
  const thread = [
    {
      id: `msg-ceo-${Date.now()}`,
      from: "ceo",
      fromName: "المدير التنفيذي (CEO)",
      to: "all",
      text: `${ceoPlan.reply}\n\n• اللغة المختارة: ${stackInfo.primaryLanguage}\n• البنية: ${stackInfo.stack}`
    }
  ];

  const changedFiles = [];

  for (const member of activeDevs) {
    const brief = ceoPlan.briefs[member.id] || `راجع الطلب: ${prompt}`;
    let filePath = `${member.ownedPrefix}module.txt`;
    let fileContent = "";
    let report = "";

    if (member.id === "dev_frontend") {
      filePath = "frontend/ui.ts";
      fileContent = `// مسار مبرمج 1 (الواجهات) — ${stackInfo.primaryLanguage}\nexport const featureSpec = ${JSON.stringify({ prompt, brief, stackInfo }, null, 2)};\n`;
      report = `حدّثت ${filePath} بمواصفات الواجهة والربط بناءً على شرح المدير والملفات السابقة.`;
    } else if (member.id === "dev_backend") {
      filePath = "backend/service.ts";
      fileContent = `// مسار مبرمج 2 (الخوادم والبيانات) — ${stackInfo.primaryLanguage}\nexport const serviceContract = ${JSON.stringify({ prompt, brief, stackInfo }, null, 2)};\n`;
      report = `حدّثت ${filePath} بعقد الخدمة والتحقق وحفظ البيانات.`;
    } else if (member.id === "dev_systems") {
      filePath = "systems/automation.ts";
      fileContent = `// مسار مبرمج 3 (الأنظمة والأتمتة) — ${stackInfo.primaryLanguage}\nexport const automationPlan = ${JSON.stringify({ prompt, brief, stackInfo }, null, 2)};\n`;
      report = `حدّثت ${filePath} لخطة الأتمتة وفحص التعارضات.`;
    } else if (member.id === "social_growth") {
      filePath = "growth/launch-playbook.md";
      fileContent = `# خطة السوشل والتطبيقات\n- الطلب: ${prompt}\n- الشرح: ${brief}\n- القنوات: ${SOCIAL_APPS_KNOWLEDGE.platforms.join("\n- ")}\n`;
      report = `جهّزت ${filePath} مع ربط القنوات والـ CTA بالطلب.`;
    } else {
      filePath = "qa/checklist.md";
      fileContent = `# مراجعة الجودة (QA)\n- اللغة المختارة: ${stackInfo.primaryLanguage}\n- الملفات المحدّثة: ${changedFiles.map((c) => c.path).join(", ") || "قيد التحديث"}\n- الحالة: جاهز للاختبار\n`;
      report = `راجعت التعديلات واعتمدت ${filePath}.`;
    }

    if (provider !== "mock") {
      const llm = await callLLMAgent({
        provider,
        allowFreeform: true,
        systemPrompt: `${member.prompt}\nمرجع السوشل والتطبيقات: ${knowledgeBlock}\nإذا أمكن أعد JSON بمفاتيح filePath وcontent وreport، وإلا اكتب شرحاً واضحاً مع الكود.`,
        userPayload: { prompt, brief, stackInfo, suggestedPath: filePath, existingFiles: fileContext }
      });
      if (llm?.filePath && typeof llm.content === "string") {
        const cleanPath = String(llm.filePath).replace(/^\/+/, "").replace(/\.\./g, "");
        if (cleanPath) {
          filePath = cleanPath;
          fileContent = llm.content;
        }
      } else if (llm?.rawText) {
        fileContent = `${fileContent}\n/* ملاحظات إضافية من الوكيل:\n${String(llm.rawText).slice(0, 1500)}\n*/\n`;
      }
      if (llm?.report) report = String(llm.report);
    }

    const wasUpdate = Object.prototype.hasOwnProperty.call(existingFiles, filePath);
    nextFiles[filePath] = fileContent;
    changedFiles.push({
      path: filePath,
      owner: member.id,
      action: wasUpdate ? "تحديث" : "إنشاء",
      summary: report
    });

    thread.push({
      id: `msg-${member.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      from: member.id,
      fromName: member.name,
      to: "ceo",
      text: `تلقيت شرح المدير: ${brief}\n\nالنتيجة: ${report}\nالملف (${wasUpdate ? "تحديث" : "إنشاء"}): ${filePath}`
    });
  }

  return { stackInfo, ceoPlan, thread, changedFiles, nextFiles };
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
      snapshots
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/company-run", async (req, res) => {
  try {
    const { sessionId = "default", provider = "mock", targetAgent = "all", prompt = "" } = req.body || {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return res.status(400).json({ ok: false, error: "اكتب طلبك أولاً." });

    const cleanSession = sanitizeSessionKey(sessionId);
    const cleanProvider = ["mock", "openai", "openrouter"].includes(String(provider).toLowerCase())
      ? String(provider).toLowerCase()
      : "mock";

    const state = await getSessionStateAsync(cleanSession);
    const userMsg = {
      id: `msg-user-${Date.now()}`,
      from: "founder",
      fromName: "أنت (المؤسس)",
      to: targetAgent,
      text: cleanPrompt
    };

    const result = await orchestrateCompanyRun({
      prompt: cleanPrompt,
      provider: cleanProvider,
      targetAgent,
      existingFiles: state.files || {}
    });

    const allMessages = [...(state.messages || []), userMsg, ...result.thread].slice(-120);
    const snapshot = {
      id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      agent: targetAgent,
      createdAt: new Date().toISOString()
    };

    await saveSessionSnapshot(cleanSession, snapshot, result.nextFiles, allMessages);

    const detailedReport = {
      summary: result.ceoPlan.reply,
      stack: `${result.stackInfo.primaryLanguage} — ${result.stackInfo.stack}`,
      changes: result.changedFiles.map((f) => ({
        path: f.path,
        owner: f.owner,
        action: f.action,
        summary: f.summary,
        bytes: Buffer.byteLength(result.nextFiles[f.path] || "", "utf8")
      })),
      nextSteps: [
        "راجع ملفات المسارات في تبويب (ملفات المسارات) وتأكد من أسماء الدوال والمتغيرات.",
        "إذا أعجبك التعديل اتركه، أو استخدم (اللقطات والتراجع) للرجوع لأي نقطة سابقة."
      ]
    };

    res.json({
      ok: true,
      sessionId: cleanSession,
      stackInfo: result.stackInfo,
      ceoReply: result.ceoPlan.reply,
      detailedReport,
      thread: result.thread,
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

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>Founder Studio — شركة البرمجة الذكية</title>
  <style>
    :root{--bg:#0b0c10;--panel:#13161d;--panel2:#191d27;--line:#272d3b;--text:#f5f7fa;--muted:#9aa4b2;--accent:#9e1b24;--accent2:#c62833}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    header{position:sticky;top:0;z-index:10;background:rgba(11,12,16,.92);backdrop-filter:blur(10px);border-bottom:1px solid var(--line);padding:12px 14px;display:flex;justify-content:space-between;align-items:center;gap:8px}
    .brand{display:flex;align-items:center;gap:10px}
    .badge{width:34px;height:34px;border-radius:10px;background:linear-gradient(135deg,var(--accent),var(--accent2));display:grid;place-items:center;font-weight:800}
    .title{font-weight:700;font-size:15px}
    .sub{font-size:11px;color:var(--muted)}
    .wrap{max-width:1040px;margin:0 auto;padding:14px;display:grid;gap:12px}
    .grid{display:grid;grid-template-columns:280px 1fr;gap:12px}
    @media(max-width:820px){.grid{grid-template-columns:1fr}}
    .card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px}
    .card h3{margin:0 0 10px;font-size:14px;display:flex;justify-content:space-between;align-items:center}
    .roster-item{padding:9px 10px;border-radius:10px;background:var(--panel2);border:1px solid var(--line);margin-bottom:7px}
    .roster-item strong{display:block;font-size:12.5px}
    .roster-item span{font-size:11px;color:var(--muted)}
    .controls{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:8px}
    @media(max-width:600px){.controls{grid-template-columns:1fr}}
    input,select,textarea,button{width:100%;border-radius:10px;border:1px solid var(--line);background:#0d1016;color:var(--text);padding:10px;font-size:13.5px}
    textarea{min-height:92px;resize:vertical}
    .actions{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
    button{cursor:pointer;font-weight:700}
    .btn-primary{background:linear-gradient(135deg,var(--accent),var(--accent2));border-color:#d1343f;flex:2}
    .btn-ghost{background:var(--panel2);flex:1}
    .chat{display:flex;flex-direction:column;gap:8px;max-height:430px;overflow:auto;padding-left:4px}
    .msg{padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:var(--panel2);font-size:13px;line-height:1.55;white-space:pre-wrap}
    .msg.founder{background:#231217;border-color:#5a1d26}
    .msg.ceo{background:#151b28;border-color:#2d3d5c}
    .msg-head{font-size:11px;color:var(--muted);margin-bottom:4px;font-weight:700}
    .tabs{display:flex;gap:6px;margin-bottom:10px}
    .tab{padding:7px 10px;border-radius:9px;background:var(--panel2);font-size:12px;border:1px solid var(--line)}
    .tab.active{background:var(--accent);border-color:var(--accent2)}
    .list-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--line);border-radius:10px;margin-bottom:6px;font-size:12px;background:#0f1218}
    pre{margin:0;background:#090b0f;border:1px solid var(--line);border-radius:10px;padding:10px;font-size:11.5px;overflow:auto;max-height:280px}
    .pill{font-size:11px;padding:3px 8px;border-radius:999px;background:#172b22;color:#6ee7b7;border:1px solid #24543d}
    #reportBox{margin-top:10px}
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="badge">FS</div>
      <div>
        <div class="title">Founder Studio</div>
        <div class="sub">CEO + 3 مبرمجين + سوشل وتطبيقات + تقرير تعديلات</div>
      </div>
    </div>
    <span class="pill" id="stackPill">جاهز</span>
  </header>

  <div class="wrap">
    <div class="grid">
      <aside class="card">
        <h3>فريق الشركة <span class="sub">مسارات مستقلة</span></h3>
        <div id="roster"></div>
        <h3 style="margin-top:12px">نبذة السوشل والتطبيقات</h3>
        <div id="knowledge" class="sub" style="line-height:1.6"></div>
      </aside>

      <main class="card">
        <div class="controls">
          <input id="sessionId" value="default" placeholder="اسم الجلسة (sessionId)" />
          <select id="provider">
            <option value="mock">وضع المحاكاة (mock)</option>
            <option value="openrouter">OpenRouter</option>
            <option value="openai">OpenAI</option>
          </select>
          <select id="targetAgent">
            <option value="all">إرسال للشركة كاملة (CEO + 3 مبرمجين)</option>
            <option value="ceo">المدير التنفيذي فقط</option>
            <option value="dev_frontend">مبرمج 1 — الواجهات</option>
            <option value="dev_backend">مبرمج 2 — الخوادم</option>
            <option value="dev_systems">مبرمج 3 — الأنظمة</option>
            <option value="social_growth">مختص السوشل والتطبيقات</option>
          </select>
        </div>

        <textarea id="prompt" placeholder="اطلب أي شيء: مثلاً ابنِ منصة اشتراكات مع بوت ديسكورد وخطة نشر على تيك توك..."></textarea>
        <div class="actions">
          <button class="btn-primary" id="sendBtn">إرسال إلى المدير التنفيذي</button>
          <button class="btn-ghost" id="refreshBtn">تحديث الحالة</button>
        </div>

        <div id="reportBox"></div>

        <div style="margin-top:14px">
          <div class="tabs">
            <button class="tab active" data-tab="chatTab">غرفة التنفيذ والردود</button>
            <button class="tab" data-tab="filesTab">ملفات المسارات</button>
            <button class="tab" data-tab="snapsTab">اللقطات والتراجع</button>
          </div>

          <div id="chatTab">
            <div class="chat" id="chat"></div>
          </div>

          <div id="filesTab" style="display:none">
            <div id="fileList" style="margin-bottom:8px"></div>
            <pre id="fileViewer">اختر ملفاً لعرض محتواه.</pre>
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
        ["chatTab", "filesTab", "snapsTab"].forEach((id) => {
          document.getElementById(id).style.display = id === btn.dataset.tab ? "block" : "none";
        });
      };
    });

    function renderRoster(roster = [], knowledge = {}) {
      document.getElementById("roster").innerHTML = roster.map((r) =>
        '<div class="roster-item"><strong>' + escapeHtml(r.name) + '</strong><span>المسار: ' + escapeHtml(r.ownedPrefix) + '</span></div>'
      ).join("");
      const plats = (knowledge.platforms || []).map((p) => '• ' + p).join('<br>');
      document.getElementById("knowledge").innerHTML = plats;
    }

    function renderReport(report) {
      const el = document.getElementById("reportBox");
      if (!el || !report) return;
      const rows = (report.changes || [])
        .map((c) => "<li><b>" + escapeHtml(c.path) + "</b> [" + escapeHtml(c.action || "تحديث") + "] (" + escapeHtml(c.owner) + " — " + c.bytes + " بايت): " + escapeHtml(c.summary || "") + "</li>")
        .join("");
      const next = (report.nextSteps || []).map((n) => "<li>" + escapeHtml(n) + "</li>").join("");
      el.innerHTML =
        '<div class="msg ceo"><div class="msg-head">تقرير المدير التنفيذي — وش صار بالضبط</div>' +
        escapeHtml(report.summary || "") +
        '<div style="margin-top:6px;font-size:12px;color:#cbd5e1">التقنية: ' + escapeHtml(report.stack || "") + "</div>" +
        (rows ? '<ul style="margin:6px 0 0;padding-right:18px">' + rows + "</ul>" : "") +
        (next ? '<div style="margin-top:6px;font-size:12px;color:#9aa4b2">الخطوات التالية:</div><ul style="margin:4px 0 0;padding-right:18px">' + next + "</ul>" : "") +
        "</div>";
    }

    function renderChat(messages = []) {
      const box = document.getElementById("chat");
      if (!messages.length) {
        box.innerHTML = '<div class="msg">اكتب طلبك بالأعلى ليبدأ المدير التنفيذي بشرح الخطة للمبرمجين الثلاثة.</div>';
        return;
      }
      box.innerHTML = messages.map((m) => {
        const cls = m.from === "founder" ? "msg founder" : (m.from === "ceo" ? "msg ceo" : "msg");
        return '<div class="' + cls + '"><div class="msg-head">' + (m.fromName || m.from) + '</div>' + escapeHtml(m.text || "") + '</div>';
      }).join("");
      box.scrollTop = box.scrollHeight;
    }

    function renderFiles(files = {}) {
      currentFiles = files || {};
      const keys = Object.keys(currentFiles);
      const list = document.getElementById("fileList");
      if (!keys.length) {
        list.innerHTML = '<div class="sub">لا توجد ملفات مولّدة بعد.</div>';
        return;
      }
      list.innerHTML = keys.map((k) =>
        '<div class="list-row"><span>' + escapeHtml(k) + '</span><button class="btn-ghost" style="width:auto;padding:5px 10px" onclick="viewFile(\\'' + escapeJs(k) + '\\')">عرض</button></div>'
      ).join("");
      viewFile(keys[0]);
    }

    window.viewFile = (k) => {
      document.getElementById("fileViewer").textContent = currentFiles[k] || "";
    };

    function renderSnaps(snaps = []) {
      const box = document.getElementById("snapList");
      if (!snaps.length) {
        box.innerHTML = '<div class="sub">لا توجد لقطات بعد.</div>';
        return;
      }
      box.innerHTML = snaps.map((s) =>
        '<div class="list-row"><span>' + escapeHtml(s.id) + ' (' + (s.filesCount || 0) + ' ملفات)</span><button class="btn-ghost" style="width:auto;padding:5px 10px" onclick="rollbackSnap(\\'' + escapeJs(s.id) + '\\')">تراجع</button></div>'
      ).join("");
    }

    window.rollbackSnap = async (snapshotId) => {
      const res = await fetch("/api/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sid(), snapshotId })
      });
      const data = await res.json();
      if (data.ok) {
        renderFiles(data.files || {});
        document.getElementById("stackPill").textContent = "تم التراجع: " + snapshotId;
      }
    };

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    function escapeJs(s) {
      return String(s).replace(/\\\\/g, "\\\\").replace(/'/g, "\\'");
    }

    async function loadState() {
      const res = await fetch("/api/state?sessionId=" + encodeURIComponent(sid()));
      const data = await res.json();
      if (!data.ok) return;
      renderRoster(data.roster, data.knowledge);
      renderChat(data.messages);
      renderFiles(data.files);
      renderSnaps(data.snapshots);
    }

    document.getElementById("sendBtn").onclick = async () => {
      const prompt = document.getElementById("prompt").value.trim();
      if (!prompt) return;
      const btn = document.getElementById("sendBtn");
      btn.disabled = true;
      document.getElementById("stackPill").textContent = "جاري التنسيق...";
      try {
        const res = await fetch("/api/company-run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: sid(),
            provider: document.getElementById("provider").value,
            targetAgent: document.getElementById("targetAgent").value,
            prompt
          })
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || "فشل التنفيذ");
        document.getElementById("stackPill").textContent = data.stackInfo?.primaryLanguage || "تم";
        renderReport(data.detailedReport);
        renderChat(data.messages);
        renderFiles(data.files);
        await loadState();
      } catch (e) {
        document.getElementById("stackPill").textContent = "خطأ: " + e.message;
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

app.listen(PORT, () => {
  console.log("[founder-studio] running on port", PORT);
});
