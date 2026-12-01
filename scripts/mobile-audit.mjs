#!/usr/bin/env node
/**
 * Mobile layout & touch-target audit across the 6 viewports x 6 states matrix.
 * Uses Playwright (default Chromium when installed, falling back to system
 * Microsoft Edge Chromium channel when bundled Playwright Chromium is absent).
 *
 * Output: JSON summary on stdout + PNG screenshots under screenshots/mobile-audit/.
 */
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MATRIX = [
  { name: "320x568", width: 320, height: 568 },
  { name: "360x740", width: 360, height: 740 },
  { name: "390x844", width: 390, height: 844 },
  { name: "412x915", width: 412, height: 915 },
  { name: "844x390", width: 844, height: 390 },
  { name: "768x1024", width: 768, height: 1024 },
];

const STATES = ["empty", "streaming", "approval", "drawer", "attached", "error"];

function parseArgs(argv) {
  let url = "http://127.0.0.1:8080/";
  let outDir = join(ROOT, "screenshots", "mobile-audit");
  let jsonOut = "";
  let interactiveOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) {
      url = argv[++i];
    } else if (arg === "--out-dir" && argv[i + 1]) {
      outDir = resolve(ROOT, argv[++i]);
    } else if (arg === "--json-out" && argv[i + 1]) {
      jsonOut = resolve(ROOT, argv[++i]);
    } else if (arg === "--interactive-only") {
      interactiveOnly = true;
    }
  }
  return { url, outDir, jsonOut, interactiveOnly };
}

