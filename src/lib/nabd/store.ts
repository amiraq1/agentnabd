import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import {
  DEFAULT_TOOLS,
  IDLE_TIMEOUT_MS,
  LEGACY_STORAGE_KEY,
  MAX_PERSISTED_FILE_CHARS,
  SEED_CONVERSATIONS,
  SEED_FILES,
  SEED_PROJECTS,
  STORAGE_NAME,
  buildSimulatedReply,
  enabledTools,
  modelById,
  normalizeEndpoint,
  nowTime,
  reconcileConversations,
  type AgentPlan,
  type ChatMessage,
  type Conversation,
  type DialogState,
  type InspectorTab,
  type Mode,
  type NavKey,
  type PlanStep,
  type Policy,
  type Project,
  type Settings,
  type ThemeMode,
  type ToolInfo,
  type WorkspaceFile,
} from "@/lib/nabd/catalog";

export interface NabdState {
  theme: ThemeMode;
  mode: Mode;
  nav: NavKey;
  selectedModel: string;
  webEnabled: boolean;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  sidebarCollapsed: boolean;
  sidebarOpen: boolean;
  activeConvId: string | null;
  activeProjectId: string | null;
  pendingAttachments: WorkspaceFile[];
  tools: ToolInfo[];
  projects: Project[];
  files: WorkspaceFile[];
  conversations: Conversation[];
  settings: Settings;
  busy: boolean;
  toast: string | null;
  dialog: DialogState | null;
  composerEpoch: number;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setNav: (nav: NavKey) => void;
  setMode: (mode: Mode) => void;
  setModel: (id: string) => void;
  toggleWeb: () => void;
  toggleInspector: () => void;
  setInspectorTab: (tab: InspectorTab) => void;
  toggleSidebarCollapsed: () => void;
  setSidebarOpen: (open: boolean) => void;
  openDialog: (dialog: DialogState) => void;
  closeDialog: () => void;
  notify: (message: string) => void;
  newChat: () => void;
  openConversation: (id: string) => void;
  deleteConversation: (id: string) => void;
  setActiveProject: (id: string | null) => void;
  addProject: (input: { name: string; desc: string; prompt: string }) => void;
  deleteProject: (id: string) => void;
  saveTools: (policies: Record<string, Policy>) => void;
  saveSettings: (theme: ThemeMode, next: Settings) => { ok: true; external: boolean } | { ok: false; reason: string };
  resetDemo: () => void;
  addUploaded: (entries: WorkspaceFile[]) => void;
  removePending: (id: string) => void;
  attachExisting: (id: string) => void;
  deleteFile: (id: string) => void;
  setFeedback: (convId: string, msgId: string) => void;
  sendMessage: (text: string) => Promise<void>;
  stop: () => void;
  resolveApproval: (convId: string, msgId: string, approved: boolean) => void;
  regenerate: (convId: string, msgId: string) => void;
}

const DEFAULT_SETTINGS: Settings = {
  streamSpeed: "fast",
  temperature: 0.4,
  systemPrompt: "أجب بالعربية بدقة هندسية ووضوح، واستعمل الجداول والأمثلة عند الحاجة.",
  endpoint: "",
};

function freshConversations(): Conversation[] {
  return structuredClone(SEED_CONVERSATIONS);
}

