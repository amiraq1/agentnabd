import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import {
  DEFAULT_PARALLEL_MCP_URL,
  DEFAULT_TOOLS,
  LEGACY_STORAGE_KEY,
  MAX_PERSISTED_FILE_CHARS,
  SEED_CONVERSATIONS,
  SEED_FILES,
  SEED_PROJECTS,
  STORAGE_NAME,
  enabledTools,
  isMandatoryApprovalTool,
  isModelKnown,
  modelById,
  normalizeEndpoint,
  normalizeParallelMcpUrl,
  nowTime,
  reconcileConversations,
  reconcileTools,
  syncToolsWithServerCatalog,
  type ApprovalGate,
  type ChatMessage,
  type Conversation,
  type DialogState,
  type InspectorTab,
  type Mode,
  type NavKey,
  type Policy,
  type Project,
  type ProviderCapabilitySnapshot,
  type ServerToolCatalogEntry,
  type Settings,
  type ThemeMode,
  type ToolInfo,
  type WorkspaceFile,
} from "./catalog.ts";
import { sanitizeApprovalGateForStore, scrubClientSecrets } from "./approval-preview.ts";
import { NabdStreamError, streamSseEvents, type SseEvent } from "./stream.ts";
import { budgetChatContext } from "./context.ts";
import {
  MAX_PROJECT_DESC_CHARS,
  MAX_PROJECT_NAME_CHARS,
  MAX_SYSTEM_PROMPT_CHARS,
} from "./limits.ts";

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
  composerDraft: string;
  composerFocusSeq: number;
  authStatus: {
    checked: boolean;
    authenticated: boolean;
    authRequired: boolean;
    authConfigured: boolean;
    mode: string;
  };
  providers: ProviderCapabilitySnapshot;
  refreshAuthStatus: () => Promise<void>;
  signInWithToken: (token: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  signOutSession: () => Promise<void>;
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
  setComposerDraft: (draft: string) => void;
  hydrateComposerDraft: () => void;
  applyTemplate: (prompt: string, mode: Mode) => void;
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
  resolveApproval: (convId: string, msgId: string, approved: boolean) => Promise<void>;
  regenerate: (convId: string, msgId: string) => void;
}

const DEFAULT_SETTINGS: Settings = {
  streamSpeed: "fast",
  temperature: 0.4,
  systemPrompt: "أجب بالعربية بدقة هندسية ووضوح، واستعمل الجداول والأمثلة عند الحاجة.",
  endpoint: "/api/chat",
  parallelMcpUrl: DEFAULT_PARALLEL_MCP_URL,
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
    composerDraft: "",
    composerFocusSeq: 0,
    authStatus: {
      checked: false,
      authenticated: false,
      authRequired: true,
      authConfigured: false,
      mode: "unconfigured",
    },
    providers: {
      checked: false,
      unorouter: false,
      openrouter: false,
      openai: false,
      local: false,
      openrouterTools: "supported",
      openaiTools: "supported",
      localTools: "conditional",
    } as ProviderCapabilitySnapshot,
  };
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let controller: AbortController | null = null;
const interruptedReasonMap = new WeakMap<AbortController, string>();
const userAbortedControllers = new WeakSet<AbortController>();
let quotaWarned = false;
let idSeq = 0;

export const COMPOSER_DRAFT_KEY = "nabd-composer-draft";