function startMockApiServer() {
  const openStreams = new Set();
  let nextMode = "streaming";
  let chatRequests = 0;

  const server = createServer((req, res) => {
    const origin = req.headers.origin || "*";
    const cors = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept",
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    // Consume request body
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url || "").split("?")[0];

      if (path === "/api/nabd/session") {
        res.writeHead(200, { ...cors, "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            authenticated: true,
            authRequired: false,
            authConfigured: false,
            mode: "open",
          }),
        );
        return;
      }

      if (path === "/api/chat") {
        chatRequests += 1;
        if (nextMode === "long-stream") {
          res.writeHead(200, {
            ...cors,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
          });
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              requestId: "req-long-1",
              provider: "unorouter",
              model: "gemini-3-flash:free",
              requestedModel: "auto",
              fallback: false,
            })}\n\n`,
          );
          const paragraphs = Array.from(
            { length: 22 },
            (_, i) =>
              `### الفقرة ${i + 1}\n\nنص طويل للتحقق من التمرير التلقائي وزر الانتقال إلى الأحدث عند صعود المستخدم للأعلى.\n\n`,
          ).join("");
          res.write(
            `event: delta\ndata: ${JSON.stringify({
              type: "delta",
              text: paragraphs,
            })}\n\n`,
          );
          openStreams.add(res);
          req.on("close", () => openStreams.delete(res));
          return;
        }

        if (nextMode === "error") {
          res.writeHead(200, {
            ...cors,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
          });
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              requestId: "req-err-1",
              provider: "unorouter",
              model: "gemini-3-flash:free",
              requestedModel: "auto",
              fallback: false,
            })}\n\n`,
          );
          res.write(
            `event: delta\ndata: ${JSON.stringify({
              type: "delta",
              text: "بدأت معالجة الطلب والتحقق من المسار `GET /api/nabd/session` ثم انقطع الاتصال فجأة.",
            })}\n\n`,
          );
          res.write(
            `event: error\ndata: ${JSON.stringify({
              type: "error",
              code: "upstream_error",
              message: "انقطع الاتصال بالخادم أثناء البث (محاكاة محلية).",
              partial: true,
              status: 502,
            })}\n\n`,
          );
          res.end();
          return;
        }

        if (nextMode === "approval") {
          res.writeHead(200, {
            ...cors,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
          });
          const approvalPayload = {
            tool: "web",
            reason: "سياسة الأداة مضبوطة على «يتطلب موافقة» قبل تنفيذ الطلب الخارجي.",
            command:
              'web({"url":"https://api.github.com/repos/amiraq1/agentnabd/contents/src/components/nabd/Workspace.tsx?ref=main&token=audit_long_query_parameter_must_remain_readable_in_full_on_narrow_mobile_screens","method":"GET","headers":{"accept":"application/vnd.github+json"}})',
            approvalId: "appr-audit-1",
            requestId: "req-appr-1",
            toolCallId: "call-audit-1",
            argsHash: "8f3c2a91e4b7d0123456789abcdef0123456789abcdef",
            expiresAt: Date.now() + 300_000,
          };
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              requestId: "req-appr-1",
              provider: "unorouter",
              model: "claude-haiku-5-5:free",
              requestedModel: "auto",
              fallback: false,
            })}\n\n`,
          );
          res.write(
            `event: agent_plan\ndata: ${JSON.stringify({
              type: "agent_plan",
              plan: {
                status: "awaiting",
                steps: [
                  {
                    title: "تحليل المهمة عبر النموذج",
                    tool: "router",
                    status: "done",
                    duration: "120ms",
                    detail: "النموذج الفعلي: claude-haiku-5-5:free",
                  },
                  {
                    title: "بانتظار الموافقة: الويب والتوثيق العام",
                    tool: "web",
                    status: "awaiting",
                    duration: "",
                    detail: approvalPayload.command,
                  },
                ],
                pendingApproval: approvalPayload,
              },
            })}\n\n`,
          );
          res.write(
            `event: tool_call\ndata: ${JSON.stringify({
              type: "tool_call",
              toolCallId: "call-audit-1",
              toolId: "web",
              toolName: "الويب والتوثيق العام",
              args: { url: "https://api.github.com/repos/amiraq1/agentnabd" },
            })}\n\n`,
          );
          res.write(
            `event: approval_required\ndata: ${JSON.stringify({
              type: "approval_required",
              approval: approvalPayload,
            })}\n\n`,
          );
          res.write(
            `event: done\ndata: ${JSON.stringify({
              type: "done",
              status: "awaiting_approval",
            })}\n\n`,
          );
          res.end();
          return;
        }

        // streaming mode: emit partial deltas and hold stream open until closed
        res.writeHead(200, {
          ...cors,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
        });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            requestId: "req-stream-1",
            provider: "unorouter",
            model: "gemini-3-flash:free",
            requestedModel: "auto",
            fallback: false,
          })}\n\n`,
        );
        res.write(
          `event: delta\ndata: ${JSON.stringify({
            type: "delta",
            text: [
              "### تحليل الاستجابة المتدفقة\n\n",
              "يعمل البث عبر `SSE` مع الحفاظ على سياق المحادثة بالعربية.\n\n",
              "```ts\n",
              'const endpoint = "https://agent.amiraq.org/api/chat?mode=stream&lang=ar";\n',
              "export async function streamReply(signal: AbortSignal) {\n",
              "  return fetch(endpoint, { method: 'POST', signal });\n",
              "}\n",
              "```\n\n",
              "جارٍ استكمال بقية الخطوات…",
            ].join(""),
          })}\n\n`,
        );
        openStreams.add(res);
        req.on("close", () => openStreams.delete(res));
        return;
      }

      res.writeHead(404, cors);
      res.end("not found");
    });
  });

  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        setMode(mode) {
          nextMode = mode;
        },
        getChatRequests() {
          return chatRequests;
        },
        resetChatRequests() {
          chatRequests = 0;
        },
        closeAllStreams() {
          for (const res of openStreams) {
            try {
              res.end();
            } catch {
              /* ignore */
            }
          }
          openStreams.clear();
        },
        close() {
          this.closeAllStreams();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function launchBrowser() {
  const launchArgs = ["--no-sandbox", "--disable-dev-shm-usage"];
  try {
    const browser = await chromium.launch({ headless: true, args: launchArgs });
    return { browser, browserSource: "playwright-chromium" };
  } catch (err) {
    const firstErr = String(err?.message || err).split("\n")[0];
    try {
      const browser = await chromium.launch({
        channel: "msedge",
        headless: true,
        args: launchArgs,
      });
      return {
        browser,
        browserSource: "msedge-channel-fallback",
        fallbackReason: firstErr,
      };
    } catch (err2) {
      throw new Error(
        `Playwright Chromium launch failed (${firstErr}); msedge fallback failed (${String(err2?.message || err2).split("\n")[0]})`,
      );
    }
  }
}

async function collectAuditMetrics(page, stateName) {
  return await page.evaluate((state) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const doc = document.documentElement;
    const scrollWidth = doc.scrollWidth;
    const clientWidth = doc.clientWidth;

    const cssPath = (el) => {
      if (!(el instanceof Element)) return "";
      const id = el.id ? `#${el.id}` : "";
      const cls =
        typeof el.className === "string" && el.className.trim()
          ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".")
          : "";
      const aria = el.getAttribute("aria-label")
        ? `[aria-label="${el.getAttribute("aria-label")}"]`
        : "";
      return `${el.tagName.toLowerCase()}${id}${cls}${aria}`;
    };

    const isVisible = (el) => {
      const style = getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        parseFloat(style.opacity) === 0
      ) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      // Ignore intentionally closed off-canvas sidebar when not open
      const sidebar = el.closest(".sidebar");
      if (
        sidebar &&
        !document.querySelector(".shell.is-drawer") &&
        getComputedStyle(sidebar).position === "fixed"
      ) {
        return false;
      }
      return true;
    };

    const elementsPastRightEdge = [];
    const elementsPastLeftEdge = [];
    const allEls = [...document.querySelectorAll("body *")];
    for (const el of allEls) {
      if (!isVisible(el)) continue;
      // Skip elements inside horizontal scroll containers that intentionally scroll internally
      const parentScroll = el.closest(".cmd, pre, .md-table-wrap");
      if (parentScroll && parentScroll !== el) continue;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1) {
        elementsPastRightEdge.push({
          selector: cssPath(el),
          text: (el.textContent || "").trim().slice(0, 40),
          left: Math.round(r.left * 10) / 10,
          right: Math.round(r.right * 10) / 10,
          width: Math.round(r.width * 10) / 10,
        });
      }
      if (r.left < -1) {
        elementsPastLeftEdge.push({
          selector: cssPath(el),
          text: (el.textContent || "").trim().slice(0, 40),
          left: Math.round(r.left * 10) / 10,
          right: Math.round(r.right * 10) / 10,
          width: Math.round(r.width * 10) / 10,
        });
      }
    }

    const interactiveSelector =
      'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="option"]';
    const interactive = [...document.querySelectorAll(interactiveSelector)].filter(isVisible);
    const hitTargetsBelow44 = [];
    const criticalTargets = [];
    for (const el of interactive) {
      const r = el.getBoundingClientRect();
      const w = Math.round(r.width * 10) / 10;
      const h = Math.round(r.height * 10) / 10;
      const label = (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40);
      const sel = cssPath(el);
      if (w < 43.9 || h < 43.9) {
        hitTargetsBelow44.push({ selector: sel, text: label, w, h });
      }
      if (el.id === "sendBtn" || el.id === "stopBtn" || el.closest(".gate-actions")) {
        const isGateBtn = Boolean(el.closest(".gate-actions"));
        criticalTargets.push({
          selector: sel,
          text: label,
          w,
          h,
          meets48: isGateBtn ? h >= 47.9 && w >= 43.9 : w >= 47.9 && h >= 47.9,
        });
      }
    }

    const gateButtons = [...document.querySelectorAll(".gate-actions button")].filter(isVisible);
    let gateGapPx = null;
    if (gateButtons.length >= 2) {
      const a = gateButtons[0].getBoundingClientRect();
      const b = gateButtons[1].getBoundingClientRect();
      const dx = Math.max(0, a.left - b.right, b.left - a.right);
      const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
      gateGapPx = Math.round(Math.max(dx, dy) * 10) / 10;
    }

    const inputsBelow16px = [];
    for (const el of document.querySelectorAll("input:not([type='hidden']), textarea, select")) {
      if (!isVisible(el)) continue;
      const fs = parseFloat(getComputedStyle(el).fontSize);
      if (fs < 16) {
        inputsBelow16px.push({
          selector: cssPath(el),
          fontSize: fs,
        });
      }
    }

    // Fixed / sticky element overlap against visible interactive controls
    const fixedEls = allEls.filter((el) => {
      if (!isVisible(el)) return false;
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") return false;
      // Exclude backdrop/scrim layers that intentionally cover inactive background
      if (el.classList.contains("scrim") || el.classList.contains("backdrop")) return false;
      return true;
    });

    const fixedOverlaps = [];
    const rectsOverlap = (a, b) =>
      a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;

    for (const fx of fixedEls) {
      const fr = fx.getBoundingClientRect();
      for (const target of interactive) {
        if (fx === target || fx.contains(target) || target.contains(fx)) continue;
        // Skip background targets covered when an intentional overlay (.inspector, .sidebar.is-drawer) is open
        if (fx.classList.contains("sidebar") && document.querySelector(".shell.is-drawer"))
          continue;
        if (fx.classList.contains("inspector")) {
          // Record specifically if inspector covers gate actions or composer!
          const tr = target.getBoundingClientRect();
          if (rectsOverlap(fr, tr)) {
            fixedOverlaps.push({
              fixedSelector: cssPath(fx),
              targetSelector: cssPath(target),
              targetText: (target.textContent || target.getAttribute("aria-label") || "")
                .trim()
                .slice(0, 40),
              fixedRect: {
                left: Math.round(fr.left),
                top: Math.round(fr.top),
                right: Math.round(fr.right),
                bottom: Math.round(fr.bottom),
              },
              targetRect: {
                left: Math.round(tr.left),
                top: Math.round(tr.top),
                right: Math.round(tr.right),
                bottom: Math.round(tr.bottom),
              },
            });
          }
          continue;
        }
        const tr = target.getBoundingClientRect();
        if (rectsOverlap(fr, tr)) {
          fixedOverlaps.push({
            fixedSelector: cssPath(fx),
            targetSelector: cssPath(target),
            targetText: (target.textContent || target.getAttribute("aria-label") || "")
              .trim()
              .slice(0, 40),
            fixedRect: {
              left: Math.round(fr.left),
              top: Math.round(fr.top),
              right: Math.round(fr.right),
              bottom: Math.round(fr.bottom),
            },
            targetRect: {
              left: Math.round(tr.left),
              top: Math.round(tr.top),
              right: Math.round(tr.right),
              bottom: Math.round(tr.bottom),
            },
          });
        }
      }
    }

    // Check approval command wrapping/clipping if present
    const approvalCmd = document.querySelector(".gate .cmd");
    const approvalCmdInfo = approvalCmd
      ? {
          visible: isVisible(approvalCmd),
          clientWidth: approvalCmd.clientWidth,
          scrollWidth: approvalCmd.scrollWidth,
          whiteSpace: getComputedStyle(approvalCmd).whiteSpace,
          overflowX: getComputedStyle(approvalCmd).overflowX,
          textOverflow: getComputedStyle(approvalCmd).textOverflow,
          overflowsHorizontally: approvalCmd.scrollWidth > approvalCmd.clientWidth + 1,
          fullTextIntact: (approvalCmd.textContent || "").includes(
            "audit_long_query_parameter_must_remain_readable_in_full_on_narrow_mobile_screens",
          ),
        }
      : null;

    const bodyStyle = getComputedStyle(document.body);
    const fontSizePx = parseFloat(bodyStyle.fontSize) || 16;
    const lineHeightPx = parseFloat(bodyStyle.lineHeight) || fontSizePx * 1.5;
    const bodyTypography = {
      fontSizePx: Math.round(fontSizePx * 10) / 10,
      lineHeightPx: Math.round(lineHeightPx * 10) / 10,
      lineHeightRatio: Math.round((lineHeightPx / fontSizePx) * 100) / 100,
      letterSpacing: bodyStyle.letterSpacing,
    };

    const composerRect = document.querySelector(".composer-dock")?.getBoundingClientRect();
    const enterHint = document.querySelector(".hint-enter");
    const enterHintVisible = enterHint ? isVisible(enterHint) : false;
    const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
    const canHover = window.matchMedia("(hover: hover)").matches;

    // Simulate bottom corner Grok platform pills (bottom: 12..48, 148px wide at left & right corners)
    const simPills = [
      { left: 12, right: 160, top: vh - 48, bottom: vh - 12 },
      { left: vw - 160, right: vw - 12, top: vh - 48, bottom: vh - 12 },
    ];
    const composerControls = [
      ...document.querySelectorAll(".composer button, .composer textarea"),
    ].filter(isVisible);
    const simulatedPillOverlaps = [];
    for (const ctlEl of composerControls) {
      const r = ctlEl.getBoundingClientRect();
      for (const p of simPills) {
        if (rectsOverlap(r, p)) {
          simulatedPillOverlaps.push({
            selector: cssPath(ctlEl),
            bottom: Math.round(r.bottom),
            pillTop: p.top,
          });
        }
      }
    }

    // Check Grok extensions pill/banner presence
    const grokNodes = [...document.querySelectorAll("body > *:not(.shell)")].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        className: typeof el.className === "string" ? el.className : "",
        position: getComputedStyle(el).position,
        rect: {
          left: Math.round(r.left),
          top: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      };
    });

    // Check nav labels clipping inside drawer/nav
    const navItems = [...document.querySelectorAll(".nav-item")].filter(isVisible).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        text: (el.textContent || "").trim(),
        w: Math.round(r.width * 10) / 10,
        h: Math.round(r.height * 10) / 10,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        clipped: el.scrollWidth > el.clientWidth + 1,
      };
    });

    const htmlAttrs = {
      lang: doc.getAttribute("lang"),
      dir: doc.getAttribute("dir"),
      viewportMeta:
        document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? null,
    };

    const menuBtn = document.querySelector('button[aria-label="فتح القائمة"]');
    let menuBtnCoveredBy = null;
    if (menuBtn && isVisible(menuBtn) && !document.querySelector(".shell.is-drawer")) {
      const mr = menuBtn.getBoundingClientRect();
      const topEl = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
      if (topEl && topEl !== menuBtn && !menuBtn.contains(topEl)) {
        menuBtnCoveredBy = cssPath(topEl);
      }
    }

    const approveBtn = document.querySelector(".gate-actions button.primary");
    let gateCoveredBy = null;
    if (approveBtn) {
      const ar = approveBtn.getBoundingClientRect();
      const cx = Math.min(vw - 1, Math.max(0, ar.left + ar.width / 2));
      const cy = Math.min(vh - 1, Math.max(0, ar.top + ar.height / 2));
      const topEl = document.elementFromPoint(cx, cy);
      if (topEl && topEl !== approveBtn && !approveBtn.contains(topEl)) {
        gateCoveredBy = cssPath(topEl);
      }
    }

    return {
      state,
      innerWidth: vw,
      innerHeight: vh,
      clientWidth,
      scrollWidth,
      horizontalOverflow: scrollWidth > vw + 1,
      elementsPastRightEdge: elementsPastRightEdge.slice(0, 25),
      elementsPastRightEdgeCount: elementsPastRightEdge.length,
      elementsPastLeftEdge: elementsPastLeftEdge.slice(0, 25),
      elementsPastLeftEdgeCount: elementsPastLeftEdge.length,
      hitTargetsBelow44,
      hitTargetsBelow44Count: hitTargetsBelow44.length,
      criticalTargets,
      inputsBelow16px,
      fixedOverlaps: fixedOverlaps.slice(0, 25),
      fixedOverlapsCount: fixedOverlaps.length,
      menuBtnCoveredBy,
      gateCoveredBy,
      approvalCmdInfo,
      gateGapPx,
      bodyTypography,
      simulatedPillOverlaps,
      grokNodes,
      navItems,
      htmlAttrs,
      coarsePointer,
      canHover,
      enterHintVisible,
      composerBottom: composerRect ? Math.round(composerRect.bottom) : null,
      inspectorOpen: Boolean(document.querySelector(".inspector")),
      drawerOpen: Boolean(document.querySelector(".shell.is-drawer")),
    };
  }, stateName);
}