function baseData() {
  return {
    theme: "auto" as ThemeMode,
    mode: "chat" as Mode,
    nav: "chat" as NavKey,
    selectedModel: "auto",
    webEnabled: false,
    inspectorOpen: false,
    inspectorTab: "trace" as InspectorTab,
    sidebarCollapsed: false,
    sidebarOpen: false,
    activeConvId: null as string | null,
    activeProjectId: null as string | null,
    pendingAttachments: [] as WorkspaceFile[],
    tools: structuredClone(DEFAULT_TOOLS),
    projects: structuredClone(SEED_PROJECTS),
    files: structuredClone(SEED_FILES),
    conversations: freshConversations(),
    settings: { ...DEFAULT_SETTINGS },
    busy: false,
    toast: null as string | null,
    dialog: null as DialogState | null,
    composerEpoch: 0,
  };
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let controller: AbortController | null = null;
const timers = new Set<ReturnType<typeof setTimeout>>();
let quotaWarned = false;

function later(fn: () => void, ms: number) {
  const id = setTimeout(() => {
    timers.delete(id);
    fn();
  }, ms);
  timers.add(id);
}

function clearPendingTimers() {
  timers.forEach((id) => clearTimeout(id));
  timers.clear();
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(err: unknown) {
  return err instanceof DOMException && err.name === "AbortError";
}

function patchConversations(
  conversations: Conversation[],
  convId: string,
  recipe: (conv: Conversation) => Conversation,
) {
  return conversations.map((conv) => (conv.id === convId ? recipe(conv) : conv));
}

function patchMessage(conv: Conversation, msgId: string, recipe: (msg: ChatMessage) => ChatMessage): Conversation {
  return {
    ...conv,
    messages: conv.messages.map((msg) => (msg.id === msgId ? recipe(msg) : msg)),
  };
}

function firstString(...vals: unknown[]) {
  for (const value of vals) if (typeof value === "string" && value) return value;
  return "";
}

function extractDelta(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return raw;
  try {
    const data = JSON.parse(trimmed) as {
      delta?: string | { text?: string };
      text?: string;
      content?: string;
      response?: string;
      choices?: { delta?: { content?: string }; text?: string }[];
    };
    const choice = data.choices?.[0];
    const deltaText = typeof data.delta === "string" ? data.delta : data.delta?.text;
    return firstString(deltaText, data.text, data.content, data.response, choice?.delta?.content, choice?.text);
  } catch {
    return raw;
  }
}

async function* readHttpStream(res: Response, signal: AbortSignal) {
  const sse = (res.headers.get("content-type") || "").includes("text/event-stream");
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      if (signal.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (!sse) {
        yield buf;
        buf = "";
        continue;
      }
      let sep = buf.indexOf("\n\n");
      while (sep !== -1) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") return;
          yield extractDelta(payload);
        }
        sep = buf.indexOf("\n\n");
      }
    }
    const tail = buf + decoder.decode();
    if (tail && !sse) yield tail;
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

async function* streamResponse(
  conv: Conversation,
  promptText: string,
  attachments: WorkspaceFile[],
  signal: AbortSignal,
) {
  const state = useNabd.getState();
  const endpoint = state.settings.endpoint.trim();
  if (endpoint) {
    const project = state.projects.find((item) => item.id === state.activeProjectId);
    const payload = {
      model: state.selectedModel,
      mode: state.mode,
      web: state.webEnabled,
      tools: enabledTools(state.tools).map((tool) => tool.id),
      project: project?.name ?? null,
      systemPrompt: project?.prompt || state.settings.systemPrompt,
      temperature: state.settings.temperature,
      attachments: attachments.map((file) => file.name),
      attachmentContext: attachments.map((file) => ({
        name: file.name,
        content: file.content.slice(0, 8000),
      })),
      messages: conv.messages
        .filter((msg) => !msg.streaming && msg.text)
        .map((msg) => ({ role: msg.role, content: msg.text })),
    };
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    let idle = false;
    const kick = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        idle = true;
        controller?.abort();
      }, IDLE_TIMEOUT_MS);
    };
    kick();
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        signal,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream, text/plain" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!res.body) throw new Error("الخادم لا يدعم البث التدريجي");
      for await (const chunk of readHttpStream(res, signal)) {
        kick();
        if (chunk) yield chunk;
      }
    } catch (err) {
      if (idle) throw new Error("انتهت مهلة الخمول (45 ثانية) دون بيانات من الخادم");
      throw err;
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }
    return;
  }

  const project = state.projects.find((item) => item.id === state.activeProjectId);
  const full = buildSimulatedReply({
    prompt: promptText,
    agent: state.mode === "agent",
    modelName: modelById(state.selectedModel).name,
    projectName: project?.name ?? null,
    toolIds: enabledTools(state.tools).map((tool) => tool.id),
    web: state.webEnabled,
    files: attachments.map((file) => ({ name: file.name, content: file.content })),
  });
  if (state.settings.streamSpeed === "instant") {
    yield full;
    return;
  }
  const delay = state.settings.streamSpeed === "fast" ? 18 : 40;
  const parts = full.match(/\S+\s*/g) ?? [full];
  for (const part of parts) {
    if (signal.aborted) return;
    await sleep(delay, signal);
    yield part;
  }
}