function readStoredComposerDraft(): string {
  if (typeof localStorage === "undefined") return "";
  try {
    return localStorage.getItem(COMPOSER_DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeStoredComposerDraft(value: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (value) localStorage.setItem(COMPOSER_DRAFT_KEY, value);
    else localStorage.removeItem(COMPOSER_DRAFT_KEY);
  } catch {
    // ignore storage errors
  }
}

export function clearComposerDraft(): void {
  writeStoredComposerDraft("");
}

function isDesktopWide(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(min-width: 960px)").matches;
}

function nextId(prefix: string): string {
  idSeq += 1;
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : idSeq.toString(36);
  return `${prefix}-${Date.now()}-${idSeq}-${rand}`;
}

function scheduleRaf(cb: () => void): number {
  if (typeof requestAnimationFrame === "function") {
    return requestAnimationFrame(cb);
  }
  return setTimeout(cb, 0) as unknown as number;
}

function cancelRaf(id: number): void {
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(id);
  } else {
    clearTimeout(id);
  }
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

async function* streamChatEvents(
  conv: Conversation,
  attachments: WorkspaceFile[],
  signal: AbortSignal,
  messagesOverride?: ChatMessage[],
  modeOverride?: Mode,
): AsyncGenerator<SseEvent> {
  const state = useNabd.getState();
  const effectiveMode = modeOverride ?? state.mode;
  const endpoint = state.settings.endpoint.trim();
  if (!endpoint) {
    throw new NabdStreamError(
      "لم يتم تحديد نقطة الخادم. اضبط /api/chat أو عنوان HTTPS في الإعدادات.",
      { code: "no_endpoint" },
    );
  }
  const project = state.projects.find((item) => item.id === state.activeProjectId);
  const sourceMessages = messagesOverride ?? conv.messages;
  const { payload, report } = budgetChatContext({
    model: state.selectedModel,
    mode: effectiveMode,
    web: state.webEnabled,
    tools: enabledTools(state.tools).map((tool) => tool.id),
    toolPolicies: Object.fromEntries(state.tools.map((tool) => [tool.id, tool.policy])),
    project: project?.name ?? null,
    systemPrompt: project?.prompt || state.settings.systemPrompt,
    temperature: state.settings.temperature,
    // رابط MCP يُمرّر لوضع الوكيل فقط؛ القيمة الفارغة تعني تعطيل بحث Parallel.
    parallelMcpUrl:
      effectiveMode === "agent"
        ? (state.settings.parallelMcpUrl ?? DEFAULT_PARALLEL_MCP_URL).trim() || undefined
        : undefined,
    attachments: attachments.map((file) => file.name),
    attachmentContext: attachments.map((file) => ({
      name: file.name,
      content: file.content,
    })),
    messages: sourceMessages
      .filter((msg) => !msg.streaming && !msg.error && !msg.aborted && msg.text)
      .map((msg) => ({ role: msg.role, content: msg.text })),
  });
  if (report.truncated && report.notices.length > 0) {
    useNabd.getState().notify(report.notices[0]!);
  }
  yield* streamSseEvents({ endpoint, payload, signal });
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
  if (controller === ctl) {
    controller = null;
    useNabd.setState({ busy: false });
  }
}

async function consumeSseIntoMessage(
  convId: string,
  msgId: string,
  events: AsyncGenerator<SseEvent>,
  ctl: AbortController,
  initialAcc = "",
  approvalCtx?: { pendingSnapshot: ApprovalGate },
) {
  let acc = initialAcc;
  let raf = 0;
  let failure: Error | null = null;
  let wasAborted = false;
  let sawApprovalResolved = false;
  let sawDone = false;
  let lastProgressAt = Date.now();
  let hiddenAt = 0;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  const abortAsInterrupted = (reason: string) => {
    if (ctl.signal.aborted) return;
    interruptedReasonMap.set(ctl, reason);
    ctl.abort();
  };

  const onOffline = () => {
    abortAsInterrupted("انقطع الاتصال بالشبكة أثناء البث.");
  };

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (
          typeof document !== "undefined" &&
          document.visibilityState === "hidden" &&
          lastProgressAt <= hiddenAt
        ) {
          abortAsInterrupted("انقطع البث أثناء وجود الصفحة في الخلفية.");
        }
      }, 4000);
      (stallTimer as unknown as { unref?: () => void })?.unref?.();
    } else if (hiddenAt > 0) {
      const hiddenStart = hiddenAt;
      hiddenAt = 0;
      if (stallTimer) clearTimeout(stallTimer);
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        abortAsInterrupted("انقطع الاتصال بالشبكة أثناء وجود الصفحة في الخلفية.");
        return;
      }
      stallTimer = setTimeout(() => {
        if (lastProgressAt <= hiddenStart) {
          abortAsInterrupted("توقف استلام البث بعد العودة للصفحة.");
        }
      }, 1500);
      (stallTimer as unknown as { unref?: () => void })?.unref?.();
    }
  };

  const clearWatchdogs = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("offline", onOffline);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("offline", onOffline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const flush = () => {
    raf = 0;
    updateConv(convId, (conv) => patchMessage(conv, msgId, (msg) => ({ ...msg, text: acc })));
  };
  const cancelPendingRaf = () => {
    if (raf) {
      cancelRaf(raf);
      raf = 0;
    }
  };
  try {
    for await (const ev of events) {
      lastProgressAt = Date.now();
      if (ev.type === "message_start") {
        updateConv(convId, (c) =>
          patchMessage(c, msgId, (msg) => ({
            ...msg,
            requestId: ev.requestId,
            provider: ev.provider,
            actualModel: ev.model,
            fallbackFrom: ev.fallback ? ev.fallbackFrom : undefined,
            fallbackReason: ev.fallback ? ev.fallbackReason : undefined,
          })),
        );
        if (ev.fallback && ev.fallbackFrom) {
          useNabd.getState().notify(`تم التبديل إلى ${ev.model} بعد تعذر ${ev.fallbackFrom}`);
        }
      } else if (ev.type === "delta" && ev.text) {
        acc += ev.text;
        if (!raf) raf = scheduleRaf(flush);
      } else if (ev.type === "agent_plan") {
        cancelPendingRaf();
        updateConv(convId, (c) =>
          patchMessage(c, msgId, (msg) => {
            const existingGate = msg.agentPlan?.pendingApproval ?? null;
            let nextGate = ev.plan.pendingApproval
              ? sanitizeApprovalGateForStore(ev.plan.pendingApproval)
              : null;
            if (ev.plan.status === "awaiting") {
              if (!nextGate && existingGate) {
                nextGate = existingGate;
              } else if (
                nextGate &&
                !nextGate.preview &&
                existingGate?.preview &&
                existingGate.approvalId &&
                existingGate.approvalId === nextGate.approvalId
              ) {
                nextGate = { ...nextGate, preview: existingGate.preview };
              }
            }
            return {
              ...msg,
              text: acc || msg.text,
              agentPlan: { ...ev.plan, pendingApproval: nextGate },
            };
          }),
        );
      } else if (ev.type === "tool_call") {
        updateConv(convId, (c) => ({
          ...c,
          traces: [
            ...c.traces,
            {
              title: `استدعاء أداة: ${ev.toolName}`,
              tool: ev.toolId,
              status: "running",
              duration: "…",
              detail: JSON.stringify(ev.args),
            },
          ],
          terminalLog: `${c.terminalLog ? `${c.terminalLog}\n` : ""}[TOOL_CALL] ${ev.toolId} ${JSON.stringify(ev.args)}`,
        }));
      } else if (ev.type === "approval_required") {
        cancelPendingRaf();
        if (isDesktopWide()) {
          useNabd.setState({ inspectorOpen: true, inspectorTab: "trace" });
        } else {
          useNabd.setState({ inspectorOpen: false });
        }
        const safeGate = sanitizeApprovalGateForStore(ev.approval);
        updateConv(convId, (c) => ({
          ...patchMessage(c, msgId, (msg) => ({
            ...msg,
            text: acc || msg.text,
            agentPlan: msg.agentPlan
              ? { ...msg.agentPlan, status: "awaiting", pendingApproval: safeGate }
              : { status: "awaiting", steps: [], pendingApproval: safeGate },
          })),
          terminalLog: `${c.terminalLog ? `${c.terminalLog}\n` : ""}[GATE] ${scrubClientSecrets(ev.approval.command)} (expires in 5m)`,
        }));
      } else if (ev.type === "approval_resolved") {
        sawApprovalResolved = true;
        updateConv(convId, (c) => ({
          ...patchMessage(c, msgId, (msg) => ({
            ...msg,
            agentPlan: msg.agentPlan ? { ...msg.agentPlan, pendingApproval: null } : msg.agentPlan,
          })),
          terminalLog: `${c.terminalLog ? `${c.terminalLog}\n` : ""}[GATE_RESOLVED] approved=${String(ev.approved)}`,
        }));
      } else if (ev.type === "tool_progress") {
        updateConv(convId, (c) => ({
          ...c,
          terminalLog: `${c.terminalLog ? `${c.terminalLog}\n` : ""}[TOOL_PROGRESS] ${ev.toolId}: ${ev.message}`,
        }));
      } else if (ev.type === "tool_result") {
        updateConv(convId, (c) => ({
          ...c,
          traces: [
            ...c.traces,
            {
              title: ev.ok ? `نتيجة ${ev.toolId}` : `تعذّر ${ev.toolId}`,
              tool: ev.toolId,
              status: ev.ok ? "done" : "denied",
              duration: `${ev.durationMs}ms`,
              detail: ev.error ?? ev.summary,
            },
          ],
          terminalLog: `${c.terminalLog ? `${c.terminalLog}\n` : ""}[TOOL_RESULT] ${ev.toolId} ok=${String(ev.ok)} (${ev.durationMs}ms): ${ev.error ?? ev.summary}`,
        }));
      } else if (ev.type === "done") {
        sawDone = true;
      }
    }
  } catch (err) {
    const interruptedReason = interruptedReasonMap.get(ctl);
    if (interruptedReason) {
      failure = new NabdStreamError(interruptedReason, { code: "stream_interrupted" });
    } else if (
      isAbort(err) ||
      (ctl.signal.aborted && userAbortedControllers.has(ctl)) ||
      ctl.signal.aborted
    ) {
      wasAborted = true;
    } else {
      failure = err instanceof Error ? err : new Error("خطأ غير معروف");
      if (failure instanceof NabdStreamError && failure.status === 401) {
        void useNabd.getState().refreshAuthStatus();
        useNabd.getState().openDialog({ type: "auth" });
      }
    }
  } finally {
    clearWatchdogs();
    if (raf) cancelRaf(raf);
    releaseBusy(ctl);
    updateConv(convId, (conv) => {
      const current = conv.messages.find((msg) => msg.id === msgId);
      if (!current) return conv;
      const hasPartialWithIssue = Boolean(acc) && (Boolean(failure) || wasAborted);
      const recoverableApproval = Boolean(
        approvalCtx &&
          !sawApprovalResolved &&
          !wasAborted &&
          failure instanceof NabdStreamError &&
          (failure.status === 401 || failure.status === 429),
      );
      const isAwaitingApproval =
        !failure && !wasAborted && current.agentPlan?.status === "awaiting";
      const fallbackText = failure
        ? `تعذّر إتمام الطلب (${failure.message}).`
        : wasAborted
          ? "تم إيقاف التوليد قبل استلام أي نص."
          : isAwaitingApproval
            ? current.text || "توقف التنفيذ عند بوابة الموافقة الخادمية. راجع المعاملات ثم وافق أو ارفض."
            : current.agentPlan
              ? current.text || "اكتملت خطة الوكيل."
              : "لم يُرجع الخادم أي نص في الاستجابة.";

      return patchMessage(
        { ...conv, updatedAt: Date.now() },
        msgId,
        (msg) => {
          let nextPlan = msg.agentPlan;
          if (nextPlan) {
            if (recoverableApproval && approvalCtx) {
              nextPlan = {
                ...nextPlan,
                status: "awaiting",
                pendingApproval: approvalCtx.pendingSnapshot,
              };
            } else if (
              (wasAborted || failure || (!sawDone && nextPlan.status === "running")) &&
              (nextPlan.status === "running" || nextPlan.status === "awaiting")
            ) {
              nextPlan = {
                ...nextPlan,
                status: "stopped",
                pendingApproval: null,
                steps: nextPlan.steps.map((s) =>
                  s.status === "running" || s.status === "pending" || s.status === "awaiting"
                    ? { ...s, status: "stopped" }
                    : s,
                ),
              };
            }
          }
          const issueBanner = hasPartialWithIssue
            ? `\n\n---\n> **انقطع البث — الرد أعلاه غير مكتمل**${failure ? ` (${failure.message})` : " (أوقفه المستخدم)"}`
            : "";
          const streamInterrupted =
            failure instanceof NabdStreamError && failure.code === "stream_interrupted";
          return {
            ...msg,
            streaming: false,
            incomplete: hasPartialWithIssue || streamInterrupted,
            aborted: wasAborted && !acc,
            error: Boolean(failure) || (!acc && !wasAborted && !nextPlan),
            agentPlan: nextPlan,
            text: hasPartialWithIssue ? `${acc}${issueBanner}` : acc || fallbackText,
          };
        },
      );
    });
  }
}

