export type Role = "user" | "assistant";
export type Mode = "chat" | "agent";
export type ThemeMode = "auto" | "light" | "dark";
export type NavKey = "chat" | "agent" | "projects" | "files";
export type Policy = "auto" | "ask" | "off";
export type PlanStatus = "running" | "awaiting" | "done" | "denied" | "stopped";
export type StepStatus = "done" | "running" | "pending" | "awaiting" | "denied" | "stopped";
export type InspectorTab = "trace" | "terminal" | "context";
export type StreamSpeed = "fast" | "normal" | "instant";
export type Tone = "teal" | "amber" | "ink";

export interface ModelInfo {
  id: string;
  name: string;
  tag: string;
  tone: Tone;
  desc: string;
}

export interface ToolInfo {
  id: string;
  name: string;
  desc: string;
  policy: Policy;
}

export interface Project {
  id: string;
  name: string;
  desc: string;
  prompt: string;
}

export interface WorkspaceFile {
  id: string;
  name: string;
  type: string;
  size: string;
  source: string;
  content: string;
}

export interface TraceItem {
  title: string;
  tool: string;
  status: string;
  duration: string;
  detail: string;
}

export interface PlanStep {
  title: string;
  tool: string;
  status: StepStatus;
  duration: string;
  detail: string;
}

export interface ApprovalGate {
  tool: string;
  reason: string;
  command: string;
}

export interface AgentPlan {
  status: PlanStatus;
  steps: PlanStep[];
  pendingApproval: ApprovalGate | null;
}

export interface ChatMessage {
  id: string;
  role: Role;
  mode: Mode;
  text: string;
  time: string;
  streaming?: boolean;
  error?: boolean;
  attachments?: string[];
  feedback?: "up" | null;
  agentPlan?: AgentPlan;
}

export interface Conversation {
  id: string;
  title: string;
  mode: Mode;
  model: string;
  projectId: string | null;
  updatedAt: number;
  traces: TraceItem[];
  terminalLog: string;
  messages: ChatMessage[];
}

export interface Settings {
  streamSpeed: StreamSpeed;
  temperature: number;
  systemPrompt: string;
  endpoint: string;
}

export interface DialogState {
  type: "tools" | "settings" | "project" | "preview" | "command";
  fileId?: string;
}

export const STORAGE_NAME = "nabd-agent-pro";
export const LEGACY_STORAGE_KEY = "nabd_agent_unified_v1";
export const IDLE_TIMEOUT_MS = 45_000;
export const MAX_READ_BYTES = 512 * 1024;
export const MAX_PERSISTED_FILE_CHARS = 20_000;
export const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([type="hidden"]):not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

const TEXT_LIKE =
  /^(text\/|application\/(json|xml|yaml|x-yaml|javascript))|\.(md|txt|go|js|jsx|ts|tsx|json|ya?ml|css|html|py|rs|java|sh|sql|toml|ini|csv)$/i;

export const MODELS: ModelInfo[] = [
  {
    id: "auto",
    name: "التوجيه التلقائي",
    tag: "ذكي",
    tone: "teal",
    desc: "يختار النموذج الأنسب حسب تعقيد المهمة",
  },
  {
    id: "anthropic",
    name: "Claude 3.7 Sonnet",
    tag: "برمجة",
    tone: "amber",
    desc: "تحليل الشيفرة وتدقيق البنية المعمارية",
  },
  {
    id: "google",
    name: "Gemini 2.5 Pro",
    tag: "سياق طويل",
    tone: "teal",
    desc: "ملفات كبيرة وبحث متعدد المصادر",
  },
  {
    id: "openai",
    name: "GPT-4o / o3",
    tag: "متوازن",
    tone: "ink",
    desc: "استدلال منظم وإجابات مباشرة",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    tag: "متعدد",
    tone: "ink",
    desc: "وصول موحّد لنماذج مفتوحة وتجارية",
  },
  {
    id: "local",
    name: "نموذج محلي",
    tag: "خصوصية",
    tone: "teal",
    desc: "تشغيل داخل الشبكة بدون خروج البيانات",
  },
];