function updateConv(convId: string, recipe: (conv: Conversation) => Conversation) {
  useNabd.setState((state) => ({
    conversations: patchConversations(state.conversations, convId, recipe),
  }));
}

function holdBusy() {
  const ctl = new AbortController();
  controller = ctl;
  useNabd.setState({ busy: true });
  return ctl;
}

function releaseBusy(ctl: AbortController) {
  if (controller === ctl) controller = null;
  useNabd.setState({ busy: false });
}

async function runStreaming(convId: string, promptText: string, names: string[], mode: Mode) {
  const state = useNabd.getState();
  const attachments = state.files.filter((file) => names.includes(file.name));
  const msgId = `a-${Date.now()}`;
  const draft: ChatMessage = {
    id: msgId,
    role: "assistant",
    mode,
    text: "",
    time: nowTime(),
    streaming: true,
  };
  updateConv(convId, (conv) => ({ ...conv, messages: [...conv.messages, draft], updatedAt: Date.now() }));
  const ctl = holdBusy();
  let acc = "";
  let raf = 0;
  let failure: Error | null = null;
  const flush = () => {
    raf = 0;
    updateConv(convId, (conv) => patchMessage(conv, msgId, (msg) => ({ ...msg, text: acc })));
  };
  try {
    const conv = useNabd.getState().conversations.find((item) => item.id === convId);
    if (!conv) return;
    for await (const chunk of streamResponse(conv, promptText, attachments, ctl.signal)) {
      acc += chunk;
      if (!raf) raf = requestAnimationFrame(flush);
    }
  } catch (err) {
    if (!isAbort(err)) failure = err instanceof Error ? err : new Error("خطأ غير معروف");
  } finally {
    if (raf) cancelAnimationFrame(raf);
    releaseBusy(ctl);
    updateConv(convId, (conv) => {
      const current = conv.messages.find((msg) => msg.id === msgId);
      if (!current) return conv;
      if (!acc && !failure) {
        return { ...conv, messages: conv.messages.filter((msg) => msg.id !== msgId), updatedAt: Date.now() };
      }
      return patchMessage(
        { ...conv, updatedAt: Date.now() },
        msgId,
        (msg) => ({
          ...msg,
          streaming: false,
          error: Boolean(failure && !acc),
          text:
            acc ||
            (failure
              ? `تعذّر الاتصال بالخادم (${failure.message}). تحقق من العنوان في الإعدادات ثم أعد المحاولة.`
              : msg.text),
        }),
      );
    });
  }
}

function initialPlan(modelId: string, attachedNames: string[]): AgentPlan {
  return {
    status: "running",
    pendingApproval: null,
    steps: [
      {
        title: "تحليل الطلب وتحديد النطاق",
        tool: "router",
        status: "done",
        duration: "110ms",
        detail: `النموذج: ${modelById(modelId).name}`,
      },
      {
        title: "فحص سياق المشروع والملفات",
        tool: "files",
        status: "running",
        duration: "",
        detail: attachedNames.length ? attachedNames.join("، ") : "قراءة ملفات مساحة العمل",
      },
      {
        title: "تشغيل الفحص في الطرفية المعزولة",
        tool: "terminal",
        status: "pending",
        duration: "",
        detail: "بانتظار الخطوة السابقة",
      },
      {
        title: "تجميع المخرجات والتحقق منها",
        tool: "router",
        status: "pending",
        duration: "",
        detail: "",
      },
    ],
  };
}

