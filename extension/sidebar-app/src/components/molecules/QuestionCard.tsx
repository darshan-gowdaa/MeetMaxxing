import { useState, useRef, useEffect } from "react";
import { copyToClipboard } from "../../lib/utils";

interface QuestionCardProps {
  question: string;
  onSendToChat?: (q: string) => void;
}

/** Single suggested-question card with dedicated copy and send-to-chat buttons */
export function QuestionCard({ question, onSendToChat }: QuestionCardProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const copy = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    copyToClipboard(question, () => {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="p-3.5 rounded-[20px] bg-surface-container border border-border hover:bg-surface-container-high text-[13px] text-text transition-colors duration-200 group">
      <div className="flex justify-between items-start gap-2.5 w-full">
        <span className="flex-1 min-w-0 break-words leading-relaxed font-medium select-text">
          {question}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={copy}
            className="w-7 h-7 flex items-center justify-center rounded-xl bg-surface-container-high hover:bg-secondary-container text-text-muted hover:text-on-secondary-container active:opacity-80 transition-all cursor-pointer"
            title={copied ? "Copied" : "Copy question"}
            aria-label={copied ? "Copied" : "Copy question"}
          >
            <i className={copied ? "ri-check-line text-success" : "ri-clipboard-line"} />
          </button>
          {onSendToChat && (
            <button
              type="button"
              onClick={() => onSendToChat(question)}
              className="w-7 h-7 flex items-center justify-center rounded-xl bg-primary hover:brightness-110 text-on-primary active:opacity-80 transition-all shadow-sm cursor-pointer"
              title="Send to AI Chat"
              aria-label="Send question to AI Chat"
            >
              <i className="ri-arrow-right-up-line" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
