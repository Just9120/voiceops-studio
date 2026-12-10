import { CollectionPagination } from "./CollectionPagination";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ApiError, mutateWithCsrfRetry } from "./apiClient";
import { lockDocumentScroll } from "./documentScrollLock";
import { collectDiskFolderPreview, isDiskMedia, type DiskFolderPreview } from "./yandexFolderPreview";

export type DiskResource = {
  path: string; name: string; is_folder: boolean; fingerprint: string;
  mime_type: string | null; size_bytes: number | null; modified: string | null;
};
export type DiskSelection = DiskResource & { id: string };
type Page = { folder: DiskResource; items: DiskResource[]; next_offset: number | null };
export type DiskPickerMode = "sources" | "source-folder" | "output-folder";
export type DiskPickerResult = { resources: DiskSelection[]; folder: DiskSelection | null } | null;
type Props = {
  mode: DiskPickerMode; csrf: string; onCsrf: (value: string) => void;
  onFinish: (result: DiskPickerResult) => void;
};

export function diskDisplayPath(path: string) {
  const segments = path.slice("disk:/".length).split("/").filter(Boolean);
  return ["Мой диск", ...segments].join(" › ");
}

function parseResource(value: unknown): DiskResource | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.path !== "string" || !row.path.startsWith("disk:/") || row.path.length > 4096 ||
      typeof row.name !== "string" || !row.name || row.name.length > 512 || typeof row.is_folder !== "boolean" ||
      typeof row.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(row.fingerprint) ||
      (row.mime_type !== null && typeof row.mime_type !== "string") ||
      (row.size_bytes !== null && (typeof row.size_bytes !== "number" || !Number.isSafeInteger(row.size_bytes) || row.size_bytes < 0)) ||
      (row.modified !== null && typeof row.modified !== "string")) return null;
  return row as DiskResource;
}

function parsePage(value: unknown): Page {
  if (!value || typeof value !== "object") throw new Error("invalid_disk_page");
  const raw = value as Record<string, unknown>;
  const folder = parseResource(raw.folder);
  if (!folder?.is_folder || !Array.isArray(raw.items) || raw.items.length > 100 ||
      (raw.next_offset !== null && (typeof raw.next_offset !== "number" || !Number.isInteger(raw.next_offset) || raw.next_offset < 1))) {
    throw new Error("invalid_disk_page");
  }
  const items = raw.items.map(parseResource);
  if (items.some((item) => !item) || new Set(items.map((item) => item!.path)).size !== items.length) throw new Error("invalid_disk_page");
  return { folder, items: items as DiskResource[], next_offset: raw.next_offset as number | null };
}

export function diskFailureMessage(error: unknown) {
  const detail = error instanceof ApiError && error.data && typeof error.data === "object"
    ? (error.data as { detail?: { reason?: string } }).detail : null;
  const reason = detail && typeof detail === "object" ? detail.reason : "";
  if (reason === "recent_reauthentication_required") return "Подтвердите личность в разделе «Аккаунт» и повторите действие.";
  if (reason === "yandex_disk_configuration_unavailable") return "Подключение Яндекс Диска ещё не настроено администратором.";
  if (reason === "yandex_disk_reauthorization_required" || reason === "yandex_disk_authentication_rejected") return "Восстановите подключение Яндекс Диска в настройках.";
  if (reason === "yandex_disk_resource_changed") return "Файл или папка изменились на Диске. Обновите список и выберите заново.";
  if (reason === "yandex_disk_permission_denied") return "Нет доступа к выбранному файлу или папке. Проверьте подключение Диска.";
  if (reason === "yandex_disk_quota_exceeded") return "На Яндекс Диске недостаточно места. Освободите место и повторите сохранение.";
  return "Не удалось выполнить действие с Яндекс Диском. Проверьте подключение и повторите попытку.";
}