async function prepareState(page, stateName, mockApi) {
  await page.waitForSelector("#promptInput", { timeout: 15000 });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("time")].some((t) => t.textContent && t.textContent !== "…"),
    { timeout: 15000 },
  );
  await page.waitForTimeout(150);

  if (stateName === "empty") {
    return;
  }

  if (stateName === "drawer") {
    const menuBtn = page.locator('button[aria-label="فتح القائمة"]');
    if ((await menuBtn.count()) > 0 && (await menuBtn.isVisible())) {
      try {
        await menuBtn.click({ timeout: 2500 });
      } catch {
        await page.evaluate(() =>
          document.querySelector('button[aria-label="فتح القائمة"]')?.click(),
        );
      }
      await page.waitForTimeout(250);
    }
    return;
  }

  if (stateName === "attached") {
    await page.locator('.composer input[type="file"]').setInputFiles({
      name: "mobile-audit-sample.ts",
      mimeType: "text/plain",
      buffer: Buffer.from("export const status = 'مرفق تجريبي';\n", "utf8"),
    });
    await page.waitForSelector(".pending .chip", { timeout: 5000 });
    await page.waitForTimeout(200);
    return;
  }

  if (stateName === "streaming") {
    mockApi.setMode("streaming");
    await page.fill("#promptInput", "اختبر البث المباشر بالعربية مع كتلة كود");
    await page.click("#sendBtn");
    await page.waitForSelector("#stopBtn", { timeout: 5000 });
    await page.waitForSelector(".msg.assistant .user-text", { timeout: 5000 });
    await page.waitForTimeout(250);
    return;
  }

  if (stateName === "approval") {
    mockApi.setMode("approval");
    await page.click("#composerPlusBtn");
    await page.getByRole("tab", { name: "وكيل" }).click();
    await page.fill("#promptInput", "افحص المستودع واطلب موافقة الأداة");
    await page.click("#sendBtn");
    await page.waitForSelector(".gate", { timeout: 5000 });
    await page.waitForTimeout(250);
    return;
  }

  if (stateName === "error") {
    mockApi.setMode("error");
    await page.fill("#promptInput", "اختبر انقطاع البث");
    await page.click("#sendBtn");
    await page.waitForSelector(".msg.error", { timeout: 5000 });
    await page.waitForTimeout(250);
    return;
  }
}