export const DEFAULT_TOOLS: ToolInfo[] = [
  {
    id: "web",
    name: "البحث في الويب",
    desc: "توثيق حديث ومصادر عامة",
    policy: "auto",
  },
  {
    id: "browser",
    name: "المتصفح الآمن",
    desc: "فتح الصفحات ضمن قائمة نطاقات مسموحة",
    policy: "ask",
  },
  {
    id: "files",
    name: "ملفات مساحة العمل",
    desc: "قراءة المرفقات وكتابة المخرجات",
    policy: "auto",
  },
  {
    id: "terminal",
    name: "الطرفية المعزولة",
    desc: "أوامر البناء والاختبار داخل بيئة مقيدة",
    policy: "ask",
  },
  {
    id: "mcp",
    name: "خوادم MCP",
    desc: "أدوات وقواعد بيانات خارجية",
    policy: "off",
  },
  {
    id: "github",
    name: "تكامل GitHub",
    desc: "قراءة المستودعات ومراجعة طلبات الدمج",
    policy: "auto",
  },
];

export const SEED_PROJECTS: Project[] = [
  {
    id: "proj-nabd-go",
    name: "Nabd Go Backend",
    desc: "خادم Go لنقطة /api/chat ببث SSE وبوابات موافقة.",
    prompt:
      "التزم بمعايير أمان Go، استخدم context.Context لإلغاء البث، واطلب الموافقة قبل أي أمر تعديل.",
  },
  {
    id: "proj-ui-rtl",
    name: "هوية Nabd RTL",
    desc: "تجربة عربية بهوية نبض وتيل، سريعة على الهاتف.",
    prompt: "احرص على اتساق الاتجاه من اليمين وتباين الألوان ووضوح اللمس.",
  },
  {
    id: "proj-security",
    name: "التدقيق الأمني",
    desc: "مفاتيح الخادم، صلاحيات الأدوات، وفصل المؤكد عن الافتراض.",
    prompt: "صنّف الملاحظات P0 ثم P1 ثم P2، ولا تخلط الفحص المؤكد بالتخمين.",
  },
];

const GO_HANDLER = [
  "package api",
  "",
  "import (",
  '\t"encoding/json"',
  '\t"fmt"',
  '\t"net/http"',
  ")",
  "",
  "type ChatReq struct {",
  '\tModel    string   `json:"model"`',
  '\tMode     string   `json:"mode"`',
  '\tWeb      bool     `json:"web"`',
  '\tTools    []string `json:"tools"`',
  "\tMessages []struct {",
  '\t\tRole    string `json:"role"`',
  '\t\tContent string `json:"content"`',
  '\t} `json:"messages"`',
  "}",
  "",
  "func ChatHandler(w http.ResponseWriter, r *http.Request) {",
  "\tvar req ChatReq",
  "\tif err := json.NewDecoder(r.Body).Decode(&req); err != nil {",
  '\t\thttp.Error(w, "invalid json", http.StatusBadRequest)',
  "\t\treturn",
  "\t}",
  '\tw.Header().Set("Content-Type", "text/event-stream; charset=utf-8")',
  '\tw.Header().Set("Cache-Control", "no-cache")',
  '\tw.Header().Set("X-Accel-Buffering", "no")',
  "\tflusher, ok := w.(http.Flusher)",
  "\tif !ok {",
  "\t\treturn",
  "\t}",
  '\tfor _, chunk := range []string{"مرحباً", " من ", "Nabd Go SSE"} {',
  "\t\tselect {",
  "\t\tcase <-r.Context().Done():",
  "\t\t\treturn",
  "\t\tdefault:",
  '\t\t\tfmt.Fprintf(w, "data: %s\\n\\n", chunk)',
  "\t\t\tflusher.Flush()",
  "\t\t}",
  "\t}",
  '\tfmt.Fprint(w, "data: [DONE]\\n\\n")',
  "\tflusher.Flush()",
  "}",
].join("\n");

export const SEED_FILES: WorkspaceFile[] = [
  {
    id: "file-1",
    name: "chat_handler.go",
    type: "Go",
    size: "1.3 KB",
    source: "مخرج وكيل",
    content: GO_HANDLER,
  },
  {
    id: "file-2",
    name: "agent_policy.yaml",
    type: "YAML",
    size: "580 B",
    source: "مساحة العمل",
    content: [
      "version: 1",
      "approval_gates:",
      "  terminal:",
      "    mode: require_approval",
      "    deny_patterns:",
      '      - "git reset --hard"',
      '      - "rm -rf /"',
      "  browser:",
      "    mode: host_allowlist",
      "    require_approval_for_new_host: true",
    ].join("\n"),
  },
  {
    id: "file-3",
    name: "roadmap_unified.md",
    type: "Markdown",
    size: "920 B",
    source: "مرفق",
    content: [
      "# خارطة طريق Nabd Agent",
      "",
      "- [x] هوية نبض وتيل مع مظهر فاتح وداكن",
      "- [x] بث تدريجي مع تمرير لاصق",
      "- [x] نقل SSE ونص عادي ومهلة خمول 45 ثانية",
      "- [x] بوابة موافقة قابلة للإيقاف",
      "- [ ] ربط خادم Go عبر /api/chat",
    ].join("\n"),
  },
];

