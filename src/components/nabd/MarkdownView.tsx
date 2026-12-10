import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { copyText, isSafeMarkdownHref } from "@/lib/nabd/catalog";

function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g);
  return parts.map((part, index) => {
    if (!part) return null;
    if (/^\*\*[\s\S]+\*\*$/.test(part)) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (/^`[^`]+`$/.test(part)) {
      return (
        <code key={index} className="inline-code" dir="ltr">
          {part.slice(1, -1)}
        </code>
      );
    }
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    const href = link?.[2]?.trim() ?? "";
    if (link && isSafeMarkdownHref(href)) {
      return (
        <a key={index} className="md-link" href={href} target="_blank" rel="noopener noreferrer nofollow">
          {link[1]}
        </a>
      );
    }
    return <span key={index}>{part}</span>;
  });
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  return (
    <div className="code-block">
      <div className="code-head">
        <span dir="ltr">{lang || "text"}</span>
        <button
          type="button"
          className="code-copy"
          onClick={() => {
            void copyText(code).then((ok) => {
              if (!ok || !mountedRef.current) return;
              setCopied(true);
              if (timerRef.current !== null) {
                window.clearTimeout(timerRef.current);
              }
              timerRef.current = window.setTimeout(() => {
                timerRef.current = null;
                if (mountedRef.current) setCopied(false);
              }, 1400);
            });
          }}
        >
          {copied ? <Check /> : <Copy />}
          {copied ? "تم النسخ" : "نسخ"}
        </button>
      </div>
      <pre dir="ltr">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export const MarkdownView = memo(function MarkdownView({ text }: { text: string }) {
  const blocks: { lang: string; code: string }[] = [];
  const src = String(text || "")
    .replace(/```([^\r\n`]*)\r?\n([\s\S]*?)```/g, (_, lang: string, code: string) => {
      blocks.push({ lang: lang.trim() || "text", code: code.replace(/\s+$/, "") });
      return `\n@@CODE_${blocks.length - 1}@@\n`;
    })
    .replace(/```([^\r\n`]*)\r?\n([\s\S]*)$/, (_, lang: string, code: string) => {
      blocks.push({ lang: lang.trim() || "text", code });
      return `\n@@CODE_${blocks.length - 1}@@\n`;
    });

  const nodes: ReactNode[] = [];
  let list: { tag: "ul" | "ol"; items: ReactNode[] } | null = null;
  let table: { raw: string; cells: string[] }[] = [];
  let key = 0;

  const closeList = () => {
    if (!list) return;
    const Tag = list.tag;
    nodes.push(
      <Tag key={`list-${key++}`} className="md-list">
        {list.items}
      </Tag>,
    );
    list = null;
  };

  const flushTable = () => {
    if (table.length === 0) return;
    const firstRow = table[0];
    const secondRow = table[1];
    const hasSep =
      table.length >= 2 &&
      Boolean(secondRow && secondRow.cells.length > 0) &&
      secondRow!.cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
    if (hasSep && firstRow) {
      const head = firstRow.cells;
      const body = table.slice(2).map((row) => row.cells);
      nodes.push(
        <div key={`table-${key++}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {head.map((cell, i) => (
                  <th key={i}>
                    <Inline text={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>
                      <Inline text={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
    } else {
      for (const row of table) {
        nodes.push(
          <p key={`p-${key++}`}>
            <Inline text={row.raw} />
          </p>,
        );
      }
    }
    table = [];
  };

  for (const line of src.split("\n")) {
    const t = line.trim();
    const code = t.match(/^@@CODE_(\d+)@@$/);
    if (code) {
      closeList();
      flushTable();
      const blockIdx = Number(code[1]);
      const blk = blocks[blockIdx];
      if (blk) {
        nodes.push(<CodeBlock key={`code-${blockIdx}-${blk.lang}`} lang={blk.lang} code={blk.code} />);
      }
      continue;
    }
    if (t.startsWith("|") && t.endsWith("|")) {
      closeList();
      table.push({
        raw: t,
        cells: t
          .slice(1, -1)
          .split("|")
          .map((cell) => cell.trim()),
      });
      continue;
    }
    if (table.length) flushTable();
    if (!t) {
      closeList();
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      closeList();
      nodes.push(<hr key={`hr-${key++}`} className="md-hr" />);
      continue;
    }
    const heading = t.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      closeList();
      const level = heading[1]?.length ?? 1;
      const Tag = (["h3", "h4", "h5"] as const)[level - 1] ?? "h5";
      nodes.push(
        <Tag key={`h-${level}-${key++}`}>
          <Inline text={heading[2] ?? ""} />
        </Tag>,
      );
      continue;
    }
    if (t.startsWith("> ")) {
      closeList();
      nodes.push(
        <blockquote key={`quote-${key++}`} className="md-quote">
          <Inline text={t.slice(2)} />
        </blockquote>,
      );
      continue;
    }
    const ol = t.match(/^(\d{1,3})[.)]\s+(.+)$/);
    const ul = t.match(/^[-*+]\s+(.+)$/);
    if (ol || ul) {
      const tag = ol ? "ol" : "ul";
      if (!list || list.tag !== tag) {
        closeList();
        list = { tag, items: [] };
      }
      let body = ol ? (ol[2] ?? "") : (ul?.[1] ?? "");
      const task = body.match(/^\[([ xX])\]\s+(.*)$/);
      const done = task ? task[1]?.toLowerCase() === "x" : false;
      if (task) body = task[2] ?? "";
      list.items.push(
        <li key={list.items.length} className={task ? "md-task" : undefined}>
          {task ? <span className={done ? "task-box on" : "task-box"} aria-hidden="true" /> : null}
          <Inline text={body} />
        </li>,
      );
      continue;
    }
    closeList();
    nodes.push(
      <p key={`p-${key++}`}>
        <Inline text={t} />
      </p>,
    );
  }
  closeList();
  flushTable();

  return <div className="md">{nodes}</div>;
});