async function openFreshPage(browser, url, mockApi, opts) {
  const consoleErrors = [];
  const pageErrors = [];
  const context = await browser.newContext(opts);
  const page = await context.newPage();
  await page.route("**/api/chat", async (route) => {
    await route.continue({ url: `${mockApi.baseUrl}/api/chat` });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(String(err?.message || err));
  });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("#promptInput", { timeout: 15000 });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("time")].some((t) => t.textContent && t.textContent !== "…"),
    { timeout: 15000 },
  );
  await page.waitForTimeout(150);
  return { context, page, consoleErrors, pageErrors };
}

async function runInteractiveChecks(browser, url, mockApi) {
  const checks = {};

  // 1. All 5 tabs & dialogs at 320x568 + Settings inside 844x390 landscape drawer
  {
    const { context, page, consoleErrors, pageErrors } = await openFreshPage(
      browser,
      url,
      mockApi,
      {
        viewport: { width: 320, height: 568 },
        hasTouch: true,
        isMobile: true,
      },
    );
    const tabsMetrics = [];
    for (const label of ["المشاريع", "الملفات"]) {
      await page.click('button[aria-label="فتح القائمة"]');
      await page.waitForSelector(".shell.is-drawer", { timeout: 3000 });
      await page.locator(".nav-item", { hasText: label }).click();
      await page.waitForTimeout(200);
      tabsMetrics.push(await collectAuditMetrics(page, `tab:${label}`));
    }
    await page.click('button[aria-label="فتح القائمة"]');
    await page.waitForSelector(".shell.is-drawer", { timeout: 3000 });
    await page.locator(".nav-item", { hasText: "الأدوات والصلاحيات" }).click();
    await page.waitForSelector('.modal[role="dialog"]', { timeout: 3000 });
    tabsMetrics.push(await collectAuditMetrics(page, "dialog:tools"));
    await page.click('.modal button[aria-label="إغلاق"]');

    // Topbar compact menu & model sheet at 320px
    await page.click(".model-trigger");
    await page.waitForSelector(".model-menu", { timeout: 3000 });
    const modelMenuInfo = await page.evaluate(() => {
      const m = document.querySelector(".model-menu");
      const r = m?.getBoundingClientRect();
      return {
        text: (m?.textContent || "").trim().slice(0, 120),
        withinViewport: Boolean(r && r.left >= -1 && r.right <= window.innerWidth + 1),
      };
    });
    await page.click('button[aria-label="المزيد من الإجراءات"]');
    await page.waitForSelector(".top-more-menu", { timeout: 3000 });
    const moreMenuInfo = await page.evaluate(() => {
      const m = document.querySelector(".top-more-menu");
      const r = m?.getBoundingClientRect();
      const items = [...document.querySelectorAll(".top-more-item")].map(
        (b) => Math.round(b.getBoundingClientRect().height * 10) / 10,
      );
      return {
        itemHeights: items,
        minHeight: items.length ? Math.min(...items) : 0,
        withinViewport: Boolean(r && r.left >= -1 && r.right <= window.innerWidth + 1),
      };
    });

    await context.close();
    const allTabsClean = tabsMetrics.every(
      (m) =>
        !m.horizontalOverflow && m.hitTargetsBelow44Count === 0 && m.inputsBelow16px.length === 0,
    );
    checks.tabsDialogsTopbar320 = {
      ok:
        allTabsClean &&
        modelMenuInfo.withinViewport &&
        moreMenuInfo.withinViewport &&
        moreMenuInfo.minHeight >= 43.9 &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0,
      allClean: allTabsClean,
      modelMenuInfo,
      moreMenuInfo,
      tabsMetrics,
      consoleErrors,
      pageErrors,
    };
  }

  // Landscape 844x390 drawer Settings reachability
  {
    const { context, page, consoleErrors, pageErrors } = await openFreshPage(
      browser,
      url,
      mockApi,
      {
        viewport: { width: 844, height: 390 },
        hasTouch: true,
        isMobile: true,
      },
    );
    await page.click('button[aria-label="فتح القائمة"]');
    await page.waitForSelector(".shell.is-drawer", { timeout: 3000 });
    const settingsBtn = page.locator('button[aria-label="الإعدادات"]');
    await settingsBtn.scrollIntoViewIfNeeded();
    await settingsBtn.click();
    await page.waitForSelector('.modal[role="dialog"]', { timeout: 3000 });
    const settingsMetrics = await collectAuditMetrics(page, "landscape:settings");
    await context.close();
    checks.landscape844DrawerSettings = {
      ok:
        !settingsMetrics.horizontalOverflow &&
        settingsMetrics.hitTargetsBelow44Count === 0 &&
        settingsMetrics.inputsBelow16px.length === 0,
      consoleErrors,
      pageErrors,
    };
  }

  // 2. Drawer close via Escape, scrim, and browser Back (popstate)
  {
    const { context, page, consoleErrors, pageErrors } = await openFreshPage(
      browser,
      url,
      mockApi,
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    );
    const basePath = new URL(page.url()).pathname;

    await page.click('button[aria-label="فتح القائمة"]');
    await page.waitForSelector(".shell.is-drawer", { timeout: 3000 });
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".shell.is-drawer"), {
      timeout: 3000,
    });
    await page.waitForTimeout(100);
    const afterEscape = await page.evaluate(() => ({
      path: location.pathname,
      stale: Boolean(history.state?.__nabdDrawer),
    }));

    await page.click('button[aria-label="فتح القائمة"]');
    await page.waitForSelector(".shell.is-drawer", { timeout: 3000 });
    await page.click(".scrim", { position: { x: 10, y: 200 } });
    await page.waitForFunction(() => !document.querySelector(".shell.is-drawer"), {
      timeout: 3000,
    });
    await page.waitForTimeout(100);
    const afterScrim = await page.evaluate(() => ({
      path: location.pathname,
      stale: Boolean(history.state?.__nabdDrawer),
    }));

    await page.click('button[aria-label="فتح القائمة"]');
    await page.waitForSelector(".shell.is-drawer", { timeout: 3000 });
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector(".shell.is-drawer"), {
      timeout: 3000,
    });
    await page.waitForTimeout(100);
    const afterBack = await page.evaluate(() => ({
      path: location.pathname,
      stale: Boolean(history.state?.__nabdDrawer),
    }));

    await context.close();
    checks.drawerClosePaths = {
      basePath,
      afterEscape,
      afterScrim,
      afterBack,
      ok:
        afterEscape.path === basePath &&
        !afterEscape.stale &&
        afterScrim.path === basePath &&
        !afterScrim.stale &&
        afterBack.path === basePath &&
        !afterBack.stale &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0,
      consoleErrors,
      pageErrors,
    };
  }

  // 3. Coarse pointer Enter newline + auto-grow <=40% dvh + draft reload survival
  {
    const { context, page, consoleErrors, pageErrors } = await openFreshPage(
      browser,
      url,
      mockApi,
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    );
    mockApi.resetChatRequests();
    const enterHintVisible = await page.evaluate(() => {
      const el = document.querySelector(".hint-enter");
      return Boolean(el && getComputedStyle(el).display !== "none");
    });
    await page.click("#promptInput");
    await page.keyboard.type("سطر أول");
    await page.keyboard.press("Enter");
    await page.keyboard.type("سطر ثاني");
    await page.waitForTimeout(100);
    const valueBeforeReload = await page.inputValue("#promptInput");
    const chatsSentOnEnter = mockApi.getChatRequests();

    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector("#promptInput", { timeout: 15000 });
    await page.waitForFunction(
      () => document.querySelector("#promptInput")?.value === "سطر أول\nسطر ثاني",
      { timeout: 5000 },
    );
    const draftState = await page.evaluate(() => ({
      valueAfterReload: document.querySelector("#promptInput")?.value ?? "",
      storedDraft: localStorage.getItem("nabd-composer-draft"),
    }));

    // Auto-grow check up to ~40% dvh
    const longDraft = Array.from({ length: 22 }, (_, i) => `سطر رقم ${i + 1} لاختبار التمدد`).join(
      "\n",
    );
    await page.fill("#promptInput", longDraft);
    await page.waitForTimeout(100);
    const grownHeight = await page.evaluate(() => {
      const el = document.querySelector("#promptInput");
      return el ? Math.round(el.getBoundingClientRect().height * 10) / 10 : 0;
    });
    await page.evaluate(() => localStorage.removeItem("nabd-composer-draft"));
    await context.close();

    checks.coarseComposerAndDraft = {
      enterHintVisible,
      valueBeforeReload,
      chatsSentOnEnter,
      ...draftState,
      grownHeight,
      maxAllowed40Pct: Math.round(844 * 0.4),
      ok:
        !enterHintVisible &&
        valueBeforeReload === "سطر أول\nسطر ثاني" &&
        chatsSentOnEnter === 0 &&
        draftState.valueAfterReload === "سطر أول\nسطر ثاني" &&
        draftState.storedDraft === "سطر أول\nسطر ثاني" &&
        grownHeight > 120 &&
        grownHeight <= Math.round(844 * 0.4) + 2 &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0,
      consoleErrors,
      pageErrors,
    };
  }

  // 4a. Jump-to-latest scroll on long response
  {
    const { context, page, consoleErrors, pageErrors } = await openFreshPage(
      browser,
      url,
      mockApi,
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    );
    mockApi.resetChatRequests();
    mockApi.setMode("long-stream");
    await page.fill("#promptInput", "اختبر التمرير الطويل");
    await page.click("#sendBtn");
    await page.waitForFunction(
      () => (document.querySelector(".msg.assistant")?.textContent || "").includes("الفقرة 20"),
      { timeout: 6000 },
    );
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      const sc = document.querySelector(".scroll");
      if (sc) sc.scrollTop = 0;
    });
    await page.waitForSelector(".jump-latest", { timeout: 5000 });
    const jumpHeight = await page.evaluate(() => {
      const b = document.querySelector(".jump-latest");
      return b ? Math.round(b.getBoundingClientRect().height * 10) / 10 : 0;
    });
    await page.click(".jump-latest");
    await page.waitForTimeout(300);
    const atBottomAfterJump = await page.evaluate(() => {
      const sc = document.querySelector(".scroll");
      return Boolean(sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120);
    });
    mockApi.closeAllStreams();
    await context.close();

    checks.jumpToLatest = {
      jumpHeight,
      atBottomAfterJump,
      ok:
        jumpHeight >= 43.9 &&
        atBottomAfterJump &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0,
      consoleErrors,
      pageErrors,
    };
  }

  // 4b. Offline stream interruption recovery without auto-resend
  {
    const { context, page, consoleErrors, pageErrors } = await openFreshPage(
      browser,
      url,
      mockApi,
      {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    );
    mockApi.resetChatRequests();
    mockApi.setMode("streaming");
    await page.fill("#promptInput", "اختبر انقطاع الشبكة");
    await page.click("#sendBtn");
    await page.waitForSelector(".msg.assistant .user-text", { timeout: 5000 });
    await page.evaluate(() => {
      window.dispatchEvent(new Event("offline"));
    });
    await page.waitForSelector(".interrupted-bar", { timeout: 5000 });
    await page.waitForTimeout(300);
    const offlineState = await page.evaluate(() => ({
      interruptedVisible: Boolean(document.querySelector(".interrupted-bar")),
      partialKept: (document.querySelector(".thread")?.textContent || "").includes(
        "جارٍ استكمال بقية الخطوات",
      ),
      retryBtnText: [...document.querySelectorAll(".actions button")].map((b) =>
        b.textContent?.trim(),
      ),
    }));
    const totalReqOnOffline = mockApi.getChatRequests();
    await context.close();

    checks.offlineRecovery = {
      ...offlineState,
      totalReqOnOffline,
      ok:
        offlineState.interruptedVisible &&
        offlineState.partialKept &&
        offlineState.retryBtnText.includes("إعادة المحاولة") &&
        totalReqOnOffline === 1 &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0,
      consoleErrors,
      pageErrors,
    };
  }

  // 5. Desktop (1280x800, fine pointer) unchanged check
  {
    const { context, page, consoleErrors, pageErrors } = await openFreshPage(
      browser,
      url,
      mockApi,
      {
        viewport: { width: 1280, height: 800 },
        hasTouch: false,
        isMobile: false,
      },
    );
    mockApi.resetChatRequests();
    mockApi.setMode("streaming");
    const enterHintVisible = await page.evaluate(() => {
      const el = document.querySelector(".hint-enter");
      return Boolean(el && getComputedStyle(el).display !== "none");
    });
    await page.click("#promptInput");
    await page.keyboard.type("رسالة سطح مكتب");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#stopBtn", { timeout: 5000 });
    mockApi.closeAllStreams();
    await context.close();
    checks.desktopUnchanged = {
      enterHintVisible,
      chatSentOnEnter: mockApi.getChatRequests(),
      ok:
        enterHintVisible &&
        mockApi.getChatRequests() === 1 &&
        consoleErrors.length === 0 &&
        pageErrors.length === 0,
      consoleErrors,
      pageErrors,
    };
  }

  return checks;
}

