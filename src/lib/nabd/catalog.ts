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

export type ToolImplementationStatus = "implemented" | "partially_implemented" | "not_implemented";

export type ModelToolSupport = "supported" | "conditional" | "chat_only";

export const DEFAULT_OPENROUTER_MODEL = "openai/gpt-4o-mini";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";

export interface ModelInfo {
  id: string;
  name: string;
  shortName: string;
  provider: string;
  upstreamModel: string;
  tag: string;
  tone: Tone;
  desc: string;
  /** True only when built-in defaults are verified for native OpenAI tool calling. */
  supportsTools: boolean;
  /** Explicit capability level used for fail-closed checks and honest UI labels. */
  toolSupport: ModelToolSupport;
}

export interface ToolInfo {
  id: string;
  name: string;
  desc: string;
  policy: Policy;
  implementationStatus?: ToolImplementationStatus;
  availabilityNote?: string;
  mandatoryApproval?: boolean;
}

export interface ServerToolCatalogEntry {
  id: string;
  name?: string;
  desc?: string;
  policy: Policy;
  implementationStatus?: ToolImplementationStatus;
  availabilityNote?: string;
  executable?: boolean;
  requiresApproval?: boolean;
}

export function isMandatoryApprovalTool(toolId: string): boolean {
  return toolId === "terminal" || toolId === "mcp" || toolId.startsWith("mcp.");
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

export interface ApprovalGatePreview {
  action?: string;
  repo?: string;
  branch?: string;
  fromBranch?: string;
  path?: string;
  mode?: string;
  sha?: string;
  message?: string;
  contentBytes?: number;
  contentSha256?: string;
  payloadSha256?: string;
  contentPreview?: string;
  truncated?: boolean;
  title?: string;
  head?: string;
  base?: string;
  headToBase?: string;
  draft?: boolean;
  bodyPreview?: string;
  bodyTruncated?: boolean;
  allowlist?: string;
  command?: string;
  args?: string;
  cwd?: string;
  mcpServer?: string;
  mcpTool?: string;
  metadataHash?: string;
  [key: string]: unknown;
}

export interface ApprovalGate {
  tool: string;
  reason: string;
  command: string;
  approvalId?: string;
  requestId?: string;
  toolCallId?: string;
  argsHash?: string;
  expiresAt?: number;
  validatedArgs?: Record<string, unknown>;
  /** معاينة منظّمة ومحدودة الحجم للعمليات ذات الأثر الجانبي. */
  preview?: ApprovalGatePreview;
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
  incomplete?: boolean;
  aborted?: boolean;
  provider?: string;
  actualModel?: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  requestId?: string;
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
  /** Parallel MCP server URL; empty disables MCP search. */
  parallelMcpUrl: string;
}

export const DEFAULT_PARALLEL_MCP_URL = "https://mcp.parallel.ai/mcp";

export interface DialogState {
  type: "tools" | "settings" | "project" | "preview" | "command" | "auth" | "templates";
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
    name: "التوجيه التلقائي (UnoRouter)",
    shortName: "تلقائي",
    provider: "unorouter",
    upstreamModel: "gemini-3-flash:free",
    tag: "دردشة فقط",
    tone: "ink",
    supportsTools: false,
    toolSupport: "chat_only",
    desc: "دردشة فقط عبر UnoRouter (gemini-3-flash:free) — لا يمرّر أدوات نبض في وضع الوكيل",
  },
  {
    id: "openrouter-direct",
    name: "OpenRouter المباشر",
    shortName: "OpenRouter مباشر",
    provider: "openrouter",
    upstreamModel: DEFAULT_OPENROUTER_MODEL,
    tag: "يدعم الأدوات",
    tone: "teal",
    supportsTools: true,
    toolSupport: "supported",
    desc: `اتصال مباشر بـ OpenRouter (OPENROUTER_API_KEY)؛ الافتراضي ${DEFAULT_OPENROUTER_MODEL} مع دعم OPENROUTER_MODEL`,
  },
  {
    id: "openai-direct",
    name: "OpenAI المباشر",
    shortName: "OpenAI مباشر",
    provider: "openai",
    upstreamModel: DEFAULT_OPENAI_MODEL,
    tag: "يدعم الأدوات",
    tone: "teal",
    supportsTools: true,
    toolSupport: "supported",
    desc: `اتصال مباشر بـ OpenAI (OPENAI_API_KEY)؛ الافتراضي ${DEFAULT_OPENAI_MODEL} مع دعم OPENAI_MODEL`,
  },
  {
    id: "anthropic",
    name: "Claude Haiku 5.5 (UnoRouter)",
    shortName: "Claude Haiku 5.5",
    provider: "unorouter",
    upstreamModel: "claude-haiku-5-5:free",
    tag: "دردشة فقط",
    tone: "amber",
    supportsTools: false,
    toolSupport: "chat_only",
    desc: "دردشة فقط عبر UnoRouter (claude-haiku-5-5:free) — لا يدعم أدوات نبض",
  },
  {
    id: "google",
    name: "Gemini 3 Flash (UnoRouter)",
    shortName: "Gemini 3 Flash",
    provider: "unorouter",
    upstreamModel: "gemini-3-flash:free",
    tag: "دردشة فقط",
    tone: "ink",
    supportsTools: false,
    toolSupport: "chat_only",
    desc: "دردشة فقط عبر UnoRouter (gemini-3-flash:free) — لا يدعم أدوات نبض",
  },
  {
    id: "openai",
    name: "GPT-4o Free (UnoRouter)",
    shortName: "GPT-4o Free",
    provider: "unorouter",
    upstreamModel: "gpt-4o:free",
    tag: "دردشة فقط",
    tone: "ink",
    supportsTools: false,
    toolSupport: "chat_only",
    desc: "دردشة فقط عبر UnoRouter (gpt-4o:free) — لا يدعم أدوات نبض",
  },
  {
    id: "openrouter",
    name: "مسار UnoRouter الافتراضي",
    shortName: "UnoRouter",
    provider: "unorouter",
    upstreamModel: "gemini-3-flash:free",
    tag: "دردشة فقط",
    tone: "ink",
    supportsTools: false,
    toolSupport: "chat_only",
    desc: "دردشة فقط عبر UnoRouter (ليس اتصالاً مباشراً بـ OpenRouter ولا يمرّر أدوات نبض)",
  },
  {
    id: "local",
    name: "نموذج محلي (معزول)",
    shortName: "نموذج محلي",
    provider: "local",
    upstreamModel: "LOCAL_LLM_MODEL",
    tag: "خصوصية",
    tone: "teal",
    supportsTools: false,
    toolSupport: "conditional",
    desc: "يتصل فقط بـ LOCAL_LLM_BASE_URL دون سحابة؛ دعم الأدوات يتوقف على الخادم والنموذج المحلي",
  },
];

