import { useEffect, useRef, useState } from "react";
import { mutateWithCsrfRetry } from "./apiClient";
import { ActionMenu } from "./ActionMenu";
import { ConfirmClearDialog } from "./ConfirmClearDialog";
import { CompanionDownloadLink, CompanionRelease, type CompanionInstaller } from "./CompanionRelease";
import { LocalDeviceEnrollment } from "./LocalDeviceEnrollment";
import { LocalModelCatalog } from "./LocalModelCatalog";
import { ObsImportBindings } from "./ObsImportBindings";
import { runBoundedRequest } from "./jobMutationRequest";
import { localDeviceReady, localDeviceStatus, localExecutionFailure, parseLocalDevice, useLocalExecutionDevices, type LocalExecutionDevice, type LocalTranscriptionSelection } from "./localExecutionContracts";

type DeviceScreen = { kind: "device"; id: string } | { kind: "installer"; release: CompanionInstaller; requested: boolean };

export function LocalExecutionPanel({ csrf, onCsrf, onBack, onUseModel }: {
  csrf: string; onCsrf: (value: string) => void; onBack?: () => void;
  onUseModel?: (selection: LocalTranscriptionSelection) => void;
}) {
  const enrollmentId = /^#local-enrollment=([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(window.location.hash)?.[1];
  const devices = useLocalExecutionDevices();
  const [label, setLabel] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [secret, setSecret] = useState<{ label: string; token: string } | null>(null);
  const [attempt, setAttempt] = useState<{ label: string; creation_key: string } | null>(null);
  const [confirm, setConfirm] = useState<{ row: LocalExecutionDevice; action: "rotate" | "revoke" } | null>(null);
  const [confirmError, setConfirmError] = useState("");
  const [screen, setScreen] = useState<DeviceScreen | null>(null);
  const [modelTitle, setModelTitle] = useState<string | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [installerRelease, setInstallerRelease] = useState<CompanionInstaller | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const visitedScreen = useRef(false);
  const visitedCatalog = useRef(false);
  const busy = useRef(false);
  const alive = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (modelTitle || (catalogOpen && !visitedCatalog.current)) {
      if (window.scrollY !== 0) window.scrollTo(0, 0);
      heading.current?.focus({ preventScroll: true });
    } else if (screen || (!catalogOpen && visitedScreen.current)) {
      heading.current?.focus();
    }
    visitedScreen.current = Boolean(screen || catalogOpen);
    visitedCatalog.current = catalogOpen;
  }, [modelTitle, screen, catalogOpen]);

  async function apply(action: "pair" | "rotate" | "revoke", row?: LocalExecutionDevice) {
    if (busy.current) return;
    busy.current = true; setPending(true); setMessage(""); setConfirmError(""); setSecret(null);
    const pairing = action === "pair" ? attempt ?? { label: label.trim(), creation_key: crypto.randomUUID() } : null;
    if (pairing) setAttempt(pairing);
    try {
      const path = "/local-execution/devices" + (row ? `/${row.id}/${action}` : "");
      const body = pairing ?? { expected_revision: row!.credential_revision };
      const result = await runBoundedRequest(signal => mutateWithCsrfRetry<{
        device: unknown; pairing_token?: string | null;
      }>(path, csrf, onCsrf, { method: "POST", body: JSON.stringify(body), signal }));
      if (result.status !== "completed" || !parseLocalDevice(result.value.device)) throw new Error("local_mutation_unconfirmed");
      if (action !== "revoke" && result.value.pairing_token !== null &&
        (typeof result.value.pairing_token !== "string" || !/^vs-local\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(result.value.pairing_token))) throw new Error("invalid_pairing_token");
      if (!alive.current) return;
      setConfirm(null);
      if (pairing) { setAttempt(null); setLabel(""); }
      if (result.value.pairing_token) setSecret({ label: parseLocalDevice(result.value.device)!.label, token: result.value.pairing_token });
      setMessage(action === "revoke" ? "Доступ компьютера отозван. Файлы и готовые результаты сохранены."
        : result.value.pairing_token ? "Ключ создан. Введите его в обработчик на своём компьютере."
        : "Этот компьютер уже подключён. Ключ повторно не выдаётся: выберите «Заменить ключ», если первый ответ был потерян.");
      window.dispatchEvent(new Event("studio:local-devices-changed"));
      await devices.refresh();
    } catch (error) {
      if (alive.current) {
        const explanation = localExecutionFailure(error);
        setMessage(explanation); if (row) setConfirmError(explanation);
        await devices.refresh();
      }
    } finally {
      busy.current = false; if (alive.current) setPending(false);
    }
  }
  const installer = <CompanionRelease
    onShowDetails={onBack ? (release) => setScreen({ kind: "installer", release, requested: false }) : undefined}
    onReleaseChange={onBack ? setInstallerRelease : undefined}
  />;
  const catalog = <LocalModelCatalog devices={devices.items} csrf={csrf} onCsrf={onCsrf} onUseModel={onUseModel}
    standalone={Boolean(onBack)} onModelScreenChange={onBack ? setModelTitle : undefined} />;
  const computerList = <article className="card companion-device-card" aria-labelledby="local-execution-title">
    {onBack ? <h2 id="local-execution-title">Компьютеры</h2>
      : <h3 id="local-execution-title">Локальные модели на Windows</h3>}
    {enrollmentId && <LocalDeviceEnrollment key={enrollmentId} requestId={enrollmentId} csrf={csrf} onCsrf={onCsrf} />}
    {!onBack && <>{installer}<ObsImportBindings csrf={csrf} onCsrf={onCsrf} />{catalog}</>}
    {devices.error && <p role="alert" className="notice">{devices.error}</p>}
    {!devices.loading && !devices.error && devices.items.length === 0 && <p>Компьютеры ещё не подключены.</p>}
    <ul className="local-device-list">{devices.items.map(row => <li key={row.id} className="split">
      {onBack
        ? <button type="button" className="companion-device-entry settings-landing-entry" data-ready={localDeviceReady(row) || undefined}
          aria-label={`Открыть состояние компьютера ${row.label}`} onClick={() => setScreen({ kind: "device", id: row.id })}>
          <strong>{row.label}</strong>
          <small>{localDeviceStatus(row)}</small>
          <span className="settings-entry-arrow" aria-hidden="true" />
        </button>
        : <div><strong>{row.label}</strong>
          <p>{localDeviceStatus(row)}</p>{row.last_seen_at && <small className="muted">На связи: {new Date(row.last_seen_at).toLocaleString("ru-RU")}</small>}
        </div>}
      <ActionMenu label={`Действия компьютера ${row.label}`} disabled={pending} items={[
        { id: "rotate", label: "Заменить ключ", onSelect: () => { setConfirmError(""); setConfirm({ row, action: "rotate" }); } },
        { id: "revoke", label: "Отозвать доступ", danger: true, onSelect: () => { setConfirmError(""); setConfirm({ row, action: "revoke" }); } },
      ]} />
    </li>)}</ul>
    <div className="actions"><button type="button" disabled={devices.loading || pending} onClick={() => void devices.refresh()}>{devices.loading ? "Обновляем компьютеры…" : "Обновить компьютеры"}</button></div>
    <details className="technical-details companion-device-help">
      <summary>Условия локальной расшифровки</summary>
    <p>Распознавание выполняется на выбранном Windows-компьютере. Обработчик должен быть запущен; Studio сохраняет результат и создаёт документ. Автоматического перехода на облачный сервис нет.</p>
    <p className="muted">Поддерживаются русский и английский языки. Nemotron обрабатывает записи или фрагменты до 60 минут, Parakeet — до 24 минут. Скорость зависит от компьютера.</p>
    </details>
    <details><summary>Ручная настройка существующего обработчика</summary>
      <ol><li>Подготовьте локальную модель и обработчик по инструкции <code>docs/runbooks/local-worker.md</code> в проекте.</li>
        <li>Введите название компьютера ниже и создайте ключ.</li>
        <li>На компьютере запустите <code>python scripts/voiceops_local_worker.py pair</code>. Ключ вводится скрыто в запрос обработчика.</li>
        <li>Запустите <code>python scripts/voiceops_local_worker.py run</code> и дождитесь статуса «Готов к работе».</li></ol>
      <p>Ключ даёт обработчику доступ только к назначенным ему задачам. Не передавайте его другим людям.</p>
      <form onSubmit={event => { event.preventDefault(); if (label.trim() || attempt) void apply("pair"); }}>
        <label>Название компьютера<input value={attempt?.label ?? label} disabled={pending || !!attempt} maxLength={80} autoComplete="off" onChange={event => setLabel(event.target.value)} placeholder="Например, домашний ПК" /></label>
        <div className="actions"><button type="submit" disabled={pending || (!attempt && (!label.trim() || devices.items.length >= 8))} aria-busy={pending || undefined}>{pending ? "Подтверждаем…" : attempt ? "Повторить тот же запрос подключения" : "Создать ключ для ручного подключения"}</button></div>
      </form>
    </details>
    {message && <p role="status" className="notice">{message}</p>}
    {secret && <section className="notice" aria-label="Одноразовый ключ компьютера">
      <p>Ключ для «{secret.label}» показывается только сейчас. После закрытия его нельзя прочитать повторно.</p>
      <label>Ключ подключения<input type="password" readOnly value={secret.token} autoComplete="off" spellCheck={false} /></label>
      <div className="actions"><button type="button" onClick={() => {
        void (async () => {
          try { await navigator.clipboard.writeText(secret.token); if (alive.current) setMessage("Ключ скопирован. Вставьте его в скрытый запрос обработчика."); }
          catch { if (alive.current) setMessage("Не удалось скопировать ключ. Выделите значение поля и скопируйте вручную."); }
        })();
      }}>Скопировать ключ</button><button type="button" onClick={() => setSecret(null)}>Скрыть ключ</button></div>
    </section>}
    {confirm && <ConfirmClearDialog title={confirm.action === "revoke" ? `Отозвать доступ «${confirm.row.label}»?` : `Заменить ключ «${confirm.row.label}»?`}
      description="Старый ключ перестанет работать. Незавершённое распознавание этого компьютера будет остановлено; принятые результаты и документы сохранятся. Для продолжения потребуется новый ключ и явный повтор задачи."
      confirmLabel={confirm.action === "revoke" ? "Отозвать доступ" : "Заменить ключ"} cancelLabel="Отмена" pending={pending} error={confirmError}
      onConfirm={() => void apply(confirm.action, confirm.row)} onCancel={() => setConfirm(null)} />}
  </article>;

  if (!onBack) return computerList;

  const selectedDevice = screen?.kind === "device" ? devices.items.find(row => row.id === screen.id) : undefined;
  const screenTitle = screen?.kind === "installer"
    ? screen.requested ? "Скачивание установщика" : "Сведения об установщике"
    : screen?.kind === "device" ? selectedDevice?.label ?? "Компьютер" : modelTitle ?? (catalogOpen ? "Каталог моделей" : "Windows Companion");
  return <section className="settings-landing companion-workspace">
    <header className="workspace-heading">
      <h1 className="page-title" tabIndex={-1} ref={heading}>{screenTitle}</h1>
      {screen?.kind === "installer" ? <p>Файл для Windows x64</p>
        : screen?.kind === "device" ? selectedDevice?.last_seen_at
          ? <p>Последняя связь <time dateTime={selectedDevice.last_seen_at}>{new Date(selectedDevice.last_seen_at).toLocaleString("ru-RU")}</time></p>
          : <p>Связь с компьютером ещё не подтверждена.</p>
        : modelTitle ? <p>Проверьте модель, версию и место на диске.</p>
        : catalogOpen ? <p>Выберите модель, которая подходит для этого компьютера.</p>
        : <p>Подключите компьютер, чтобы расшифровывать записи на нём.</p>}
      {!screen && !catalogOpen && <button type="button" className="text-link companion-back" onClick={onBack}>К настройкам</button>}
    </header>
    <div className="companion-list-layout" hidden={screen !== null || catalogOpen}>
      {computerList}
      {installer}
      <div className="companion-additional"><ObsImportBindings csrf={csrf} onCsrf={onCsrf} /></div>
    </div>
    <div className="companion-catalog-content" hidden={!catalogOpen || screen !== null}>
      {catalog}
    </div>
    {screen?.kind === "device" && <section className="card companion-focused-card">
      <h2>{selectedDevice ? localDeviceStatus(selectedDevice) : "Компьютер больше не в списке"}</h2>
      {selectedDevice && localDeviceStatus(selectedDevice) === "Компьютер не на связи" &&
        <p>Откройте Windows Companion на этом компьютере и проверьте его состояние в списке.</p>}
      {devices.error && <p role="alert" className="error">{devices.error}</p>}
    </section>}
    {screen?.kind === "installer" && <section className="card companion-focused-card">
      <h2>Информация о файле</h2>
      <dl className="companion-file-details">
        <div><dt>Версия</dt><dd>{screen.release.version}</dd></div>
        <div><dt>Размер</dt><dd>{Math.ceil(screen.release.bytes / 1048576)} МиБ</dd></div>
        <div><dt>SHA-256</dt><dd><code>{screen.release.sha256}</code></dd></div>
      </dl>
      <p className="notice"><strong>Установщик без цифровой подписи</strong><br />Сравните SHA‑256 скачанного файла со значением на этом экране. Запускайте файл только при совпадении.</p>
      {screen.requested && <p role="status">Скачивание запрошено. Проверьте список загрузок браузера.</p>}
    </section>}
    {!modelTitle && <footer className="workspace-action-bar">
      {screen ? <button type="button" className={screen.kind === "device" ? "primary" : "secondary"}
        onClick={() => { setScreen(null); if (screen.kind === "device") void devices.refresh(); }}>К списку компьютеров</button>
        : catalogOpen ? <button type="button" onClick={() => setCatalogOpen(false)}>К компьютерам</button>
          : <>
            <button type="button" className="secondary" onClick={() => setCatalogOpen(true)}>Каталог моделей</button>
            {installerRelease && <CompanionDownloadLink release={installerRelease}
              onRequest={() => setScreen({ kind: "installer", release: installerRelease, requested: true })} />}
          </>}
      {screen?.kind === "installer" && (screen.requested
        ? <button type="button" className="primary" onClick={() => setScreen({ ...screen, requested: false })}>К сведениям о файле</button>
        : <CompanionDownloadLink release={screen.release} onRequest={() => setScreen({ ...screen, requested: true })} />)}
    </footer>}
  </section>;
}
