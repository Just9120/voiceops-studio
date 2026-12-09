import { useEffect, useRef, useState } from "react";

export function CollectionPagination({
  count,
  hasMore,
  loading = false,
  disabled = false,
  failure = "",
  targetId,
  label,
  retryLabel = "Повторить загрузку",
  endLabel = "Больше записей нет.",
  loadingLabel = "Загружаем…",
  onLoad,
}: {
  count: number;
  hasMore: boolean;
  loading?: boolean;
  disabled?: boolean;
  failure?: string;
  targetId: string;
  label: string;
  retryLabel?: string;
  endLabel?: string;
  loadingLabel?: string;
  onLoad: () => void;
}) {
  const [request, setRequest] = useState<{ count: number; trigger: HTMLButtonElement } | null>(null);
  const [message, setMessage] = useState("");
  const statusRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (!request || loading) return;
    setRequest(null);
    if (failure) return;
    setMessage(`Добавлено записей: ${Math.max(0, count - request.count)}.`);
    if (!hasMore && (document.activeElement === request.trigger || document.activeElement === document.body)) {
      (document.getElementById(targetId) ?? statusRef.current)?.focus();
    }
  }, [count, failure, hasMore, loading, request, targetId]);

  if (!hasMore && count === 0 && !request && !failure && !message) return null;

  return (
    <div className="collection-pagination">
      {failure && <p role="alert" className="error">{failure}</p>}
      <p ref={statusRef} tabIndex={-1} role={hasMore || request || message ? "status" : undefined} className={hasMore ? "visually-hidden" : "muted"}>
        {message}{!hasMore && count > 0 && <>{message && " "}{endLabel}</>}
      </p>
      {(hasMore || loading) && (
        <button type="button" className="secondary" disabled={disabled && !loading} aria-disabled={loading || disabled}
          onClick={(event) => {
            if (loading || disabled || request) return;
            setRequest({ count, trigger: event.currentTarget });
            setMessage("");
            onLoad();
          }}>
          {loading ? loadingLabel : failure ? retryLabel : label}
        </button>
      )}
    </div>
  );
}
