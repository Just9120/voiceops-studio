import { useEffect, useLayoutEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isSafeDisplayUrl } from "./resourceLinks";

export type ActionMenuItem = {
  id: string;
  label: string;
  onSelect?: () => void;
  href?: string;
  disabled?: boolean;
  danger?: boolean;
};

export function ActionMenu({ label, title, items, disabled = false }: {
  label: string;
  title?: string;
  items: ActionMenuItem[];
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const [above, setAbove] = useState(false);
  const [mobile, setMobile] = useState(() => window.matchMedia?.("(max-width: 620px)").matches ?? false);
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const floating = Boolean(title) || mobile;
  const positioned = !floating || mobile || position !== null;
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const lastOnOpen = useRef(false);
  useEffect(() => {
    const query = window.matchMedia?.("(max-width: 620px)");
    if (!query) return;
    const update = () => setMobile(query.matches);
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);
  const show = (focusLast = false) => {
    lastOnOpen.current = focusLast;
    const edge = trigger.current?.getBoundingClientRect().right ?? 0;
    setAlignLeft(edge < Math.min(title ? 360 : 280, window.innerWidth - 32) + 8);
    setPosition(null);
    setOpen(true);
  };
  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current) return;
    if (mobile) return;
    if (floating) {
      const updatePosition = () => {
        if (!menu.current || !trigger.current) return;
        const anchor = trigger.current.getBoundingClientRect();
        if (anchor.bottom <= 0 || anchor.top >= window.innerHeight) {
          setOpen(false);
          return;
        }
        const { width } = menu.current.getBoundingClientRect();
        const contentHeight = menu.current.scrollHeight + 2;
        const below = window.innerHeight - anchor.bottom - 12;
        const spaceAbove = anchor.top - 12;
        const aboveAnchor = contentHeight > below && spaceAbove > below;
        const maxHeight = Math.max(44, aboveAnchor ? spaceAbove : below);
        const top = aboveAnchor ? Math.max(8, anchor.top - Math.min(contentHeight, maxHeight) - 4) : anchor.bottom + 4;
        const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
        setPosition(current => current?.top === top && current.left === left && current.maxHeight === maxHeight
          ? current : { top, left, maxHeight });
      };
      updatePosition();
      window.addEventListener("resize", updatePosition);
      window.addEventListener("scroll", updatePosition, true);
      return () => {
        window.removeEventListener("resize", updatePosition);
        window.removeEventListener("scroll", updatePosition, true);
      };
    }
    const triggerBounds = trigger.current.getBoundingClientRect();
    const height = menu.current.getBoundingClientRect().height;
    setAbove(window.innerHeight - triggerBounds.bottom < height + 8 && triggerBounds.top > height + 8);
  }, [open, disabled, items, floating, mobile]);
  useEffect(() => {
    if (!open || disabled || !positioned) return;
    const entries = menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)');
    if (entries?.length) entries[lastOnOpen.current ? entries.length - 1 : 0]?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, disabled, positioned]);
  const menuContent = open && !disabled && (
    <div id={id} className="action-menu-items" data-titled={title ? true : undefined} data-floating={floating || undefined}
      style={mobile ? { position: "fixed", top: "auto", bottom: 0, left: ".5rem", right: ".5rem", width: "auto" }
        : floating ? { position: "fixed", right: "auto", ...position, visibility: position ? "visible" : "hidden" }
        : { ...(alignLeft ? { left: 0, right: "auto" } : {}), ...(above ? { top: "auto", bottom: "calc(100% + .25rem)" } : {}) }}
      role="menu" aria-label={label} ref={menu}
      onKeyDown={(event) => {
        if (event.key === "Tab") { close(true); return; }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); return; }
        const entries = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []);
        const index = entries.indexOf(document.activeElement as HTMLElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
          : event.key === "ArrowDown" ? (index + 1) % entries.length
          : event.key === "ArrowUp" ? (index - 1 + entries.length) % entries.length : null;
        if (next !== null) { event.preventDefault(); entries[next]?.focus(); }
      }}>
      {title && <p className="action-menu-title" aria-hidden="true">{title}</p>}
      {items.map((item) => {
        const className = item.danger ? "action-menu-danger" : undefined;
        if (item.href && isSafeDisplayUrl(item.href) && !item.disabled) return <a key={item.id} role="menuitem" aria-label={item.label} tabIndex={-1}
          className={className} href={item.href} target="_blank" rel="noopener noreferrer" onClick={() => close(true)}>{item.label} ↗</a>;
        return <button key={item.id} type="button" role="menuitem" tabIndex={-1} className={className}
          disabled={item.disabled || Boolean(item.href)} onClick={() => { close(true); item.onSelect?.(); }}>{item.label}</button>;
      })}
      {(title || mobile) && <button type="button" role="menuitem" tabIndex={-1} onClick={() => close(true)}>{title ? "Закрыть" : "Закрыть меню"}</button>}
    </div>
  );
  return <div className="action-menu" ref={root} onBlur={(event) => {
    const next = event.relatedTarget;
    if (next && !event.currentTarget.contains(next) && !menu.current?.contains(next)) setOpen(false);
  }}>
    <button ref={trigger} type="button" className="secondary action-menu-trigger"
      aria-label={label} aria-haspopup="menu" aria-expanded={open && !disabled} aria-controls={open && !disabled ? id : undefined}
      disabled={disabled} onClick={() => open ? close(true) : show()}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault(); show(event.key === "ArrowUp");
        }
      }}><span className="action-menu-icon" aria-hidden="true" /></button>
    {floating && menuContent ? createPortal(menuContent, document.body) : menuContent}
  </div>;
}