function finishAgent(convId: string, msgId: string, promptText: string, names: string[], ctl: AbortController) {
  if (ctl.signal.aborted) return;
  const state = useNabd.getState();
  const project = state.projects.find((item) => item.id === state.activeProjectId);
  const attachments = state.files.filter((file) => names.includes(file.name));
  const text = buildSimulatedReply({
    prompt: promptText,
    agent: true,
    modelName: modelById(state.selectedModel).name,
    projectName: project?.name ?? null,
    toolIds: enabledTools(state.tools).map((tool) => tool.id),
    web: state.webEnabled,
    files: attachments.map((file) => ({ name: file.name, content: file.content })),
  });
  updateConv(convId, (conv) => {
    const next = patchMessage(conv, msgId, (msg) => {
      if (!msg.agentPlan) return { ...msg, text };
      const steps: PlanStep[] = msg.agentPlan.steps.map((step, index) => {
        if (index === 2) {
          return { ...step, status: "done", duration: "370ms", detail: "اكتمل الفحص داخل البيئة المعزولة" };
        }
        if (index === 3) return { ...step, status: "done", duration: "150ms", detail: "تم التحقق من المخرجات" };
        return step;
      });
      return {
        ...msg,
        text,
        agentPlan: { ...msg.agentPlan, status: "done", pendingApproval: null, steps },
      };
    });
    return {
      ...next,
      updatedAt: Date.now(),
      terminalLog: `${conv.terminalLog}\n[OK] Passed (370ms)\n[DONE] Agent finished cleanly.`,
      traces: [
        ...conv.traces,
        {
          title: "اكتمل التنفيذ",
          tool: "terminal",
          status: "done",
          duration: "370ms",
          detail: "لا أخطاء، والمخرجات جاهزة",
        },
      ],
    };
  });
  releaseBusy(ctl);
  useNabd.getState().notify("اكتملت خطة الوكيل");
}

function runAgent(convId: string, promptText: string, names: string[]) {
  const state = useNabd.getState();
  const term = state.tools.find((tool) => tool.id === "terminal");
  const needsApproval = term?.policy === "ask";
  const msgId = `a-${Date.now()}`;
  const plan = initialPlan(state.selectedModel, names);
  const msg: ChatMessage = {
    id: msgId,
    role: "assistant",
    mode: "agent",
    text: "جارٍ تحليل المهمة وتجهيز خطة التنفيذ.",
    time: nowTime(),
    agentPlan: plan,
  };
  updateConv(convId, (conv) => ({
    ...conv,
    updatedAt: Date.now(),
    messages: [...conv.messages, msg],
    traces: [
      {
        title: "بدء جلسة الوكيل",
        tool: "router",
        status: "done",
        duration: "110ms",
        detail: promptText.slice(0, 70),
      },
    ],
    terminalLog: `$ nabd-agent plan --model ${state.selectedModel}\n[INFO] Active tools: ${enabledTools(state.tools)
      .map((tool) => tool.id)
      .join(", ")}`,
  }));
  useNabd.setState({ inspectorOpen: true, inspectorTab: "trace" });
  const ctl = holdBusy();
  ctl.signal.addEventListener(
    "abort",
    () => {
      clearPendingTimers();
      updateConv(convId, (conv) =>
        patchMessage(conv, msgId, (current) => {
          if (!current.agentPlan || current.agentPlan.status !== "running") return current;
          return {
            ...current,
            text: "تم إيقاف تنفيذ الخطة.",
            agentPlan: {
              ...current.agentPlan,
              status: "stopped",
              pendingApproval: null,
              steps: current.agentPlan.steps.map((step) =>
                step.status === "running" || step.status === "pending" ? { ...step, status: "stopped" } : step,
              ),
            },
          };
        }),
      );
      updateConv(convId, (conv) => ({
        ...conv,
        terminalLog: `${conv.terminalLog}\n[STOPPED] Cancelled by user.`,
      }));
      releaseBusy(ctl);
    },
    { once: true },
  );

  later(() => {
    if (ctl.signal.aborted) return;
    if (needsApproval) {
      updateConv(convId, (conv) => {
        const next = patchMessage(conv, msgId, (current) => {
          if (!current.agentPlan) return current;
          const steps = current.agentPlan.steps.map((step, index) => {
            if (index === 1) return { ...step, status: "done" as const, duration: "240ms" };
            if (index === 2) {
              return { ...step, status: "awaiting" as const, detail: "بانتظار الموافقة قبل تشغيل الطرفية" };
            }
            return step;
          });
          return {
            ...current,
            text: "توقف التنفيذ عند بوابة الموافقة. راجع الأمر ثم تابع أو ارفض.",
            agentPlan: {
              ...current.agentPlan,
              status: "awaiting",
              steps,
              pendingApproval: {
                tool: "terminal",
                reason: "سياسة الطرفية مضبوطة على «يتطلب موافقة» قبل أوامر الفحص.",
                command: "go vet ./... && go test -race ./...",
              },
            },
          };
        });
        return {
          ...next,
          terminalLog: `${conv.terminalLog}\n[GATE] Awaiting approval: go vet ./... && go test -race ./...`,
          traces: [
            ...conv.traces,
            {
              title: "قراءة السياق والملفات",
              tool: "files",
              status: "done",
              duration: "240ms",
              detail: "تمت الفهرسة",
            },
          ],
        };
      });
      releaseBusy(ctl);
      return;
    }
    updateConv(convId, (conv) =>
      patchMessage(conv, msgId, (current) => {
        if (!current.agentPlan) return current;
        const steps = current.agentPlan.steps.map((step, index) =>
          index === 1 ? { ...step, status: "done" as const, duration: "240ms" } : step,
        );
        return { ...current, agentPlan: { ...current.agentPlan, steps } };
      }),
    );
    later(() => finishAgent(convId, msgId, promptText, names, ctl), 520);
  }, 620);
}