const SEED_T1 = Date.UTC(2026, 10, 30, 11, 40);
const SEED_T2 = Date.UTC(2026, 10, 29, 18, 15);

export const SEED_CONVERSATIONS: Conversation[] = [
  {
    id: "conv-seed-1",
    title: "تدقيق معالج /api/chat",
    mode: "agent",
    model: "anthropic",
    projectId: "proj-nabd-go",
    updatedAt: SEED_T1,
    traces: [
      {
        title: "قراءة ملفات المشروع",
        tool: "files",
        status: "done",
        duration: "150ms",
        detail: "chat_handler.go و agent_policy.yaml",
      },
      {
        title: "فحص إلغاء السياق وبث SSE",
        tool: "terminal",
        status: "done",
        duration: "380ms",
        detail: "go vet ./... بعد الموافقة",
      },
    ],
    terminalLog:
      "$ go vet ./...\n[OK] 0 issues in api/chat_handler.go\n$ go test -race ./...\nPASS  nabd/api  0.378s",
    messages: [
      {
        id: "m1",
        role: "user",
        mode: "agent",
        text: "راجع chat_handler.go وتأكد من توافقه مع طبقة SSE.",
        time: "14:40",
      },
      {
        id: "m2",
        role: "assistant",
        mode: "agent",
        time: "14:40",
        text: [
          "### نتيجة المراجعة",
          "",
          "> المعالج **ChatHandler** متوافق مع `text/event-stream` و`text/plain`.",
          "",
          "- [x] يقرأ حمولة POST JSON.",
          "- [x] يضبط `X-Accel-Buffering: no` ويرسل `data: [DONE]`.",
          "- [x] يحترم `r.Context().Done()` عند الإيقاف أو مهلة الخمول.",
        ].join("\n"),
        agentPlan: {
          status: "done",
          pendingApproval: null,
          steps: [
            {
              title: "قراءة chat_handler.go",
              tool: "files",
              status: "done",
              duration: "150ms",
              detail: "تحليل بنية ChatReq",
            },
            {
              title: "فحص السباق والأخطاء",
              tool: "terminal",
              status: "done",
              duration: "380ms",
              detail: "go test -race ./...",
            },
            {
              title: "توثيق التوافق",
              tool: "router",
              status: "done",
              duration: "140ms",
              detail: "جاهز للربط",
            },
          ],
        },
      },
    ],
  },
  {
    id: "conv-seed-2",
    title: "توزيع النماذج في الموجّه",
    mode: "chat",
    model: "google",
    projectId: null,
    updatedAt: SEED_T2,
    traces: [],
    terminalLog: "",
    messages: [
      {
        id: "m3",
        role: "user",
        mode: "chat",
        text: "ما أفضل توزيع للنماذج حسب نوع المهمة؟",
        time: "21:15",
      },
      {
        id: "m4",
        role: "assistant",
        mode: "chat",
        time: "21:15",
        text: [
          "### توزيع مقترح",
          "",
          "| المهمة | النموذج | السبب |",
          "| --- | --- | --- |",
          "| ملفات ضخمة | Gemini 2.5 Pro | سياق طويل واستخراج أدق |",
          "| تدقيق الكود | Claude 3.7 Sonnet | تعديلات برمجية أدق |",
          "| بيانات حساسة | نموذج محلي | تبقى داخل الشبكة |",
        ].join("\n"),
      },
    ],
  },
];