async function runStreaming(
  convId: string,
  _promptText: string,
  names: string[],
  mode: Mode,
  options?: { replaceMsgId?: string; contextMessages?: ChatMessage[] },
) {
  const state = useNabd.getState();
  const attachments = state.files.filter((file) => names.includes(file.name));
  const msgId = nextId("a");
  const draft: ChatMessage = {
    id: msgId,
    role: "assistant",
    mode,
    text: "",
    time: nowTime(),
    streaming: true,
  };
  updateConv(convId, (conv) => {
    const nextMessages = options?.replaceMsgId
      ? conv.messages.map((msg) => (msg.id === options.replaceMsgId ? draft : msg))
      : [...conv.messages, draft];
    return {
      ...conv,
      messages: nextMessages,
      updatedAt: Date.now(),
    };
  });
  if (mode === "agent" && isDesktopWide()) {
    useNabd.setState({ inspectorOpen: true, inspectorTab: "trace" });
  }
  const ctl = holdBusy();
  const conv = useNabd.getState().conversations.find((item) => item.id === convId);
  if (!conv) {
    releaseBusy(ctl);
    return;
  }
  await consumeSseIntoMessage(
    convId,
    msgId,
    streamChatEvents(conv, attachments, ctl.signal, options?.contextMessages, mode),
    ctl,
  );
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

const LEGACY_APPROVAL_KEYS = [
  "nabd-approvals",
  "nabd_approvals",
  "nabd-pending-approvals",
  "nabd_pending_approvals",
  "nabd-pending-approval",
];

function stripPendingApprovalsInConversations(rawConvs: unknown): {
  changed: boolean;
  conversations: unknown;
} {
  if (!Array.isArray(rawConvs)) return { changed: false, conversations: rawConvs };
  let changed = false;
  const cleaned = rawConvs.map((conv) => {
    if (!conv || typeof conv !== "object" || !Array.isArray((conv as { messages?: unknown }).messages)) {
      return conv;
    }
    const c = conv as { messages: unknown[] };
    let msgChanged = false;
    const messages = c.messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg;
      const m = msg as { agentPlan?: Record<string, unknown> | null };
      if (!m.agentPlan || typeof m.agentPlan !== "object") return msg;
      const plan = m.agentPlan;
      const hasPending = plan.pendingApproval !== undefined && plan.pendingApproval !== null;
      const wasActive = plan.status === "running" || plan.status === "awaiting";
      if (!hasPending && !wasActive) return msg;
      msgChanged = true;
      changed = true;
      return {
        ...m,
        agentPlan: {
          ...plan,
          status: wasActive ? "stopped" : plan.status,
          pendingApproval: null,
          ...(wasActive && Array.isArray(plan.steps)
            ? {
                steps: plan.steps.map((s) => {
                  if (!s || typeof s !== "object") return s;
                  const step = s as { status?: string };
                  if (
                    step.status === "running" ||
                    step.status === "pending" ||
                    step.status === "awaiting"
                  ) {
                    return { ...step, status: "stopped" };
                  }
                  return s;
                }),
              }
            : {}),
        },
      };
    });
    return msgChanged ? { ...c, messages } : conv;
  });
  return { changed, conversations: cleaned };
}

