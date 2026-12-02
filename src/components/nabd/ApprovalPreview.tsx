import { memo, useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  buildApprovalPreviewViewModel,
} from "../../lib/nabd/approval-preview.ts";
import type { ApprovalGatePreview } from "../../lib/nabd/catalog.ts";

export interface ApprovalPreviewProps {
  preview?: ApprovalGatePreview | null;
  defaultExpanded?: boolean;
}

export const ApprovalPreview = memo(function ApprovalPreview({
  preview,
  defaultExpanded = true,
}: ApprovalPreviewProps) {
  const vm = buildApprovalPreviewViewModel(preview);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const panelId = useId();

  if (!vm) return null;

  return (
    <section className="gate-preview" aria-label="معاينة تفاصيل العملية">
      <button
        type="button"
        className="gate-preview-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="gate-preview-heading">
          <span className="gate-preview-kind">
            <span className="gate-preview-badge">{vm.actionLabel}</span>
            {vm.action ? (
              <code className="gate-preview-action-code" dir="ltr">
                {vm.action}
              </code>
            ) : null}
            {vm.snippetTruncated ? (
              <span className="gate-preview-trunc">مقتطع</span>
            ) : null}
          </span>
          <span className="gate-preview-summary" dir="auto">
            {vm.summary}
          </span>
        </span>
        <span className="gate-preview-chevron" aria-hidden="true">
          <ChevronDown className={expanded ? "is-open" : undefined} />
        </span>
      </button>

      {expanded ? (
        <div
          id={panelId}
          className="gate-preview-panel"
          role="region"
          aria-label={`تفاصيل ${vm.actionLabel}`}
        >
          {vm.fields.length > 0 ? (
            <dl className="gate-preview-meta">
              {vm.fields.map((field) => (
                <div key={field.key} className="gate-preview-row">
                  <dt className="gate-preview-label">{field.label}</dt>
                  <dd
                    className={`gate-preview-value${field.mono ? " is-mono" : ""}`}
                    dir={field.dir}
                  >
                    {field.value}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}

          {vm.snippet !== null ? (
            <div className="gate-preview-snippet">
              <div className="gate-preview-snippet-head">
                <span>{vm.snippetLabel ?? "المعاينة"}</span>
                {vm.snippetTruncated ? (
                  <span className="gate-preview-trunc" role="status">
                    معاينة مقتطعة التزاماً بحد الحجم
                  </span>
                ) : null}
              </div>
              {vm.snippet.length > 0 ? (
                <pre
                  className="gate-preview-code"
                  dir="ltr"
                  tabIndex={0}
                  aria-label={vm.snippetLabel ?? "محتوى المعاينة"}
                >
                  <code>{vm.snippet}</code>
                </pre>
              ) : vm.snippetTruncated ? (
                <p className="gate-preview-empty">تم إخفاء نص المعاينة لأن الحمولة وصلت للحد الأقصى.</p>
              ) : (
                <p className="gate-preview-empty">محتوى فارغ (0 B).</p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});
