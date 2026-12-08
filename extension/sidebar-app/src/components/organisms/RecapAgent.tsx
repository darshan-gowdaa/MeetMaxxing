import { CopyButton } from "../atoms/CopyButton";
import { MarkdownView } from "../atoms/MarkdownView";
import { Skeleton } from "../atoms/Skeleton";

export function RecapAgent({ recap, isProcessing }: { recap: string; isProcessing?: boolean }) {
  return (
    <div className="bg-tertiary-container border-border rounded-[24px] border p-3 min-h-[140px] flex flex-col shrink-0">
      <div className="flex items-center justify-between mb-1 shrink-0 h-[28px]">
        <h3 className="text-[11px] font-extrabold uppercase tracking-[0.1em] text-on-tertiary-container flex items-center gap-2">
          <i className="ri-article-fill text-sm" /> AI Recap
        </h3>
        {recap && !isProcessing && <CopyButton text={recap} title="Copy Recap" />}
      </div>
      <div className="mt-2 flex-1 flex flex-col justify-center min-w-0">
        {isProcessing ? (
          <div className="flex flex-col gap-2 flex-1 relative cursor-wait" aria-busy="true">
            <Skeleton lines={3} />
            <Skeleton lines={2} />
            <Skeleton lines={1} />
          </div>
        ) : recap ? (
          <div className="rounded-[20px] bg-surface-container border border-border text-[13px] text-text leading-relaxed shadow-inner overflow-hidden break-words">
            <MarkdownView className="recap-markdown markdown-body p-3.5">
              {recap}
            </MarkdownView>
          </div>
        ) : (
          <div className="text-xs text-text-variant italic text-center py-3 px-4 bg-surface-container rounded-[20px] border border-border w-full">
            Click &ldquo;Generate AI Insights&rdquo; for an executive summary.
          </div>
        )}
      </div>
    </div>
  );
}
