import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { X } from "@phosphor-icons/react";

/**
 * App-styled replacements for window.alert / confirm / prompt. Call them from anywhere; they
 * return promises, and the single <DialogHost /> renders whichever one is open.
 */

interface BaseOptions {
  title: string;
  message?: string;
  /** Red confirm button for actions that delete or remove something. */
  danger?: boolean;
}

export interface ConfirmOptions extends BaseOptions {
  confirmLabel?: string;
  cancelLabel?: string;
}

export interface PromptOptions extends BaseOptions {
  label: string;
  initialValue?: string;
  confirmLabel?: string;
  maxLength?: number;
}

type Request =
  | { kind: "alert"; options: BaseOptions & { confirmLabel?: string }; resolve: (value: void) => void }
  | { kind: "confirm"; options: ConfirmOptions; resolve: (value: boolean) => void }
  | { kind: "prompt"; options: PromptOptions; resolve: (value: string | null) => void };

let queue: (Request & { id: number })[] = [];
let nextId = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

function enqueue(request: Request) {
  queue = [...queue, { ...request, id: ++nextId }];
  emit();
}

function settle() {
  queue = queue.slice(1);
  emit();
}

export const dialogs = {
  alert: (options: BaseOptions & { confirmLabel?: string }) =>
    new Promise<void>((resolve) => enqueue({ kind: "alert", options, resolve })),
  confirm: (options: ConfirmOptions) =>
    new Promise<boolean>((resolve) => enqueue({ kind: "confirm", options, resolve })),
  prompt: (options: PromptOptions) =>
    new Promise<string | null>((resolve) => enqueue({ kind: "prompt", options, resolve })),
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function DialogHost() {
  const current = useSyncExternalStore(subscribe, () => queue[0] ?? null);
  if (!current) return null;
  // Keyed so each request starts with fresh state and focus.
  return <DialogView key={current.id} request={current} />;
}

function DialogView({ request }: { request: Request }) {
  const { options } = request;
  const [value, setValue] = useState(request.kind === "prompt" ? request.options.initialValue ?? "" : "");
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const finish = (confirmed: boolean) => {
    if (request.kind === "alert") request.resolve();
    else if (request.kind === "confirm") request.resolve(confirmed);
    else request.resolve(confirmed ? value.trim() || null : null);
    settle();
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    // Dangerous confirmations start on Cancel so a stray Enter cannot delete anything.
    if (request.kind === "prompt") inputRef.current?.select();
    else if (request.kind === "confirm" && options.danger) cancelRef.current?.focus();
    else confirmRef.current?.focus();

    // Capture phase, so Escape closes only this dialog and never the editor or a dialog beneath it.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        finishRef.current(false);
      } else if (event.key === "Tab") {
        const focusable = [...document.querySelectorAll<HTMLElement>(".app-dialog input, .app-dialog button")];
        const index = focusable.indexOf(document.activeElement as HTMLElement);
        const next = event.shiftKey ? index - 1 : index + 1;
        if (next < 0 || next >= focusable.length) {
          event.preventDefault();
          focusable[(next + focusable.length) % focusable.length]?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      previous?.focus?.();
    };
  }, [options.danger, request.kind]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (request.kind === "prompt" && !value.trim()) return;
    finish(true);
  };

  const confirmLabel = (options as { confirmLabel?: string }).confirmLabel ?? (request.kind === "alert" ? "OK" : "Confirm");
  const cancelLabel = request.kind === "confirm" ? request.options.cancelLabel ?? "Cancel" : "Cancel";

  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && request.kind !== "alert") finish(false);
    }}>
      <form
        className={`app-dialog ${options.danger ? "danger" : ""}`}
        role={request.kind === "alert" ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby="app-dialog-title"
        aria-describedby={options.message ? "app-dialog-message" : undefined}
        onSubmit={submit}
      >
        <header>
          <h2 id="app-dialog-title">{options.title}</h2>
          {request.kind !== "alert" && (
            <button type="button" className="collapse-button" onClick={() => finish(false)} aria-label="Close"><X /></button>
          )}
        </header>
        {(options.message || request.kind === "prompt") && (
          <div className="app-dialog-body">
            {options.message && <p id="app-dialog-message">{options.message}</p>}
            {request.kind === "prompt" && (
              <label>
                <span>{request.options.label}</span>
                <input
                  ref={inputRef}
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  maxLength={request.options.maxLength ?? 120}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
            )}
          </div>
        )}
        <footer>
          {request.kind !== "alert" && (
            <button ref={cancelRef} type="button" className="text-button" onClick={() => finish(false)}>{cancelLabel}</button>
          )}
          <button
            ref={confirmRef}
            type="submit"
            className={`solid-button ${options.danger ? "danger" : ""}`}
            disabled={request.kind === "prompt" && !value.trim()}
          >
            {confirmLabel}
          </button>
        </footer>
      </form>
    </div>
  );
}
