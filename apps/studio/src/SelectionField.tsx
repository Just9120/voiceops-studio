import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { lockDocumentScroll } from "./documentScrollLock";

export type SelectionOption = { value: string; label: string; disabled?: boolean };

type SelectionFieldProps = {
  label: string;
  title?: string;
  options: readonly SelectionOption[];
  disabled?: boolean;
} & (
  { multiple?: false; value: string; onChange: (value: string) => void }
  | { multiple: true; value: string[]; onChange: (value: string[]) => void; emptyLabel: string }
);

export function SelectionField(props: SelectionFieldProps) {
  const { label, title = label, options, disabled = false } = props;
  const values = props.multiple ? props.value : [props.value];
  const [draft, setDraft] = useState<string[] | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const valueId = useId();
  const open = draft !== null;
  const emptyLabel = props.multiple ? props.emptyLabel : "Выберите вариант";
  const describe = (selection: string[]) => options.filter((option) => selection.includes(option.value))
    .map((option) => option.label).join(", ") || emptyLabel;

  useEffect(() => {
    if (!open || !dialog.current) return;
    const element = dialog.current;
    const previous = trigger.current;
    const unlock = lockDocumentScroll();
    if (element.showModal) element.showModal();
    else element.setAttribute("open", "");
    const initial = element.querySelector<HTMLButtonElement>('[aria-pressed="true"]:not(:disabled)')
      ?? element.querySelector<HTMLButtonElement>("button:not(:disabled)");
    initial?.focus();
    return () => {
      if (element.open && element.close) element.close();
      else element.removeAttribute("open");
      unlock();
      previous?.focus({ preventScroll: true });
    };
  }, [open]);

  const close = () => setDraft(null);
  const select = (value: string) => {
    if (!draft || !props.multiple) {
      setDraft([value]);
      return;
    }
    setDraft(draft.includes(value) ? draft.filter((id) => id !== value) : [...draft, value]);
  };
  const apply = () => {
    close();
    if (!draft || disabled) return;
    const permitted = draft.filter((value) => options.some((option) => option.value === value && !option.disabled));
    if (props.multiple) props.onChange(permitted);
    else if (permitted.length && permitted[0] !== props.value) props.onChange(permitted[0]);
  };
  return <div className="selection-field">
    <button type="button" className="secondary selection-trigger" aria-label={label}
      aria-haspopup="dialog" aria-expanded={open} aria-describedby={valueId} disabled={disabled} ref={trigger}
      onClick={() => setDraft(values)}>
      <span>{label}<strong id={valueId}>{describe(values)}</strong></span>
      <span className="selection-trigger-icon" aria-hidden="true" />
    </button>
    {draft && createPortal(
      <dialog ref={dialog} className="selection-dialog" aria-labelledby={titleId} data-studio-scroll-lock-allow
        onCancel={(event) => { event.preventDefault(); close(); }}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } }}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
        }}>
        <h2 id={titleId}>{title}</h2>
        <p>{describe(draft)}</p>
        <div className="selection-options" role="group" aria-labelledby={titleId}>
          {options.map((option) => <button key={option.value} type="button" className="secondary"
            aria-pressed={draft.includes(option.value)} disabled={disabled || option.disabled}
            onClick={() => select(option.value)}>{option.label}</button>)}
          {props.multiple && <button type="button" className="secondary" disabled={disabled}
            aria-pressed={draft.length === 0} onClick={() => setDraft([])}>{props.emptyLabel}</button>}
        </div>
        <button type="button" className="secondary selection-done" onClick={apply}>Готово</button>
      </dialog>,
      document.body,
    )}
  </div>;
}
