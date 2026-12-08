import { useState, useRef, useEffect } from "react";
import { CopyButton } from "../atoms/CopyButton";
import { MarkdownView } from "../atoms/MarkdownView";
import { copyToClipboard } from "../../lib/utils";

/** Single AI suggestion card with click-to-copy on body and dedicated copy button */
export function SuggestionCard({ text }: { text: string }) {
  const [copiedBody, setCopiedBody] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleBodyCopy = () => {
    const sel = window.getSelection?.()?.toString();
    if (sel && sel.length > 0) return;
    copyToClipboard(text, () => {
      setCopiedBody(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedBody(false), 1600);
    });
  };

  return (
    <div
      onClick={handleBodyCopy}
      title="Click to copy answer"
      className="p-3.5 rounded-[20px] bg-surface-container border border-border hover:bg-surface-container-high text-[13px] text-text transition-colors duration-200 group cursor-pointer"
    >
      <div className="flex justify-between items-start gap-2.5 w-full">
        <div className="flex-1 min-w-0 break-words">
          <MarkdownView className="leading-relaxed active:opacity-75 markdown-body whitespace-pre-wrap">
            {text}
          </MarkdownView>
        </div>
        <div className="shrink-0 flex flex-col items-center gap-1">
          <CopyButton text={text} />
          {copiedBody && (
            <span className="text-[9px] font-bold text-success">Copied</span>
          )}
        </div>
      </div>
    </div>
  );
}
