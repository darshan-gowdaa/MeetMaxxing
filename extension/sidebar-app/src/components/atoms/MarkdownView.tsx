import { lazy, memo, Suspense } from "react";

const MarkdownContent = lazy(() => import("./MarkdownContent"));

/** Shared react-markdown wrapper with consistent plugins */
export const MarkdownView = memo(function MarkdownView({ children, className }: { children: string; className?: string }) {
  return (
    <div className={className}>
      <Suspense fallback={<span className="whitespace-pre-wrap">{children}</span>}>
        <MarkdownContent>{children}</MarkdownContent>
      </Suspense>
    </div>
  );
});