export function YandexDiskPicker({ mode, csrf, onCsrf, onFinish }: Props) {
  const titleId = useId();
  const dialog = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const selectedSummary = useRef<HTMLElement>(null);
  const currentRequest = useRef<AbortController | null>(null);
  const requestVersion = useRef(0);
  const alive = useRef(true);
  const [path, setPath] = useState("disk:/");
  const [sort, setSort] = useState("name");
  const [reload, setReload] = useState(0);
  const [search, setSearch] = useState("");
  const [returnQuery, setReturnQuery] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [pageFailure, setPageFailure] = useState("");
  const [selection, setSelection] = useState(new Map<string, DiskResource>());
  const [folderPreview, setFolderPreview] = useState<DiskFolderPreview | null>(null);
  const options = useRef({ csrf, onCsrf });
  options.current.onCsrf = onCsrf;
  useEffect(() => { options.current.csrf = csrf; }, [csrf]);

  useEffect(() => {
    alive.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const unlock = lockDocumentScroll();
    close.current?.focus();
    return () => {
      alive.current = false;
      currentRequest.current?.abort();
      unlock();
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  async function post(url: string, payload: unknown, signal: AbortSignal) {
    return mutateWithCsrfRetry<unknown>(url, options.current.csrf, (value) => {
      options.current.csrf = value;
      options.current.onCsrf(value);
    },
      { method: "POST", body: JSON.stringify(payload), signal });
  }

  useEffect(() => {
    const controller = new AbortController();
    currentRequest.current?.abort();
    currentRequest.current = controller;
    const version = ++requestVersion.current;
    const timeout = setTimeout(() => controller.abort(), 20_000);
    setBusy(true); setPage(null); setError(""); setPageFailure(""); setFolderPreview(null);
    void post("/yandex/resources/list", { path, sort, folders_only: mode === "output-folder" }, controller.signal)
      .then(parsePage).then((result) => {
        if (alive.current && version === requestVersion.current) setPage(result);
      }).catch((err) => {
        if (alive.current && version === requestVersion.current) setError(diskFailureMessage(err));
      }).finally(() => {
        clearTimeout(timeout);
        if (alive.current && version === requestVersion.current) setBusy(false);
      });
    return () => { controller.abort(); clearTimeout(timeout); };
    // Credentials are kept in a ref so CSRF refresh does not restart navigation.
  }, [path, sort, mode, reload]);

  async function loadMore() {
    if (!page || page.next_offset === null || busy || pending) return;
    const controller = new AbortController();
    currentRequest.current = controller;
    const timeout = setTimeout(() => controller.abort(), 20_000);
    const version = requestVersion.current;
    const offset = page.next_offset;
    setBusy(true); setError(""); setPageFailure("");
    try {
      const next = parsePage(await post("/yandex/resources/list", { path, sort, offset, folders_only: mode === "output-folder" }, controller.signal));
      if (next.folder.fingerprint !== page.folder.fingerprint || next.folder.modified !== page.folder.modified || (next.next_offset !== null && next.next_offset <= offset)) throw new Error("changed_disk_page");
      if (alive.current && version === requestVersion.current) setPage((previous) => previous ? {
        ...next, items: [...new Map([...previous.items, ...next.items].map((item) => [item.path, item])).values()],
      } : next);
    } catch (err) {
      if (alive.current && version === requestVersion.current) setPageFailure(diskFailureMessage(err));
    } finally {
      clearTimeout(timeout);
      if (alive.current && version === requestVersion.current) setBusy(false);
    }
  }

  async function confirm() {
    if (!page || pending || busy) return;
    const controller = new AbortController();
    currentRequest.current = controller;
    const timeout = setTimeout(() => controller.abort(), 60_000);
    setPending(true); setError("");
    try {
      let items = [...selection.values()];
      if (mode === "source-folder") {
        const preview = await collectDiskFolderPreview(page.folder, async (folderPath, offset) =>
          parsePage(await post("/yandex/resources/list", { path: folderPath, sort, ...(offset === null ? {} : { offset }) }, controller.signal)), controller.signal);
        if (!alive.current || controller.signal.aborted) return;
        if (!folderPreview || folderPreview.signature !== preview.signature) {
          setFolderPreview(preview);
          if (folderPreview) setError("Состав папки изменился. Проверьте новый список и подтвердите ещё раз; ничего не добавлено.");
          return;
        }
        items = preview.resources;
      }
      async function select(item: DiskResource): Promise<DiskSelection> {
        const raw = await post("/yandex/resources/select", { path: item.path, fingerprint: item.fingerprint, is_folder: item.is_folder }, controller.signal);
        const parsed = parseResource(raw);
        const id = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : null;
        if (!parsed || parsed.path !== item.path || parsed.fingerprint !== item.fingerprint ||
            typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("invalid_disk_selection");
        return { ...parsed, id };
      }
      const folder = mode === "sources" ? null : await select(page.folder);
      const resources: DiskSelection[] = [];
      if (mode !== "output-folder") for (const item of items) resources.push(await select(item));
      if (alive.current) onFinish({ resources, folder });
    } catch (err) {
      if (alive.current) setError(err instanceof Error && err.message === "disk_folder_over_limit"
        ? "В папке с подпапками больше 50 записей. Выберите нужные файлы отдельно; ничего не добавлено."
        : err instanceof Error && err.message === "disk_tree_over_limit"
        ? "Папка слишком велика для одного выбора: максимум 500 объектов, 100 папок и 8 уровней. Выберите вложенную папку; ничего не добавлено."
        : err instanceof Error && err.message === "changed_disk_page"
        ? "Содержимое папки изменилось. Обновите список и повторите выбор; ничего не добавлено." : diskFailureMessage(err));
    } finally {
      clearTimeout(timeout);
      if (alive.current) setPending(false);
    }
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") { event.preventDefault(); currentRequest.current?.abort(); onFinish(null); return; }
    if (event.key !== "Tab") return;
    const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [href]',
    ) ?? []).filter((control) => control.matches("summary") || !control.closest("details:not([open])"));
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }

  function toggleFile(item: DiskResource) {
    setSelection((previous) => {
      const next = new Map(previous);
      if (next.has(item.path)) next.delete(item.path);
      else next.set(item.path, item);
      return next;
    });
  }

  const visitFolder = (nextPath: string) => {
    setPath(nextPath);
    setSearch("");
    setReturnQuery("");
  };
  const showInFolder = () => {
    setReturnQuery(search);
    setSearch("");
  };
  const returnToSearch = () => {
    setSearch(returnQuery);
    setReturnQuery("");
    searchInput.current?.focus();
  };

  const pathSegments = path.slice("disk:/".length).split("/").filter(Boolean);
  const shown = page?.items.filter((item) => (item.is_folder || isDiskMedia(item)) && item.name.toLocaleLowerCase("ru").includes(search.toLocaleLowerCase("ru"))) ?? [];
  return <div className="confirm-clear-backdrop"><section ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={`${titleId}-description`}
    className="card google-drive-folder-picker-dialog yandex-disk-picker-dialog" data-studio-scroll-lock-allow onKeyDown={keyDown}>
    <header className="google-drive-folder-picker-header"><div><h2 id={titleId} tabIndex={-1}>{mode === "sources" ? "Выберите записи на Яндекс Диске"
        : mode === "output-folder" ? "Выберите папку результата на Яндекс Диске" : "Выберите папку с записями на Яндекс Диске"}</h2>
      <p id={`${titleId}-description`}>{mode === "source-folder" ? "Будут найдены аудио и видео в текущей папке и всех подпапках. Сначала проверьте состав и причины исключений, затем подтвердите выбор. Пустую папку тоже можно выбрать." : mode === "output-folder" ? "Откройте нужную папку и подтвердите её. Результат сохранится как DOCX." : "Можно выбрать до 50 аудио и видео, в том числе из разных папок."}</p></div>
    </header>
    <nav className="google-drive-folder-breadcrumbs" aria-label="Путь на Яндекс Диске">
      {["Мой диск", ...pathSegments].map((label, index, folders) => {
        const target = "disk:/" + pathSegments.slice(0, index).join("/");
        return index === folders.length - 1
          ? <span key={target} className="google-drive-current-crumb" aria-current="page" title={label}>{label}</span>
          : <button type="button" className="secondary" key={target} disabled={pending} onClick={() => visitFolder(target)}>
            {label}
          </button>;
      })}
    </nav>
    {returnQuery && <button type="button" className="secondary" onClick={returnToSearch}>К результатам поиска</button>}
    <div className="yandex-disk-picker-toolbar">
      <label><span className="visually-hidden">Поиск в текущей папке</span><input ref={searchInput} type="search" placeholder="Поиск в текущей папке" value={search} disabled={pending} onChange={(event) => { setSearch(event.target.value); setReturnQuery(""); }} aria-describedby={`${titleId}-search-hint`} /></label>
      <label className="cloud-picker-sort">Сортировка<select value={sort} disabled={pending} onChange={(event) => setSort(event.target.value)}>
        <option value="name">По имени А–Я</option><option value="-name">По имени Я–А</option>
        <option value="-modified">Сначала недавно изменённые</option><option value="modified">Сначала давно изменённые</option></select></label>
      <small id={`${titleId}-search-hint`} className="muted">Поиск среди загруженных элементов текущей папки.</small>
    </div>
    <div className="google-drive-folder-picker-content yandex-disk-picker-content" aria-busy={busy}>
    {error && <div role="alert"><p className="error">{error}</p><button type="button" disabled={busy || pending} onClick={() => setReload((value) => value + 1)}>Обновить список</button></div>}
    {busy && <p role="status">Загружаем список…</p>}
    {page && mode !== "sources" && <div className="google-drive-picker-current-folder">
      <strong>{page.folder.name}</strong>
      <span className="muted">{diskDisplayPath(page.folder.path)}</span>
    </div>}
    {folderPreview && <section aria-label="Состав папки и подпапок">
      <h3>Состав выбранной папки</h3>
      <p>Проверено папок: {folderPreview.folder_count}. Будут добавлены записи: {folderPreview.resources.length}. Исключено: {folderPreview.excluded.length}.</p>
      <ul>{folderPreview.resources.map(item => <li key={item.path}>{item.path.slice(6)}</li>)}</ul>
      {folderPreview.excluded.length > 0 && <details><summary>Исключённые файлы и причины</summary>
        <ul>{folderPreview.excluded.map(item => <li key={item.path}>{item.path.slice(6)} — {item.reason}</li>)}</ul>
      </details>}
      {!folderPreview.resources.length && <p className="muted">Поддерживаемых записей нет. Можно подтвердить пустой выбор без создания исходников.</p>}
    </section>}
    {page && <><ul className="google-drive-folder-list">{shown.map((item) => <li key={item.path}>
      {item.is_folder ? <button type="button" className="google-drive-folder-row" disabled={pending} onClick={() => visitFolder(item.path)}><span aria-hidden="true">📁</span><span className="yandex-disk-picker-name"><strong>{item.name}</strong>
        {search && <small>{diskDisplayPath(item.path)}</small>}</span><span className="google-drive-picker-row-action">Открыть</span></button> : mode === "source-folder" ? <span className="google-drive-folder-row"><span aria-hidden="true">🎧</span><span className="yandex-disk-picker-name">{item.name}</span></span> : mode === "sources" && <button type="button" className="google-drive-folder-row google-drive-file-row" aria-pressed={selection.has(item.path)} disabled={pending || (!selection.has(item.path) && selection.size >= 50)}
        onClick={() => toggleFile(item)}><span aria-hidden="true">🎧</span><span className="yandex-disk-picker-name"><strong>{item.name}</strong>
          {search && <small>{diskDisplayPath(path)}</small>}</span><span className="google-drive-picker-row-action">{selection.has(item.path) ? "Выбрано" : "Выбрать"}</span></button>}
      {search && <button type="button" className="secondary google-drive-picker-parent" disabled={pending} onClick={showInFolder}>
        Показать в папке
      </button>}
    </li>)}</ul>
      {!shown.length && !busy && <p className="muted">{search ? "Совпадений среди загруженных элементов нет." : mode === "sources" ? "Подходящих аудио и видео на этой странице нет." : "Подходящих элементов на этой странице нет. Текущую папку можно выбрать."}</p>}
      <CollectionPagination key={`${path}:${sort}:${reload}`} count={page.items.length} hasMore={page.next_offset !== null}
        targetId={titleId} loading={busy} disabled={pending} failure={pageFailure}
        label="Показать ещё" onLoad={() => void loadMore()} />
    </>}
    </div>
    {mode === "sources" && selection.size > 0 && (
      <details className="yandex-disk-picker-selection" open>
        <summary ref={selectedSummary}>Выбранные файлы ({selection.size})</summary>
        <div className="google-drive-picker-selection">
          <ul>
            {[...selection.values()].map((item) => (
              <li key={item.path}>
                <button
                  type="button"
                  className="secondary"
                  aria-label={`Убрать файл «${item.name}»`}
                  title={item.path}
                  disabled={pending}
                  onClick={() => {
                    if (selection.size === 1) close.current?.focus();
                    else selectedSummary.current?.focus();
                    toggleFile(item);
                  }}
                >
                  {item.name} ×
                </button>
                <small>{diskDisplayPath(item.path)}</small>
              </li>
            ))}
          </ul>
        </div>
      </details>
    )}
    <footer className="actions google-drive-folder-picker-actions">
      <button ref={close} type="button" className="secondary" onClick={() => { currentRequest.current?.abort(); onFinish(null); }}>Отмена</button>
      <button type="button" className="primary" disabled={!page || busy || pending || (mode === "sources" && !selection.size)} aria-busy={pending || undefined} onClick={() => void confirm()}>{pending ? "Проверяем выбор…" : mode === "sources" ? `Выбрать файлы (${selection.size})` : mode === "source-folder" && folderPreview ? `Подтвердить выбор (${folderPreview.resources.length})` : "Выбрать эту папку"}</button>
      <span className="visually-hidden" aria-live="polite">{mode === "sources" ? `Выбрано файлов: ${selection.size} из 50` : page ? `Текущая папка: ${page.folder.name}` : "Выбирается текущая открытая папка"}</span></footer>
  </section></div>;
}

export function openYandexDiskPicker(props: Omit<Props, "onFinish">, signal?: AbortSignal): Promise<DiskPickerResult> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = document.createElement("div");
    document.body.append(node);
    const root = createRoot(node);
    let settled = false;
    const finish = (result: DiskPickerResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      queueMicrotask(() => { root.unmount(); node.remove(); resolve(result); requestAnimationFrame(() => { if (previous?.isConnected) previous.focus(); }); });
    };
    const cancel = () => finish(null);
    signal?.addEventListener("abort", cancel, { once: true });
    root.render(<YandexDiskPicker {...props} onFinish={finish} />);
  });
}