async function run() {
  const { url, outDir, jsonOut, interactiveOnly } = parseArgs(process.argv.slice(2));
  mkdirSync(outDir, { recursive: true });
  const mockApi = await startMockApiServer();
  const { browser, browserSource, fallbackReason } = await launchBrowser();

  const results = [];
  try {
    if (!interactiveOnly) {
      for (const vp of MATRIX) {
        for (const state of STATES) {
          const consoleErrors = [];
          const pageErrors = [];
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            hasTouch: true,
            isMobile: true,
          });
          const page = await context.newPage();

          await page.route("**/api/chat", async (route) => {
            await route.continue({ url: `${mockApi.baseUrl}/api/chat` });
          });

          page.on("console", (msg) => {
            if (msg.type() === "error") consoleErrors.push(msg.text());
          });
          page.on("pageerror", (err) => {
            pageErrors.push(String(err?.message || err));
          });

          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
          await prepareState(page, state, mockApi);

          const metrics = await collectAuditMetrics(page, state);
          const screenshotPath = join(outDir, `${vp.name}-${state}.png`);
          await page.screenshot({ path: screenshotPath, fullPage: false });

          mockApi.closeAllStreams();
          await context.close();

          results.push({
            viewport: vp.name,
            ...metrics,
            consoleErrors,
            pageErrors,
            screenshot: screenshotPath,
          });
        }
      }
    }
    const interactive = await runInteractiveChecks(browser, url, mockApi);
    mockApi.closeAllStreams();

    const summary = {
      totalMatrixRuns: results.length,
      horizontalOverflowFailures: results.filter((r) => r.horizontalOverflow).length,
      pastRightEdgeFailures: results.filter((r) => r.elementsPastRightEdgeCount > 0).length,
      pastLeftEdgeFailures: results.filter((r) => r.elementsPastLeftEdgeCount > 0).length,
      targetsBelow44Failures: results.filter((r) => r.hitTargetsBelow44Count > 0).length,
      criticalTarget48Failures: results.filter((r) => r.criticalTargets.some((c) => !c.meets48))
        .length,
      gateGapFailures: results.filter((r) => r.gateGapPx !== null && r.gateGapPx < 11.9).length,
      inputsBelow16Failures: results.filter((r) => r.inputsBelow16px.length > 0).length,
      fixedOverlapFailures: results.filter((r) => r.fixedOverlapsCount > 0).length,
      menuCoveredFailures: results.filter((r) => r.menuBtnCoveredBy !== null).length,
      gateCoveredFailures: results.filter((r) => r.gateCoveredBy !== null).length,
      simulatedPillOverlapFailures: results.filter((r) => r.simulatedPillOverlaps.length > 0)
        .length,
      consoleOrPageErrors: results.filter(
        (r) => r.consoleErrors.length > 0 || r.pageErrors.length > 0,
      ).length,
      interactiveAllOk: Object.values(interactive).every((v) => v && v.ok === true),
    };

    const report = {
      url,
      browserSource,
      ...(fallbackReason ? { fallbackReason } : {}),
      matrixCount: MATRIX.length,
      statesCount: STATES.length,
      totalRuns: results.length,
      summary,
      interactive,
      results,
    };

    if (jsonOut) {
      mkdirSync(dirname(jsonOut), { recursive: true });
      writeFileSync(jsonOut, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
    await mockApi.close();
  }
}

run().catch((err) => {
  console.error(
    JSON.stringify({ ok: false, error: String(err?.stack || err?.message || err) }, null, 2),
  );
  process.exit(1);
});