export const SUGGESTIONS: { title: string; detail: string; mode: Mode; prompt: string; tone: Tone }[] = [
  {
    title: "تدقيق مستودع",
    detail: "خطة وكيل مع بوابة موافقة",
    mode: "agent",
    tone: "teal",
    prompt: "نفّذ تدقيقاً أمنياً ومعمارياً لمستودع Go وأنشئ خطة تحسين مرتبة حسب الأولوية",
  },
  {
    title: "بحث ومقارنة",
    detail: "جدول فروقات جاهز للتصدير",
    mode: "agent",
    tone: "amber",
    prompt: "ابحث عن أحدث تطورات بروتوكول MCP ولخّص الفروقات العملية في جدول",
  },
  {
    title: "معالج Go للبث",
    detail: "SSE متوافق مع طبقة النقل",
    mode: "chat",
    tone: "ink",
    prompt: "اكتب بنية Go HTTP Handler آمنة لنقطة /api/chat لبث الردود عبر SSE مع إلغاء السياق",
  },
  {
    title: "تحليل الملفات",
    detail: "قراءة نصية حتى 512 ك.ب",
    mode: "chat",
    tone: "amber",
    prompt: "حلّل الملفات المرفقة واستخرج المهام العاجلة والمخاطر التقنية",
  },
];