export const DEFAULT_TOOLS: ToolInfo[] = [
  {
    id: "files",
    name: "ملفات مساحة العمل",
    desc: "قراءة وبحث في مرفقات الجلسة وملفات المصدر المصرّح بها (بدون كتابة على القرص)",
    policy: "auto",
    implementationStatus: "partially_implemented",
    availabilityNote: "متاحة جزئياً: قراءة وبحث آمن في المرفقات والملفات المصرّح بها فقط",
  },
  {
    id: "web",
    name: "الويب والتوثيق العام",
    desc: "جلب روابط HTTPS العامة الآمنة (مع حماية SSRF) والبحث عند ضبط مزوّد بحث",
    policy: "ask",
    implementationStatus: "partially_implemented",
    availabilityNote:
      "متاحة جزئياً: جلب روابط HTTPS العامة (Firecrawl أو الجلب المباشر)، والبحث عبر Parallel MCP أو TAVILY_API_KEY",
  },
  {
    id: "github",
    name: "تكامل GitHub",
    desc: "قراءة المستودعات والمشكلات والملفات، وإنشاء فرع وتعديل ملف وفتح PR بموافقة إلزامية",
    policy: "ask",
    implementationStatus: "partially_implemented",
    availabilityNote:
      "متاحة جزئياً: قراءة، وإنشاء فرع/تعديل ملف/فتح PR بموافقة المستخدم دائماً (بدون حذف أو دمج أو كتابة على main)",
  },
  {
    id: "terminal",
    name: "الطرفية المعزولة",
    desc: "تنفيذ أوامر القائمة البيضاء المحلية بدون Shell (معطّلة افتراضياً ومحظورة في Serverless)",
    policy: "off",
    implementationStatus: "not_implemented",
    availabilityNote: "معطّلة افتراضياً على الخادم ومحظورة في Vercel/Serverless (تُفعّل عبر NABD_TERMINAL_ENABLED وNABD_TERMINAL_ALLOWLIST)",
    mandatoryApproval: true,
  },
  {
    id: "browser",
    name: "المتصفح الآمن",
    desc: "تصفح تفاعلي — غير متاح في هذه البيئة",
    policy: "off",
    implementationStatus: "not_implemented",
    availabilityNote: "غير منفّذة حالياً: لا يوجد متصفح معزول مهيأ",
  },
  {
    id: "mcp",
    name: "خوادم MCP",
    desc: "أدوات MCP المعزولة (mcp.<server>.<tool>) وفق قائمة السماح NABD_MCP_SERVERS_ALLOWLIST",
    policy: "off",
    implementationStatus: "not_implemented",
    availabilityNote: "مقفلة افتراضياً (fail-closed) حتى ضبط NABD_MCP_SERVERS_ALLOWLIST",
    mandatoryApproval: true,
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

export function isModelKnown(id: string): boolean {
  return MODELS.some((m) => m.id === id);
}

export function modelById(id: string): ModelInfo {
  return MODELS.find((m) => m.id === id) ?? MODELS.find((m) => m.id === "auto") ?? MODELS[0]!;
}

export interface ProviderCapabilitySnapshot {
  checked: boolean;
  unorouter: boolean;
  openrouter: boolean;
  openai: boolean;
  local: boolean;
  openrouterTools: ModelToolSupport;
  openaiTools: ModelToolSupport;
  localTools: ModelToolSupport;
}

export interface EffectiveModelCapability {
  toolSupport: ModelToolSupport;
  label: string;
  configured: boolean;
}

/** حساب التسمية الفعلية لدعم الأدوات وحالة التهيئة دون كشف أي أسرار أو إعدادات خاصة. */
export function getModelEffectiveCapability(
  item: ModelInfo,
  providers?: ProviderCapabilitySnapshot,
): EffectiveModelCapability {
  const checked = Boolean(providers?.checked);
  if (item.provider === "openrouter") {
    const eff = checked ? providers!.openrouterTools : item.toolSupport;
    return {
      toolSupport: eff,
      label:
        eff === "supported"
          ? "يدعم الأدوات"
          : eff === "conditional"
            ? "مخصّص (حسب النموذج)"
            : "دردشة فقط",
      configured: checked ? providers!.openrouter : true,
    };
  }
  if (item.provider === "openai") {
    const eff = checked ? providers!.openaiTools : item.toolSupport;
    return {
      toolSupport: eff,
      label:
        eff === "supported"
          ? "يدعم الأدوات"
          : eff === "conditional"
            ? "مخصّص (حسب النموذج)"
            : "دردشة فقط",
      configured: checked ? providers!.openai : true,
    };
  }
  if (item.provider === "local") {
    const eff = checked ? providers!.localTools : item.toolSupport;
    return {
      toolSupport: eff,
      label:
        eff === "supported"
          ? "يدعم الأدوات (محلي)"
          : eff === "chat_only"
            ? "دردشة فقط (محلي)"
            : "محلي (حسب الخادم)",
      configured: checked ? providers!.local : true,
    };
  }
  return {
    toolSupport: "chat_only",
    label: "دردشة فقط",
    configured: checked ? providers!.unorouter : true,
  };
}

export interface AgentComposerCompatibility {
  status: "ok" | "conditional" | "incompatible" | "unconfigured";
  title: string;
  detail: string;
  suggestedModels: { id: string; label: string }[];
}

/**
 * اشتقاق تحذير التوافق وإجراءات الاختيار الآمنة في الواجهة بدون تبديل صامت غير مهيأ.
 */
export function resolveAgentComposerCompatibility(
  modelId: string,
  mode: Mode,
  providers?: ProviderCapabilitySnapshot,
): AgentComposerCompatibility {
  if (mode !== "agent") {
    return { status: "ok", title: "", detail: "", suggestedModels: [] };
  }

  const current = modelById(modelId);
  const eff = getModelEffectiveCapability(current, providers);

  const suggestedModels: { id: string; label: string }[] = [];
  if (providers?.checked) {
    if (
      current.id !== "openrouter-direct" &&
      providers.openrouter &&
      providers.openrouterTools !== "chat_only"
    ) {
      suggestedModels.push({ id: "openrouter-direct", label: "استخدام OpenRouter المباشر" });
    }
    if (
      current.id !== "openai-direct" &&
      providers.openai &&
      providers.openaiTools !== "chat_only"
    ) {
      suggestedModels.push({ id: "openai-direct", label: "استخدام OpenAI المباشر" });
    }
    if (
      current.provider !== "local" &&
      providers.local &&
      providers.localTools !== "chat_only" &&
      suggestedModels.length === 0
    ) {
      suggestedModels.push({ id: "local", label: "استخدام النموذج المحلي" });
    }
  }

  if (eff.toolSupport === "chat_only") {
    const configHint =
      providers?.checked && suggestedModels.length === 0
        ? " لم يُضبط مزوّد أدوات مباشر بعد — عيّن OPENROUTER_API_KEY أو OPENAI_API_KEY (أو LOCAL_LLM_BASE_URL) على الخادم، أو اختر نموذجاً من القائمة."
        : " اختر نموذجاً داعماً للأدوات أو بدّل إلى وضع المحادثة.";
    return {
      status: "incompatible",
      title:
        current.provider === "unorouter"
          ? `${current.shortName} عبر UnoRouter للمحادثة فقط`
          : `أدوات الوكيل معطّلة لهذا المسار (${current.shortName})`,
      detail:
        current.provider === "unorouter"
          ? `مسار UnoRouter لا يمرّر أدوات نبض وسيُرفض في وضع الوكيل.${configHint}`
          : `إعدادات الخادم عطّلت استدعاء الأدوات لهذا المسار.${configHint}`,
      suggestedModels,
    };
  }

  if (providers?.checked && !eff.configured) {
    const envVar =
      current.provider === "openrouter"
        ? "OPENROUTER_API_KEY"
        : current.provider === "openai"
          ? "OPENAI_API_KEY"
          : "LOCAL_LLM_BASE_URL";
    return {
      status: "unconfigured",
      title: `${current.shortName} غير مهيأ على الخادم`,
      detail: `أضف ${envVar} في متغيرات بيئة الخادم، أو اختر مزوّداً مهيأً أو بدّل إلى وضع المحادثة.`,
      suggestedModels,
    };
  }

  if (eff.toolSupport === "conditional") {
    return {
      status: "conditional",
      title:
        current.provider === "local"
          ? "دعم الأدوات محلياً يعتمد على الخادم والنموذج"
          : "نموذج مخصّص — دعم الأدوات يتوقف على النموذج",
      detail:
        current.provider === "local"
          ? "تأكد أن LOCAL_LLM_MODEL يدعم OpenAI tool_calls (أو عيّن LOCAL_LLM_SUPPORTS_TOOLS=true/false)."
          : "المزوّد يعمل بنموذج مخصّص؛ تأكد من دعمه لاستدعاء الأدوات أو اضبط متغير *_SUPPORTS_TOOLS.",
      suggestedModels: [],
    };
  }

  return { status: "ok", title: "", detail: "", suggestedModels: [] };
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
  return tools.filter((t) => t.policy !== "off" && t.implementationStatus !== "not_implemented");
}

function clampToolPolicy(
  requested: Policy | undefined,
  fallback: Policy,
  implementationStatus: ToolImplementationStatus | undefined,
  mandatoryApproval: boolean,
): Policy {
  if (implementationStatus === "not_implemented") return "off";
  const valid: Policy =
    requested === "auto" || requested === "ask" || requested === "off" ? requested : fallback;
  if (mandatoryApproval && valid === "auto") return "ask";
  return valid;
}

export function reconcileTools(persisted: ToolInfo[] | undefined): ToolInfo[] {
  const byId = new Map((persisted ?? []).map((t) => [t.id, t]));
  return DEFAULT_TOOLS.map((def) => {
    const saved = byId.get(def.id);
    const mandatoryApproval = Boolean(def.mandatoryApproval || isMandatoryApprovalTool(def.id));
    const status = def.implementationStatus;
    return {
      ...def,
      mandatoryApproval,
      policy: clampToolPolicy(saved?.policy, def.policy, status, mandatoryApproval),
    };
  });
}

export function syncToolsWithServerCatalog(
  currentTools: ToolInfo[],
  serverTools: readonly ServerToolCatalogEntry[],
): ToolInfo[] {
  const currentById = new Map(currentTools.map((t) => [t.id, t]));
  const serverById = new Map(serverTools.map((t) => [t.id, t]));
  const merged: ToolInfo[] = DEFAULT_TOOLS.map((def) => {
    const cur = currentById.get(def.id);
    const srv = serverById.get(def.id);
    const nextStatus = srv?.implementationStatus ?? def.implementationStatus;
    const mandatoryApproval = Boolean(def.mandatoryApproval || isMandatoryApprovalTool(def.id));
    const defaultPolicy = clampToolPolicy(srv?.policy ?? def.policy, def.policy, nextStatus, mandatoryApproval);

    let nextPolicy: Policy;
    if (nextStatus === "not_implemented") {
      nextPolicy = "off";
    } else if (srv && srv.policy === "off") {
      nextPolicy = "off";
    } else if (cur && cur.implementationStatus !== "not_implemented") {
      nextPolicy = clampToolPolicy(cur.policy, defaultPolicy, nextStatus, mandatoryApproval);
    } else {
      nextPolicy = defaultPolicy;
    }

    return {
      ...def,
      name: srv?.name || def.name,
      desc: srv?.desc || def.desc,
      implementationStatus: nextStatus,
      availabilityNote: srv?.availabilityNote ?? def.availabilityNote,
      mandatoryApproval,
      policy: nextPolicy,
    };
  });

  const knownIds = new Set(DEFAULT_TOOLS.map((d) => d.id));
  for (const srv of serverTools) {
    if (knownIds.has(srv.id)) continue;
    const cur = currentById.get(srv.id);
    const mandatoryApproval = Boolean(srv.requiresApproval || isMandatoryApprovalTool(srv.id));
    const nextStatus = srv.implementationStatus ?? "implemented";
    const fallback = clampToolPolicy(srv.policy, "ask", nextStatus, mandatoryApproval);
    const nextPolicy =
      cur && cur.implementationStatus !== "not_implemented"
        ? clampToolPolicy(cur.policy, fallback, nextStatus, mandatoryApproval)
        : fallback;
    merged.push({
      id: srv.id,
      name: srv.name || srv.id,
      desc: srv.desc || srv.id,
      implementationStatus: nextStatus,
      availabilityNote: srv.availabilityNote,
      mandatoryApproval,
      policy: nextPolicy,
    });
  }

  return merged;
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
 * Browser-safe syntax/safety validation for a user-supplied Parallel MCP URL.
 * Empty string explicitly disables remote MCP search.
 */
export function normalizeParallelMcpUrl(
  value: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  const v = value.trim();
  if (!v) return { ok: true, value: "" };
  if (v.length > 500) {
    return { ok: false, reason: "رابط خادم Parallel MCP طويل جداً (الحد الأقصى 500 حرف)" };
  }
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return { ok: false, reason: "صيغة رابط خادم Parallel MCP غير صالحة" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "رابط خادم Parallel MCP يتطلب HTTPS" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "يُمنع تضمين بيانات اعتماد داخل رابط MCP" };
  }
  const rawHost = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  const isDisallowedHost =
    !rawHost ||
    rawHost === "localhost" ||
    rawHost.endsWith(".localhost") ||
    rawHost.endsWith(".local") ||
    rawHost.endsWith(".internal") ||
    rawHost.includes(":") ||
    /^\d+(?:\.\d+){0,3}$/.test(rawHost) ||
    /^0x[0-9a-f]+(?:\.[0-9a-f]+)*$/.test(rawHost);
  if (isDisallowedHost) {
    return { ok: false, reason: "رابط خادم MCP يجب أن يشير إلى نطاق عام صالح عبر HTTPS" };
  }
  const normalized = url.toString();
  if (normalized.length > 500) {
    return { ok: false, reason: "رابط خادم Parallel MCP طويل جداً (الحد الأقصى 500 حرف)" };
  }
  return { ok: true, value: normalized };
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
      if (plan) {
        const wasActive = plan.status === "running" || plan.status === "awaiting";
        if (wasActive || plan.pendingApproval !== null) {
          next = {
            ...next,
            agentPlan: {
              ...plan,
              status: wasActive ? "stopped" : plan.status,
              pendingApproval: null,
              steps: wasActive
                ? plan.steps.map((step) =>
                    step.status === "running" || step.status === "pending" || step.status === "awaiting"
                      ? { ...step, status: "stopped" }
                      : step,
                  )
                : plan.steps,
            },
          };
        }
      }
      return next;
    }),
  }));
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