function stripForQuota(raw: string) {
  try {
    const parsed = JSON.parse(raw) as { state?: { files?: WorkspaceFile[]; conversations?: Conversation[] } };
    if (parsed.state?.files) parsed.state.files = parsed.state.files.map((file) => ({ ...file, content: "" }));
    if (parsed.state?.conversations) parsed.state.conversations = parsed.state.conversations.slice(0, 30);
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}

const resilientStorage: StateStorage = {
  getItem: (name) => {
    const current = localStorage.getItem(name);
    if (current) return current;
    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!legacy) return null;
    try {
      const parsed = JSON.parse(legacy) as Record<string, unknown>;
      return JSON.stringify({ state: parsed, version: 1 });
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    try {
      localStorage.setItem(name, value);
    } catch {
      try {
        localStorage.setItem(name, stripForQuota(value));
        if (!quotaWarned) {
          quotaWarned = true;
          queueMicrotask(() => useNabd.getState().notify("مساحة التخزين ممتلئة: حُفظت البيانات دون محتوى الملفات"));
        }
      } catch {
        if (!quotaWarned) {
          quotaWarned = true;
          queueMicrotask(() => useNabd.getState().notify("تعذّر الحفظ المحلي لأن مساحة التخزين ممتلئة"));
        }
      }
    }
  },
  removeItem: (name) => localStorage.removeItem(name),
};

export const useNabd = create<NabdState>()(
  persist(
    (set, get) => ({
      ...baseData(),
      setTheme: (theme) => set({ theme }),
      toggleTheme: () => {
        const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
        const dark = get().theme === "dark" || (get().theme === "auto" && prefersDark);
        set({ theme: dark ? "light" : "dark" });
      },
      setNav: (nav) => {
        if (nav === "agent") set({ nav, mode: "agent" });
        else if (nav === "chat") set({ nav, mode: "chat" });
        else set({ nav });
        set({ sidebarOpen: false });
      },
      setMode: (mode) =>
        set((state) => ({
          mode,
          nav: state.nav === "projects" || state.nav === "files" ? state.nav : mode === "agent" ? "agent" : "chat",
        })),
      setModel: (id) => {
        set({ selectedModel: id });
        get().notify(`تم اختيار ${modelById(id).name}`);
      },
      toggleWeb: () => {
        const webEnabled = !get().webEnabled;
        set({ webEnabled });
        get().notify(webEnabled ? "تم تفعيل البحث" : "تم إيقاف البحث");
      },
      toggleInspector: () => set((state) => ({ inspectorOpen: !state.inspectorOpen })),
      setInspectorTab: (inspectorTab) => set({ inspectorTab }),
      toggleSidebarCollapsed: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
      openDialog: (dialog) => set({ dialog }),
      closeDialog: () => set({ dialog: null }),
      notify: (message) => {
        if (toastTimer) clearTimeout(toastTimer);
        set({ toast: message });
        toastTimer = setTimeout(() => set({ toast: null }), 2600);
      },
      newChat: () => {
        controller?.abort();
        clearPendingTimers();
        controller = null;
        set((state) => ({
          busy: false,
          activeConvId: null,
          nav: "chat",
          mode: "chat",
          sidebarOpen: false,
          composerEpoch: state.composerEpoch + 1,
        }));
        get().notify("محادثة جديدة");
      },
      openConversation: (id) => {
        const conv = get().conversations.find((item) => item.id === id);
        if (!conv) return;
        controller?.abort();
        clearPendingTimers();
        controller = null;
        set({
          busy: false,
          activeConvId: id,
          activeProjectId: conv.projectId,
          mode: conv.mode,
          nav: conv.mode === "agent" ? "agent" : "chat",
          sidebarOpen: false,
        });
      },
      deleteConversation: (id) => {
        set((state) => ({
          conversations: state.conversations.filter((conv) => conv.id !== id),
          activeConvId: state.activeConvId === id ? null : state.activeConvId,
        }));
        get().notify("حُذفت المحادثة");
      },
      setActiveProject: (id) => {
        set({ activeProjectId: id, nav: "chat", sidebarOpen: false });
        const project = get().projects.find((item) => item.id === id);
        if (project) get().notify(`المشروع النشط: ${project.name}`);
        else if (id === null) get().notify("أُلغي ربط المشروع");
      },
      addProject: ({ name, desc, prompt }) => {
        const project: Project = {
          id: `proj-${Date.now()}`,
          name,
          desc: desc || "مساحة عمل للمهام المرتبطة.",
          prompt: prompt || get().settings.systemPrompt,
        };
        set((state) => ({ projects: [project, ...state.projects], dialog: null }));
        get().notify(`أُنشئ مشروع ${name}`);
      },
      deleteProject: (id) => {
        set((state) => ({
          projects: state.projects.filter((project) => project.id !== id),
          activeProjectId: state.activeProjectId === id ? null : state.activeProjectId,
        }));
        get().notify("حُذف المشروع");
      },
      saveTools: (policies) => {
        set((state) => ({
          tools: state.tools.map((tool) => ({ ...tool, policy: policies[tool.id] ?? tool.policy })),
          dialog: null,
        }));
        get().notify(`حُفظت الصلاحيات (${enabledTools(get().tools).length} مفعّلة)`);
      },
      saveSettings: (theme, next) => {
        const origin = window.location.origin;
        const endpoint = normalizeEndpoint(next.endpoint, origin);
        if (!endpoint.ok) return endpoint;
        set({
          theme,
          settings: {
            streamSpeed: next.streamSpeed,
            temperature: next.temperature,
            systemPrompt: next.systemPrompt.trim(),
            endpoint: endpoint.value,
          },
          dialog: null,
        });
        get().notify(endpoint.external ? "حُفظ الإعداد. ستُرسل المحادثات إلى نطاق خارجي." : "حُفظت الإعدادات");
        return { ok: true, external: endpoint.external };
      },
      resetDemo: () => {
        controller?.abort();
        clearPendingTimers();
        controller = null;
        quotaWarned = false;
        const data = baseData();
        set({ ...data, toast: "استُعيدت البيانات الافتراضية" });
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => set({ toast: null }), 2600);
      },
      addUploaded: (entries) => {
        set((state) => ({
          files: [...entries, ...state.files],
          pendingAttachments: [...state.pendingAttachments, ...entries],
        }));
        get().notify(entries.length === 1 ? "أُضيف ملف واحد" : `أُضيفت ${entries.length} ملفات`);
      },
      removePending: (id) =>
        set((state) => ({ pendingAttachments: state.pendingAttachments.filter((file) => file.id !== id) })),
      attachExisting: (id) => {
        const file = get().files.find((item) => item.id === id);
        if (!file) return;
        set((state) => ({
          pendingAttachments: state.pendingAttachments.some((item) => item.id === id)
            ? state.pendingAttachments
            : [...state.pendingAttachments, file],
          nav: "chat",
          dialog: null,
          sidebarOpen: false,
        }));
        get().notify(`أُرفق ${file.name}`);
      },
      deleteFile: (id) => {
        set((state) => ({
          files: state.files.filter((file) => file.id !== id),
          pendingAttachments: state.pendingAttachments.filter((file) => file.id !== id),
        }));
      },
      setFeedback: (convId, msgId) => {
        updateConv(convId, (conv) =>
          patchMessage(conv, msgId, (msg) => ({ ...msg, feedback: msg.feedback === "up" ? null : "up" })),
        );
      },
      sendMessage: async (raw) => {
        if (get().busy) return;
        const text = raw.trim();
        const pending = get().pendingAttachments;
        if (!text && pending.length === 0) return;
        const names = pending.map((file) => file.name);
        const body = text || `حلّل الملفات المرفقة: ${names.join("، ")}`;
        let convId = get().activeConvId;
        if (!convId || !get().conversations.some((conv) => conv.id === convId)) {
          convId = `conv-${Date.now()}`;
          const conv: Conversation = {
            id: convId,
            title: body.slice(0, 42),
            mode: get().mode,
            model: get().selectedModel,
            projectId: get().activeProjectId,
            updatedAt: Date.now(),
            traces: [],
            terminalLog: "",
            messages: [],
          };
          set((state) => ({ conversations: [conv, ...state.conversations], activeConvId: convId }));
        }
        const user: ChatMessage = {
          id: `u-${Date.now()}`,
          role: "user",
          mode: get().mode,
          text: body,
          attachments: names,
          time: nowTime(),
        };
        const mode = get().mode;
        updateConv(convId, (conv) => ({
          ...conv,
          messages: [...conv.messages, user],
          updatedAt: Date.now(),
          mode,
          model: get().selectedModel,
        }));
        set({ pendingAttachments: [] });
        if (mode === "agent" && !get().settings.endpoint.trim()) runAgent(convId, body, names);
        else await runStreaming(convId, body, names, mode);
      },
      stop: () => {
        if (!controller) return;
        controller.abort();
        get().notify("تم الإيقاف");
      },
      resolveApproval: (convId, msgId, approved) => {
        const conv = get().conversations.find((item) => item.id === convId);
        const msg = conv?.messages.find((item) => item.id === msgId);
        if (!conv || !msg?.agentPlan) return;
        if (!approved) {
          updateConv(convId, (current) => {
            const next = patchMessage(current, msgId, (item) => {
              if (!item.agentPlan) return item;
              const steps = item.agentPlan.steps.map((step, index) => {
                if (index === 2) return { ...step, status: "denied" as const, detail: "رُفض تشغيل الأمر" };
                if (index === 3) {
                  return { ...step, status: "done" as const, duration: "85ms", detail: "تحليل نظري بدون أوامر" };
                }
                return step;
              });
              return {
                ...item,
                text: "أُلغي أمر الطرفية. يمكنك تعديل الصلاحيات أو متابعة النقاش نظرياً.",
                agentPlan: { ...item.agentPlan, status: "denied", pendingApproval: null, steps },
              };
            });
            return {
              ...next,
              terminalLog: `${current.terminalLog}\n[DENIED] Execution aborted safely.`,
              traces: [
                ...current.traces,
                { title: "رفض أمر الطرفية", tool: "terminal", status: "denied", duration: "0ms", detail: "بقرارك" },
              ],
            };
          });
          get().notify("رُفض الأمر بأمان");
          return;
        }
        const ctl = holdBusy();
        ctl.signal.addEventListener(
          "abort",
          () => {
            clearPendingTimers();
            updateConv(convId, (current) =>
              patchMessage(current, msgId, (item) => {
                if (!item.agentPlan || item.agentPlan.status !== "running") return item;
                return {
                  ...item,
                  text: "تم إيقاف تنفيذ الخطة.",
                  agentPlan: {
                    ...item.agentPlan,
                    status: "stopped",
                    pendingApproval: null,
                    steps: item.agentPlan.steps.map((step) =>
                      step.status === "running" || step.status === "pending" ? { ...step, status: "stopped" } : step,
                    ),
                  },
                };
              }),
            );
            releaseBusy(ctl);
          },
          { once: true },
        );
        updateConv(convId, (current) => {
          const next = patchMessage(current, msgId, (item) => {
            if (!item.agentPlan) return item;
            const steps = item.agentPlan.steps.map((step, index) =>
              index === 2 ? { ...step, status: "running" as const, detail: "جارٍ التنفيذ بعد الموافقة" } : step,
            );
            return {
              ...item,
              text: "جارٍ التنفيذ بعد الموافقة.",
              agentPlan: { ...item.agentPlan, status: "running", pendingApproval: null, steps },
            };
          });
          return { ...next, terminalLog: `${current.terminalLog}\n[APPROVED] Executing in sandbox...` };
        });
        const prev = conv.messages[conv.messages.length - 2];
        later(() => finishAgent(convId, msgId, prev?.text ?? "", prev?.attachments ?? [], ctl), 640);
      },
      regenerate: (convId, msgId) => {
        if (get().busy) return;
        const conv = get().conversations.find((item) => item.id === convId);
        if (!conv) return;
        const index = conv.messages.findIndex((msg) => msg.id === msgId);
        if (index <= 0) return;
        const prev = conv.messages[index - 1];
        const target = conv.messages[index];
        if (!prev || !target) return;
        updateConv(convId, (current) => ({
          ...current,
          messages: current.messages.filter((msg) => msg.id !== msgId),
        }));
        const names = prev.attachments ?? [];
        if (target.mode === "agent" && !get().settings.endpoint.trim()) runAgent(convId, prev.text, names);
        else void runStreaming(convId, prev.text, names, target.mode);
      },
    }),
    {
      name: STORAGE_NAME,
      skipHydration: true,
      storage: createJSONStorage(() => resilientStorage),
      partialize: (state) => ({
        theme: state.theme,
        mode: state.mode,
        nav: state.nav,
        selectedModel: state.selectedModel,
        webEnabled: state.webEnabled,
        inspectorOpen: state.inspectorOpen,
        inspectorTab: state.inspectorTab,
        sidebarCollapsed: state.sidebarCollapsed,
        activeConvId: state.activeConvId,
        activeProjectId: state.activeProjectId,
        tools: state.tools,
        projects: state.projects,
        files: state.files.map((file) => ({
          ...file,
          content: file.content.slice(0, MAX_PERSISTED_FILE_CHARS),
        })),
        conversations: state.conversations.slice(0, 50),
        settings: state.settings,
      }),
      merge: (persisted, current) => {
        if (!persisted || typeof persisted !== "object") return current;
        const data = persisted as Partial<NabdState>;
        return {
          ...current,
          theme: data.theme ?? current.theme,
          mode: data.mode ?? current.mode,
          nav: data.nav ?? current.nav,
          selectedModel: data.selectedModel ?? current.selectedModel,
          webEnabled: data.webEnabled ?? current.webEnabled,
          inspectorOpen: data.inspectorOpen ?? current.inspectorOpen,
          inspectorTab: data.inspectorTab ?? current.inspectorTab,
          sidebarCollapsed: data.sidebarCollapsed ?? current.sidebarCollapsed,
          activeConvId: data.activeConvId ?? null,
          activeProjectId: data.activeProjectId ?? null,
          tools: data.tools?.length ? data.tools : current.tools,
          projects: data.projects ?? current.projects,
          files: data.files ?? current.files,
          conversations: reconcileConversations(data.conversations ?? current.conversations),
          settings: { ...current.settings, ...(data.settings ?? {}) },
          pendingAttachments: [],
          busy: false,
          toast: null,
          dialog: null,
          sidebarOpen: false,
        };
      },
    },
  ),
);

export function activeConversation(state: NabdState): Conversation | null {
  return state.conversations.find((conv) => conv.id === state.activeConvId) ?? null;
}

export function activeProject(state: NabdState): Project | null {
  return state.projects.find((project) => project.id === state.activeProjectId) ?? null;
}
