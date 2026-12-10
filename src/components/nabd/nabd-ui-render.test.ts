import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const SRC_ROOT = resolve(REPO_ROOT, "src");

function resolveTsOrTsxFile(basePath: string): string | null {
  for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = resolveTsOrTsxFile(resolve(SRC_ROOT, specifier.slice(2)));
      if (target) {
        return { url: pathToFileURL(target).href, shortCircuit: true };
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:") &&
      context.parentURL.endsWith(".tsx")
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const target = resolveTsOrTsxFile(resolve(parentDir, specifier));
      if (target) {
        return { url: pathToFileURL(target).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const transpiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", source: transpiled.outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { MarkdownView } = await import("./MarkdownView.tsx");
const { ApprovalPreview } = await import("./ApprovalPreview.tsx");

describe("MarkdownView SSR render safety and non-table pipe preservation", () => {
  it("renders a single-line |...| statement as a paragraph instead of dropping it", () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownView, { text: "| حالة النظام: جاهز |\n|" }),
    );
    assert.equal(html.includes("<table"), false);
    assert.equal(html.includes("<p><span>| حالة النظام: جاهز |</span></p>"), true);
    assert.equal(html.includes("<p><span>|</span></p>"), true);
  });

  it("renders multi-line |...| text without a valid separator row as paragraphs, not a forced table", () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownView, { text: "| الصف الأول | قيمة 1 |\n| الصف الثاني | قيمة 2 |" }),
    );
    assert.equal(html.includes("<table"), false);
    assert.equal(html.includes("<p><span>| الصف الأول | قيمة 1 |</span></p>"), true);
    assert.equal(html.includes("<p><span>| الصف الثاني | قيمة 2 |</span></p>"), true);
  });

  it("renders a valid Markdown table and resets hasSep cleanly for subsequent pipe lines", () => {
    const markdown = [
      "| العنصر | الحالة |",
      "| --- | :--- |",
      "| المصادقة | محمية |",
      "",
      "| سطر عادي محاط بعلامات |",
    ].join("\n");
    const html = renderToStaticMarkup(React.createElement(MarkdownView, { text: markdown }));
    assert.equal(html.includes('<table class="md-table">'), true);
    assert.equal(html.includes("<th><span>العنصر</span></th>"), true);
    assert.equal(html.includes("<td><span>محمية</span></td>"), true);
    assert.equal(html.includes("<p><span>| سطر عادي محاط بعلامات |</span></p>"), true);
  });

  it("disables dangerous link schemes while keeping safe HTTPS links hardened", () => {
    const markdown = [
      "[خطر](javascript:alert(1))",
      "[بيانات](data:text/html,<script>alert(1)</script>)",
      "[بروتوكول](//evil.example/x)",
      "[موثوق](https://example.com/docs)",
    ].join("\n\n");
    const html = renderToStaticMarkup(React.createElement(MarkdownView, { text: markdown }));
    assert.equal(html.includes('href="javascript:'), false);
    assert.equal(html.includes('href="data:'), false);
    assert.equal(html.includes('href="//evil.example'), false);
    assert.equal(html.includes("<script"), false);
    assert.equal(
      html.includes(
        'href="https://example.com/docs" target="_blank" rel="noopener noreferrer nofollow"',
      ),
      true,
    );
  });

  it("preserves dir=ltr for fenced code blocks alongside RTL Arabic text", () => {
    const markdown = [
      "شرح عربي للمثال:",
      "",
      "```ts",
      "const status = 'ok';",
      "```",
    ].join("\n");
    const html = renderToStaticMarkup(React.createElement(MarkdownView, { text: markdown }));
    assert.equal(html.includes("شرح عربي للمثال:"), true);
    assert.equal(html.includes('<span dir="ltr">ts</span>'), true);
    assert.equal(html.includes('<pre dir="ltr"><code>const status = &#x27;ok&#x27;;</code></pre>'), true);
  });
});

describe("ApprovalPreview SSR render and escaping", () => {
  it("renders nothing when preview is missing or carries no recognized fields", () => {
    assert.equal(renderToStaticMarkup(React.createElement(ApprovalPreview, { preview: null })), "");
    assert.equal(renderToStaticMarkup(React.createElement(ApprovalPreview, { preview: {} })), "");
  });

  it("renders terminal/tool metadata, truncation status, and escapes raw HTML safely", () => {
    const html = renderToStaticMarkup(
      React.createElement(ApprovalPreview, {
        preview: {
          action: "terminal_exec",
          command: "git",
          args: 'status "<img src=x onerror=alert(1)>"',
          cwd: "repo",
          contentPreview: "<script>alert(1)</script>\nmodified: src/index.ts",
          truncated: true,
        },
      }),
    );
    assert.equal(html.includes("تنفيذ أمر طرفية معزول"), true);
    assert.equal(html.includes("<code"), true);
    assert.equal(html.includes('dir="ltr"'), true);
    assert.equal(html.includes("مقتطع"), true);
    assert.equal(html.includes("معاينة مقتطعة التزاماً بحد الحجم"), true);
    assert.equal(html.includes("<img"), false);
    assert.equal(html.includes("<script>"), false);
    assert.equal(html.includes("&lt;img src=x onerror=alert(1)&gt;"), true);
    assert.equal(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
  });
});
