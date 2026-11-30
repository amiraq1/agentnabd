import { i as __toESM } from "../_runtime.mjs";
import { K as require_react, b as require_jsx_runtime } from "../_libs/@tanstack/react-router+[...].mjs";
import { C as Check, S as ChevronDown, T as Activity, _ as Folder, a as Square, b as Copy, c as Settings, d as Paperclip, f as PanelRight, g as Globe, h as Menu, i as Sun, l as Search, m as MessageSquare, n as Wrench, o as Sparkles, p as Moon, s as Shield, t as X, u as Plus, v as FileText, w as ArrowUp, x as Code, y as Download } from "../_libs/lucide-react.mjs";
import { n as persist, r as create, t as createJSONStorage } from "../_libs/zustand.mjs";
//#region node_modules/.nitro/vite/services/ssr/assets/routes-ChD3fwoH.js
var import_react = /* @__PURE__ */ __toESM(require_react());
var import_jsx_runtime = require_jsx_runtime();
var STORAGE_NAME = "nabd-agent-pro";
var LEGACY_STORAGE_KEY = "nabd_agent_unified_v1";
var IDLE_TIMEOUT_MS = 45e3;
var MAX_PERSISTED_FILE_CHARS = 2e4;
var FOCUSABLE = "a[href],button:not([disabled]),input:not([type=\"hidden\"]):not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex=\"-1\"])";
var TEXT_LIKE = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript))|\.(md|txt|go|js|jsx|ts|tsx|json|ya?ml|css|html|py|rs|java|sh|sql|toml|ini|csv)$/i;
var MODELS = [
	{
		id: "auto",
		name: "التوجيه التلقائي",
		tag: "ذكي",
		tone: "teal",
		desc: "يختار النموذج الأنسب حسب تعقيد المهمة"
	},
	{
		id: "anthropic",
		name: "Claude 3.7 Sonnet",
		tag: "برمجة",
		tone: "amber",
		desc: "تحليل الشيفرة وتدقيق البنية المعمارية"
	},
	{
		id: "google",
		name: "Gemini 2.5 Pro",
		tag: "سياق طويل",
		tone: "teal",
		desc: "ملفات كبيرة وبحث متعدد المصادر"
	},
	{
		id: "openai",
		name: "GPT-4o / o3",
		tag: "متوازن",
		tone: "ink",
		desc: "استدلال منظم وإجابات مباشرة"
	},
	{
		id: "openrouter",
		name: "OpenRouter",
		tag: "متعدد",
		tone: "ink",
		desc: "وصول موحّد لنماذج مفتوحة وتجارية"
	},
	{
		id: "local",
		name: "نموذج محلي",
		tag: "خصوصية",
		tone: "teal",
		desc: "تشغيل داخل الشبكة بدون خروج البيانات"
	}
];
var DEFAULT_TOOLS = [
	{
		id: "web",
		name: "البحث في الويب",
		desc: "توثيق حديث ومصادر عامة",
		policy: "auto"
	},
	{
		id: "browser",
		name: "المتصفح الآمن",
		desc: "فتح الصفحات ضمن قائمة نطاقات مسموحة",
		policy: "ask"
	},
	{
		id: "files",
		name: "ملفات مساحة العمل",
		desc: "قراءة المرفقات وكتابة المخرجات",
		policy: "auto"
	},
	{
		id: "terminal",
		name: "الطرفية المعزولة",
		desc: "أوامر البناء والاختبار داخل بيئة مقيدة",
		policy: "ask"
	},
	{
		id: "mcp",
		name: "خوادم MCP",
		desc: "أدوات وقواعد بيانات خارجية",
		policy: "off"
	},
	{
		id: "github",
		name: "تكامل GitHub",
		desc: "قراءة المستودعات ومراجعة طلبات الدمج",
		policy: "auto"
	}
];
var SEED_PROJECTS = [
	{
		id: "proj-nabd-go",
		name: "Nabd Go Backend",
		desc: "خادم Go لنقطة /api/chat ببث SSE وبوابات موافقة.",
		prompt: "التزم بمعايير أمان Go، استخدم context.Context لإلغاء البث، واطلب الموافقة قبل أي أمر تعديل."
	},
	{
		id: "proj-ui-rtl",
		name: "هوية Nabd RTL",
		desc: "تجربة عربية بهوية نبض وتيل، سريعة على الهاتف.",
		prompt: "احرص على اتساق الاتجاه من اليمين وتباين الألوان ووضوح اللمس."
	},
	{
		id: "proj-security",
		name: "التدقيق الأمني",
		desc: "مفاتيح الخادم، صلاحيات الأدوات، وفصل المؤكد عن الافتراض.",
		prompt: "صنّف الملاحظات P0 ثم P1 ثم P2، ولا تخلط الفحص المؤكد بالتخمين."
	}
];
var SEED_FILES = [
	{
		id: "file-1",
		name: "chat_handler.go",
		type: "Go",
		size: "1.3 KB",
		source: "مخرج وكيل",
		content: [
			"package api",
			"",
			"import (",
			"	\"encoding/json\"",
			"	\"fmt\"",
			"	\"net/http\"",
			")",
			"",
			"type ChatReq struct {",
			"	Model    string   `json:\"model\"`",
			"	Mode     string   `json:\"mode\"`",
			"	Web      bool     `json:\"web\"`",
			"	Tools    []string `json:\"tools\"`",
			"	Messages []struct {",
			"		Role    string `json:\"role\"`",
			"		Content string `json:\"content\"`",
			"	} `json:\"messages\"`",
			"}",
			"",
			"func ChatHandler(w http.ResponseWriter, r *http.Request) {",
			"	var req ChatReq",
			"	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {",
			"		http.Error(w, \"invalid json\", http.StatusBadRequest)",
			"		return",
			"	}",
			"	w.Header().Set(\"Content-Type\", \"text/event-stream; charset=utf-8\")",
			"	w.Header().Set(\"Cache-Control\", \"no-cache\")",
			"	w.Header().Set(\"X-Accel-Buffering\", \"no\")",
			"	flusher, ok := w.(http.Flusher)",
			"	if !ok {",
			"		return",
			"	}",
			"	for _, chunk := range []string{\"مرحباً\", \" من \", \"Nabd Go SSE\"} {",
			"		select {",
			"		case <-r.Context().Done():",
			"			return",
			"		default:",
			"			fmt.Fprintf(w, \"data: %s\\n\\n\", chunk)",
			"			flusher.Flush()",
			"		}",
			"	}",
			"	fmt.Fprint(w, \"data: [DONE]\\n\\n\")",
			"	flusher.Flush()",
			"}"
		].join("\n")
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
			"      - \"git reset --hard\"",
			"      - \"rm -rf /\"",
			"  browser:",
			"    mode: host_allowlist",
			"    require_approval_for_new_host: true"
		].join("\n")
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
			"- [ ] ربط خادم Go عبر /api/chat"
		].join("\n")
	}
];
var SEED_T1 = Date.UTC(2026, 10, 30, 11, 40);
var SEED_T2 = Date.UTC(2026, 10, 29, 18, 15);
var SEED_CONVERSATIONS = [{
	id: "conv-seed-1",
	title: "تدقيق معالج /api/chat",
	mode: "agent",
	model: "anthropic",
	projectId: "proj-nabd-go",
	updatedAt: SEED_T1,
	traces: [{
		title: "قراءة ملفات المشروع",
		tool: "files",
		status: "done",
		duration: "150ms",
		detail: "chat_handler.go و agent_policy.yaml"
	}, {
		title: "فحص إلغاء السياق وبث SSE",
		tool: "terminal",
		status: "done",
		duration: "380ms",
		detail: "go vet ./... بعد الموافقة"
	}],
	terminalLog: "$ go vet ./...\n[OK] 0 issues in api/chat_handler.go\n$ go test -race ./...\nPASS  nabd/api  0.378s",
	messages: [{
		id: "m1",
		role: "user",
		mode: "agent",
		text: "راجع chat_handler.go وتأكد من توافقه مع طبقة SSE.",
		time: "14:40"
	}, {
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
			"- [x] يحترم `r.Context().Done()` عند الإيقاف أو مهلة الخمول."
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
					detail: "تحليل بنية ChatReq"
				},
				{
					title: "فحص السباق والأخطاء",
					tool: "terminal",
					status: "done",
					duration: "380ms",
					detail: "go test -race ./..."
				},
				{
					title: "توثيق التوافق",
					tool: "router",
					status: "done",
					duration: "140ms",
					detail: "جاهز للربط"
				}
			]
		}
	}]
}, {
	id: "conv-seed-2",
	title: "توزيع النماذج في الموجّه",
	mode: "chat",
	model: "google",
	projectId: null,
	updatedAt: SEED_T2,
	traces: [],
	terminalLog: "",
	messages: [{
		id: "m3",
		role: "user",
		mode: "chat",
		text: "ما أفضل توزيع للنماذج حسب نوع المهمة؟",
		time: "21:15"
	}, {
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
			"| بيانات حساسة | نموذج محلي | تبقى داخل الشبكة |"
		].join("\n")
	}]
}];
var SUGGESTIONS = [
	{
		title: "تدقيق مستودع",
		detail: "خطة وكيل مع بوابة موافقة",
		mode: "agent",
		tone: "teal",
		prompt: "نفّذ تدقيقاً أمنياً ومعمارياً لمستودع Go وأنشئ خطة تحسين مرتبة حسب الأولوية"
	},
	{
		title: "بحث ومقارنة",
		detail: "جدول فروقات جاهز للتصدير",
		mode: "agent",
		tone: "amber",
		prompt: "ابحث عن أحدث تطورات بروتوكول MCP ولخّص الفروقات العملية في جدول"
	},
	{
		title: "معالج Go للبث",
		detail: "SSE متوافق مع طبقة النقل",
		mode: "chat",
		tone: "ink",
		prompt: "اكتب بنية Go HTTP Handler آمنة لنقطة /api/chat لبث الردود عبر SSE مع إلغاء السياق"
	},
	{
		title: "تحليل الملفات",
		detail: "قراءة نصية حتى 512 ك.ب",
		mode: "chat",
		tone: "amber",
		prompt: "حلّل الملفات المرفقة واستخرج المهام العاجلة والمخاطر التقنية"
	}
];
function modelById(id) {
	return MODELS.find((m) => m.id === id) ?? MODELS[0];
}
function formatBytes(bytes) {
	if (!bytes || bytes < 1024) return `${bytes || 0} B`;
	if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1048576).toFixed(1)} MB`;
}
function nowTime() {
	return (/* @__PURE__ */ new Date()).toLocaleTimeString("ar-IQ", {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false
	});
}
function formatStamp(ts) {
	const d = new Date(ts);
	const now = /* @__PURE__ */ new Date();
	const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
	const day = start(d);
	const today = start(now);
	let label = d.toLocaleDateString("ar-IQ", {
		day: "numeric",
		month: "short"
	});
	if (day === today) label = "اليوم";
	else if (day === today - 864e5) label = "أمس";
	const clock = d.toLocaleTimeString("ar-IQ", {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false
	});
	return `${label} · ${clock}`;
}
function enabledTools(tools) {
	return tools.filter((t) => t.policy !== "off");
}
async function readFileSafely(file) {
	if (!(TEXT_LIKE.test(file.type || "") || TEXT_LIKE.test(file.name)) || file.size > 524288) return `// ${file.name} (${formatBytes(file.size)}) — ملف ثنائي أو أكبر من 512 ك.ب، ولم تُقرأ محتوياته`;
	try {
		return await file.text();
	} catch {
		return `// تعذّر قراءة ${file.name}`;
	}
}
function normalizeEndpoint(value, origin) {
	const v = value.trim();
	if (!v) return {
		ok: true,
		value: "",
		external: false
	};
	let url;
	try {
		url = new URL(v, origin);
	} catch {
		return {
			ok: false,
			reason: "صيغة العنوان غير صالحة"
		};
	}
	if (!/^https?:$/.test(url.protocol)) return {
		ok: false,
		reason: "يُسمح ببروتوكولي http و https فقط"
	};
	const external = url.origin !== origin;
	if (external && url.protocol !== "https:") return {
		ok: false,
		reason: "النطاقات الخارجية تتطلب HTTPS"
	};
	return {
		ok: true,
		value: v,
		external
	};
}
function reconcileConversations(list) {
	return (list ?? []).map((conv) => ({
		...conv,
		traces: conv.traces ?? [],
		terminalLog: conv.terminalLog ?? "",
		projectId: conv.projectId ?? null,
		updatedAt: typeof conv.updatedAt === "number" ? conv.updatedAt : Date.now(),
		messages: (conv.messages ?? []).map((msg) => {
			let next = msg.streaming ? {
				...msg,
				streaming: false,
				text: msg.text || "انقطع التوليد قبل اكتماله."
			} : msg;
			const plan = next.agentPlan;
			if (plan && (plan.status === "running" || plan.status === "awaiting")) next = {
				...next,
				agentPlan: {
					...plan,
					status: "stopped",
					pendingApproval: null,
					steps: plan.steps.map((step) => step.status === "running" || step.status === "pending" || step.status === "awaiting" ? {
						...step,
						status: "stopped"
					} : step)
				}
			};
			return next;
		})
	}));
}
function buildSimulatedReply(input) {
	const { prompt, agent, modelName, projectName, toolIds, web, files } = input;
	const lower = prompt.toLowerCase();
	if (prompt.includes("/api/chat") || lower.includes("sse") || lower.includes("go")) return [
		"### معالج Go لبث SSE",
		"",
		"> يتوافق هذا الشكل مع قارئ `text/event-stream` ومهلة الخمول وإلغاء السياق.",
		"",
		"```go",
		"func ChatHandler(w http.ResponseWriter, r *http.Request) {",
		"	w.Header().Set(\"Content-Type\", \"text/event-stream; charset=utf-8\")",
		"	w.Header().Set(\"Cache-Control\", \"no-cache\")",
		"	w.Header().Set(\"X-Accel-Buffering\", \"no\")",
		"	flusher, ok := w.(http.Flusher)",
		"	if !ok { return }",
		"	select {",
		"	case <-r.Context().Done():",
		"		return",
		"	default:",
		"		fmt.Fprintf(w, \"data: %s\\n\\n\", \"مرحباً من خادم Nabd\")",
		"		flusher.Flush()",
		"	}",
		"	fmt.Fprint(w, \"data: [DONE]\\n\\n\")",
		"	flusher.Flush()",
		"}",
		"```",
		"",
		`- **النموذج:** ${modelName}`,
		`- **المشروع:** ${projectName ?? "عام"}`,
		`- **الأدوات:** \`${toolIds.join(", ") || "لا يوجد"}\``
	].join("\n");
	if (prompt.includes("MCP") || prompt.includes("مقارنة") || web) return [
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
		"2. عدّل سياسة كل أداة من «الأدوات والصلاحيات»."
	].join("\n");
	if (files.length) {
		const excerpt = files[0].content.split("\n").slice(0, 8).join("\n");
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
			"```"
		].join("\n");
	}
	const brief = prompt.length > 110 ? `${prompt.slice(0, 110)}…` : prompt;
	return [
		`استُلم الطلب في وضع **${agent ? "الوكيل" : "المحادثة"}** عبر **${modelName}**.`,
		"",
		`- **الملخص:** ${brief || "بدون نص"}`,
		`- **الأدوات النشطة:** ${toolIds.length} (${web ? "البحث مفعّل" : "البحث متوقف"})`,
		"- **للربط:** ضع مسار `/api/chat` أو عنوان HTTPS في الإعدادات. المعاينة تبث الرد محلياً عند ترك العنوان فارغاً."
	].join("\n");
}
async function copyText(text) {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {}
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
function Inline({ text }) {
	return text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g).map((part, index) => {
		if (!part) return null;
		if (/^\*\*[\s\S]+\*\*$/.test(part)) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: part.slice(2, -2) }, index);
		if (/^`[^`]+`$/.test(part)) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", {
			className: "inline-code",
			dir: "ltr",
			children: part.slice(1, -1)
		}, index);
		const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
		if (link && /^(https?:\/\/|\/|#)/i.test(link[2] ?? "")) return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("a", {
			className: "md-link",
			href: link[2],
			target: "_blank",
			rel: "noopener noreferrer nofollow",
			children: link[1]
		}, index);
		return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: part }, index);
	});
}
function CodeBlock({ lang, code }) {
	const [copied, setCopied] = (0, import_react.useState)(false);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
		className: "code-block",
		children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "code-head",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
				dir: "ltr",
				children: lang || "text"
			}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
				type: "button",
				className: "code-copy",
				onClick: () => {
					copyText(code).then(() => {
						setCopied(true);
						window.setTimeout(() => setCopied(false), 1400);
					});
				},
				children: [copied ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Check, {}) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Copy, {}), copied ? "تم النسخ" : "نسخ"]
			})]
		}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("pre", {
			dir: "ltr",
			children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("code", { children: code })
		})]
	});
}
function MarkdownView({ text }) {
	const blocks = [];
	const src = String(text || "").replace(/```(\w*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
		blocks.push({
			lang: lang || "text",
			code: code.replace(/\s+$/, "")
		});
		return `\n@@CODE_${blocks.length - 1}@@\n`;
	}).replace(/```(\w*)\r?\n([\s\S]*)$/, (_, lang, code) => {
		blocks.push({
			lang: lang || "text",
			code
		});
		return `\n@@CODE_${blocks.length - 1}@@\n`;
	});
	const nodes = [];
	let list = null;
	let table = [];
	let key = 0;
	const closeList = () => {
		if (!list) return;
		const Tag = list.tag;
		nodes.push(/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Tag, {
			className: "md-list",
			children: list.items
		}, key++));
		list = null;
	};
	const flushTable = () => {
		if (table.length >= 2) {
			const sep = String(table[1]?.[0] ?? "").trim();
			const hasSep = /^:?-{2,}:?$/.test(sep);
			const head = table[0] ?? [];
			const body = table.slice(hasSep ? 2 : 1);
			nodes.push(/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
				className: "md-table-wrap",
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("table", {
					className: "md-table",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("thead", { children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("tr", { children: head.map((cell, i) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("th", { children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Inline, { text: cell }) }, i)) }) }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("tbody", { children: body.map((row, r) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("tr", { children: row.map((cell, c) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("td", { children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Inline, { text: cell }) }, c)) }, r)) })]
				})
			}, key++));
		}
		table = [];
	};
	for (const line of src.split("\n")) {
		const t = line.trim();
		const code = t.match(/^@@CODE_(\d+)@@$/);
		if (code) {
			closeList();
			flushTable();
			const blk = blocks[Number(code[1])];
			if (blk) nodes.push(/* @__PURE__ */ (0, import_jsx_runtime.jsx)(CodeBlock, {
				lang: blk.lang,
				code: blk.code
			}, key++));
			continue;
		}
		if (t.startsWith("|") && t.endsWith("|")) {
			closeList();
			table.push(t.slice(1, -1).split("|").map((cell) => cell.trim()));
			continue;
		}
		if (table.length) flushTable();
		if (!t) {
			closeList();
			continue;
		}
		if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
			closeList();
			nodes.push(/* @__PURE__ */ (0, import_jsx_runtime.jsx)("hr", { className: "md-hr" }, key++));
			continue;
		}
		const heading = t.match(/^(#{1,3})\s+(.+)$/);
		if (heading) {
			closeList();
			const Tag = [
				"h3",
				"h4",
				"h5"
			][(heading[1]?.length ?? 1) - 1] ?? "h5";
			nodes.push(/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Tag, { children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Inline, { text: heading[2] ?? "" }) }, key++));
			continue;
		}
		if (t.startsWith("> ")) {
			closeList();
			nodes.push(/* @__PURE__ */ (0, import_jsx_runtime.jsx)("blockquote", {
				className: "md-quote",
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Inline, { text: t.slice(2) })
			}, key++));
			continue;
		}
		const ol = t.match(/^(\d{1,3})[.)]\s+(.+)$/);
		const ul = t.match(/^[-*+]\s+(.+)$/);
		if (ol || ul) {
			const tag = ol ? "ol" : "ul";
			if (!list || list.tag !== tag) {
				closeList();
				list = {
					tag,
					items: []
				};
			}
			let body = ol ? ol[2] ?? "" : ul?.[1] ?? "";
			const task = body.match(/^\[([ xX])\]\s+(.*)$/);
			const done = task ? task[1]?.toLowerCase() === "x" : false;
			if (task) body = task[2] ?? "";
			list.items.push(/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("li", {
				className: task ? "md-task" : void 0,
				children: [task ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: done ? "task-box on" : "task-box",
					"aria-hidden": "true"
				}) : null, /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Inline, { text: body })]
			}, list.items.length));
			continue;
		}
		closeList();
		nodes.push(/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Inline, { text: t }) }, key++));
	}
	closeList();
	flushTable();
	return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
		className: "md",
		children: nodes
	});
}
var DEFAULT_SETTINGS = {
	streamSpeed: "fast",
	temperature: .4,
	systemPrompt: "أجب بالعربية بدقة هندسية ووضوح، واستعمل الجداول والأمثلة عند الحاجة.",
	endpoint: ""
};
function freshConversations() {
	return structuredClone(SEED_CONVERSATIONS);
}
function baseData() {
	return {
		theme: "auto",
		mode: "chat",
		nav: "chat",
		selectedModel: "auto",
		webEnabled: false,
		inspectorOpen: false,
		inspectorTab: "trace",
		sidebarCollapsed: false,
		sidebarOpen: false,
		activeConvId: null,
		activeProjectId: null,
		pendingAttachments: [],
		tools: structuredClone(DEFAULT_TOOLS),
		projects: structuredClone(SEED_PROJECTS),
		files: structuredClone(SEED_FILES),
		conversations: freshConversations(),
		settings: { ...DEFAULT_SETTINGS },
		busy: false,
		toast: null,
		dialog: null,
		composerEpoch: 0
	};
}
var toastTimer = null;
var controller = null;
var timers = /* @__PURE__ */ new Set();
var quotaWarned = false;
function later(fn, ms) {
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
function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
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
function isAbort(err) {
	return err instanceof DOMException && err.name === "AbortError";
}
function patchConversations(conversations, convId, recipe) {
	return conversations.map((conv) => conv.id === convId ? recipe(conv) : conv);
}
function patchMessage(conv, msgId, recipe) {
	return {
		...conv,
		messages: conv.messages.map((msg) => msg.id === msgId ? recipe(msg) : msg)
	};
}
function firstString(...vals) {
	for (const value of vals) if (typeof value === "string" && value) return value;
	return "";
}
function extractDelta(raw) {
	const trimmed = raw.trim();
	if (!trimmed || trimmed[0] !== "{" && trimmed[0] !== "[") return raw;
	try {
		const data = JSON.parse(trimmed);
		const choice = data.choices?.[0];
		return firstString(typeof data.delta === "string" ? data.delta : data.delta?.text, data.text, data.content, data.response, choice?.delta?.content, choice?.text);
	} catch {
		return raw;
	}
}
async function* readHttpStream(res, signal) {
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
		} catch {}
	}
}
async function* streamResponse(conv, promptText, attachments, signal) {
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
				content: file.content.slice(0, 8e3)
			})),
			messages: conv.messages.filter((msg) => !msg.streaming && msg.text).map((msg) => ({
				role: msg.role,
				content: msg.text
			}))
		};
		let watchdog = null;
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
				headers: {
					"Content-Type": "application/json",
					Accept: "text/event-stream, text/plain"
				},
				body: JSON.stringify(payload)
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
		files: attachments.map((file) => ({
			name: file.name,
			content: file.content
		}))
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
function updateConv(convId, recipe) {
	useNabd.setState((state) => ({ conversations: patchConversations(state.conversations, convId, recipe) }));
}
function holdBusy() {
	const ctl = new AbortController();
	controller = ctl;
	useNabd.setState({ busy: true });
	return ctl;
}
function releaseBusy(ctl) {
	if (controller === ctl) controller = null;
	useNabd.setState({ busy: false });
}
async function runStreaming(convId, promptText, names, mode) {
	const attachments = useNabd.getState().files.filter((file) => names.includes(file.name));
	const msgId = `a-${Date.now()}`;
	const draft = {
		id: msgId,
		role: "assistant",
		mode,
		text: "",
		time: nowTime(),
		streaming: true
	};
	updateConv(convId, (conv) => ({
		...conv,
		messages: [...conv.messages, draft],
		updatedAt: Date.now()
	}));
	const ctl = holdBusy();
	let acc = "";
	let raf = 0;
	let failure = null;
	const flush = () => {
		raf = 0;
		updateConv(convId, (conv) => patchMessage(conv, msgId, (msg) => ({
			...msg,
			text: acc
		})));
	};
	try {
		const conv = useNabd.getState().conversations.find((item) => item.id === convId);
		if (!conv) return;
		for await (const chunk of streamResponse(conv, promptText, attachments, ctl.signal)) {
			acc += chunk;
			if (!raf) raf = requestAnimationFrame(flush);
		}
	} catch (err) {
		if (!isAbort(err)) failure = err instanceof Error ? err : /* @__PURE__ */ new Error("خطأ غير معروف");
	} finally {
		if (raf) cancelAnimationFrame(raf);
		releaseBusy(ctl);
		updateConv(convId, (conv) => {
			if (!conv.messages.find((msg) => msg.id === msgId)) return conv;
			if (!acc && !failure) return {
				...conv,
				messages: conv.messages.filter((msg) => msg.id !== msgId),
				updatedAt: Date.now()
			};
			return patchMessage({
				...conv,
				updatedAt: Date.now()
			}, msgId, (msg) => ({
				...msg,
				streaming: false,
				error: Boolean(failure && !acc),
				text: acc || (failure ? `تعذّر الاتصال بالخادم (${failure.message}). تحقق من العنوان في الإعدادات ثم أعد المحاولة.` : msg.text)
			}));
		});
	}
}
function initialPlan(modelId, attachedNames) {
	return {
		status: "running",
		pendingApproval: null,
		steps: [
			{
				title: "تحليل الطلب وتحديد النطاق",
				tool: "router",
				status: "done",
				duration: "110ms",
				detail: `النموذج: ${modelById(modelId).name}`
			},
			{
				title: "فحص سياق المشروع والملفات",
				tool: "files",
				status: "running",
				duration: "",
				detail: attachedNames.length ? attachedNames.join("، ") : "قراءة ملفات مساحة العمل"
			},
			{
				title: "تشغيل الفحص في الطرفية المعزولة",
				tool: "terminal",
				status: "pending",
				duration: "",
				detail: "بانتظار الخطوة السابقة"
			},
			{
				title: "تجميع المخرجات والتحقق منها",
				tool: "router",
				status: "pending",
				duration: "",
				detail: ""
			}
		]
	};
}
function finishAgent(convId, msgId, promptText, names, ctl) {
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
		files: attachments.map((file) => ({
			name: file.name,
			content: file.content
		}))
	});
	updateConv(convId, (conv) => {
		return {
			...patchMessage(conv, msgId, (msg) => {
				if (!msg.agentPlan) return {
					...msg,
					text
				};
				const steps = msg.agentPlan.steps.map((step, index) => {
					if (index === 2) return {
						...step,
						status: "done",
						duration: "370ms",
						detail: "اكتمل الفحص داخل البيئة المعزولة"
					};
					if (index === 3) return {
						...step,
						status: "done",
						duration: "150ms",
						detail: "تم التحقق من المخرجات"
					};
					return step;
				});
				return {
					...msg,
					text,
					agentPlan: {
						...msg.agentPlan,
						status: "done",
						pendingApproval: null,
						steps
					}
				};
			}),
			updatedAt: Date.now(),
			terminalLog: `${conv.terminalLog}\n[OK] Passed (370ms)\n[DONE] Agent finished cleanly.`,
			traces: [...conv.traces, {
				title: "اكتمل التنفيذ",
				tool: "terminal",
				status: "done",
				duration: "370ms",
				detail: "لا أخطاء، والمخرجات جاهزة"
			}]
		};
	});
	releaseBusy(ctl);
	useNabd.getState().notify("اكتملت خطة الوكيل");
}
function runAgent(convId, promptText, names) {
	const state = useNabd.getState();
	const needsApproval = state.tools.find((tool) => tool.id === "terminal")?.policy === "ask";
	const msgId = `a-${Date.now()}`;
	const plan = initialPlan(state.selectedModel, names);
	const msg = {
		id: msgId,
		role: "assistant",
		mode: "agent",
		text: "جارٍ تحليل المهمة وتجهيز خطة التنفيذ.",
		time: nowTime(),
		agentPlan: plan
	};
	updateConv(convId, (conv) => ({
		...conv,
		updatedAt: Date.now(),
		messages: [...conv.messages, msg],
		traces: [{
			title: "بدء جلسة الوكيل",
			tool: "router",
			status: "done",
			duration: "110ms",
			detail: promptText.slice(0, 70)
		}],
		terminalLog: `$ nabd-agent plan --model ${state.selectedModel}\n[INFO] Active tools: ${enabledTools(state.tools).map((tool) => tool.id).join(", ")}`
	}));
	useNabd.setState({
		inspectorOpen: true,
		inspectorTab: "trace"
	});
	const ctl = holdBusy();
	ctl.signal.addEventListener("abort", () => {
		clearPendingTimers();
		updateConv(convId, (conv) => patchMessage(conv, msgId, (current) => {
			if (!current.agentPlan || current.agentPlan.status !== "running") return current;
			return {
				...current,
				text: "تم إيقاف تنفيذ الخطة.",
				agentPlan: {
					...current.agentPlan,
					status: "stopped",
					pendingApproval: null,
					steps: current.agentPlan.steps.map((step) => step.status === "running" || step.status === "pending" ? {
						...step,
						status: "stopped"
					} : step)
				}
			};
		}));
		updateConv(convId, (conv) => ({
			...conv,
			terminalLog: `${conv.terminalLog}\n[STOPPED] Cancelled by user.`
		}));
		releaseBusy(ctl);
	}, { once: true });
	later(() => {
		if (ctl.signal.aborted) return;
		if (needsApproval) {
			updateConv(convId, (conv) => {
				return {
					...patchMessage(conv, msgId, (current) => {
						if (!current.agentPlan) return current;
						const steps = current.agentPlan.steps.map((step, index) => {
							if (index === 1) return {
								...step,
								status: "done",
								duration: "240ms"
							};
							if (index === 2) return {
								...step,
								status: "awaiting",
								detail: "بانتظار الموافقة قبل تشغيل الطرفية"
							};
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
									command: "go vet ./... && go test -race ./..."
								}
							}
						};
					}),
					terminalLog: `${conv.terminalLog}\n[GATE] Awaiting approval: go vet ./... && go test -race ./...`,
					traces: [...conv.traces, {
						title: "قراءة السياق والملفات",
						tool: "files",
						status: "done",
						duration: "240ms",
						detail: "تمت الفهرسة"
					}]
				};
			});
			releaseBusy(ctl);
			return;
		}
		updateConv(convId, (conv) => patchMessage(conv, msgId, (current) => {
			if (!current.agentPlan) return current;
			const steps = current.agentPlan.steps.map((step, index) => index === 1 ? {
				...step,
				status: "done",
				duration: "240ms"
			} : step);
			return {
				...current,
				agentPlan: {
					...current.agentPlan,
					steps
				}
			};
		}));
		later(() => finishAgent(convId, msgId, promptText, names, ctl), 520);
	}, 620);
}
function stripForQuota(raw) {
	try {
		const parsed = JSON.parse(raw);
		if (parsed.state?.files) parsed.state.files = parsed.state.files.map((file) => ({
			...file,
			content: ""
		}));
		if (parsed.state?.conversations) parsed.state.conversations = parsed.state.conversations.slice(0, 30);
		return JSON.stringify(parsed);
	} catch {
		return raw;
	}
}
var resilientStorage = {
	getItem: (name) => {
		const current = localStorage.getItem(name);
		if (current) return current;
		const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
		if (!legacy) return null;
		try {
			const parsed = JSON.parse(legacy);
			return JSON.stringify({
				state: parsed,
				version: 1
			});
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
	removeItem: (name) => localStorage.removeItem(name)
};
var useNabd = create()(persist((set, get) => ({
	...baseData(),
	setTheme: (theme) => set({ theme }),
	toggleTheme: () => {
		const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
		set({ theme: get().theme === "dark" || get().theme === "auto" && prefersDark ? "light" : "dark" });
	},
	setNav: (nav) => {
		if (nav === "agent") set({
			nav,
			mode: "agent"
		});
		else if (nav === "chat") set({
			nav,
			mode: "chat"
		});
		else set({ nav });
		set({ sidebarOpen: false });
	},
	setMode: (mode) => set((state) => ({
		mode,
		nav: state.nav === "projects" || state.nav === "files" ? state.nav : mode === "agent" ? "agent" : "chat"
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
			composerEpoch: state.composerEpoch + 1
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
			sidebarOpen: false
		});
	},
	deleteConversation: (id) => {
		set((state) => ({
			conversations: state.conversations.filter((conv) => conv.id !== id),
			activeConvId: state.activeConvId === id ? null : state.activeConvId
		}));
		get().notify("حُذفت المحادثة");
	},
	setActiveProject: (id) => {
		set({
			activeProjectId: id,
			nav: "chat",
			sidebarOpen: false
		});
		const project = get().projects.find((item) => item.id === id);
		if (project) get().notify(`المشروع النشط: ${project.name}`);
		else if (id === null) get().notify("أُلغي ربط المشروع");
	},
	addProject: ({ name, desc, prompt }) => {
		const project = {
			id: `proj-${Date.now()}`,
			name,
			desc: desc || "مساحة عمل للمهام المرتبطة.",
			prompt: prompt || get().settings.systemPrompt
		};
		set((state) => ({
			projects: [project, ...state.projects],
			dialog: null
		}));
		get().notify(`أُنشئ مشروع ${name}`);
	},
	deleteProject: (id) => {
		set((state) => ({
			projects: state.projects.filter((project) => project.id !== id),
			activeProjectId: state.activeProjectId === id ? null : state.activeProjectId
		}));
		get().notify("حُذف المشروع");
	},
	saveTools: (policies) => {
		set((state) => ({
			tools: state.tools.map((tool) => ({
				...tool,
				policy: policies[tool.id] ?? tool.policy
			})),
			dialog: null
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
				endpoint: endpoint.value
			},
			dialog: null
		});
		get().notify(endpoint.external ? "حُفظ الإعداد. ستُرسل المحادثات إلى نطاق خارجي." : "حُفظت الإعدادات");
		return {
			ok: true,
			external: endpoint.external
		};
	},
	resetDemo: () => {
		controller?.abort();
		clearPendingTimers();
		controller = null;
		quotaWarned = false;
		set({
			...baseData(),
			toast: "استُعيدت البيانات الافتراضية"
		});
		if (toastTimer) clearTimeout(toastTimer);
		toastTimer = setTimeout(() => set({ toast: null }), 2600);
	},
	addUploaded: (entries) => {
		set((state) => ({
			files: [...entries, ...state.files],
			pendingAttachments: [...state.pendingAttachments, ...entries]
		}));
		get().notify(entries.length === 1 ? "أُضيف ملف واحد" : `أُضيفت ${entries.length} ملفات`);
	},
	removePending: (id) => set((state) => ({ pendingAttachments: state.pendingAttachments.filter((file) => file.id !== id) })),
	attachExisting: (id) => {
		const file = get().files.find((item) => item.id === id);
		if (!file) return;
		set((state) => ({
			pendingAttachments: state.pendingAttachments.some((item) => item.id === id) ? state.pendingAttachments : [...state.pendingAttachments, file],
			nav: "chat",
			dialog: null,
			sidebarOpen: false
		}));
		get().notify(`أُرفق ${file.name}`);
	},
	deleteFile: (id) => {
		set((state) => ({
			files: state.files.filter((file) => file.id !== id),
			pendingAttachments: state.pendingAttachments.filter((file) => file.id !== id)
		}));
	},
	setFeedback: (convId, msgId) => {
		updateConv(convId, (conv) => patchMessage(conv, msgId, (msg) => ({
			...msg,
			feedback: msg.feedback === "up" ? null : "up"
		})));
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
			const conv = {
				id: convId,
				title: body.slice(0, 42),
				mode: get().mode,
				model: get().selectedModel,
				projectId: get().activeProjectId,
				updatedAt: Date.now(),
				traces: [],
				terminalLog: "",
				messages: []
			};
			set((state) => ({
				conversations: [conv, ...state.conversations],
				activeConvId: convId
			}));
		}
		const user = {
			id: `u-${Date.now()}`,
			role: "user",
			mode: get().mode,
			text: body,
			attachments: names,
			time: nowTime()
		};
		const mode = get().mode;
		updateConv(convId, (conv) => ({
			...conv,
			messages: [...conv.messages, user],
			updatedAt: Date.now(),
			mode,
			model: get().selectedModel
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
				return {
					...patchMessage(current, msgId, (item) => {
						if (!item.agentPlan) return item;
						const steps = item.agentPlan.steps.map((step, index) => {
							if (index === 2) return {
								...step,
								status: "denied",
								detail: "رُفض تشغيل الأمر"
							};
							if (index === 3) return {
								...step,
								status: "done",
								duration: "85ms",
								detail: "تحليل نظري بدون أوامر"
							};
							return step;
						});
						return {
							...item,
							text: "أُلغي أمر الطرفية. يمكنك تعديل الصلاحيات أو متابعة النقاش نظرياً.",
							agentPlan: {
								...item.agentPlan,
								status: "denied",
								pendingApproval: null,
								steps
							}
						};
					}),
					terminalLog: `${current.terminalLog}\n[DENIED] Execution aborted safely.`,
					traces: [...current.traces, {
						title: "رفض أمر الطرفية",
						tool: "terminal",
						status: "denied",
						duration: "0ms",
						detail: "بقرارك"
					}]
				};
			});
			get().notify("رُفض الأمر بأمان");
			return;
		}
		const ctl = holdBusy();
		ctl.signal.addEventListener("abort", () => {
			clearPendingTimers();
			updateConv(convId, (current) => patchMessage(current, msgId, (item) => {
				if (!item.agentPlan || item.agentPlan.status !== "running") return item;
				return {
					...item,
					text: "تم إيقاف تنفيذ الخطة.",
					agentPlan: {
						...item.agentPlan,
						status: "stopped",
						pendingApproval: null,
						steps: item.agentPlan.steps.map((step) => step.status === "running" || step.status === "pending" ? {
							...step,
							status: "stopped"
						} : step)
					}
				};
			}));
			releaseBusy(ctl);
		}, { once: true });
		updateConv(convId, (current) => {
			return {
				...patchMessage(current, msgId, (item) => {
					if (!item.agentPlan) return item;
					const steps = item.agentPlan.steps.map((step, index) => index === 2 ? {
						...step,
						status: "running",
						detail: "جارٍ التنفيذ بعد الموافقة"
					} : step);
					return {
						...item,
						text: "جارٍ التنفيذ بعد الموافقة.",
						agentPlan: {
							...item.agentPlan,
							status: "running",
							pendingApproval: null,
							steps
						}
					};
				}),
				terminalLog: `${current.terminalLog}\n[APPROVED] Executing in sandbox...`
			};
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
			messages: current.messages.filter((msg) => msg.id !== msgId)
		}));
		const names = prev.attachments ?? [];
		if (target.mode === "agent" && !get().settings.endpoint.trim()) runAgent(convId, prev.text, names);
		else runStreaming(convId, prev.text, names, target.mode);
	}
}), {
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
			content: file.content.slice(0, MAX_PERSISTED_FILE_CHARS)
		})),
		conversations: state.conversations.slice(0, 50),
		settings: state.settings
	}),
	merge: (persisted, current) => {
		if (!persisted || typeof persisted !== "object") return current;
		const data = persisted;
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
			settings: {
				...current.settings,
				...data.settings ?? {}
			},
			pendingAttachments: [],
			busy: false,
			toast: null,
			dialog: null,
			sidebarOpen: false
		};
	}
}));
function activeConversation(state) {
	return state.conversations.find((conv) => conv.id === state.activeConvId) ?? null;
}
function activeProject(state) {
	return state.projects.find((project) => project.id === state.activeProjectId) ?? null;
}
function PulseMark() {
	return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("svg", {
		viewBox: "0 0 24 24",
		"aria-hidden": "true",
		children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M22 12h-4l-3 9L9 3l-3 9H2" })
	});
}
function When({ ts }) {
	const [text, setText] = (0, import_react.useState)("…");
	(0, import_react.useEffect)(() => {
		setText(formatStamp(ts));
	}, [ts]);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("time", {
		dateTime: new Date(ts).toISOString(),
		children: text
	});
}
var NAV = [
	{
		id: "chat",
		label: "المحادثة",
		icon: MessageSquare
	},
	{
		id: "agent",
		label: "الوكيل",
		icon: Sparkles
	},
	{
		id: "projects",
		label: "المشاريع",
		icon: Folder
	},
	{
		id: "files",
		label: "الملفات",
		icon: FileText
	}
];
var PLAN_LABEL = {
	running: "قيد التنفيذ",
	awaiting: "بانتظار الموافقة",
	done: "مكتمل",
	denied: "رُفض بأمان",
	stopped: "متوقف"
};
async function ingest(list) {
	const entries = [];
	for (const file of list) entries.push({
		id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
		name: file.name,
		type: file.type || "ملف",
		size: formatBytes(file.size),
		source: "مرفق",
		content: await readFileSafely(file)
	});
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
		...conv.messages.map((msg) => `## ${msg.role === "user" ? "أنت" : "Nabd Agent"} (${msg.time})\n\n${msg.text}\n`)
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
function Sidebar() {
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
	const [query, setQuery] = (0, import_react.useState)("");
	const [searchOn, setSearchOn] = (0, import_react.useState)(false);
	const enabled = enabledTools(tools).length;
	const q = query.trim().toLowerCase();
	const recent = conversations.filter((conv) => !q || conv.title.toLowerCase().includes(q));
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("aside", {
		className: "sidebar",
		"aria-label": "الشريط الجانبي",
		children: [
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "side-head",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "brand",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
							className: "mark",
							children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(PulseMark, {})
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "brand-name",
							children: ["Nabd Agent ", /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "pro",
								children: "PRO"
							})]
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: endpoint ? "نقطة ربط جاهزة" : "الإصدار الاحترافي" })] })]
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						className: "icon-btn desktop-only",
						type: "button",
						"aria-label": "طي القائمة",
						onClick: toggleCollapsed,
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(PanelRight, {})
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						className: "icon-btn mobile-only",
						type: "button",
						"aria-label": "إغلاق القائمة",
						onClick: () => setSidebarOpen(false),
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, {})
					})
				]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
				className: "primary new-chat",
				type: "button",
				id: "newChatBtn",
				onClick: newChat,
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Plus, {}), "محادثة جديدة"]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("nav", {
				className: "nav",
				"aria-label": "التنقل",
				children: [NAV.map((item) => {
					const Icon = item.icon;
					return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
						type: "button",
						className: nav === item.id ? "nav-item active" : "nav-item",
						onClick: () => setNav(item.id),
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Icon, {}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: item.label }),
							item.id === "agent" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "count live",
								children: "مباشر"
							}) : null,
							item.id === "projects" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "count",
								children: projects
							}) : null,
							item.id === "files" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "count",
								children: files
							}) : null
						]
					}, item.id);
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
					type: "button",
					className: "nav-item",
					onClick: () => openDialog({ type: "tools" }),
					children: [
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Wrench, {}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "الأدوات والصلاحيات" }),
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
							className: "count",
							children: enabled
						})
					]
				})]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "history-head",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: "section-label",
					children: "المحادثات الأخيرة"
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn tiny",
					type: "button",
					"aria-label": "بحث في المحادثات",
					onClick: () => {
						setSearchOn((v) => !v);
						setQuery("");
					},
					children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Search, {})
				})]
			}),
			searchOn ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
				className: "search",
				value: query,
				onChange: (e) => setQuery(e.target.value),
				placeholder: "ابحث في السجل",
				"aria-label": "بحث في السجل"
			}) : null,
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "recent-list",
				role: "list",
				children: [recent.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
					className: "empty",
					children: "لا توجد محادثات مطابقة"
				}) : null, recent.map((conv) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: conv.id === activeId ? "recent active" : "recent",
					role: "listitem",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
						type: "button",
						className: "recent-open",
						onClick: () => openConversation(conv.id),
						onKeyDown: (e) => {
							if (e.key === "Delete") {
								e.preventDefault();
								deleteConversation(conv.id);
							}
						},
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("i", { className: conv.mode === "agent" ? "dot agent" : "dot" }), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
							className: "recent-copy",
							children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: conv.title }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(When, { ts: conv.updatedAt }) })]
						})]
					}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						className: "icon-btn tiny",
						type: "button",
						"aria-label": "حذف المحادثة",
						onClick: () => deleteConversation(conv.id),
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, {})
					})]
				}, conv.id))]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "side-foot",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
						className: "avatar",
						"aria-hidden": "true",
						children: "ن"
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: "مساحة العمل" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: endpoint ? endpoint : "معاينة محلية" })] }),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
						className: "icon-btn",
						type: "button",
						"aria-label": "الإعدادات",
						onClick: () => openDialog({ type: "settings" }),
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Settings, {})
					})
				]
			})
		]
	});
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
	const [open, setOpen] = (0, import_react.useState)(false);
	const model = modelById(modelId);
	const menuId = (0, import_react.useId)();
	(0, import_react.useEffect)(() => {
		const close = () => setOpen(false);
		window.addEventListener("nabd-escape", close);
		return () => window.removeEventListener("nabd-escape", close);
	}, []);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", {
		className: "topbar",
		children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "top-start",
			children: [
				/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn mobile-only",
					type: "button",
					"aria-label": "فتح القائمة",
					onClick: () => setSidebarOpen(true),
					children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Menu, {})
				}),
				collapsed ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn desktop-only",
					type: "button",
					"aria-label": "إظهار القائمة",
					onClick: toggleCollapsed,
					children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(PanelRight, {})
				}) : null,
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: "model-picker",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
						type: "button",
						className: "model-trigger",
						"aria-haspopup": "listbox",
						"aria-expanded": open,
						"aria-controls": menuId,
						onClick: () => setOpen((v) => !v),
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("i", { className: `dot tone-${model.tone}` }),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "model-name",
								children: model.name
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "model-tag",
								children: model.tag
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)(ChevronDown, {})
						]
					}), open ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "model-menu",
						id: menuId,
						role: "listbox",
						children: MODELS.map((item) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
							type: "button",
							role: "option",
							"aria-selected": item.id === model.id,
							className: item.id === model.id ? "model-option selected" : "model-option",
							onClick: () => {
								setModel(item.id);
								setOpen(false);
							},
							children: [
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("i", { className: `dot tone-${item.tone}` }),
								/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: item.name }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: item.desc })] }),
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									className: "tag",
									children: item.tag
								})
							]
						}, item.id))
					}) : null]
				}),
				project ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
					className: "chip",
					children: [
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Folder, {}),
						project.name,
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
							type: "button",
							"aria-label": "إلغاء المشروع",
							onClick: () => setActiveProject(null),
							children: "×"
						})
					]
				}) : null
			]
		}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "top-end",
			children: [
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
					className: endpoint ? "status live" : "status",
					title: endpoint || "لا يوجد خادم، الردود محلية",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("i", {}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
						className: "status-label",
						children: endpoint ? "مرتبط" : "معاينة"
					})]
				}),
				/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn",
					type: "button",
					"aria-label": "لوحة تتبع الوكيل",
					"aria-pressed": inspectorOpen,
					onClick: toggleInspector,
					children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(PanelRight, {})
				}),
				/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn",
					type: "button",
					"aria-label": "تصدير المحادثة",
					onClick: exportChat,
					children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Download, {})
				}),
				/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn",
					type: "button",
					"aria-label": "تبديل المظهر",
					onClick: toggleTheme,
					children: theme === "light" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Sun, {}) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Moon, {})
				}),
				/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn",
					type: "button",
					"aria-label": "لوحة الأوامر",
					onClick: () => useNabd.getState().openDialog({ type: "command" }),
					children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Search, {})
				})
			]
		})]
	});
}
function AgentCard({ conv, msg }) {
	const plan = msg.agentPlan;
	const resolve = useNabd((s) => s.resolveApproval);
	if (!plan) return null;
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
		className: "agent-card",
		children: [
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "agent-head",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "خطة التنفيذ" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: `badge ${plan.status}`,
					children: PLAN_LABEL[plan.status]
				})]
			}),
			plan.steps.map((step) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "step",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: "step-mark",
					"aria-hidden": "true",
					children: step.status === "done" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Check, {}) : step.status === "running" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Activity, {}) : step.status === "awaiting" ? "!" : "•"
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: "step-body",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "step-title",
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: step.title }),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "tool-pill",
								children: step.tool
							}),
							step.duration ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
								className: "dur",
								children: step.duration
							}) : null
						]
					}), step.detail ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "detail",
						children: step.detail
					}) : null]
				})]
			}, step.title)),
			plan.status === "awaiting" && plan.pendingApproval ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "gate",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("strong", { children: ["بوابة الموافقة · ", plan.pendingApproval.tool] }),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
						className: "detail",
						children: plan.pendingApproval.reason
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "cmd",
						children: plan.pendingApproval.command
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "gate-actions",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
							className: "primary",
							type: "button",
							onClick: () => resolve(conv.id, msg.id, true),
							children: "موافقة والمتابعة"
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
							className: "ghost",
							type: "button",
							onClick: () => resolve(conv.id, msg.id, false),
							children: "رفض الأمر"
						})]
					})
				]
			}) : null
		]
	});
}
function ChatPane() {
	const conv = useNabd(activeConversation);
	const mode = useNabd((s) => s.mode);
	const setMode = useNabd((s) => s.setMode);
	const busy = useNabd((s) => s.busy);
	const pending = useNabd((s) => s.pendingAttachments);
	const tools = useNabd((s) => s.tools);
	const web = useNabd((s) => s.webEnabled);
	const epoch = useNabd((s) => s.composerEpoch);
	const sendMessage = useNabd((s) => s.sendMessage);
	const stop = useNabd((s) => s.stop);
	const toggleWeb = useNabd((s) => s.toggleWeb);
	const removePending = useNabd((s) => s.removePending);
	const openDialog = useNabd((s) => s.openDialog);
	const setFeedback = useNabd((s) => s.setFeedback);
	const regenerate = useNabd((s) => s.regenerate);
	const [draft, setDraft] = (0, import_react.useState)("");
	const [over, setOver] = (0, import_react.useState)(false);
	const scRef = (0, import_react.useRef)(null);
	const stick = (0, import_react.useRef)(true);
	const inputRef = (0, import_react.useRef)(null);
	const fileRef = (0, import_react.useRef)(null);
	const dragDepth = (0, import_react.useRef)(0);
	(0, import_react.useEffect)(() => {
		setDraft("");
	}, [epoch]);
	(0, import_react.useEffect)(() => {
		const el = inputRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
	}, [draft]);
	(0, import_react.useLayoutEffect)(() => {
		const node = scRef.current;
		if (node && stick.current) node.scrollTop = node.scrollHeight;
	}, [
		conv?.id,
		conv?.messages,
		busy
	]);
	const canSend = !busy && (draft.trim().length > 0 || pending.length > 0);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", {
		className: "view",
		"aria-label": "المحادثة",
		children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
			className: "scroll",
			ref: scRef,
			onScroll: (e) => {
				const node = e.currentTarget;
				stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 140;
			},
			children: !conv?.messages.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "welcome",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "welcome-mark",
						"aria-hidden": "true",
						children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(PulseMark, {})
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
						className: "eyebrow",
						dir: "ltr",
						children: "NABD AGENT"
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h1", { children: "كيف ننجز المهمة اليوم؟" }),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
						className: "sub",
						children: "اسأل، ابحث، أو شغّل الوكيل ليضع خطة ويطلب موافقتك قبل أوامر الطرفية. الربط بخادم Go يتم عبر SSE من الإعدادات."
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "suggestions",
						children: SUGGESTIONS.map((card) => {
							const Icon = card.title.includes("تدقيق") ? Shield : card.title.includes("بحث") ? Globe : card.title.includes("Go") ? Code : FileText;
							return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
								type: "button",
								className: "suggestion",
								onClick: () => {
									setMode(card.mode);
									setDraft(card.prompt);
									inputRef.current?.focus();
								},
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									className: `sug-icon ${card.tone}`,
									children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Icon, {})
								}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: card.title }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", {
									className: "sub",
									children: card.detail
								})] })]
							}, card.title);
						})
					})
				]
			}) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
				className: "thread",
				children: conv.messages.map((msg) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", {
					className: `msg ${msg.role}${msg.error ? " error" : ""}`,
					children: [
						/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "meta",
							children: [
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: msg.role === "user" ? "أنت" : "Nabd Agent" }),
								msg.mode === "agent" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									className: "pill",
									children: "Agent"
								}) : null,
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: msg.time || nowTime() })
							]
						}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "bubble",
							children: [msg.role === "user" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [msg.text, msg.attachments?.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								className: "attach-row",
								children: msg.attachments.map((name) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
									className: "chip",
									children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Paperclip, {}), name]
								}, name))
							}) : null] }) : msg.streaming && !msg.text ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
								className: "thinking",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Activity, {}), " يكتب الآن"]
							}) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(MarkdownView, { text: msg.text }), msg.agentPlan ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(AgentCard, {
								conv,
								msg
							}) : null]
						}),
						msg.role === "assistant" && !msg.streaming && msg.text ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "actions",
							children: [
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
									className: "text-btn",
									type: "button",
									onClick: () => {
										copyText(msg.text).then((ok) => useNabd.getState().notify(ok ? "نُسخ النص" : "تعذّر النسخ"));
									},
									children: "نسخ"
								}),
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
									className: "text-btn",
									type: "button",
									onClick: () => regenerate(conv.id, msg.id),
									children: "إعادة توليد"
								}),
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
									className: msg.feedback === "up" ? "text-btn on" : "text-btn",
									type: "button",
									onClick: () => setFeedback(conv.id, msg.id),
									children: "مفيد"
								})
							]
						}) : null
					]
				}, msg.id))
			})
		}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "composer-dock",
			children: [
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: "mode-switch",
					role: "tablist",
					"aria-label": "وضع العمل",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
						type: "button",
						className: mode === "chat" ? "mode-btn selected" : "mode-btn",
						role: "tab",
						"aria-selected": mode === "chat",
						onClick: () => setMode("chat"),
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(MessageSquare, {}), " محادثة"]
					}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
						type: "button",
						className: mode === "agent" ? "mode-btn selected" : "mode-btn",
						role: "tab",
						"aria-selected": mode === "agent",
						onClick: () => setMode("agent"),
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Sparkles, {}), " وكيل"]
					})]
				}),
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: over ? "composer over" : "composer",
					onDragEnter: (e) => {
						e.preventDefault();
						dragDepth.current += 1;
						setOver(true);
					},
					onDragOver: (e) => e.preventDefault(),
					onDragLeave: () => {
						dragDepth.current -= 1;
						if (dragDepth.current <= 0) {
							dragDepth.current = 0;
							setOver(false);
						}
					},
					onDrop: (e) => {
						e.preventDefault();
						dragDepth.current = 0;
						setOver(false);
						if (e.dataTransfer.files.length) ingest(e.dataTransfer.files);
					},
					children: [
						pending.length ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
							className: "pending",
							children: pending.map((file) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
								className: "chip",
								children: [
									/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Paperclip, {}),
									file.name,
									/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
										type: "button",
										"aria-label": `إزالة ${file.name}`,
										onClick: () => removePending(file.id),
										children: "×"
									})
								]
							}, file.id))
						}) : null,
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("textarea", {
							id: "promptInput",
							ref: inputRef,
							rows: 1,
							value: draft,
							placeholder: mode === "agent" ? "صف المهمة. سيُطلب إذنك قبل أوامر الطرفية." : "اكتب رسالتك أو صف المهمة",
							"aria-label": "الرسالة",
							onChange: (e) => setDraft(e.target.value),
							onKeyDown: (e) => {
								if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
									e.preventDefault();
									if (!canSend) return;
									stick.current = true;
									const value = draft;
									setDraft("");
									sendMessage(value);
								}
							}
						}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "composer-tools",
							children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "chips",
								children: [
									/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
										className: "chip-btn",
										type: "button",
										onClick: () => fileRef.current?.click(),
										children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Paperclip, {}), " إرفاق"]
									}),
									/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
										className: web ? "chip-btn on" : "chip-btn",
										type: "button",
										"aria-pressed": web,
										onClick: toggleWeb,
										children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Globe, {}), " بحث"]
									}),
									/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
										className: "chip-btn",
										type: "button",
										onClick: () => openDialog({ type: "tools" }),
										children: [
											/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Wrench, {}),
											" الأدوات (",
											enabledTools(tools).length,
											")"
										]
									})
								]
							}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "row",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									className: "hint",
									children: mode === "agent" ? "بوابة الموافقة نشطة" : "Enter للإرسال"
								}), busy ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
									className: "stop-btn",
									id: "stopBtn",
									type: "button",
									"aria-label": "إيقاف",
									onClick: stop,
									children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Square, {})
								}) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
									className: "send-btn",
									id: "sendBtn",
									type: "button",
									"aria-label": "إرسال",
									disabled: !canSend,
									onClick: () => {
										stick.current = true;
										const value = draft;
										setDraft("");
										sendMessage(value);
									},
									children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ArrowUp, {})
								})]
							})]
						}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
							ref: fileRef,
							type: "file",
							hidden: true,
							multiple: true,
							onChange: (e) => {
								if (e.target.files) ingest(e.target.files);
								e.target.value = "";
							}
						})
					]
				}),
				/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
					className: "disclaimer",
					children: "قد يخطئ Nabd Agent. راجع المخرجات قبل الاعتماد عليها."
				})
			]
		})]
	});
}
function ProjectsPane() {
	const projects = useNabd((s) => s.projects);
	const activeId = useNabd((s) => s.activeProjectId);
	const setActive = useNabd((s) => s.setActiveProject);
	const remove = useNabd((s) => s.deleteProject);
	const openDialog = useNabd((s) => s.openDialog);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", {
		className: "view subview",
		"aria-label": "المشاريع",
		children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "subhead",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", { children: "المشاريع" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
				className: "sub",
				children: "تعليمات كل مشروع تُطبَّق على المحادثة المرتبطة به."
			})] }), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
				className: "primary",
				type: "button",
				onClick: () => openDialog({ type: "project" }),
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Plus, {}), " مشروع"]
			})]
		}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
			className: "grid",
			children: projects.map((project) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", {
				className: project.id === activeId ? "project active" : "project",
				children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "card-top",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { children: project.name }), project.id === activeId ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
							className: "pill",
							children: "نشط"
						}) : null]
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { children: project.desc }),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "prompt-preview",
						children: project.prompt
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "card-actions",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
							className: "primary",
							type: "button",
							onClick: () => setActive(project.id),
							children: project.id === activeId ? "فتح المحادثة" : "تفعيل"
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
							className: "ghost",
							type: "button",
							onClick: () => remove(project.id),
							children: "حذف"
						})]
					})
				]
			}, project.id))
		})]
	});
}
function FilesPane() {
	const files = useNabd((s) => s.files);
	const openDialog = useNabd((s) => s.openDialog);
	const attach = useNabd((s) => s.attachExisting);
	const remove = useNabd((s) => s.deleteFile);
	const fileRef = (0, import_react.useRef)(null);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", {
		className: "view subview",
		"aria-label": "الملفات",
		children: [
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "subhead",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", { children: "الملفات" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
					className: "sub",
					children: "تُقرأ الملفات النصية حتى 512 ك.ب داخل المتصفح."
				})] }), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
					className: "primary",
					type: "button",
					onClick: () => fileRef.current?.click(),
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Plus, {}), " رفع"]
				})]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
				className: "files",
				children: files.map((file) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", {
					className: "file-card",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "file-top",
						children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
							className: "file-name",
							children: file.name
						}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
							className: "file-meta",
							children: [
								file.type,
								" · ",
								/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									dir: "ltr",
									children: file.size
								}),
								" · ",
								file.source
							]
						})] }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)(FileText, {})]
					}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
						className: "file-actions",
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
								className: "ghost",
								type: "button",
								onClick: () => openDialog({
									type: "preview",
									fileId: file.id
								}),
								children: "معاينة"
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
								className: "primary",
								type: "button",
								onClick: () => attach(file.id),
								children: "إرفاق"
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
								className: "text-btn",
								type: "button",
								onClick: () => remove(file.id),
								children: "حذف"
							})
						]
					})]
				}, file.id))
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
				ref: fileRef,
				hidden: true,
				type: "file",
				multiple: true,
				onChange: (e) => {
					if (e.target.files) ingest(e.target.files);
					e.target.value = "";
				}
			})
		]
	});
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
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("aside", {
		className: "inspector",
		"aria-label": "تتبع الوكيل",
		children: [
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "insp-head",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: "متابع التنفيذ" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "icon-btn tiny",
					type: "button",
					"aria-label": "إغلاق اللوحة",
					onClick: close,
					children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, {})
				})]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
				className: "tabs",
				role: "tablist",
				children: [
					["trace", "السجل"],
					["terminal", "الطرفية"],
					["context", "السياق"]
				].map(([id, label]) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					type: "button",
					className: tab === id ? "on" : "",
					onClick: () => setTab(id),
					children: label
				}, id))
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "insp-body",
				children: [
					!conv ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "empty",
						children: "ابدأ مهمة في وضع الوكيل ليظهر السجل هنا."
					}) : null,
					conv && tab === "trace" && conv.traces.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
						className: "empty",
						children: "لا استدعاءات بعد."
					}) : null,
					conv && tab === "trace" ? conv.traces.map((trace, index) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", {
						className: "trace",
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "trace-top",
								children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: trace.title }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
									className: "dur",
									children: trace.duration
								})]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								className: "tool-pill",
								children: trace.tool
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
								className: "detail",
								children: trace.detail
							})
						]
					}, `${trace.title}-${index}`)) : null,
					conv && tab === "terminal" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("pre", {
						className: "term",
						children: conv.terminalLog || "$ لا مخرجات بعد"
					}) : null,
					conv && tab === "context" ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("article", {
						className: "trace",
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "detail",
								children: ["النموذج: ", modelById(model).name]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "detail",
								children: ["المشروع: ", project?.name ?? "عام"]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "detail",
								children: ["الربط: ", endpoint || "محاكاة محلية"]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "detail",
								children: [
									"الأدوات: ",
									enabled,
									" / ",
									tools.length
								]
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
								className: "detail",
								children: ["التعليمات: ", project?.prompt || prompt]
							})
						]
					}) : null
				]
			})
		]
	});
}
function Dialogs() {
	const dialog = useNabd((s) => s.dialog);
	const close = useNabd((s) => s.closeDialog);
	const ref = (0, import_react.useRef)(null);
	(0, import_react.useEffect)(() => {
		if (!dialog || !ref.current) return;
		const root = ref.current;
		const items = () => [...root.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null);
		items()[0]?.focus();
		const onKey = (e) => {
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
		root.addEventListener("keydown", onKey);
		return () => root.removeEventListener("keydown", onKey);
	}, [dialog]);
	if (!dialog) return null;
	return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
		className: "backdrop",
		onMouseDown: (e) => {
			if (e.target === e.currentTarget) close();
		},
		children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: dialog.type === "command" ? "modal cmd" : "modal",
			role: "dialog",
			"aria-modal": "true",
			ref,
			children: [
				dialog.type === "tools" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ToolsDialog, {}) : null,
				dialog.type === "settings" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(SettingsDialog, {}) : null,
				dialog.type === "project" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ProjectDialog, {}) : null,
				dialog.type === "preview" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(PreviewDialog, { fileId: dialog.fileId ?? "" }) : null,
				dialog.type === "command" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(CommandDialog, {}) : null
			]
		})
	});
}
function ToolsDialog() {
	const tools = useNabd((s) => s.tools);
	const save = useNabd((s) => s.saveTools);
	const close = useNabd((s) => s.closeDialog);
	const [draft, setDraft] = (0, import_react.useState)(() => Object.fromEntries(tools.map((tool) => [tool.id, tool.policy])));
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-head",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", { children: "الأدوات والصلاحيات" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { children: "اختر ما يُسمح للوكيل باستخدامه، وما يحتاج موافقة." })] }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "icon-btn",
				type: "button",
				"aria-label": "إغلاق",
				onClick: close,
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, {})
			})]
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
			className: "tool-list",
			children: tools.map((tool) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "tool-row",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: "tool-copy",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { children: tool.name }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: tool.desc })]
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("select", {
					className: "policy",
					"aria-label": `سياسة ${tool.name}`,
					value: draft[tool.id] ?? tool.policy,
					onChange: (e) => setDraft((prev) => ({
						...prev,
						[tool.id]: e.target.value
					})),
					children: [
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
							value: "auto",
							children: "تلقائي"
						}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
							value: "ask",
							children: "يتطلب موافقة"
						}),
						/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
							value: "off",
							children: "معطّل"
						})
					]
				})]
			}, tool.id))
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-foot",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "ghost",
				type: "button",
				onClick: close,
				children: "إلغاء"
			}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "primary",
				type: "button",
				onClick: () => save(draft),
				children: "حفظ الصلاحيات"
			})]
		})
	] });
}
function SettingsDialog() {
	const theme = useNabd((s) => s.theme);
	const settings = useNabd((s) => s.settings);
	const save = useNabd((s) => s.saveSettings);
	const reset = useNabd((s) => s.resetDemo);
	const close = useNabd((s) => s.closeDialog);
	const notify = useNabd((s) => s.notify);
	const [draftTheme, setDraftTheme] = (0, import_react.useState)(theme);
	const [draft, setDraft] = (0, import_react.useState)(settings);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-head",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", { children: "الإعدادات والربط" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { children: "المظهر، حرارة النموذج، ونقطة خادم Go." })] }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "icon-btn",
				type: "button",
				"aria-label": "إغلاق",
				onClick: close,
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, {})
			})]
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "form",
			children: [
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: "form-2",
					children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
						className: "field-label",
						children: "المظهر"
					}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("select", {
						className: "select",
						value: draftTheme,
						onChange: (e) => setDraftTheme(e.target.value),
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
								value: "auto",
								children: "حسب النظام"
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
								value: "light",
								children: "فاتح"
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
								value: "dark",
								children: "داكن"
							})
						]
					})] }), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
						className: "field-label",
						children: "سرعة المعاينة"
					}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("select", {
						className: "select",
						value: draft.streamSpeed,
						onChange: (e) => setDraft({
							...draft,
							streamSpeed: e.target.value
						}),
						children: [
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
								value: "fast",
								children: "سريعة"
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
								value: "normal",
								children: "متوازنة"
							}),
							/* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", {
								value: "instant",
								children: "فورية"
							})
						]
					})] })]
				}),
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", {
					className: "field-label",
					children: ["درجة الإبداع: ", draft.temperature.toFixed(1)]
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
					className: "field",
					type: "range",
					min: 0,
					max: 1,
					step: .1,
					value: draft.temperature,
					onChange: (e) => setDraft({
						...draft,
						temperature: Number(e.target.value)
					})
				})] }),
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: "field-label",
					children: "تعليمات عامة"
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("textarea", {
					className: "field",
					value: draft.systemPrompt,
					onChange: (e) => setDraft({
						...draft,
						systemPrompt: e.target.value
					})
				})] }),
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
						className: "field-label",
						children: "نقطة الخادم"
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
						className: "field ltr",
						dir: "ltr",
						placeholder: "/api/chat أو https://…",
						value: draft.endpoint,
						onChange: (e) => setDraft({
							...draft,
							endpoint: e.target.value
						})
					}),
					/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
						className: "field-label",
						children: "فارغ يعني معاينة محلية. الخارج يتطلب HTTPS، ومهلة الخمول 45 ثانية."
					})
				] })
			]
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-foot spread",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "danger",
				type: "button",
				onClick: reset,
				children: "استعادة الافتراضي"
			}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "row",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "ghost",
					type: "button",
					onClick: close,
					children: "إغلاق"
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
					className: "primary",
					type: "button",
					onClick: () => {
						const result = save(draftTheme, draft);
						if (!result.ok) notify(result.reason);
					},
					children: "حفظ"
				})]
			})]
		})
	] });
}
function ProjectDialog() {
	const add = useNabd((s) => s.addProject);
	const close = useNabd((s) => s.closeDialog);
	const notify = useNabd((s) => s.notify);
	const [name, setName] = (0, import_react.useState)("");
	const [desc, setDesc] = (0, import_react.useState)("");
	const [prompt, setPrompt] = (0, import_react.useState)("");
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-head",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", { children: "مشروع جديد" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { children: "اجمع التعليمات الخاصة بمهمة واحدة." })] }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "icon-btn",
				type: "button",
				"aria-label": "إغلاق",
				onClick: close,
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, {})
			})]
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "form",
			children: [
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: "field-label",
					children: "الاسم"
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
					className: "field",
					value: name,
					onChange: (e) => setName(e.target.value),
					placeholder: "مثال: Nabd Go"
				})] }),
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: "field-label",
					children: "وصف قصير"
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
					className: "field",
					value: desc,
					onChange: (e) => setDesc(e.target.value)
				})] }),
				/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", {
					className: "field-label",
					children: "تعليمات الوكيل"
				}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("textarea", {
					className: "field",
					value: prompt,
					onChange: (e) => setPrompt(e.target.value)
				})] })
			]
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-foot",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "ghost",
				type: "button",
				onClick: close,
				children: "إلغاء"
			}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "primary",
				type: "button",
				onClick: () => {
					if (!name.trim()) {
						notify("أدخل اسم المشروع");
						return;
					}
					add({
						name: name.trim(),
						desc: desc.trim(),
						prompt: prompt.trim()
					});
				},
				children: "إنشاء"
			})]
		})
	] });
}
function PreviewDialog({ fileId }) {
	const file = useNabd((s) => s.files.find((item) => item.id === fileId));
	const attach = useNabd((s) => s.attachExisting);
	const close = useNabd((s) => s.closeDialog);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-head",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", { children: file?.name ?? "الملف" }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { children: file ? `${file.type} · ${file.size} · ${file.source}` : "غير موجود" })] }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "icon-btn",
				type: "button",
				"aria-label": "إغلاق",
				onClick: close,
				children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(X, {})
			})]
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsx)("pre", {
			className: "preview",
			dir: "ltr",
			children: file?.content || "لا يوجد محتوى محفوظ"
		}),
		/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
			className: "modal-foot",
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "ghost",
				type: "button",
				onClick: close,
				children: "إغلاق"
			}), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "primary",
				type: "button",
				disabled: !file,
				onClick: () => file && attach(file.id),
				children: "إرفاق في المحادثة"
			})]
		})
	] });
}
function CommandDialog() {
	const conversations = useNabd((s) => s.conversations);
	const [query, setQuery] = (0, import_react.useState)("");
	const [index, setIndex] = (0, import_react.useState)(0);
	const close = useNabd((s) => s.closeDialog);
	const commands = [
		{
			label: "محادثة جديدة",
			meta: "إجراء",
			run: () => useNabd.getState().newChat()
		},
		{
			label: "وضع الوكيل",
			meta: "وضع",
			run: () => useNabd.getState().setNav("agent")
		},
		{
			label: "وضع المحادثة",
			meta: "وضع",
			run: () => useNabd.getState().setNav("chat")
		},
		{
			label: "تبديل المظهر",
			meta: "مظهر",
			run: () => useNabd.getState().toggleTheme()
		},
		{
			label: "الأدوات والصلاحيات",
			meta: "أدوات",
			run: () => useNabd.getState().openDialog({ type: "tools" })
		},
		{
			label: "الإعدادات والربط",
			meta: "إعدادات",
			run: () => useNabd.getState().openDialog({ type: "settings" })
		},
		{
			label: "المشاريع",
			meta: "انتقال",
			run: () => useNabd.getState().setNav("projects")
		},
		{
			label: "الملفات",
			meta: "انتقال",
			run: () => useNabd.getState().setNav("files")
		},
		...conversations.map((conv) => ({
			label: conv.title,
			meta: conv.mode === "agent" ? "وكيل" : "محادثة",
			run: () => useNabd.getState().openConversation(conv.id)
		}))
	].filter((item) => item.label.toLowerCase().includes(query.trim().toLowerCase()));
	(0, import_react.useEffect)(() => {
		setIndex(0);
	}, [query]);
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
		className: "cmd-search",
		children: [
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Search, {}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("input", {
				autoFocus: true,
				"aria-label": "أمر أو محادثة",
				placeholder: "أمر أو اسم محادثة",
				value: query,
				onChange: (e) => setQuery(e.target.value),
				onKeyDown: (e) => {
					if (e.key === "ArrowDown") {
						e.preventDefault();
						setIndex((i) => Math.min(commands.length - 1, i + 1));
					} else if (e.key === "ArrowUp") {
						e.preventDefault();
						setIndex((i) => Math.max(0, i - 1));
					} else if (e.key === "Enter") {
						e.preventDefault();
						const cmd = commands[index];
						close();
						cmd?.run();
					}
				}
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("kbd", {
				className: "kbd",
				children: "esc"
			})
		]
	}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
		className: "cmd-list",
		role: "listbox",
		children: [commands.map((cmd, i) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", {
			type: "button",
			className: i === index ? "cmd-item on" : "cmd-item",
			onMouseEnter: () => setIndex(i),
			onClick: () => {
				close();
				cmd.run();
			},
			children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: cmd.label }), /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { children: cmd.meta })]
		}, cmd.label + cmd.meta)), commands.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
			className: "empty",
			children: "لا نتائج"
		}) : null]
	})] });
}
function Workspace() {
	const collapsed = useNabd((s) => s.sidebarCollapsed);
	const drawer = useNabd((s) => s.sidebarOpen);
	const inspector = useNabd((s) => s.inspectorOpen);
	const nav = useNabd((s) => s.nav);
	const theme = useNabd((s) => s.theme);
	const toast = useNabd((s) => s.toast);
	const dialog = useNabd((s) => s.dialog);
	const setSidebarOpen = useNabd((s) => s.setSidebarOpen);
	const closeDialog = useNabd((s) => s.closeDialog);
	(0, import_react.useEffect)(() => {
		useNabd.persist.rehydrate();
	}, []);
	(0, import_react.useEffect)(() => {
		document.documentElement.dataset.theme = theme;
	}, [theme]);
	(0, import_react.useEffect)(() => {
		const cfg = window.NABD_CONFIG?.endpoint;
		if (typeof cfg === "string" && cfg.trim() && !useNabd.getState().settings.endpoint) useNabd.setState((state) => ({ settings: {
			...state.settings,
			endpoint: cfg.trim()
		} }));
	}, []);
	(0, import_react.useEffect)(() => {
		const onKey = (e) => {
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
	return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
		className: `shell${collapsed ? " is-collapsed" : ""}${drawer ? " is-drawer" : ""}`,
		children: [
			drawer ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", {
				className: "scrim",
				type: "button",
				"aria-label": "إغلاق القائمة",
				onClick: () => setSidebarOpen(false)
			}) : null,
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Sidebar, {}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
				className: "main",
				children: [/* @__PURE__ */ (0, import_jsx_runtime.jsx)(Topbar, {}), /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", {
					className: "stage",
					children: [nav === "projects" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ProjectsPane, {}) : nav === "files" ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(FilesPane, {}) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(ChatPane, {}), inspector ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Inspector, {}) : null]
				})]
			}),
			/* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", {
				className: "sr-only",
				role: "status",
				children: toast ?? ""
			}),
			dialog ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Dialogs, {}) : null,
			toast ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", {
				className: "toast",
				children: toast
			}) : null
		]
	});
}
function Home() {
	return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Workspace, {});
}
//#endregion
export { Home as component };
