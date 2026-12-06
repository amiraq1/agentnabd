import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Code,
  Download,
  FileText,
  Folder,
  Globe,
  LayoutTemplate,
  Menu,
  MessageSquare,
  Moon,
  MoreVertical,
  PanelLeft,
  PanelRight,
  Paperclip,
  Plus,
  Search,
  Settings,
  Shield,
  Sparkles,
  Square,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import { ApprovalPreview } from "@/components/nabd/ApprovalPreview";
import { MarkdownView } from "@/components/nabd/MarkdownView";
import {
  DEFAULT_PARALLEL_MCP_URL,
  FOCUSABLE,
  MODELS,
  SUGGESTIONS,
  computeChatScrollTop,
  copyText,
  enabledTools,
  formatBytes,
  formatStamp,
  getModelEffectiveCapability,
  modelById,
  nowTime,
  readFileSafely,
  resolveAgentComposerCompatibility,
  resolveConfiguredEndpoint,
  type ChatMessage,
  type Mode,
  type ModelInfo,
  type NavKey,
  type PlanStatus,
  type Policy,
  type Settings as SettingsShape,
  type StreamSpeed,
  type ThemeMode,
  type WorkspaceFile,
} from "@/lib/nabd/catalog";
import {
  activeConversation,
  activeProject,
  purgeLegacyApprovalsFromLocalStorage,
  useNabd,
} from "@/lib/nabd/store";
import { utf8ByteLength } from "@/lib/nabd/context";
import {
  MAX_MESSAGE_CHARS,
  MAX_PROJECT_DESC_CHARS,
  MAX_PROJECT_NAME_CHARS,
  MAX_SYSTEM_PROMPT_CHARS,
} from "@/lib/nabd/limits";

function PulseMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
    </svg>
  );
}

function When({ ts }: { ts: number }) {
  const [text, setText] = useState("…");
  useEffect(() => {
    setText(formatStamp(ts));
  }, [ts]);
  return <time dateTime={new Date(ts).toISOString()}>{text}</time>;
}

const NAV: { id: NavKey; label: string; icon: typeof MessageSquare }[] = [
  { id: "chat", label: "المحادثة", icon: MessageSquare },
  { id: "agent", label: "الوكيل", icon: Sparkles },
  { id: "projects", label: "المشاريع", icon: Folder },
  { id: "files", label: "الملفات", icon: FileText },
];

const PLAN_LABEL: Record<PlanStatus, string> = {
  running: "قيد التنفيذ",
  awaiting: "بانتظار الموافقة",
  done: "مكتمل",
  denied: "رُفض بأمان",
  stopped: "متوقف",
};

async function ingest(list: FileList | File[]) {
  const entries: WorkspaceFile[] = [];
  for (const file of list) {
    entries.push({
      id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: file.name,
      type: file.type || "ملف",
      size: formatBytes(file.size),
      source: "مرفق",
      content: await readFileSafely(file),
    });
  }
  if (entries.length) useNabd.getState().addUploaded(entries);
}

function exportChat() {
  const conv = activeConversation(useNabd.getState());
  if (!conv?.messages.length) {
    useNabd.getState().notify("لا توجد رسائل لتصديرها");
    return;
  }
  const md = [
    `# ${conv.title}`,
    "",
    ...conv.messages.map(
      (msg) => `## ${msg.role === "user" ? "أنت" : "Nabd Agent"} (${msg.time})\n\n${msg.text}\n`,
    ),
  ].join("\n");
  const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `nabd-${conv.id}.md`;
  link.click();
  URL.revokeObjectURL(url);
  useNabd.getState().notify("تم تصدير Markdown");
}

function useIsMobile(): boolean {
  // العرض الأول يطابق SSR دائماً (false) ثم تتزامن القيمة بعد التركيب لمنع Hydration mismatch.
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 960px)");
    const sync = () => setIsMobile(!mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return isMobile;
}

function Sidebar({ hidden }: { hidden: boolean }) {
  const nav = useNabd((s) => s.nav);
  const conversations = useNabd((s) => s.conversations);
  const activeId = useNabd((s) => s.activeConvId);
  const projects = useNabd((s) => s.projects.length);
  const files = useNabd((s) => s.files.length);
  const tools = useNabd((s) => s.tools);
  const endpoint = useNabd((s) => s.settings.endpoint);
  const setNav = useNabd((s) => s.setNav);
  const newChat = useNabd((s) => s.newChat);
  const openConversation = useNabd((s) => s.openConversation);
  const deleteConversation = useNabd((s) => s.deleteConversation);
  const openDialog = useNabd((s) => s.openDialog);
  const setSidebarOpen = useNabd((s) => s.setSidebarOpen);
  const toggleCollapsed = useNabd((s) => s.toggleSidebarCollapsed);
  const [query, setQuery] = useState("");
  const [searchOn, setSearchOn] = useState(false);
  const enabled = enabledTools(tools).length;
  const q = query.trim().toLowerCase();
  const recent = conversations.filter((conv) => !q || conv.title.toLowerCase().includes(q));

  return (
    <aside
      className="sidebar"
      aria-label="الشريط الجانبي"
      inert={hidden || undefined}
      aria-hidden={hidden || undefined}
    >
      <div className="side-head">
        <div className="brand">
          <span className="mark">
            <PulseMark />
          </span>
          <div>
            <div className="brand-name">
              Nabd Agent <span className="pro">PRO</span>
            </div>
            <small>{endpoint ? "نقطة ربط جاهزة" : "الإصدار الاحترافي"}</small>
          </div>
        </div>
        <button className="icon-btn desktop-only" type="button" aria-label="طي القائمة" onClick={toggleCollapsed}>
          <PanelRight />
        </button>
        <button className="icon-btn mobile-only" type="button" aria-label="إغلاق القائمة" onClick={() => setSidebarOpen(false)}>
          <X />
        </button>
      </div>

      <button className="primary new-chat" type="button" id="newChatBtn" onClick={newChat}>
        <Plus />
        محادثة جديدة
      </button>

      <nav className="nav" aria-label="التنقل">
        {NAV.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              className={nav === item.id ? "nav-item active" : "nav-item"}
              onClick={() => setNav(item.id)}
            >
              <Icon />
              <span>{item.label}</span>
              {item.id === "projects" ? <span className="count">{projects}</span> : null}
              {item.id === "files" ? <span className="count">{files}</span> : null}
            </button>
          );
        })}
        <button type="button" className="nav-item" onClick={() => openDialog({ type: "tools" })}>
          <Wrench />
          <span>الأدوات والصلاحيات</span>
          <span className="count">{enabled}</span>
        </button>
      </nav>

      <div className="side-section" aria-label="قوالب سريعة">
        <button type="button" className="nav-item" onClick={() => openDialog({ type: "templates" })}>
          <LayoutTemplate />
          <span>قوالب سريعة</span>
          <span className="count">{SUGGESTIONS.length}</span>
        </button>
      </div>

      <div className="history-head">
        <span className="section-label">المحادثات الأخيرة</span>
        <button
          className="icon-btn tiny"
          type="button"
          aria-label="بحث في المحادثات"
          onClick={() => {
            setSearchOn((v) => !v);
            setQuery("");
          }}
        >
          <Search />
        </button>
      </div>
      {searchOn ? (
        <input
          className="search"
          type="search"
          enterKeyHint="search"
          autoCorrect="off"
          dir="auto"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="ابحث في السجل"
          aria-label="بحث في السجل"
        />
      ) : null}
      <div className="recent-list" role="list">
        {recent.length === 0 ? <div className="empty">لا توجد محادثات مطابقة</div> : null}
        {recent.map((conv) => (
          <div key={conv.id} className={conv.id === activeId ? "recent active" : "recent"} role="listitem">
            <button
              type="button"
              className="recent-open"
              onClick={() => openConversation(conv.id)}
              onKeyDown={(e) => {
                if (e.key === "Delete") {
                  e.preventDefault();
                  deleteConversation(conv.id);
                }
              }}
            >
              <i className={conv.mode === "agent" ? "dot agent" : "dot"} />
              <span className="recent-copy">
                <span dir="auto">{conv.title}</span>
                <small>
                  <When ts={conv.updatedAt} />
                </small>
              </span>
            </button>
            <button className="icon-btn tiny" type="button" aria-label="حذف المحادثة" onClick={() => deleteConversation(conv.id)}>
              <X />
            </button>
          </div>
        ))}
      </div>
      <div className="side-foot">
        <span className="avatar" aria-hidden="true">
          ن
        </span>
        <div>
          <strong>مساحة العمل</strong>
          <small dir={endpoint ? "ltr" : "rtl"}>{endpoint ? endpoint : "بدون نقطة خادم"}</small>
        </div>
        <button className="icon-btn" type="button" aria-label="الإعدادات" onClick={() => openDialog({ type: "settings" })}>
          <Settings />
        </button>
      </div>
    </aside>
  );
}

