import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** Display names for shortcut keys; "Mod" is ⌘ on Apple devices and Ctrl elsewhere. */
const KEY_LABELS: Record<string, string> = isMac
  ? { Mod: "⌘", Ctrl: "⌃", Shift: "⇧", Alt: "⌥" }
  : { Mod: "Ctrl", Ctrl: "Ctrl", Shift: "Shift", Alt: "Alt" };

/** The aria-keyshortcuts spelling of the same keys, for screen readers. */
function ariaShortcut(keys: string[]) {
  return keys.map((key) => (key === "Mod" ? (isMac ? "Meta" : "Control") : key === "Ctrl" ? "Control" : key)).join("+");
}

const SHOW_DELAY_MS = 450;

/**
 * A button with an app-styled tooltip naming what it does and its keyboard shortcut. The tooltip
 * appears after a short hover, immediately on keyboard focus, and is portalled to <body> so it is
 * never clipped by the sidebar or Excalidraw's toolbar.
 */
export function TipButton({
  tip,
  keys,
  placement = "below",
  children,
  ...buttonProps
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  tip: string;
  keys?: string[];
  placement?: "below" | "right" | "left";
  children: ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const tipId = useId();

  const show = (delay: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const rect = ref.current?.getBoundingClientRect();
      if (!rect) return;
      if (placement === "right") setPosition({ left: rect.right + 8, top: rect.top + rect.height / 2 });
      else if (placement === "left") setPosition({ left: rect.left - 8, top: rect.top + rect.height / 2 });
      else setPosition({ left: rect.left + rect.width / 2, top: rect.bottom + 8 });
    }, delay);
  };

  const hide = () => {
    window.clearTimeout(timer.current);
    setPosition(null);
  };

  useEffect(() => () => window.clearTimeout(timer.current), []);

  // Keep the tooltip on screen: buttons at the window edge would otherwise push half of it off.
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!tip || !position) return;
    const rect = tip.getBoundingClientRect();
    const margin = 8;
    let shift = 0;
    if (rect.right > window.innerWidth - margin) shift = window.innerWidth - margin - rect.right;
    if (rect.left + shift < margin) shift = margin - rect.left;
    if (shift) tip.style.left = `${position.left + shift}px`;
  }, [position]);

  useEffect(() => {
    if (!position) return undefined;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && hide();
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", hide, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", hide, true);
    };
  }, [position]);

  return (
    <>
      <button
        type="button"
        {...buttonProps}
        ref={ref}
        aria-describedby={position ? tipId : undefined}
        aria-keyshortcuts={keys ? ariaShortcut(keys) : undefined}
        onMouseEnter={(event) => {
          show(SHOW_DELAY_MS);
          buttonProps.onMouseEnter?.(event);
        }}
        onMouseLeave={(event) => {
          hide();
          buttonProps.onMouseLeave?.(event);
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) show(0);
          buttonProps.onFocus?.(event);
        }}
        onBlur={(event) => {
          hide();
          buttonProps.onBlur?.(event);
        }}
        onClick={(event) => {
          // The button's meaning usually flips on click (hide ↔ show), so drop the stale tip.
          hide();
          buttonProps.onClick?.(event);
        }}
      >
        {children}
      </button>
      {position && createPortal(
        <div
          ref={tipRef}
          id={tipId}
          role="tooltip"
          className={`tip tip-${placement}`}
          style={{ left: position.left, top: position.top }}
        >
          <span>{tip}</span>
          {keys && (
            <span className="tip-keys">
              {keys.map((key) => <kbd key={key}>{KEY_LABELS[key] ?? key}</kbd>)}
            </span>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
