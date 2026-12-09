import { formatDurationLimit } from "./formatters";
import { longMediaProviderLabel, type LongMediaPreflight } from "./longMediaPreflight";

function formatSelectedDuration(seconds: number) {
  const wholeSeconds = Math.round(seconds);
  const hours = Math.floor(wholeSeconds / 3600);
  const remaining = wholeSeconds % 3600;
  if (hours === 0 || remaining === 0) return formatDurationLimit(wholeSeconds);
  const minutes = Math.floor(remaining / 60);
  return [`${hours} ч`, minutes > 0 && `${minutes} мин`, remaining % 60 > 0 && `${remaining % 60} сек`]
    .filter(Boolean).join(" ");
}

export function LongMediaConfirmation({ quote, warningSeconds, pending, stale, onBack, onConfirm }: {
  quote: LongMediaPreflight;
  warningSeconds: number;
  pending: boolean;
  stale: boolean;
  onBack: () => void;
  onConfirm: () => Promise<void>;
}) {
  const cost = quote.nominal_cost === null ? "Неизвестен"
    : `${Number(quote.nominal_cost).toLocaleString("ru-RU", { maximumFractionDigits: 6 })} ${quote.currency}`;
  return (
    <section className="batch-decision" aria-labelledby="long-media-title" aria-busy={pending}>
      <div className="card batch-decision-card">
        <h2 id="long-media-title">Подтверждение запуска</h2>
        <dl>
          <div>
            <dt>Длительность выбранного интервала</dt>
            <dd>{formatSelectedDuration(quote.selected_duration_seconds)}</dd>
          </div>
          <div>
            <dt>Вид расхода</dt>
            <dd>Облачное распознавание · {longMediaProviderLabel(quote.provider)}</dd>
          </div>
          <div>
            <dt>Оценка по тарифу</dt>
            <dd>{cost}</dd>
          </div>
        </dl>
        <aside className="batch-decision-warning">
          <strong>Требуется отдельное согласие</strong>
          <p>Порог подтверждения для записи — {formatSelectedDuration(warningSeconds)}. Лимит источника после подготовки — {formatSelectedDuration(quote.maximum_seconds_per_source)}.</p>
          {quote.nominal_cost === null
            ? <p>Стоимость пока неизвестна. Выберите другой сервис или проверьте позже.</p>
            : <p>Номинальная оценка по тарифу {quote.rate_per_hour} {quote.currency}/ч от {quote.effective_date}. Фактическое списание зависит от подписки и лимита у сервиса.</p>}
          {quote.additional_source_count > 0 &&
            <p>Других исходников в задаче: {quote.additional_source_count}. Их длительность и расход ещё не определены.</p>}
        </aside>
        {stale && !pending && <p role="alert" className="error">Данные задачи изменились. Вернитесь к задаче и проверьте актуальную оценку.</p>}
      </div>
      <footer className="composer-footer batch-decision-actions">
        <button type="button" className="secondary" disabled={pending} onClick={onBack}>Назад</button>
        <button type="button" className="primary" disabled={pending || stale} onClick={() => void onConfirm()}>
          {pending ? "Запускаем…" : "Подтвердить и запустить"}
        </button>
      </footer>
    </section>
  );
}
