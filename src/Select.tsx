import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { CaretDown, Check } from "@phosphor-icons/react";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  /** Optional second line, e.g. what the choice means. */
  hint?: string;
}

/**
 * A listbox dropdown in the app's flat style, replacing the browser's native <select>.
 * The menu is positioned with `fixed` so scrolling dialogs never clip it.
 */
export function Select<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  className = "",
}: {
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<{ left: number; top: number; minWidth: number; maxHeight: number; above: boolean } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const selected = options[selectedIndex];

  const open = () => {
    if (disabled) return;
    setActive(selectedIndex);
    setIsOpen(true);
  };

  const close = (refocus = true) => {
    setIsOpen(false);
    setPosition(null);
    if (refocus) buttonRef.current?.focus();
  };

  const choose = (index: number) => {
    const option = options[index];
    close();
    if (option && option.value !== value) onChange(option.value);
  };

  useLayoutEffect(() => {
    if (!isOpen || !buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - 8;
    const above = rect.top - 8;
    const openAbove = below < 160 && above > below;
    setPosition({
      left: Math.min(rect.left, window.innerWidth - Math.max(rect.width, 200) - 8),
      top: openAbove ? rect.top - 4 : rect.bottom + 4,
      minWidth: rect.width,
      maxHeight: Math.max(120, openAbove ? above : below),
      above: openAbove,
    });
  }, [isOpen]);

  // Focus the menu once it is positioned: it is hidden for its first frame and hidden elements cannot
  // take focus. preventScroll keeps the surrounding dialog from scrolling (which would close the menu).
  useEffect(() => {
    if (isOpen && position && document.activeElement !== listRef.current) listRef.current?.focus({ preventScroll: true });
  }, [isOpen, position]);

  useEffect(() => {
    if (!isOpen) return undefined;
    // Like a native dropdown, a click outside only closes the menu: it is swallowed so it cannot
    // also close the dialog behind it or act on whatever was underneath.
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (listRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      const swallow = (follow: Event) => {
        follow.preventDefault();
        follow.stopPropagation();
      };
      window.addEventListener("mousedown", swallow, { capture: true, once: true });
      window.addEventListener("click", swallow, { capture: true, once: true });
      // If no click follows (e.g. a drag), stop swallowing after this gesture.
      window.setTimeout(() => {
        window.removeEventListener("mousedown", swallow, { capture: true });
        window.removeEventListener("click", swallow, { capture: true });
      }, 600);
      close(false);
    };
    // The menu is fixed in place, so close it rather than let it drift from its button.
    const onMove = (event: Event) => {
      if (!listRef.current?.contains(event.target as Node)) close(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [isOpen]);

  // Keep the highlighted option visible by scrolling only the menu itself (scrollIntoView would also
  // scroll every scrollable ancestor).
  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    if (!list || !item) return;
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  }, [active, isOpen, position]);

  const onButtonKeyDown = (event: KeyboardEvent) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      open();
    }
  };

  const onListKeyDown = (event: KeyboardEvent) => {
    // Keep keys inside the menu: Escape closes the menu, not the dialog around it.
    event.stopPropagation();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => Math.min(options.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 1));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActive(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActive(options.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(active);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.nativeEvent.stopImmediatePropagation();
      close();
    } else if (event.key === "Tab") {
      close(false);
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`select-button ${isOpen ? "open" : ""} ${className}`}
        onClick={() => (isOpen ? close() : open())}
        onKeyDown={onButtonKeyDown}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
      >
        <span>{selected?.label}</span>
        <CaretDown aria-hidden="true" />
      </button>
      {isOpen && (
        <ul
          ref={listRef}
          id={listId}
          className="select-menu"
          role="listbox"
          tabIndex={-1}
          aria-label={ariaLabel}
          aria-activedescendant={`${listId}-${active}`}
          onKeyDown={onListKeyDown}
          style={position ? {
            left: position.left,
            top: position.top,
            minWidth: position.minWidth,
            maxHeight: position.maxHeight,
            transform: position.above ? "translateY(-100%)" : undefined,
          } : { visibility: "hidden" }}
        >
          {options.map((option, index) => (
            <li
              key={option.value}
              id={`${listId}-${index}`}
              data-index={index}
              role="option"
              aria-selected={option.value === value}
              className={index === active ? "active" : ""}
              onPointerEnter={() => setActive(index)}
              onClick={() => choose(index)}
            >
              <span className="select-check">{option.value === value && <Check />}</span>
              <span className="select-label">
                <strong>{option.label}</strong>
                {option.hint && <small>{option.hint}</small>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