/**
 * Remove any legacy client-persisted pending approvals or signed tokens from
 * `localStorage` on client boot/hydration now that approvals live server-side.
 */
export function purgeLegacyApprovalsFromLocalStorage(): void {
  if (typeof localStorage === "undefined") return;
  try {
    for (const key of LEGACY_APPROVAL_KEYS) {
      localStorage.removeItem(key);
    }
    if (typeof localStorage.length === "number" && typeof localStorage.key === "function") {
      const toRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && /^nabd[-_].*approval/i.test(k)) toRemove.push(k);
      }
      for (const k of toRemove) localStorage.removeItem(k);
    }
    const cleanKey = (storageKey: string, wrapped: boolean) => {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const target = wrapped
        ? (parsed.state as Record<string, unknown> | undefined)
        : parsed;
      if (!target || typeof target !== "object") return;
      const res = stripPendingApprovalsInConversations(target.conversations);
      if (res.changed) {
        target.conversations = res.conversations;
        localStorage.setItem(storageKey, JSON.stringify(parsed));
      }
    };
    cleanKey(STORAGE_NAME, true);
    cleanKey(LEGACY_STORAGE_KEY, false);
  } catch {
    // ignore storage errors
  }
}

function sanitizePersistedSettings(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  delete copy.firecrawlApiKey;
  return copy;
}