export function modelById(id: string): ModelInfo {
  return MODELS.find((m) => m.id === id) ?? MODELS[0]!;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function nowTime(): string {
  return new Date().toLocaleTimeString("ar-IQ", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatStamp(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const day = start(d);
  const today = start(now);
  let label = d.toLocaleDateString("ar-IQ", { day: "numeric", month: "short" });
  if (day === today) label = "اليوم";
  else if (day === today - 86_400_000) label = "أمس";
  const clock = d.toLocaleTimeString("ar-IQ", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${label} · ${clock}`;
}

export function enabledTools(tools: ToolInfo[]): ToolInfo[] {
  return tools.filter((t) => t.policy !== "off");
}

export async function readFileSafely(file: File): Promise<string> {
  const textual = TEXT_LIKE.test(file.type || "") || TEXT_LIKE.test(file.name);
  if (!textual || file.size > MAX_READ_BYTES) {
    return `// ${file.name} (${formatBytes(file.size)}) — ملف ثنائي أو أكبر من 512 ك.ب، ولم تُقرأ محتوياته`;
  }
  try {
    return await file.text();
  } catch {
    return `// تعذّر قراءة ${file.name}`;
  }
}

export function normalizeEndpoint(
  value: string,
  origin: string,
): { ok: true; value: string; external: boolean } | { ok: false; reason: string } {
  const v = value.trim();
  if (!v) return { ok: true, value: "", external: false };
  let url: URL;
  try {
    url = new URL(v, origin);
  } catch {
    return { ok: false, reason: "صيغة العنوان غير صالحة" };
  }
  if (!/^https?:$/.test(url.protocol)) return { ok: false, reason: "يُسمح ببروتوكولي http و https فقط" };
  const external = url.origin !== origin;
  if (external && url.protocol !== "https:") {
    return { ok: false, reason: "النطاقات الخارجية تتطلب HTTPS" };
  }
  return { ok: true, value: v, external };
}

/**
 * Validate `window.NABD_CONFIG?.endpoint` through `normalizeEndpoint` without
 * overriding an endpoint the user has already configured.
 */
export function resolveConfiguredEndpoint(
  rawEndpoint: unknown,
  currentEndpoint: string,
  origin: string,
): string | null {
  if (currentEndpoint.trim() || typeof rawEndpoint !== "string") return null;
  const checked = normalizeEndpoint(rawEndpoint, origin);
  if (!checked.ok || !checked.value) return null;
  return checked.value;
}

/** Allow only http(s), same-origin single-slash paths, or fragment anchors (blocks `//host`). */
export function isSafeMarkdownHref(href: string): boolean {
  return /^(https?:\/\/|\/(?!\/)|#)/i.test(href.trim());
}

/**
 * Keep the welcome screen anchored at the top when a conversation has no
 * messages; only auto-scroll to the bottom when messages exist and sticky
 * tracking is active.
 */
export function computeChatScrollTop(input: {
  hasMessages: boolean;
  isSticky: boolean;
  scrollHeight: number;
}): number | null {
  if (!input.hasMessages) return 0;
  return input.isSticky ? input.scrollHeight : null;
}

export function reconcileConversations(list: Conversation[] | undefined): Conversation[] {
  return (list ?? []).map((conv) => ({
    ...conv,
    traces: conv.traces ?? [],
    terminalLog: conv.terminalLog ?? "",
    projectId: conv.projectId ?? null,
    updatedAt: typeof conv.updatedAt === "number" ? conv.updatedAt : Date.now(),
    messages: (conv.messages ?? []).map((msg) => {
      let next: ChatMessage = msg.streaming
        ? { ...msg, streaming: false, text: msg.text || "انقطع التوليد قبل اكتماله." }
        : msg;
      const plan = next.agentPlan;
      if (plan && (plan.status === "running" || plan.status === "awaiting")) {
        next = {
          ...next,
          agentPlan: {
            ...plan,
            status: "stopped",
            pendingApproval: null,
            steps: plan.steps.map((step) =>
              step.status === "running" || step.status === "pending" || step.status === "awaiting"
                ? { ...step, status: "stopped" }
                : step,
            ),
          },
        };
      }
      return next;
    }),
  }));
}

export function buildSimulatedReply(input: {
  prompt: string;
  agent: boolean;
  modelName: string;
  projectName: string | null;
  toolIds: string[];
  web: boolean;
  files: { name: string; content: string }[];
}): string {
  const { prompt, agent, modelName, projectName, toolIds, web, files } = input;
  const lower = prompt.toLowerCase();
  if (prompt.includes("/api/chat") || lower.includes("sse") || lower.includes("go")) {
    return [
      "### معالج Go لبث SSE",
      "",
      "> يتوافق هذا الشكل مع قارئ `text/event-stream` ومهلة الخمول وإلغاء السياق.",
      "",
      "```go",
      "func ChatHandler(w http.ResponseWriter, r *http.Request) {",
      '\tw.Header().Set("Content-Type", "text/event-stream; charset=utf-8")',
      '\tw.Header().Set("Cache-Control", "no-cache")',
      '\tw.Header().Set("X-Accel-Buffering", "no")',
      "\tflusher, ok := w.(http.Flusher)",
      "\tif !ok { return }",
      "\tselect {",
      "\tcase <-r.Context().Done():",
      "\t\treturn",
      "\tdefault:",
      '\t\tfmt.Fprintf(w, "data: %s\\n\\n", "مرحباً من خادم Nabd")',
      "\t\tflusher.Flush()",
      "\t}",
      '\tfmt.Fprint(w, "data: [DONE]\\n\\n")',
      "\tflusher.Flush()",
      "}",
      "```",
      "",
      `- **النموذج:** ${modelName}`,
      `- **المشروع:** ${projectName ?? "عام"}`,
      `- **الأدوات:** \`${toolIds.join(", ") || "لا يوجد"}\``,
    ].join("\n");
  }

  if (prompt.includes("MCP") || prompt.includes("مقارنة") || web) {
    return [
      "### اتصال مباشر مقابل MCP",
      "",
      "| المعيار | API مباشر | بروتوكول MCP |",
      "| --- | --- | --- |",
      "| التوسع | مخصص لكل أداة | خوادم بأدوات قياسية |",
      "| الصلاحيات | داخل كود الخادم | سياسة معزولة لكل أداة |",
      "| الإطلاق | أسرع للمشروع الصغير | أنسب للوكيل متعدد الأدوات |",
      "",
      "---",
      "",
      "1. صدّر المحادثة من زر التنزيل في الشريط العلوي.",
      "2. عدّل سياسة كل أداة من «الأدوات والصلاحيات».",
    ].join("\n");
  }

  if (files.length) {
    const excerpt = files[0]!.content.split("\n").slice(0, 8).join("\n");
    return [
      "### قراءة الملفات",
      "",
      `دخلت **${files.length}** ملفات إلى سياق الجلسة: ${files.map((f) => f.name).join("، ")}.`,
      "",
      "- [x] قُرئ النص داخل المتصفح دون رفعه إلى خادم المعاينة.",
      "- [ ] الربط الفعلي يتم عند ضبط نقطة `/api/chat`.",
      "",
      "```text",
      excerpt || "(لا يوجد نص مقروء)",
      "```",
    ].join("\n");
  }

  const brief = prompt.length > 110 ? `${prompt.slice(0, 110)}…` : prompt;
  return [
    `استُلم الطلب في وضع **${agent ? "الوكيل" : "المحادثة"}** عبر **${modelName}**.`,
    "",
    `- **الملخص:** ${brief || "بدون نص"}`,
    `- **الأدوات النشطة:** ${toolIds.length} (${web ? "البحث مفعّل" : "البحث متوقف"})`,
    "- **للربط:** ضع مسار `/api/chat` أو عنوان HTTPS في الإعدادات. المعاينة تبث الرد محلياً عند ترك العنوان فارغاً.",
  ].join("\n");
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

declare global {
  interface Window {
    NABD_CONFIG?: { endpoint?: string };
  }
}