function Topbar() {
  const collapsed = useNabd((s) => s.sidebarCollapsed);
  const setSidebarOpen = useNabd((s) => s.setSidebarOpen);
  const toggleCollapsed = useNabd((s) => s.toggleSidebarCollapsed);
  const modelId = useNabd((s) => s.selectedModel);
  const setModel = useNabd((s) => s.setModel);
  const endpoint = useNabd((s) => s.settings.endpoint);
  const project = useNabd(activeProject);
  const setActiveProject = useNabd((s) => s.setActiveProject);
  const inspectorOpen = useNabd((s) => s.inspectorOpen);
  const toggleInspector = useNabd((s) => s.toggleInspector);
  const toggleTheme = useNabd((s) => s.toggleTheme);
  const theme = useNabd((s) => s.theme);
  const authStatus = useNabd((s) => s.authStatus);
  const providers = useNabd((s) => s.providers);
  const openDialog = useNabd((s) => s.openDialog);
  const [open, setOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const model = modelById(modelId);
  const modelCap = getModelEffectiveCapability(model, providers);
  const menuId = useId();
  const moreId = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = () => {
      setOpen(false);
      setMoreOpen(false);
    };
    const openModels = () => {
      setMoreOpen(false);
      setOpen(true);
      requestAnimationFrame(() => {
        const selectedOpt =
          pickerRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]') ??
          pickerRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
        selectedOpt?.focus();
      });
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (pickerRef.current && !pickerRef.current.contains(target)) setOpen(false);
      if (moreRef.current && !moreRef.current.contains(target)) setMoreOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("nabd-escape", close);
    window.addEventListener("nabd-open-model-menu", openModels);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("nabd-escape", close);
      window.removeEventListener("nabd-open-model-menu", openModels);
    };
  }, []);

  const renderModelOption = (item: ModelInfo) => {
    const itemCap = getModelEffectiveCapability(item, providers);
    const toneClass =
      itemCap.toolSupport === "supported"
        ? "is-tools"
        : itemCap.toolSupport === "conditional"
          ? "is-conditional"
          : "is-chat-only";
    return (
      <button
        key={item.id}
        type="button"
        role="option"
        aria-selected={item.id === model.id}
        className={item.id === model.id ? "model-option selected" : "model-option"}
        onClick={() => {
          setModel(item.id);
          setOpen(false);
        }}
      >
        <i className={`dot tone-${item.tone}`} aria-hidden="true" />
        <span className="model-option-copy">
          <strong dir="auto">{item.name}</strong>
          <small>{item.desc}</small>
        </span>
        <span className="model-option-caps">
          <span className={`cap-badge ${toneClass}`}>{itemCap.label}</span>
          {providers.checked && !itemCap.configured ? (
            <span className="cap-badge is-unconfigured">غير مهيأ</span>
          ) : null}
        </span>
      </button>
    );
  };

  const toolModels = MODELS.filter((item) => item.provider !== "unorouter");
  const chatOnlyModels = MODELS.filter((item) => item.provider === "unorouter");

  return (
    <header className="topbar">
      <div className="top-start">
        <button className="icon-btn mobile-only" type="button" aria-label="فتح القائمة" onClick={() => setSidebarOpen(true)}>
          <Menu />
        </button>
        {collapsed ? (
          <button className="icon-btn desktop-only" type="button" aria-label="إظهار القائمة" onClick={toggleCollapsed}>
            <PanelRight />
          </button>
        ) : null}
        <div className="model-picker" ref={pickerRef}>
          <button
            type="button"
            id="modelBtn"
            className="model-trigger"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={menuId}
            onClick={() => {
              setMoreOpen(false);
              setOpen((v) => !v);
            }}
          >
            <i className={`dot tone-${model.tone} desktop-dot`} aria-hidden="true" />
            <span
              className={endpoint ? "trigger-conn live" : "trigger-conn"}
              aria-hidden="true"
              title={endpoint || "بدون نقطة خادم مهيأة"}
            />
            <span className="model-name model-name-full" dir="auto">
              {model.name}
            </span>
            <span className="model-name model-name-short" dir="auto">
              {model.shortName}
            </span>
            <span className="model-tag" dir="auto">
              {modelCap.label}
            </span>
            <ChevronDown aria-hidden="true" />
          </button>
          {open ? (
            <div className="model-menu" id={menuId} role="listbox" aria-label="اختيار النموذج">
              <div className="model-menu-meta mobile-top-only">
                <span className={endpoint ? "status live" : "status"}>
                  <i />
                  <span>{endpoint ? "مرتبط" : "غير متصل"}</span>
                </span>
                <span className="model-endpoint" dir="ltr">
                  {endpoint || "بدون نقطة خادم"}
                </span>
              </div>
              {project ? (
                <div className="model-menu-project mobile-top-only">
                  <span dir="auto">{project.name}</span>
                  <button
                    type="button"
                    className="text-btn"
                    onClick={() => {
                      setActiveProject(null);
                      setOpen(false);
                    }}
                  >
                    إلغاء المشروع
                  </button>
                </div>
              ) : null}
              <div className="model-group-label" role="presentation">
                نماذج تدعم الأدوات والوكيل
              </div>
              {toolModels.map(renderModelOption)}
              <div className="model-group-label" role="presentation">
                دردشة فقط (عبر UnoRouter)
              </div>
              {chatOnlyModels.map(renderModelOption)}
            </div>
          ) : null}
        </div>
        {project ? (
          <span className="chip desktop-top-item" dir="auto">
            <Folder />
            {project.name}
            <button type="button" aria-label="إلغاء المشروع" onClick={() => setActiveProject(null)}>
              ×
            </button>
          </span>
        ) : null}
      </div>
      <div className="top-end">
        {authStatus.checked && authStatus.authRequired ? (
          <button
            type="button"
            className="chip desktop-top-item"
            onClick={() => openDialog({ type: "auth" })}
            title={
              authStatus.authenticated
                ? "الجلسة مصادق عليها عبر كوكي محمي"
                : authStatus.authConfigured
                  ? "تسجيل الدخول برمز الوصول لاستخدام الخادم"
                  : "المصادقة غير مهيأة على الخادم"
            }
          >
            <Shield />
            {authStatus.authenticated ? "جلسة مفعّلة" : authStatus.authConfigured ? "تسجيل الدخول" : "غير مهيأ"}
          </button>
        ) : null}
        <span className={endpoint ? "status live desktop-top-item" : "status desktop-top-item"} title={endpoint || "بدون نقطة خادم مهيأة"}>
          <i />
          <span className="status-label">{endpoint ? "مرتبط" : "غير متصل"}</span>
        </span>
        <button
          className={inspectorOpen ? "icon-btn on" : "icon-btn"}
          type="button"
          aria-label="لوحة تتبع الوكيل"
          aria-pressed={inspectorOpen}
          onClick={toggleInspector}
        >
          <PanelLeft />
        </button>
        <button
          className="icon-btn desktop-top-item"
          type="button"
          aria-label="قوالب سريعة"
          title="قوالب سريعة"
          onClick={() => openDialog({ type: "templates" })}
        >
          <LayoutTemplate />
        </button>
        <button className="icon-btn desktop-top-item" type="button" aria-label="تصدير المحادثة" onClick={exportChat}>
          <Download />
        </button>
        <button className="icon-btn desktop-top-item" type="button" aria-label="تبديل المظهر" onClick={toggleTheme}>
          {theme === "light" ? <Sun /> : <Moon />}
        </button>
        <button
          className="icon-btn desktop-top-item"
          type="button"
          aria-label="لوحة الأوامر"
          onClick={() => useNabd.getState().openDialog({ type: "command" })}
        >
          <Search />
        </button>
        <div className="top-more mobile-top-only" ref={moreRef}>
          <button
            type="button"
            className="icon-btn more-btn"
            aria-label="المزيد من الإجراءات"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-controls={moreId}
            onClick={() => {
              setOpen(false);
              setMoreOpen((v) => !v);
            }}
          >
            <MoreVertical />
            {authStatus.checked && authStatus.authRequired && !authStatus.authenticated ? (
              <span className="more-alert-dot" aria-hidden="true" />
            ) : null}
          </button>
          {moreOpen ? (
            <div className="top-more-menu" id={moreId} role="menu">
              <button
                type="button"
                role="menuitem"
                className="top-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  openDialog({ type: "settings" });
                }}
              >
                <Settings />
                <span className="top-more-label">
                  <span>{endpoint ? "مرتبط بالخادم" : "غير متصل بالخادم"}</span>
                  <small dir="ltr">{endpoint || "بدون نقطة خادم"}</small>
                </span>
              </button>
              {authStatus.checked && authStatus.authRequired ? (
                <button
                  type="button"
                  role="menuitem"
                  className="top-more-item"
                  onClick={() => {
                    setMoreOpen(false);
                    openDialog({ type: "auth" });
                  }}
                >
                  <Shield />
                  <span className="top-more-label">
                    <span>حالة الجلسة</span>
                    <small>
                      {authStatus.authenticated ? "جلسة مفعّلة" : authStatus.authConfigured ? "تسجيل الدخول" : "غير مهيأ"}
                    </small>
                  </span>
                </button>
              ) : null}
              {project ? (
                <button
                  type="button"
                  role="menuitem"
                  className="top-more-item"
                  onClick={() => {
                    setMoreOpen(false);
                    setActiveProject(null);
                  }}
                >
                  <Folder />
                  <span className="top-more-label">
                    <span dir="auto">المشروع: {project.name}</span>
                    <small>إلغاء المشروع النشط</small>
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="top-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  openDialog({ type: "templates" });
                }}
              >
                <LayoutTemplate />
                <span>قوالب سريعة</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="top-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  useNabd.getState().openDialog({ type: "command" });
                }}
              >
                <Search />
                <span>لوحة الأوامر</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="top-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  toggleTheme();
                }}
              >
                {theme === "light" ? <Sun /> : <Moon />}
                <span>تبديل المظهر</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="top-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  exportChat();
                }}
              >
                <Download />
                <span>تصدير المحادثة</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </header>
  );
}

