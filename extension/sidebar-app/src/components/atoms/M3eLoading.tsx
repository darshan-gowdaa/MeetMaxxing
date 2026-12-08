import { M3eLoadingIndicator } from "@m3e/react/loading-indicator";

export interface M3eLoadingProps {
  size?: "xs" | "sm" | "md" | "lg";
  variant?: "uncontained" | "contained";
  className?: string;
  slot?: string;
}

const SIZE_MAP = {
  xs: 18,
  sm: 24,
  md: 38,
  lg: 48,
};

/** Official M3E shape-morphing loading indicator wrapper sized for the extension sidebar. */
export function M3eLoading({ size = "md", variant = "uncontained", className = "", slot }: M3eLoadingProps) {
  const px = SIZE_MAP[size];
  return (
    <span
      slot={slot}
      role="status"
      aria-label="Loading"
      className={`inline-flex items-center justify-center shrink-0 ${className}`}
      style={{
        width: px,
        height: px,
        ["--m3e-loading-indicator-active-indicator-size" as string]: `${px}px`,
        ["--m3e-loading-indicator-container-size" as string]: `${px}px`,
        ["--m3e-loading-indicator-active-indicator-color" as string]: "currentColor",
        ["--m3e-loading-indicator-contained-active-indicator-color" as string]: "currentColor",
      }}
    >
      <M3eLoadingIndicator
        variant={variant}
        className="w-full h-full flex items-center justify-center"
        style={{
          width: `${px}px`,
          height: `${px}px`,
          ["--m3e-loading-indicator-active-indicator-size" as string]: `${px}px`,
          ["--m3e-loading-indicator-container-size" as string]: `${px}px`,
          ["--m3e-loading-indicator-active-indicator-color" as string]: "currentColor",
          ["--m3e-loading-indicator-contained-active-indicator-color" as string]: "currentColor",
        }}
      />
    </span>
  );
}