function sanitizePersistedStateForMigration(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  delete copy.firecrawlApiKey;
  if (copy.settings !== undefined) {
    copy.settings = sanitizePersistedSettings(copy.settings) ?? {};
  }
  if (copy.conversations !== undefined) {
    copy.conversations = stripPendingApprovalsInConversations(copy.conversations).conversations;
  }
  return copy;
}

const resilientStorage: StateStorage = {
  getItem: (name) => {
    if (typeof localStorage === "undefined") return null;
    purgeLegacyApprovalsFromLocalStorage();
    const current = localStorage.getItem(name);
    if (current) return current;
    const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!legacy) return null;
    try {
      const parsed = JSON.parse(legacy) as Record<string, unknown>;
      return JSON.stringify({ state: sanitizePersistedStateForMigration(parsed), version: 1 });
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (typeof localStorage === "undefined") return;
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
  removeItem: (name) => {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(name);
  },
};

export const useNabd = create<NabdState>()(
  persist(
    (set, get) => ({
      ...baseData(),
      refreshAuthStatus: async () => {
        try {
          const res = await fetch("/api/nabd/session", { credentials: "same-origin" });
          if (!res.ok) return;
          const data = (await res.json()) as {
            authenticated: boolean;
            authRequired: boolean;
            authConfigured: boolean;
            mode: string;
            providers?: Omit<ProviderCapabilitySnapshot, "checked">;
          };
          set((state) => ({
            authStatus: {
              checked: true,
              authenticated: Boolean(data.authenticated),
              authRequired: Boolean(data.authRequired),
              authConfigured: Boolean(data.authConfigured),
              mode: data.mode || "unconfigured",
            },
            providers: data.providers
              ? {
                  checked: true,
                  unorouter: Boolean(data.providers.unorouter),
                  openrouter: Boolean(data.providers.openrouter),
                  openai: Boolean(data.providers.openai),
                  local: Boolean(data.providers.local),
                  openrouterTools: data.providers.openrouterTools ?? "supported",
                  openaiTools: data.providers.openaiTools ?? "supported",
                  localTools: data.providers.localTools ?? "conditional",
                }
              : {
                  ...state.providers,
                  checked: false,
                },
          }));
          if (data.authenticated) {
            try {
              const toolsRes = await fetch("/api/nabd/tools", { credentials: "same-origin" });
              if (toolsRes.ok) {
                const toolsData = (await toolsRes.json()) as { tools?: ServerToolCatalogEntry[] };
                if (Array.isArray(toolsData.tools)) {
                  set((state) => ({
                    tools: syncToolsWithServerCatalog(state.tools, toolsData.tools!),
                  }));
                }
              }
            } catch {
              // ignore tool catalog sync failures after auth refresh
            }
          }
        } catch {
          set((state) => ({ authStatus: { ...state.authStatus, checked: true } }));
        }
      },
      signInWithToken: async (token) => {
        const trimmed = token.trim();
        if (!trimmed) return { ok: false, error: "أدخل رمز الوصول أولاً" };
        try {
          const res = await fetch("/api/nabd/session", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: trimmed }),
          });
          const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
          if (!res.ok || !data.ok) {
            return { ok: false, error: data.error || `تعذّر تسجيل الدخول (HTTP ${res.status})` };
          }
          await get().refreshAuthStatus();
          set({ dialog: null });
          get().notify("تم تفعيل الجلسة بنجاح");
          return { ok: true };
        } catch {
          return { ok: false, error: "تعذّر الاتصال بخادم المصادقة" };
        }
      },
      signOutSession: async () => {
        try {
          await fetch("/api/nabd/session", {
            method: "DELETE",
            credentials: "same-origin",
          });
        } catch {
          // ignore network error while clearing client status
        }
        await get().refreshAuthStatus();
        get().notify("تم تسجيل الخروج");
      },
      setTheme: (theme) => set({ theme }),
      toggleTheme: () => {
        const prefersDark =
          typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia("(prefers-color-scheme: dark)").matches
            : false;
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
      openDialog: (dialog) => set({ dialog, sidebarOpen: false }),
      closeDialog: () => set({ dialog: null }),
      setComposerDraft: (composerDraft) => {
        writeStoredComposerDraft(composerDraft);
        set({ composerDraft });
      },
      hydrateComposerDraft: () => {
        const saved = readStoredComposerDraft();
        if (saved && !get().composerDraft) {
          set({ composerDraft: saved });
        }
      },
      applyTemplate: (prompt, mode) => {
        writeStoredComposerDraft(prompt);
        set((state) => ({
          composerDraft: prompt,
          mode,
          nav: mode,
          dialog: null,
          sidebarOpen: false,
          composerFocusSeq: state.composerFocusSeq + 1,
        }));
      },
      notify: (message) => {
        if (toastTimer) clearTimeout(toastTimer);
        set({ toast: message });
        toastTimer = setTimeout(() => set({ toast: null }), 2600);
        (toastTimer as unknown as { unref?: () => void })?.unref?.();
      },
      newChat: () => {
        if (controller) userAbortedControllers.add(controller);
        controller?.abort();
        controller = null;
        clearComposerDraft();
        set((state) => ({
          busy: false,
          activeConvId: null,
          nav: state.mode === "agent" ? "agent" : "chat",
          mode: state.mode,
          sidebarOpen: false,
          composerDraft: "",
          composerEpoch: state.composerEpoch + 1,
        }));
        get().notify("محادثة جديدة");
      },
      openConversation: (id) => {
        const conv = get().conversations.find((item) => item.id === id);
        if (!conv) return;
        if (controller) userAbortedControllers.add(controller);
        controller?.abort();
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
        const cleanName = name.trim().slice(0, MAX_PROJECT_NAME_CHARS);
        const cleanDesc = desc.trim().slice(0, MAX_PROJECT_DESC_CHARS);
        const cleanPrompt = prompt.trim().slice(0, MAX_SYSTEM_PROMPT_CHARS);
        if (!cleanName) return;
        const project: Project = {
          id: nextId("proj"),
          name: cleanName,
          desc: cleanDesc || "مساحة عمل للمهام المرتبطة.",
          prompt: cleanPrompt || get().settings.systemPrompt.slice(0, MAX_SYSTEM_PROMPT_CHARS),
        };
        set((state) => ({ projects: [project, ...state.projects], dialog: null }));
        get().notify(`أُنشئ مشروع ${cleanName}`);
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
          tools: state.tools.map((tool) => {
            if (tool.implementationStatus === "not_implemented") {
              return { ...tool, policy: "off" };
            }
            const requested = policies[tool.id] ?? tool.policy;
            const mandatoryAsk = Boolean(tool.mandatoryApproval || isMandatoryApprovalTool(tool.id));
            const policy: Policy =
              mandatoryAsk && requested === "auto" ? "ask" : requested;
            return { ...tool, policy };
          }),
          dialog: null,
        }));
        get().notify(`حُفظت الصلاحيات (${enabledTools(get().tools).length} مفعّلة)`);
      },
      saveSettings: (theme, next) => {
        const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
        const endpoint = normalizeEndpoint(next.endpoint, origin);
        if (!endpoint.ok) return endpoint;
        const parallelMcp = normalizeParallelMcpUrl(next.parallelMcpUrl ?? DEFAULT_PARALLEL_MCP_URL);
        if (!parallelMcp.ok) return parallelMcp;
        const trimmedPrompt = next.systemPrompt.trim();
        if (trimmedPrompt.length > MAX_SYSTEM_PROMPT_CHARS) {
          return {
            ok: false,
            reason: `التعليمات العامة تتجاوز الحد المسموح (${MAX_SYSTEM_PROMPT_CHARS} حرف)`,
          };
        }
        set({
          theme,
          settings: {
            streamSpeed: next.streamSpeed,
            temperature: Math.min(2, Math.max(0, Number(next.temperature) || 0)),
            systemPrompt: trimmedPrompt,
            endpoint: endpoint.value,
            parallelMcpUrl: parallelMcp.value,
          },
          dialog: null,
        });
        get().notify(endpoint.external ? "حُفظ الإعداد. ستُرسل المحادثات إلى نطاق خارجي." : "حُفظت الإعدادات");
        return { ok: true, external: endpoint.external };
      },
      resetDemo: () => {
        if (controller) userAbortedControllers.add(controller);
        controller?.abort();
        controller = null;
        clearComposerDraft();
        quotaWarned = false;
        const data = baseData();
        set((state) => ({
          ...data,
          composerDraft: "",
          composerEpoch: state.composerEpoch + 1,
          toast: "استُعيدت البيانات الافتراضية",
        }));
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => set({ toast: null }), 2600);
        (toastTimer as unknown as { unref?: () => void })?.unref?.();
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
          convId = nextId("conv");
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
          id: nextId("u"),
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
        await runStreaming(convId, body, names, mode);
      },
      stop: () => {
        if (!controller) return;
        userAbortedControllers.add(controller);
        controller.abort();
        get().notify("تم الإيقاف");
      },
      resolveApproval: async (convId, msgId, approved) => {
        if (get().busy) return;
        const conv = get().conversations.find((item) => item.id === convId);
        const msg = conv?.messages.find((item) => item.id === msgId);
        const pending = msg?.agentPlan?.pendingApproval;
        if (!conv || !msg?.agentPlan || !pending) return;

        if (!pending.approvalId || !pending.requestId || !pending.toolCallId) {
          get().notify("طلب الموافقة لا يحمل معرّف تحقق خادمي صالح");
          return;
        }

        const pendingSnapshot: ApprovalGate = sanitizeApprovalGateForStore(pending);
        const initialAcc = msg.error && !msg.incomplete ? "" : msg.text;
        const ctl = holdBusy();
        updateConv(convId, (current) =>
          patchMessage(current, msgId, (item) => ({
            ...item,
            streaming: true,
            error: false,
            incomplete: false,
            aborted: false,
            text: initialAcc,
            agentPlan: item.agentPlan
              ? { ...item.agentPlan, status: "running", pendingApproval: null }
              : item.agentPlan,
          })),
        );

        const events = streamSseEvents({
          endpoint: "/api/agent/approve",
          payload: {
            approvalId: pending.approvalId,
            requestId: pending.requestId,
            toolCallId: pending.toolCallId,
            decision: approved ? "approve" : "deny",
          },
          signal: ctl.signal,
        });
        await consumeSseIntoMessage(convId, msgId, events, ctl, initialAcc, {
          pendingSnapshot,
        });
      },
      regenerate: (convId, msgId) => {
        if (get().busy) return;
        const conv = get().conversations.find((item) => item.id === convId);
        if (!conv) return;
        const index = conv.messages.findIndex((msg) => msg.id === msgId);
        if (index <= 0) return;
        const target = conv.messages[index];
        if (!target || target.role !== "assistant") return;
        let prevUser: ChatMessage | undefined;
        for (let i = index - 1; i >= 0; i -= 1) {
          if (conv.messages[i]?.role === "user") {
            prevUser = conv.messages[i];
            break;
          }
        }
        if (!prevUser) return;
        const names = prevUser.attachments ?? [];
        const contextMessages = conv.messages.slice(0, index);
        void runStreaming(convId, prevUser.text, names, target.mode, {
          replaceMsgId: msgId,
          contextMessages,
        });
      },
    }),
    {
      name: STORAGE_NAME,
      version: 2,
      skipHydration: true,
      storage: createJSONStorage(() => resilientStorage),
      migrate: (persisted) => sanitizePersistedStateForMigration(persisted),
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
        conversations: reconcileConversations(state.conversations.slice(0, 50)),
        settings: {
          streamSpeed: state.settings.streamSpeed,
          temperature: state.settings.temperature,
          systemPrompt: state.settings.systemPrompt,
          endpoint: state.settings.endpoint,
          parallelMcpUrl: state.settings.parallelMcpUrl,
        },
      }),
      merge: (persisted, current) => {
        if (!persisted || typeof persisted !== "object") return current;
        const data = persisted as Partial<NabdState>;
        const cleanSettings = sanitizePersistedSettings(data.settings) as
          | Partial<Settings>
          | undefined;
        const mode: Mode = data.mode === "agent" || data.mode === "chat" ? data.mode : current.mode;
        const selectedModel =
          typeof data.selectedModel === "string" && isModelKnown(data.selectedModel)
            ? data.selectedModel
            : current.selectedModel;
        const nav: NavKey =
          data.nav === "chat" || data.nav === "agent" || data.nav === "projects" || data.nav === "files"
            ? data.nav
            : mode === "agent"
              ? "agent"
              : "chat";
        return {
          ...current,
          theme: data.theme ?? current.theme,
          mode,
          nav,
          selectedModel,
          webEnabled: data.webEnabled ?? current.webEnabled,
          inspectorOpen: data.inspectorOpen ?? current.inspectorOpen,
          inspectorTab: data.inspectorTab ?? current.inspectorTab,
          sidebarCollapsed: data.sidebarCollapsed ?? current.sidebarCollapsed,
          activeConvId: data.activeConvId ?? null,
          activeProjectId: data.activeProjectId ?? null,
          tools: reconcileTools(data.tools),
          projects: data.projects ?? current.projects,
          files: data.files ?? current.files,
          conversations: reconcileConversations(data.conversations ?? current.conversations),
          settings: {
            ...current.settings,
            ...(cleanSettings ?? {}),
            // ترحيل لمرة واحدة: من ترك العنوان فارغًا (وضع المعاينة) قبل
            // وجود الباكند، ينتقل إلى /api/chat. من يفرغه لاحقًا من
            // الإعدادات يبقى فارغًا خلال الجلسة، ويعود للباكند عند إعادة
            // التحميل — وضع المعاينة المحلي لم يعد خيارًا محفوظًا.
            endpoint: (cleanSettings?.endpoint ?? "").trim()
              ? cleanSettings!.endpoint!
              : current.settings.endpoint,
          },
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