function AgentCard({ convId, msg }: { convId: string; msg: ChatMessage }) {
  const plan = msg.agentPlan;
  const resolve = useNabd((s) => s.resolveApproval);
  const busy = useNabd((s) => s.busy);
  if (!plan) return null;
  return (
    <div className="agent-card">
      <div className="agent-head">
        <span>خطة التنفيذ</span>
        <span className={`badge ${plan.status}`}>{PLAN_LABEL[plan.status]}</span>
      </div>
      {plan.steps.map((step, index) => (
        <div key={`${step.tool}-${index}`} className="step">
          <span className="step-mark" aria-hidden="true">
            {step.status === "done" ? <Check /> : step.status === "running" ? <Activity /> : step.status === "awaiting" ? "!" : "•"}
          </span>
          <div className="step-body">
            <div className="step-title">
              <strong dir="auto">{step.title}</strong>
              <span className="tool-pill" dir="ltr">
                {step.tool}
              </span>
              {step.duration ? (
                <span className="dur" dir="ltr">
                  {step.duration}
                </span>
              ) : null}
            </div>
            {step.detail ? (
              <div className="detail" dir="auto">
                {step.detail}
              </div>
            ) : null}
          </div>
        </div>
      ))}
      {plan.status === "awaiting" && plan.pendingApproval ? (
        <div className="gate">
          <strong>
            بوابة الموافقة الخادمية · <span dir="ltr">{plan.pendingApproval.tool}</span>
          </strong>
          <p className="detail" dir="auto">
            {plan.pendingApproval.reason}
          </p>
          <div className="cmd" dir="ltr">
            {plan.pendingApproval.command}
          </div>
          {plan.pendingApproval.argsHash ? (
            <p className="detail" dir="ltr">
              hash: {plan.pendingApproval.argsHash.slice(0, 16)}…
            </p>
          ) : null}
          {plan.pendingApproval.preview ? (
            <ApprovalPreview
              key={plan.pendingApproval.approvalId ?? plan.pendingApproval.command}
              preview={plan.pendingApproval.preview}
            />
          ) : null}
          <div className="gate-actions">
            <button className="primary" type="button" disabled={busy} onClick={() => void resolve(convId, msg.id, true)}>
              موافقة والمتابعة
            </button>
            <button className="ghost" type="button" disabled={busy} onClick={() => void resolve(convId, msg.id, false)}>
              رفض الأمر
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

interface MessageItemProps {
  convId: string;
  msg: ChatMessage;
  busy: boolean;
  regenerate: (convId: string, msgId: string) => void;
  setFeedback: (convId: string, msgId: string) => void;
}

const MessageItem = memo(function MessageItem({
  convId,
  msg,
  busy,
  regenerate,
  setFeedback,
}: MessageItemProps) {
  return (
    <article className={`msg ${msg.role}${msg.error ? " error" : ""}`}>
      <div className="meta">
        <strong>{msg.role === "user" ? "أنت" : "Nabd Agent"}</strong>
        {msg.mode === "agent" ? <span className="pill">Agent</span> : null}
        {msg.actualModel ? (
          <span className="pill" dir="ltr">
            {msg.provider ? `${msg.provider}: ` : ""}
            {msg.actualModel}
          </span>
        ) : null}
        {msg.fallbackFrom ? (
          <span className="pill" title={msg.fallbackReason || "تم التبديل التلقائي"}>
            تبديل من {msg.fallbackFrom}
          </span>
        ) : null}
        {msg.incomplete ? <span className="pill">غير مكتمل</span> : null}
        <span>{msg.time || nowTime()}</span>
      </div>
      <div className="bubble">
        {msg.role === "user" ? (
          <>
            <div className="user-text" dir="auto">
              {msg.text}
            </div>
            {msg.attachments?.length ? (
              <div className="attach-row">
                {msg.attachments.map((name) => (
                  <span key={name} className="chip">
                    <Paperclip />
                    <span dir="ltr">{name}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </>
        ) : msg.streaming && !msg.text ? (
          <span className="thinking">
            <Activity /> يكتب الآن
          </span>
        ) : msg.streaming ? (
          // أثناء البث: نص خام بدون إعادة تحليل Markdown في كل إطار (أداء الهاتف).
          <div className="user-text" dir="auto">
            {msg.text}
          </div>
        ) : (
          <MarkdownView text={msg.text} />
        )}
        {msg.agentPlan ? <AgentCard convId={convId} msg={msg} /> : null}
      </div>
      {msg.role === "assistant" && !msg.streaming && msg.incomplete ? (
        <div className="interrupted-bar" role="status">
          <span>انقطع البث — احتُفظ بالنص المستلم، يمكنك إعادة المحاولة يدوياً.</span>
        </div>
      ) : null}
      {msg.role === "assistant" && !msg.streaming && msg.text ? (
        <div className="actions">
          <button
            className="text-btn"
            type="button"
            onClick={() => {
              void copyText(msg.text).then((ok) =>
                useNabd.getState().notify(ok ? "نُسخ النص" : "تعذّر النسخ"),
              );
            }}
          >
            نسخ
          </button>
          <button className="text-btn" type="button" disabled={busy} onClick={() => regenerate(convId, msg.id)}>
            {msg.error ? "إعادة المحاولة" : "إعادة توليد"}
          </button>
          <button
            className={msg.feedback === "up" ? "text-btn on" : "text-btn"}
            type="button"
            onClick={() => setFeedback(convId, msg.id)}
          >
            مفيد
          </button>
        </div>
      ) : null}
    </article>
  );
});

function ChatPane() {
  const conv = useNabd(activeConversation);
  const mode = useNabd((s) => s.mode);
  const setMode = useNabd((s) => s.setMode);
  const modelId = useNabd((s) => s.selectedModel);
  const setModel = useNabd((s) => s.setModel);
  const providers = useNabd((s) => s.providers);
  const busy = useNabd((s) => s.busy);
  const pending = useNabd((s) => s.pendingAttachments);
  const tools = useNabd((s) => s.tools);
  const web = useNabd((s) => s.webEnabled);
  const draft = useNabd((s) => s.composerDraft);
  const setDraft = useNabd((s) => s.setComposerDraft);
  const composerFocusSeq = useNabd((s) => s.composerFocusSeq);
  const sendMessage = useNabd((s) => s.sendMessage);
  const stop = useNabd((s) => s.stop);
  const toggleWeb = useNabd((s) => s.toggleWeb);
  const removePending = useNabd((s) => s.removePending);
  const openDialog = useNabd((s) => s.openDialog);
  const setFeedback = useNabd((s) => s.setFeedback);
  const regenerate = useNabd((s) => s.regenerate);
  const [over, setOver] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [liveStatus, setLiveStatus] = useState("");
  const scRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const prevFocusSeqRef = useRef(composerFocusSeq);
  const modeChatBtnRef = useRef<HTMLButtonElement>(null);
  const modeAgentBtnRef = useRef<HTMLButtonElement>(null);
  const compat = resolveAgentComposerCompatibility(modelId, mode, providers);
  const prevMsgStateRef = useRef<{
    convId: string | null;
    msgId: string | null;
    streaming: boolean;
    awaiting: boolean;
  } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const plusRef = useRef<HTMLDivElement>(null);
  const plusMenuId = useId();
  const dragDepth = useRef(0);

  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (plusRef.current && !plusRef.current.contains(target)) {
        setPlusOpen(false);
      }
    };
    const onEsc = () => setPlusOpen(false);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("nabd-escape", onEsc);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("nabd-escape", onEsc);
    };
  }, [plusOpen]);

  useEffect(() => {
    if (prevFocusSeqRef.current === composerFocusSeq) return;
    prevFocusSeqRef.current = composerFocusSeq;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [composerFocusSeq]);

  useEffect(() => {
    stick.current = true;
    setAwayFromBottom(false);
  }, [conv?.id]);

  const lastMsg = conv?.messages.at(-1);
  const lastMsgId = lastMsg?.id ?? null;
  const lastMsgRole = lastMsg?.role ?? null;
  const lastMsgStreaming = Boolean(lastMsg?.streaming);
  const lastMsgError = Boolean(lastMsg?.error);
  const lastMsgIncomplete = Boolean(lastMsg?.incomplete);
  const lastMsgAborted = Boolean(lastMsg?.aborted);
  const lastMsgApprovalTool =
    lastMsg?.role === "assistant" && lastMsg.agentPlan?.status === "awaiting"
      ? (lastMsg.agentPlan.pendingApproval?.tool ?? null)
      : null;
  const lastMsgAwaiting = Boolean(lastMsgApprovalTool);

  useEffect(() => {
    const convId = conv?.id ?? null;
    const prev = prevMsgStateRef.current;
    prevMsgStateRef.current = {
      convId,
      msgId: lastMsgId,
      streaming: lastMsgStreaming,
      awaiting: lastMsgAwaiting,
    };

    if (!prev || prev.convId !== convId) {
      setLiveStatus("");
      return;
    }
    if (lastMsgRole !== "assistant") return;

    if (lastMsgAwaiting && !prev.awaiting) {
      setLiveStatus(`بانتظار الموافقة على أداة ${lastMsgApprovalTool ?? ""}`.trim());
      return;
    }

    if (lastMsgStreaming && (!prev.streaming || prev.msgId !== lastMsgId)) {
      setLiveStatus("");
      return;
    }

    const finishedNow =
      (prev.msgId === lastMsgId && prev.streaming && !lastMsgStreaming) ||
      (prev.msgId !== lastMsgId && !lastMsgStreaming);
    if (!finishedNow || lastMsgAwaiting) return;

    if (lastMsgIncomplete) {
      setLiveStatus("انقطع البث مع الاحتفاظ بالرد الجزئي.");
    } else if (lastMsgError) {
      setLiveStatus("حدث خطأ أثناء توليد الرد.");
    } else if (!lastMsgAborted) {
      setLiveStatus("اكتمل رد المساعد.");
    }
  }, [
    conv?.id,
    lastMsgId,
    lastMsgRole,
    lastMsgStreaming,
    lastMsgError,
    lastMsgIncomplete,
    lastMsgAborted,
    lastMsgAwaiting,
    lastMsgApprovalTool,
  ]);

  useEffect(() => {
    const resize = () => {
      const el = inputRef.current;
      if (!el) return;
      const vh = window.visualViewport?.height ?? window.innerHeight;
      const maxHeight = Math.max(88, Math.round(vh * 0.4));
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
      el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
    };
    resize();
    window.addEventListener("nabd-vv-resize", resize);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("nabd-vv-resize", resize);
      window.removeEventListener("resize", resize);
    };
  }, [draft]);

  useLayoutEffect(() => {
    const node = scRef.current;
    if (!node) return;
    const nextTop = computeChatScrollTop({
      hasMessages: Boolean(conv?.messages.length),
      isSticky: stick.current,
      scrollHeight: node.scrollHeight,
    });
    if (nextTop !== null) {
      node.scrollTop = nextTop;
      const gate = node.querySelector<HTMLElement>(".gate-actions");
      if (gate) {
        gate.scrollIntoView({ block: "nearest" });
      }
    }
  }, [conv?.id, conv?.messages, busy]);

  const canSend = !busy && (draft.trim().length > 0 || pending.length > 0);
  const jumpToLatest = () => {
    stick.current = true;
    setAwayFromBottom(false);
    const node = scRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  };

  return (
    <section className="view" aria-label="المحادثة">
      <div
        className={!conv?.messages.length ? "scroll is-empty" : "scroll"}
        ref={scRef}
        onScroll={(e) => {
          const node = e.currentTarget;
          const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
          stick.current = atBottom;
          setAwayFromBottom(!atBottom && node.clientHeight >= 150 && Boolean(conv?.messages.length));
        }}
      >
        {!conv?.messages.length ? (
          <div className="welcome">
            <div className="welcome-mark" aria-hidden="true">
              <PulseMark />
            </div>
            <h1>كيف أساعدك اليوم؟</h1>
          </div>
        ) : (
          <div className="thread" role="log" aria-busy={busy}>
            {conv.messages.map((msg) => (
              <MessageItem
                key={msg.id}
                convId={conv.id}
                msg={msg}
                busy={busy}
                regenerate={regenerate}
                setFeedback={setFeedback}
              />
            ))}
          </div>
        )}
        {awayFromBottom && conv?.messages.length ? (
          <div className="jump-wrap">
            <button type="button" className="jump-latest" onClick={jumpToLatest}>
              <ArrowDown />
              <span>الانتقال إلى الأحدث</span>
            </button>
          </div>
        ) : null}
      </div>

      <div className="composer-dock">
        {mode === "agent" && compat.status !== "ok" ? (
          <div className={`composer-compat-banner is-${compat.status}`} role="status" aria-live="polite">
            <div className="composer-compat-copy">
              <AlertTriangle aria-hidden="true" />
              <div className="composer-compat-text">
                <strong>{compat.title}</strong>
                <small>{compat.detail}</small>
              </div>
            </div>
            <div className="composer-compat-actions">
              {compat.suggestedModels.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="compat-btn primary-tint"
                  onClick={() => setModel(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
              {compat.status !== "conditional" ? (
                <button
                  type="button"
                  className="compat-btn"
                  onClick={() => window.dispatchEvent(new CustomEvent("nabd-open-model-menu"))}
                >
                  اختيار نموذج
                </button>
              ) : null}
              {compat.status === "incompatible" || compat.status === "unconfigured" ? (
                <button
                  type="button"
                  className="compat-btn"
                  onClick={() => setMode("chat")}
                >
                  التبديل إلى محادثة
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        <div
          className={over ? "composer over" : "composer"}
          onDragEnter={(e) => {
            e.preventDefault();
            dragDepth.current += 1;
            setOver(true);
          }}
          onDragOver={(e) => e.preventDefault()}
          onDragLeave={() => {
            dragDepth.current -= 1;
            if (dragDepth.current <= 0) {
              dragDepth.current = 0;
              setOver(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            dragDepth.current = 0;
            setOver(false);
            if (e.dataTransfer.files.length) void ingest(e.dataTransfer.files);
          }}
        >
          {pending.length ? (
            <div className="pending">
              {pending.map((file) => (
                <span key={file.id} className="chip">
                  <Paperclip />
                  <span dir="ltr">{file.name}</span>
                  <button type="button" aria-label={`إزالة ${file.name}`} onClick={() => removePending(file.id)}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          <textarea
            id="promptInput"
            ref={inputRef}
            dir="auto"
            rows={1}
            maxLength={MAX_MESSAGE_CHARS}
            value={draft}
            placeholder={mode === "agent" ? "صف المهمة للوكيل. ستُطلب موافقتك قبل تنفيذ الأدوات المقيّدة." : "اكتب رسالتك أو صف المهمة"}
            aria-label="الرسالة"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              const isCoarsePointer =
                typeof window !== "undefined" &&
                typeof window.matchMedia === "function" &&
                window.matchMedia("(pointer: coarse)").matches;
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isCoarsePointer) {
                e.preventDefault();
                if (!canSend) return;
                stick.current = true;
                setAwayFromBottom(false);
                const value = draft;
                setDraft("");
                void sendMessage(value);
              }
            }}
          />
          <div className="composer-bar">
            <div className="composer-bar-start">
              <div className="composer-plus-wrap" ref={plusRef}>
                <button
                  type="button"
                  id="composerPlusBtn"
                  className={plusOpen ? "icon-btn plus-btn on" : "icon-btn plus-btn"}
                  aria-label="خيارات الإدخال"
                  aria-haspopup="dialog"
                  aria-expanded={plusOpen}
                  aria-controls={plusMenuId}
                  onClick={() => setPlusOpen((v) => !v)}
                >
                  <Plus />
                </button>
                {plusOpen ? (
                  <div
                    className="backdrop composer-sheet-backdrop"
                    onPointerDown={(e) => {
                      if (e.target === e.currentTarget) setPlusOpen(false);
                    }}
                  >
                    <div id={plusMenuId} className="composer-menu" role="dialog" aria-label="خيارات الإدخال">
                      <div className="composer-sheet-head">
                        <span className="sheet-grabber" aria-hidden="true" />
                        <div className="composer-sheet-title">
                          <strong>خيارات الإدخال</strong>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label="إغلاق الخيارات"
                            onClick={() => setPlusOpen(false)}
                          >
                            <X />
                          </button>
                        </div>
                      </div>
                      <div className="composer-menu-mode" role="tablist" aria-label="وضع العمل">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === "chat"}
                          className={mode === "chat" ? "composer-mode-opt selected" : "composer-mode-opt"}
                          onClick={() => {
                            setMode("chat");
                            setPlusOpen(false);
                          }}
                        >
                          <MessageSquare />
                          <span>محادثة</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === "agent"}
                          className={mode === "agent" ? "composer-mode-opt selected" : "composer-mode-opt"}
                          onClick={() => {
                            setMode("agent");
                            setPlusOpen(false);
                          }}
                        >
                          <Sparkles />
                          <span>وكيل</span>
                        </button>
                      </div>
                      <div className="composer-menu-list">
                        <button
                          type="button"
                          className="composer-menu-item"
                          onClick={() => {
                            setPlusOpen(false);
                            fileRef.current?.click();
                          }}
                        >
                          <Paperclip />
                          <span className="composer-menu-copy">
                            <strong>إرفاق ملف</strong>
                            <small>قراءة نصية حتى 512 ك.ب</small>
                          </span>
                        </button>
                        <button
                          type="button"
                          className={web ? "composer-menu-item on" : "composer-menu-item"}
                          aria-pressed={web}
                          onClick={() => {
                            toggleWeb();
                            setPlusOpen(false);
                          }}
                        >
                          <Globe />
                          <span className="composer-menu-copy">
                            <strong>بحث الويب</strong>
                            <small>{web ? "مفعّل لهذه المحادثة" : "جلب مصادر الويب عند الحاجة"}</small>
                          </span>
                          <span className={web ? "menu-pill on" : "menu-pill"}>{web ? "مفعّل" : "متوقف"}</span>
                        </button>
                        <button
                          type="button"
                          className="composer-menu-item"
                          onClick={() => {
                            setPlusOpen(false);
                            openDialog({ type: "tools" });
                          }}
                        >
                          <Wrench />
                          <span className="composer-menu-copy">
                            <strong>الأدوات</strong>
                            <small>إدارة الصلاحيات والموافقات</small>
                          </span>
                          <span className="count">{enabledTools(tools).length}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
              <div
                className="composer-mode-switch"
                role="group"
                aria-label="وضع التشغيل"
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.preventDefault();
                    const nextMode: Mode = mode === "chat" ? "agent" : "chat";
                    setMode(nextMode);
                    requestAnimationFrame(() => {
                      (nextMode === "chat" ? modeChatBtnRef : modeAgentBtnRef).current?.focus();
                    });
                  }
                }}
              >
                <button
                  ref={modeChatBtnRef}
                  type="button"
                  id="modeSwitchChat"
                  className={mode === "chat" ? "mode-switch-btn active" : "mode-switch-btn"}
                  aria-pressed={mode === "chat"}
                  onClick={() => setMode("chat")}
                >
                  <MessageSquare aria-hidden="true" />
                  <span>محادثة</span>
                </button>
                <button
                  ref={modeAgentBtnRef}
                  type="button"
                  id="modeSwitchAgent"
                  className={mode === "agent" ? "mode-switch-btn active agent" : "mode-switch-btn"}
                  aria-pressed={mode === "agent"}
                  onClick={() => setMode("agent")}
                >
                  <Sparkles aria-hidden="true" />
                  <span>وكيل</span>
                </button>
              </div>
              {web ? (
                <div className="composer-active-badges" aria-label="الخيارات المفعّلة">
                  <span className="composer-badge web">
                    <Globe aria-hidden="true" />
                    <span>بحث</span>
                  </span>
                </div>
              ) : null}
            </div>
            <div className="composer-bar-end">
              <span className="hint">
                {draft.length > 500 ? (
                  <>
                    <span>
                      {draft.length}/{MAX_MESSAGE_CHARS}
                    </span>
                    <span className="hint-bytes" dir="ltr">
                      {" "}
                      ({utf8ByteLength(draft)} B)
                    </span>
                  </>
                ) : (
                  <span className="hint-enter">Enter للإرسال</span>
                )}
              </span>
              {busy ? (
                <button className="stop-btn" id="stopBtn" type="button" aria-label="إيقاف" onClick={stop}>
                  <Square />
                </button>
              ) : (
                <button
                  className="send-btn"
                  id="sendBtn"
                  type="button"
                  aria-label="إرسال"
                  disabled={!canSend}
                  onClick={() => {
                    stick.current = true;
                    setAwayFromBottom(false);
                    const value = draft;
                    setDraft("");
                    void sendMessage(value);
                  }}
                >
                  <ArrowUp />
                </button>
              )}
            </div>
          </div>
          <input
            ref={fileRef}
            type="file"
            hidden
            multiple
            onChange={(e) => {
              if (e.target.files) void ingest(e.target.files);
              e.target.value = "";
            }}
          />
        </div>
        <p className="disclaimer">قد يخطئ Nabd Agent. راجع المخرجات قبل الاعتماد عليها.</p>
      </div>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {liveStatus}
      </p>
    </section>
  );
}

function ProjectsPane() {
  const projects = useNabd((s) => s.projects);
  const activeId = useNabd((s) => s.activeProjectId);
  const setActive = useNabd((s) => s.setActiveProject);
  const remove = useNabd((s) => s.deleteProject);
  const openDialog = useNabd((s) => s.openDialog);
  return (
    <section className="view subview" aria-label="المشاريع">
      <div className="subhead">
        <div>
          <h2>المشاريع</h2>
          <p className="sub">تعليمات كل مشروع تُطبَّق على المحادثة المرتبطة به.</p>
        </div>
        <button className="primary" type="button" onClick={() => openDialog({ type: "project" })}>
          <Plus /> مشروع
        </button>
      </div>
      <div className="grid">
        {projects.map((project) => (
          <article key={project.id} className={project.id === activeId ? "project active" : "project"}>
            <div className="card-top">
              <h3 dir="auto">{project.name}</h3>
              {project.id === activeId ? <span className="pill">نشط</span> : null}
            </div>
            <p dir="auto">{project.desc}</p>
            <div className="prompt-preview" dir="auto">
              {project.prompt}
            </div>
            <div className="card-actions">
              <button className="primary" type="button" onClick={() => setActive(project.id)}>
                {project.id === activeId ? "فتح المحادثة" : "تفعيل"}
              </button>
              <button className="ghost" type="button" onClick={() => remove(project.id)}>
                حذف
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function FilesPane() {
  const files = useNabd((s) => s.files);
  const openDialog = useNabd((s) => s.openDialog);
  const attach = useNabd((s) => s.attachExisting);
  const remove = useNabd((s) => s.deleteFile);
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <section className="view subview" aria-label="الملفات">
      <div className="subhead">
        <div>
          <h2>الملفات</h2>
          <p className="sub">تُقرأ الملفات النصية حتى 512 ك.ب داخل المتصفح.</p>
        </div>
        <button className="primary" type="button" onClick={() => fileRef.current?.click()}>
          <Plus /> رفع
        </button>
      </div>
      <div className="files">
        {files.map((file) => (
          <article key={file.id} className="file-card">
            <div className="file-top">
              <div>
                <div className="file-name" dir="ltr">
                  {file.name}
                </div>
                <div className="file-meta">
                  <span dir="ltr">{file.type}</span> · <span dir="ltr">{file.size}</span> · {file.source}
                </div>
              </div>
              <FileText />
            </div>
            <div className="file-actions">
              <button className="ghost" type="button" onClick={() => openDialog({ type: "preview", fileId: file.id })}>
                معاينة
              </button>
              <button className="primary" type="button" onClick={() => attach(file.id)}>
                إرفاق
              </button>
              <button className="text-btn" type="button" onClick={() => remove(file.id)}>
                حذف
              </button>
            </div>
          </article>
        ))}
      </div>
      <input
        ref={fileRef}
        hidden
        type="file"
        multiple
        onChange={(e) => {
          if (e.target.files) void ingest(e.target.files);
          e.target.value = "";
        }}
      />
    </section>
  );
}

function Inspector() {
  const tab = useNabd((s) => s.inspectorTab);
  const setTab = useNabd((s) => s.setInspectorTab);
  const conv = useNabd(activeConversation);
  const close = useNabd((s) => s.toggleInspector);
  const project = useNabd(activeProject);
  const model = useNabd((s) => s.selectedModel);
  const endpoint = useNabd((s) => s.settings.endpoint);
  const tools = useNabd((s) => s.tools);
  const prompt = useNabd((s) => s.settings.systemPrompt);
  const enabled = enabledTools(tools).length;
  const tabsUid = useId();
  return (
    <aside className="inspector" aria-label="تتبع الوكيل">
      <div className="insp-head">
        <strong>متابع التنفيذ</strong>
        <button className="icon-btn tiny" type="button" aria-label="إغلاق اللوحة" onClick={close}>
          <X />
        </button>
      </div>
      <div className="tabs" role="tablist">
        {(
          [
            ["trace", "السجل"],
            ["terminal", "الطرفية"],
            ["context", "السياق"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`${tabsUid}-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`${tabsUid}-panel-${id}`}
            className={tab === id ? "on" : ""}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        className="insp-body"
        role="tabpanel"
        id={`${tabsUid}-panel-${tab}`}
        aria-labelledby={`${tabsUid}-tab-${tab}`}
      >
        {!conv ? <div className="empty">ابدأ مهمة في وضع الوكيل ليظهر السجل هنا.</div> : null}
        {conv && tab === "trace" && conv.traces.length === 0 ? <div className="empty">لا استدعاءات بعد.</div> : null}
        {conv && tab === "trace"
          ? conv.traces.map((trace, index) => (
              <article key={`${trace.title}-${index}`} className="trace">
                <div className="trace-top">
                  <strong dir="auto">{trace.title}</strong>
                  <span className="dur" dir="ltr">
                    {trace.duration}
                  </span>
                </div>
                <div className="tool-pill" dir="ltr">
                  {trace.tool}
                </div>
                <div className="detail" dir="auto">
                  {trace.detail}
                </div>
              </article>
            ))
          : null}
        {conv && tab === "terminal" ? (
          <pre className="term" dir="ltr">
            {conv.terminalLog || "$ لا مخرجات بعد"}
          </pre>
        ) : null}
        {conv && tab === "context" ? (
          <article className="trace">
            <div className="detail">النموذج: {modelById(model).name}</div>
            <div className="detail" dir="auto">
              المشروع: {project?.name ?? "عام"}
            </div>
            <div className="detail">
              الربط: <span dir="ltr">{endpoint || "غير متصل"}</span>
            </div>
            <div className="detail">
              الأدوات: {enabled} / {tools.length}
            </div>
            <div className="detail" dir="auto">
              التعليمات: {project?.prompt || prompt}
            </div>
          </article>
        ) : null}
      </div>
    </aside>
  );
}

function Dialogs() {
  const dialog = useNabd((s) => s.dialog);
  const close = useNabd((s) => s.closeDialog);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!dialog || !ref.current) return;
    const root = ref.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const items = () =>
      [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
    items()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const list = items();
      const first = list[0];
      const last = list[list.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    // على iOS لا تُمرَّر الحقول إلى الرؤية عند ظهور لوحة المفاتيح داخل نافذة قابلة للتمرير.
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el || !el.matches("input, textarea, select")) return;
      window.setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 280);
    };
    root.addEventListener("keydown", onKey);
    root.addEventListener("focusin", onFocusIn);
    return () => {
      root.removeEventListener("keydown", onKey);
      root.removeEventListener("focusin", onFocusIn);
      previous?.focus();
    };
  }, [dialog]);

  if (!dialog) return null;
  return (
    <div
      className="backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className={dialog.type === "command" ? "modal cmd" : "modal"} role="dialog" aria-modal="true" ref={ref}>
        {dialog.type === "tools" ? <ToolsDialog /> : null}
        {dialog.type === "settings" ? <SettingsDialog /> : null}
        {dialog.type === "project" ? <ProjectDialog /> : null}
        {dialog.type === "preview" ? <PreviewDialog fileId={dialog.fileId ?? ""} /> : null}
        {dialog.type === "command" ? <CommandDialog /> : null}
        {dialog.type === "auth" ? <AuthDialog /> : null}
        {dialog.type === "templates" ? <TemplatesDialog /> : null}
      </div>
    </div>
  );
}

function TemplatesDialog() {
  const applyTemplate = useNabd((s) => s.applyTemplate);
  const close = useNabd((s) => s.closeDialog);
  return (
    <>
      <div className="modal-head">
        <div>
          <h2>قوالب سريعة</h2>
          <p>اختر قالباً جاهزاً لتعبئة صندوق الإدخال فوراً.</p>
        </div>
        <button className="icon-btn" type="button" aria-label="إغلاق" onClick={close}>
          <X />
        </button>
      </div>
      <div className="suggestions templates-grid">
        {SUGGESTIONS.map((card) => {
          const Icon = card.title.includes("تدقيق")
            ? Shield
            : card.title.includes("بحث")
              ? Globe
              : card.title.includes("Go")
                ? Code
                : FileText;
          return (
            <button
              key={card.title}
              type="button"
              className="suggestion"
              onClick={() => applyTemplate(card.prompt, card.mode)}
            >
              <span className={`sug-icon ${card.tone}`}>
                <Icon />
              </span>
              <span>
                <strong>{card.title}</strong>
                <small className="sub">{card.detail}</small>
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function AuthDialog() {
  const authStatus = useNabd((s) => s.authStatus);
  const signInWithToken = useNabd((s) => s.signInWithToken);
  const signOutSession = useNabd((s) => s.signOutSession);
  const close = useNabd((s) => s.closeDialog);
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <div className="modal-head">
        <div>
          <h2>مصادقة الجلسة</h2>
          <p>يُرسَل رمز الوصول مرة واحدة للخادم لإصدار كوكي HttpOnly محمي دون تخزينه في المتصفح.</p>
        </div>
        <button className="icon-btn" type="button" aria-label="إغلاق" onClick={close}>
          <X />
        </button>
      </div>
      <div className="form">
        {authStatus.authenticated ? (
          <p className="detail">
            الجلسة نشطة حالياً ({authStatus.mode}). لا يتم حفظ أي رمز وصول في التخزين المحلي.
          </p>
        ) : !authStatus.authConfigured ? (
          <p className="detail">
            نقطة المحادثة محمية وتنتظر تعيين <code>NABD_ACCESS_TOKEN</code> في بيئة الخادم.
          </p>
        ) : (
          <label>
            <span className="field-label">رمز الوصول (NABD_ACCESS_TOKEN)</span>
            <input
              className="field ltr"
              dir="ltr"
              type="password"
              autoComplete="current-password"
              enterKeyHint="go"
              autoCapitalize="none"
              placeholder="أدخل رمز الوصول"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !submitting) {
                  e.preventDefault();
                  void (async () => {
                    setSubmitting(true);
                    const res = await signInWithToken(token);
                    setToken("");
                    setSubmitting(false);
                    if (!res.ok) setError(res.error);
                  })();
                }
              }}
            />
          </label>
        )}
        {error ? <p className="detail" role="alert">{error}</p> : null}
      </div>
      <div className="modal-foot">
        <button className="ghost" type="button" onClick={close}>
          إغلاق
        </button>
        {authStatus.authenticated ? (
          <button
            className="danger"
            type="button"
            onClick={() => {
              void signOutSession().then(() => close());
            }}
          >
            إنهاء الجلسة
          </button>
        ) : authStatus.authConfigured ? (
          <button
            className="primary"
            type="button"
            disabled={submitting || !token.trim()}
            onClick={() => {
              void (async () => {
                setSubmitting(true);
                const res = await signInWithToken(token);
                setToken("");
                setSubmitting(false);
                if (!res.ok) setError(res.error);
              })();
            }}
          >
            {submitting ? "جارٍ التحقق..." : "تفعيل الجلسة"}
          </button>
        ) : null}
      </div>
    </>
  );
}

function ToolsDialog() {
  const tools = useNabd((s) => s.tools);
  const save = useNabd((s) => s.saveTools);
  const close = useNabd((s) => s.closeDialog);
  const [draft, setDraft] = useState<Record<string, Policy>>(() =>
    Object.fromEntries(tools.map((tool) => [tool.id, tool.policy])),
  );
  return (
    <>
      <div className="modal-head">
        <div>
          <h2>الأدوات والصلاحيات</h2>
          <p>اختر ما يُسمح للوكيل باستخدامه، وما يحتاج موافقة.</p>
        </div>
        <button className="icon-btn" type="button" aria-label="إغلاق" onClick={close}>
          <X />
        </button>
      </div>
      <div className="tool-list">
        {tools.map((tool) => {
          const unavailable = tool.implementationStatus === "not_implemented";
          const statusLabel =
            tool.implementationStatus === "implemented"
              ? "مكتملة"
              : tool.implementationStatus === "partially_implemented"
                ? "متاحة جزئياً"
                : "غير منفّذة";
          return (
            <div key={tool.id} className="tool-row">
              <div className="tool-copy">
                <strong>
                  {tool.name} <span className="pill">{statusLabel}</span>
                </strong>
                <small>{tool.availabilityNote ?? tool.desc}</small>
              </div>
              <select
                className="policy"
                aria-label={`سياسة ${tool.name}`}
                disabled={unavailable}
                value={unavailable ? "off" : (draft[tool.id] ?? tool.policy)}
                onChange={(e) => setDraft((prev) => ({ ...prev, [tool.id]: e.target.value as Policy }))}
              >
                {!unavailable ? <option value="auto">تلقائي</option> : null}
                {!unavailable ? <option value="ask">يتطلب موافقة</option> : null}
                <option value="off">معطّل</option>
              </select>
            </div>
          );
        })}
      </div>
      <div className="modal-foot">
        <button className="ghost" type="button" onClick={close}>
          إلغاء
        </button>
        <button className="primary" type="button" onClick={() => save(draft)}>
          حفظ الصلاحيات
        </button>
      </div>
    </>
  );
}

function SettingsDialog() {
  const theme = useNabd((s) => s.theme);
  const settings = useNabd((s) => s.settings);
  const save = useNabd((s) => s.saveSettings);
  const reset = useNabd((s) => s.resetDemo);
  const close = useNabd((s) => s.closeDialog);
  const notify = useNabd((s) => s.notify);
  const [draftTheme, setDraftTheme] = useState<ThemeMode>(theme);
  const [draft, setDraft] = useState<SettingsShape>(settings);
  return (
    <>
      <div className="modal-head">
        <div>
          <h2>الإعدادات والربط</h2>
          <p>المظهر، حرارة النموذج، نقطة خادم Go، ومفتاح Firecrawl ورابط Parallel MCP.</p>
        </div>
        <button className="icon-btn" type="button" aria-label="إغلاق" onClick={close}>
          <X />
        </button>
      </div>
      <div className="form">
        <div className="form-2">
          <label>
            <span className="field-label">المظهر</span>
            <select className="select" value={draftTheme} onChange={(e) => setDraftTheme(e.target.value as ThemeMode)}>
              <option value="auto">حسب النظام</option>
              <option value="light">فاتح</option>
              <option value="dark">داكن</option>
            </select>
          </label>
          <label>
            <span className="field-label">سرعة المعاينة</span>
            <select
              className="select"
              value={draft.streamSpeed}
              onChange={(e) => setDraft({ ...draft, streamSpeed: e.target.value as StreamSpeed })}
            >
              <option value="fast">سريعة</option>
              <option value="normal">متوازنة</option>
              <option value="instant">فورية</option>
            </select>
          </label>
        </div>
        <label>
          <span className="field-label">درجة الإبداع: {draft.temperature.toFixed(1)}</span>
          <input
            className="field"
            type="range"
            min={0}
            max={1}
            step={0.1}
            value={draft.temperature}
            onChange={(e) => setDraft({ ...draft, temperature: Number(e.target.value) })}
          />
        </label>
        <label>
          <span className="field-label">
            تعليمات عامة ({draft.systemPrompt.length} / {MAX_SYSTEM_PROMPT_CHARS} حرف ·{" "}
            <span dir="ltr">{utf8ByteLength(draft.systemPrompt)} B</span>)
          </span>
          <textarea
            className="field"
            dir="auto"
            maxLength={MAX_SYSTEM_PROMPT_CHARS}
            value={draft.systemPrompt}
            onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
          />
        </label>
        <label>
          <span className="field-label">نقطة الخادم</span>
          <input
            className="field ltr"
            dir="ltr"
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="done"
            placeholder="/api/chat أو https://…"
            value={draft.endpoint}
            onChange={(e) => setDraft({ ...draft, endpoint: e.target.value })}
          />
          <span className="field-label">الافتراضي /api/chat. النطاقات الخارجية تتطلب HTTPS، ومهلة الخمول 45 ثانية.</span>
        </label>
        <label>
          <span className="field-label">مفتاح Firecrawl (اختياري)</span>
          <input
            className="field ltr"
            dir="ltr"
            type="password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            placeholder="fc-…"
            value={draft.firecrawlApiKey ?? ""}
            onChange={(e) => setDraft({ ...draft, firecrawlApiKey: e.target.value })}
          />
          <span className="field-label">
            يُحفظ في متصفحك فقط، ويُرسل للخادم مع طلبات وضع الوكيل فقط. عند ضبطه يجلب الوكيل الصفحات عبر
            Firecrawl بصيغة Markdown (ينفع مع صفحات JavaScript)؛ وبدونه يبقى الجلب المباشر. الخطة المجانية
            1,000 صفحة شهرياً وبلا بطاقة.
          </span>
        </label>
        <label>
          <span className="field-label">رابط خادم MCP — Parallel</span>
          <input
            className="field ltr"
            dir="ltr"
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            placeholder="https://mcp.parallel.ai/mcp"
            value={draft.parallelMcpUrl ?? DEFAULT_PARALLEL_MCP_URL}
            onChange={(e) => setDraft({ ...draft, parallelMcpUrl: e.target.value })}
          />
          <span className="field-label">
            الافتراضي خادم Parallel العام (بحث بلا مفتاح وبلا حساب). يُرسل للخادم مع طلبات وضع الوكيل فقط
            ويشغّل بحث أداة الويب عبر MCP؛ امسحه لتعطيل بحث Parallel، أو ضع رابط خادم MCP آخر متوافق.
          </span>
        </label>
      </div>
      <div className="modal-foot spread">
        <button className="danger" type="button" onClick={reset}>
          استعادة الافتراضي
        </button>
        <div className="row">
          <button className="ghost" type="button" onClick={close}>
            إغلاق
          </button>
          <button
            className="primary"
            type="button"
            onClick={() => {
              const result = save(draftTheme, draft);
              if (!result.ok) notify(result.reason);
            }}
          >
            حفظ
          </button>
        </div>
      </div>
    </>
  );
}

function ProjectDialog() {
  const add = useNabd((s) => s.addProject);
  const close = useNabd((s) => s.closeDialog);
  const notify = useNabd((s) => s.notify);
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [prompt, setPrompt] = useState("");
  return (
    <>
      <div className="modal-head">
        <div>
          <h2>مشروع جديد</h2>
          <p>اجمع التعليمات الخاصة بمهمة واحدة.</p>
        </div>
        <button className="icon-btn" type="button" aria-label="إغلاق" onClick={close}>
          <X />
        </button>
      </div>
      <div className="form">
        <label>
          <span className="field-label">
            الاسم ({name.length} / {MAX_PROJECT_NAME_CHARS})
          </span>
          <input
            className="field"
            dir="auto"
            maxLength={MAX_PROJECT_NAME_CHARS}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="مثال: Nabd Go"
          />
        </label>
        <label>
          <span className="field-label">
            وصف قصير ({desc.length} / {MAX_PROJECT_DESC_CHARS})
          </span>
          <input
            className="field"
            dir="auto"
            maxLength={MAX_PROJECT_DESC_CHARS}
            value={desc}
            onChange={(e) => setDesc(e.target.value)}
          />
        </label>
        <label>
          <span className="field-label">
            تعليمات الوكيل ({prompt.length} / {MAX_SYSTEM_PROMPT_CHARS} حرف ·{" "}
            <span dir="ltr">{utf8ByteLength(prompt)} B</span>)
          </span>
          <textarea
            className="field"
            dir="auto"
            maxLength={MAX_SYSTEM_PROMPT_CHARS}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>
      </div>
      <div className="modal-foot">
        <button className="ghost" type="button" onClick={close}>
          إلغاء
        </button>
        <button
          className="primary"
          type="button"
          onClick={() => {
            if (!name.trim()) {
              notify("أدخل اسم المشروع");
              return;
            }
            add({ name: name.trim(), desc: desc.trim(), prompt: prompt.trim() });
          }}
        >
          إنشاء
        </button>
      </div>
    </>
  );
}

function PreviewDialog({ fileId }: { fileId: string }) {
  const file = useNabd((s) => s.files.find((item) => item.id === fileId));
  const attach = useNabd((s) => s.attachExisting);
  const close = useNabd((s) => s.closeDialog);
  return (
    <>
      <div className="modal-head">
        <div>
          <h2 dir="ltr">{file?.name ?? "الملف"}</h2>
          <p>
            {file ? (
              <>
                <span dir="ltr">{file.type}</span> · <span dir="ltr">{file.size}</span> · {file.source}
              </>
            ) : (
              "غير موجود"
            )}
          </p>
        </div>
        <button className="icon-btn" type="button" aria-label="إغلاق" onClick={close}>
          <X />
        </button>
      </div>
      <pre className="preview" dir="ltr">
        {file?.content || "لا يوجد محتوى محفوظ"}
      </pre>
      <div className="modal-foot">
        <button className="ghost" type="button" onClick={close}>
          إغلاق
        </button>
        <button className="primary" type="button" disabled={!file} onClick={() => file && attach(file.id)}>
          إرفاق في المحادثة
        </button>
      </div>
    </>
  );
}

function CommandDialog() {
  const conversations = useNabd((s) => s.conversations);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const close = useNabd((s) => s.closeDialog);
  const commands = [
    { label: "محادثة جديدة", meta: "إجراء", run: () => useNabd.getState().newChat() },
    { label: "قوالب سريعة", meta: "قوالب", run: () => useNabd.getState().openDialog({ type: "templates" }) },
    { label: "وضع الوكيل", meta: "وضع", run: () => useNabd.getState().setNav("agent") },
    { label: "وضع المحادثة", meta: "وضع", run: () => useNabd.getState().setNav("chat") },
    { label: "تبديل المظهر", meta: "مظهر", run: () => useNabd.getState().toggleTheme() },
    { label: "الأدوات والصلاحيات", meta: "أدوات", run: () => useNabd.getState().openDialog({ type: "tools" }) },
    { label: "الإعدادات والربط", meta: "إعدادات", run: () => useNabd.getState().openDialog({ type: "settings" }) },
    { label: "المشاريع", meta: "انتقال", run: () => useNabd.getState().setNav("projects") },
    { label: "الملفات", meta: "انتقال", run: () => useNabd.getState().setNav("files") },
    ...conversations.map((conv) => ({
      label: conv.title,
      meta: conv.mode === "agent" ? "وكيل" : "محادثة",
      run: () => useNabd.getState().openConversation(conv.id),
    })),
  ].filter((item) => item.label.toLowerCase().includes(query.trim().toLowerCase()));

  const safeIndex = commands.length === 0 ? -1 : Math.min(Math.max(0, index), commands.length - 1);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  return (
    <>
      <div className="cmd-search">
        <Search />
        <input
          autoFocus
          type="search"
          enterKeyHint="search"
          autoCorrect="off"
          dir="auto"
          aria-label="أمر أو محادثة"
          placeholder="أمر أو اسم محادثة"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (commands.length === 0) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex(Math.min(commands.length - 1, safeIndex + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex(Math.max(0, safeIndex - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              const cmd = commands[safeIndex];
              if (!cmd) return;
              close();
              cmd.run();
            }
          }}
        />
        <kbd className="kbd">esc</kbd>
      </div>
      <div className="cmd-list" role="listbox">
        {commands.map((cmd, i) => (
          <button
            key={`${cmd.meta}-${i}-${cmd.label}`}
            type="button"
            role="option"
            aria-selected={i === safeIndex}
            className={i === safeIndex ? "cmd-item on" : "cmd-item"}
            onMouseEnter={() => setIndex(i)}
            onClick={() => {
              close();
              cmd.run();
            }}
          >
            <span>{cmd.label}</span>
            <small>{cmd.meta}</small>
          </button>
        ))}
        {commands.length === 0 ? <div className="empty">لا نتائج</div> : null}
      </div>
    </>
  );
}

export function Workspace() {
  const collapsed = useNabd((s) => s.sidebarCollapsed);
  const drawer = useNabd((s) => s.sidebarOpen);
  const inspector = useNabd((s) => s.inspectorOpen);
  const nav = useNabd((s) => s.nav);
  const theme = useNabd((s) => s.theme);
  const toast = useNabd((s) => s.toast);
  const dialog = useNabd((s) => s.dialog);
  const setSidebarOpen = useNabd((s) => s.setSidebarOpen);
  const closeDialog = useNabd((s) => s.closeDialog);
  const drawerHistoryRef = useRef(false);
  const isMobile = useIsMobile();
  const sidebarHidden = isMobile ? !drawer : collapsed;

  useEffect(() => {
    purgeLegacyApprovalsFromLocalStorage();
    void useNabd.persist.rehydrate();
    useNabd.getState().hydrateComposerDraft();
    void useNabd.getState().refreshAuthStatus();
  }, []);

  useEffect(() => {
    const onPopState = () => {
      if (drawerHistoryRef.current) {
        drawerHistoryRef.current = false;
        if (useNabd.getState().sidebarOpen) {
          setSidebarOpen(false);
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      if (drawerHistoryRef.current) {
        drawerHistoryRef.current = false;
        const cur = window.history.state as Record<string, unknown> | null;
        if (cur?.__nabdDrawer === true) {
          const rest = { ...cur };
          delete rest.__nabdDrawer;
          window.history.replaceState(rest, "", window.location.href);
        }
      }
    };
  }, [setSidebarOpen]);

  useEffect(() => {
    if (drawer) {
      const isMobileDrawer = !window.matchMedia("(min-width: 960px)").matches;
      const cur =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : {};
      if (!isMobileDrawer || drawerHistoryRef.current || cur.__nabdDrawer === true) return;
      window.history.pushState({ ...cur, __nabdDrawer: true }, "", window.location.href);
      drawerHistoryRef.current = true;
      return;
    }
    if (drawerHistoryRef.current) {
      drawerHistoryRef.current = false;
      const cur = window.history.state as Record<string, unknown> | null;
      if (cur?.__nabdDrawer === true) {
        window.history.back();
      }
    }
  }, [drawer]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;

    // ميتاداتا المنصة تُثبّت theme-color على الأسود؛ نعيدها هنا إلى --c-bg مع الثيم الفعلي.
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    const paintChrome = () => {
      const dark = theme === "dark" || (theme === "auto" && scheme.matches);
      let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement("meta");
        meta.name = "theme-color";
        document.head.appendChild(meta);
      }
      meta.content = dark ? "#0c1211" : "#e7efec";
    };

    paintChrome();
    if (theme !== "auto") return;
    scheme.addEventListener("change", paintChrome);
    return () => scheme.removeEventListener("change", paintChrome);
  }, [theme]);

  useEffect(() => {
    const endpoint = resolveConfiguredEndpoint(
      window.NABD_CONFIG?.endpoint,
      useNabd.getState().settings.endpoint,
      window.location.origin,
    );
    if (endpoint) {
      useNabd.setState((state) => ({ settings: { ...state.settings, endpoint } }));
    }
  }, []);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const syncViewport = () => {
      if (vv.scale > 1.02) {
        document.documentElement.style.removeProperty("--vv-height");
      } else {
        document.documentElement.style.setProperty("--vv-height", `${Math.round(vv.height)}px`);
      }
      window.dispatchEvent(new Event("nabd-vv-resize"));
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
      document.documentElement.style.removeProperty("--vv-height");
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        useNabd.getState().openDialog({ type: "command" });
        return;
      }
      if (e.key === "Escape") {
        if (useNabd.getState().dialog) closeDialog();
        else if (useNabd.getState().sidebarOpen) setSidebarOpen(false);
        else window.dispatchEvent(new Event("nabd-escape"));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeDialog, setSidebarOpen]);

  return (
    <div className={`shell${collapsed ? " is-collapsed" : ""}${drawer ? " is-drawer" : ""}`}>
      {drawer ? <button className="scrim" type="button" aria-label="إغلاق القائمة" onClick={() => setSidebarOpen(false)} /> : null}
      <Sidebar hidden={sidebarHidden} />
      <div className="main">
        <Topbar />
        <div className="stage">
          {nav === "projects" ? <ProjectsPane /> : nav === "files" ? <FilesPane /> : <ChatPane />}
          {inspector ? <Inspector /> : null}
        </div>
      </div>
      <p className="sr-only" role="status">
        {toast ?? ""}
      </p>
      {dialog ? <Dialogs /> : null}
      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  );
}
