import { CollectionPagination } from "./CollectionPagination";
import { useEffect, useRef, useState } from "react";
import { api, mutateWithCsrfRetry } from "./apiClient";
import { ActionMenu } from "./ActionMenu";
import { runBoundedRequest } from "./jobMutationRequest";
import { localDeviceReady, PARAKEET_MODEL, type LocalExecutionDevice, type LocalTranscriptionSelection } from "./localExecutionContracts";

type CatalogItem = {
  id: string; source_url: string; hub_revision: string | null; license: string | null;
  access?: "public" | "gated" | "unknown";
  languages: string[]; downloads: number | null; likes: number | null;
  studio: { name: string; model: string; revision: string; languages: string[]; diarization: boolean;
    word_timestamps: boolean; download_bytes: number; weights_url?: string;
    platform?: string; execution?: string; min_ram_bytes?: number | null; max_audio_seconds?: number | null } | null;
};
type CatalogPage = { items: CatalogItem[]; next_cursor: string | null };
type CatalogQuery = { key: string; parameters: string; supported: boolean; speakers: boolean; timestamps: boolean; compatible: boolean };

type Probe = { model: string; audio_seconds: number; elapsed_seconds: number };
type InstalledVersion = { model: string; revision: string; verified: boolean; probe: Probe | null };
type Inventory = {
  cpu: string; cpu_threads: number | null; ram_bytes: number | null; disk_free_bytes: number | null;
  gpus: { name: string; vram_bytes: number | null }[]; installed: string[]; execution: string[];
  verified_installations?: string[];
  probes: Probe[];
  model_versions?: InstalledVersion[];
};

function gib(bytes: number | null) {
  return bytes == null ? "нет данных" : `${(bytes / 1073741824).toFixed(1)} ГиБ`;
}

function suitability(item: CatalogItem, inventory: Inventory | null) {
  if (!item.studio) return "Недостаточно данных";
  if (!inventory) return "Недостаточно данных";
  const version = installedVersion(inventory, item.studio);
  if (version?.verified) {
    return version.probe
      ? "Подходит по короткой пробе" : "С ограничениями · скорость не измерена";
  }
  if (inventory.disk_free_bytes !== null && inventory.disk_free_bytes < item.studio.download_bytes) return "Не подходит · недостаточно места";
  return "Недостаточно данных · требуется проба на ПК";
}

function installedVersion(inventory: Inventory | null, studio: CatalogItem["studio"]) {
  if (!inventory || !studio) return undefined;
  const { model, revision } = studio;
  if (inventory.model_versions) {
    return inventory.model_versions.find(item => item.model === model && item.revision === revision);
  }
  // An older API can serve the Web during rollout. It only knows the original profiles.
  if (!inventory.installed.includes(model)) return undefined;
  const verified = inventory.verified_installations?.includes(model) ?? false;
  return { model, revision, verified, probe: verified ? inventory.probes.find(item => item.model === model) ?? null : null };
}

export function LocalModelCatalog({ devices, csrf, onCsrf, onModelScreenChange, onUseModel, standalone = false }: {
  devices: LocalExecutionDevice[]; csrf: string; onCsrf: (value: string) => void;
  onModelScreenChange?: (title: string | null) => void;
  onUseModel?: (selection: LocalTranscriptionSelection) => void;
  standalone?: boolean;
}) {
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [language, setLanguage] = useState("");
  const [sort, setSort] = useState("downloads");
  const [supported, setSupported] = useState(false);
  const [speakers, setSpeakers] = useState(false);
  const [timestamps, setTimestamps] = useState(false);
  const [compatible, setCompatible] = useState(false);
  const [device, setDevice] = useState("");
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [error, setError] = useState("");
  const [pageFailure, setPageFailure] = useState("");
  const [pending, setPending] = useState(false);
  const [installPending, setInstallPending] = useState(false);
  const [installStatus, setInstallStatus] = useState("");
  const [appliedQuery, setAppliedQuery] = useState<CatalogQuery | null>(null);
  const [selectedModel, setSelectedModel] = useState<{ id: string; versions: boolean } | null>(null);
  const selectedDevice = devices.find(row => row.id === device && row.revoked_at === null);
  const busy = useRef(false);
  const installing = useRef(false);
  const detailReturnFocus = useRef<HTMLElement | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const parameters = new URLSearchParams({
    search: search.trim(), language, sort, supported: String(supported || speakers || timestamps || compatible),
  }).toString();
  const draftQuery = { parameters, supported, speakers, timestamps, compatible,
    key: JSON.stringify([parameters, supported, speakers, timestamps, compatible]) };
  const queryChanged = appliedQuery !== null && appliedQuery.key !== draftQuery.key;
  async function requestInstall(profile: NonNullable<CatalogItem["studio"]>) {
    if (!selectedDevice || installing.current) return;
    installing.current = true;
    setInstallPending(true); setInstallStatus("");
    try {
      const result = await runBoundedRequest(signal => mutateWithCsrfRetry<{ pending: boolean }>(
        `/local-execution/devices/${selectedDevice.id}/model-install`, csrf, onCsrf,
        { method: "POST", body: JSON.stringify({ model: profile.model, revision: profile.revision }), signal },
      ));
      if (result.status === "timed_out") {
        setInstallStatus("Studio не получила ответ. Проверьте Companion перед повтором запроса.");
        return;
      }
      if (result.value?.pending !== true) throw new Error("model_install_unconfirmed");
      setInstallStatus("Запрос передан. Откройте локальное приложение на выбранном ПК, подтвердите установку и укажите диск.");
    } catch {
      setInstallStatus("Установка не запрошена. Проверьте подключение компьютера и повторите.");
    } finally {
      installing.current = false;
      setInstallPending(false);
    }
  }
  function openModel(item: CatalogItem, versions = false) {
    if (!item.studio) return;
    detailReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelectedModel({ id: item.id, versions });
    onModelScreenChange?.(item.studio.name);
  }
  function closeModel() {
    setSelectedModel(null);
    onModelScreenChange?.(null);
  }
  useEffect(() => {
    if (selectedModel) {
      if (!onModelScreenChange) detailHeading.current?.focus();
    } else {
      const trigger = detailReturnFocus.current;
      detailReturnFocus.current = null;
      if (trigger?.isConnected) trigger.focus();
    }
  }, [selectedModel, onModelScreenChange]);
  useEffect(() => {
    if (!device) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const reply = await api<{ inventory: Inventory | null }>(`/local-execution/devices/${device}/inventory`, { signal: controller.signal });
        if (!controller.signal.aborted) setInventory(reply.inventory);
      } catch {
        if (!controller.signal.aborted) setInventory(null);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(), 45_000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [device]);

  async function load(cursor?: string) {
    const requested = cursor ? appliedQuery : draftQuery;
    if (busy.current || !requested || (cursor && queryChanged)) return;
    busy.current = true;
    setPending(true);
    setError("");
    setPageFailure("");
    if (!cursor) {
      setItems(null);
      setNext(null);
      setAppliedQuery(requested);
    }
    const query = new URLSearchParams(requested.parameters);
    if (cursor) query.set("cursor", cursor);
    try {
      const result = await runBoundedRequest(signal => api<CatalogPage>(`/local-execution/catalog?${query}`, { signal }));
      if (result.status !== "completed" || !Array.isArray(result.value.items) ||
          (cursor && result.value.next_cursor === cursor)) throw new Error("invalid_model_page");
      const page = result.value;
      setItems(previous => cursor ? [...(previous ?? []), ...page.items.filter(item => !previous?.some(row => row.id === item.id))] : page.items);
      setNext(page.next_cursor);
    } catch {
      if (cursor) setPageFailure("Не удалось загрузить следующую страницу каталога.");
      else setError("Не удалось загрузить каталог Hugging Face. Повторите запрос позже.");
    } finally {
      busy.current = false; setPending(false);
    }
  }
  const visible = items?.filter(item => (!appliedQuery?.supported || item.studio)
    && (!appliedQuery?.speakers || item.studio?.diarization) && (!appliedQuery?.timestamps || item.studio?.word_timestamps)
    && (!appliedQuery?.compatible || suitability(item, inventory).startsWith("Подходит")));
  const detailsItem = selectedModel && items?.find(item => item.id === selectedModel.id);
  const profile = detailsItem && detailsItem.studio;
  const selectedVersion = profile ? installedVersion(inventory, profile) : undefined;
  const knownVersions = profile && inventory?.model_versions?.filter(row => row.model === profile.model);
  const readyVersion = profile && selectedDevice && selectedVersion?.verified &&
    localDeviceReady(selectedDevice) && selectedDevice.model === profile.model &&
    selectedDevice.model_revision === profile.revision;
  const CatalogContainer = standalone ? "section" : "details";
  return <CatalogContainer className="local-model-catalog" data-model-focused={Boolean(profile) || undefined} data-catalog-page={standalone || undefined}>
    {!standalone && <summary hidden={Boolean(profile)}>Каталог локальных речевых моделей</summary>}
    <div className={standalone ? "card model-catalog-workspace" : undefined} hidden={Boolean(profile)}>
    {standalone && <h2>Поиск</h2>}
    {!standalone && <p>Поиск по всем моделям распознавания речи Hugging Face. Запуск в Studio доступен для поддерживаемых профилей.</p>}
    <form className="model-catalog-filters" onSubmit={event => { event.preventDefault(); void load(); }}>
      <label>Название модели<input type="search" maxLength={120} value={search} onChange={event => setSearch(event.target.value)} /></label>
      <label>Сортировка<select value={sort} onChange={event => setSort(event.target.value)}>
        <option value="downloads">По загрузкам</option><option value="likes">По отметкам «Нравится»</option>
      </select></label>
      <label className="model-compatibility-filter"><input type="checkbox" checked={compatible} onChange={event => setCompatible(event.target.checked)} /> Проверены на этом ПК</label>
      <button className="primary" disabled={pending} type="submit">Найти модели</button>
      <details className="technical-details model-catalog-advanced" open={!standalone || undefined}>
        <summary>Дополнительные параметры</summary>
        <div className="model-catalog-advanced-controls">
          <label>Компьютер для подбора<select value={device} disabled={installPending} onChange={event => {
            setDevice(event.target.value); setInventory(null); setInstallStatus("");
          }}>
            <option value="">Без подбора под ПК</option>
            {devices.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
          </select></label>
          {device && (inventory ? <p>CPU {inventory.cpu} · RAM {gib(inventory.ram_bytes)} · На выбранном диске {gib(inventory.disk_free_bytes)}.
            GPU {inventory.gpus.map(gpu => `${gpu.name} (${gib(gpu.vram_bytes)})`).join(", ") || "нет данных"}. Пакет Studio использует CPU.</p>
            : <p>Недостаточно данных о ПК. Откройте локальный обработчик и дождитесь обновления.</p>)}
          <label>Язык<select value={language} onChange={event => setLanguage(event.target.value)}>
            <option value="">Любой</option><option value="ru">Русский</option><option value="en">Английский</option>
          </select></label>
          <fieldset className="model-catalog-options">
            <legend>Возможности</legend>
            <label><input type="checkbox" checked={supported} onChange={event => setSupported(event.target.checked)} /> Профили Studio</label>
            <label><input type="checkbox" checked={speakers} onChange={event => setSpeakers(event.target.checked)} /> Разделение спикеров</label>
            <label><input type="checkbox" checked={timestamps} onChange={event => setTimestamps(event.target.checked)} /> Таймкоды слов</label>
          </fieldset>
        </div>
      </details>
    </form>
    {pending && items === null && <p role="status">Загружаем каталог…</p>}
    {error && <p role="alert">{error}</p>}
    {installStatus && <p role="status">{installStatus}</p>}
    {queryChanged && <p>Показаны результаты предыдущего поиска. Нажмите «Найти модели», чтобы применить новые параметры.</p>}
    {!pending && visible?.length === 0 && <p>На этой странице нет моделей по заданным фильтрам.</p>}
    {visible && <h3 id="local-model-catalog-results" tabIndex={-1}>Результаты поиска моделей</h3>}
    {visible && <ul className="local-device-list">{visible.map(item => {
      const version = installedVersion(inventory, item.studio);
      const probe = version?.verified ? version.probe : null;
      const otherVersions = inventory?.model_versions?.filter(value => value.model === item.studio?.model
        && value.revision !== item.studio?.revision) ?? [];
      const installationLabel = !inventory ? "нет данных" : version?.verified ? "файлы проверены"
        : version ? "файлы обнаружены, проверка не подтверждена" : "не подтверждена";
      return <li key={item.id}>
      {item.studio ? <div className="model-card-actions">
        <button type="button" onClick={() => openModel(item)}>{item.studio.name}</button>
        <ActionMenu label={`Действия модели: ${item.studio.name}`} title={item.studio.name} items={[
          ...(selectedDevice && version && !version.verified ? [{
            id: "restore", label: item.studio.model === PARAKEET_MODEL ? "Восстановить Parakeet" : "Восстановить модель",
            disabled: installPending, onSelect: () => { if (item.studio) void requestInstall(item.studio); },
          }] : []),
          { id: "versions", label: "Управление версиями", onSelect: () => openModel(item, true) },
        ]} />
      </div> : <p><a href={item.source_url} target="_blank" rel="noreferrer">{item.id}</a></p>}
      <p>{item.studio ? "Есть профиль Studio" : "Запуск в Studio пока не поддерживается"}</p>
      {item.studio && <p>Совместимость: {suitability(item, inventory)}. Установка: {installationLabel}.</p>}
      {otherVersions.length > 0 && <p>Другие версии на ПК: {otherVersions.map(value =>
        `${value.revision.slice(0, 12)} (${value.verified ? "проверена" : "проверка не подтверждена"})`).join(", ")}.</p>}
      {item.studio && <p className="muted">Профиль использует CPU. {item.studio.diarization
        ? "Nemotron требует больше ресурсов и поддерживает разделение спикеров."
        : "Parakeet занимает меньше места. Этот профиль без разделения спикеров."}</p>}
      {probe && <p>Проба с холодным запуском: {probe.audio_seconds.toFixed(1)} с записи за {probe.elapsed_seconds.toFixed(1)} с.</p>}
      {item.studio && selectedDevice && !version?.verified && <button type="button"
        disabled={installPending} onClick={() => { if (item.studio) void requestInstall(item.studio); }}>Установить на выбранном ПК</button>}
      <p>Языки {((item.studio?.languages ?? item.languages).join(", ")) || "не указаны"} · Лицензия {item.license ?? "не указана"}</p>
      <p>Доступ на Hugging Face: {item.access === "public" ? "открытый"
        : item.access === "gated" ? "по запросу или после принятия условий" : "не подтверждён"}.</p>
      {item.studio && <p>Требования: {item.studio.platform ?? "платформа не указана"} · {item.studio.execution ?? "режим не указан"} ·
        RAM {gib(item.studio.min_ram_bytes ?? null)} · предел записи {item.studio.max_audio_seconds == null
          ? "не указан" : `${item.studio.max_audio_seconds / 60} мин`}.</p>}
      {item.studio?.weights_url && <p><a href={item.studio.weights_url} target="_blank" rel="noreferrer">
        Файлы закреплённой ревизии и условия использования
      </a></p>}
      <p>Таймкоды {item.studio ? (item.studio.word_timestamps ? "есть" : "нет") : "не проверены"} · Разделение спикеров {item.studio ? (item.studio.diarization ? "есть" : "нет") : "не проверено"}</p>
      <p>Размер загрузки {item.studio ? `${(item.studio.download_bytes / 1073741824).toFixed(2)} ГиБ` : "не указан"} · Версия {(item.studio?.revision ?? item.hub_revision)?.slice(0, 12) ?? "не указана"}</p>
    </li>;
    })}</ul>}
    {visible && <CollectionPagination key={appliedQuery?.key} count={visible.length} hasMore={Boolean(next)}
      targetId="local-model-catalog-results" loading={pending} disabled={queryChanged} failure={pageFailure}
      label="Показать ещё модели" onLoad={() => { if (next) void load(next); }} />}
    </div>
    {profile && selectedModel && <section className="model-profile-view" aria-label={profile.name}>
      {!onModelScreenChange && <h3 tabIndex={-1} ref={detailHeading}>{profile.name}</h3>}
      <section className="card model-profile-card" aria-label="Совместимость">
        <h2>Совместимость</h2>
        <dl className="companion-file-details">
          <div><dt>Компьютер</dt><dd>{selectedDevice?.label ?? "Не выбран"}</dd></div>
          <div><dt>Версия</dt><dd><code>{profile.revision.slice(0, 12)}</code> · {selectedVersion?.verified ? "Файлы проверены" : "Проверка файлов не подтверждена"}</dd></div>
          <div><dt>Хранилище</dt><dd>{inventory?.disk_free_bytes == null ? "Нет данных о свободном месте" : `Доступно ${gib(inventory.disk_free_bytes)}`}</dd></div>
          <div><dt>Метрики пробы</dt><dd>{selectedVersion?.probe
            ? `${selectedVersion.probe.audio_seconds.toFixed(1)} с аудио за ${selectedVersion.probe.elapsed_seconds.toFixed(1)} с`
            : "Проба скорости ещё не подтверждена"}</dd></div>
        </dl>
        <button type="button" aria-expanded={selectedModel.versions}
          onClick={() => setSelectedModel({ id: selectedModel.id, versions: !selectedModel.versions })}>Управлять моделями</button>
        {selectedModel.versions && <section className="model-profile-versions" aria-label="Управление версиями">
          <h3>Версии на выбранном ПК</h3>
          {knownVersions?.length ? <ul>{knownVersions.map(row => <li key={row.revision}>
            <code>{row.revision.slice(0, 12)}</code> · {row.verified ? "Файлы проверены" : "Проверка файлов не подтверждена"}
            {selectedDevice?.model === profile.model && selectedDevice.model_revision === row.revision ? " · Выбрана в Companion" : ""}
          </li>)}</ul> : <p>{selectedVersion ? "Компьютер сообщил только о текущем профиле." : "Компьютер ещё не сообщил об установленных версиях этой модели."}</p>}
          <p>Выбор активной версии и удаление выполняются в Companion на этом компьютере.</p>
          <a href={detailsItem.source_url} target="_blank" rel="noopener noreferrer">Открыть модель на Hugging Face</a>
          {selectedDevice && !selectedVersion?.verified && <button type="button" disabled={installPending}
            onClick={() => void requestInstall(profile)}>{selectedVersion ? "Восстановить модель" : "Установить на выбранном ПК"}</button>}
        </section>}
        {installStatus && <p role="status">{installStatus}</p>}
        {onUseModel && !readyVersion && <p className="muted">Выберите эту версию в Companion и дождитесь статуса «Готов к работе».</p>}
      </section>
      <footer className="workspace-action-bar">
        <button type="button" onClick={closeModel}>К каталогу</button>
        {onUseModel && <button type="button" className="primary" disabled={!readyVersion}
          onClick={() => {
            if (readyVersion && selectedDevice && localDeviceReady(selectedDevice)) {
              onUseModel({ deviceId: selectedDevice.id, model: profile.model, revision: profile.revision });
            }
          }}>Использовать в транскрипции</button>}
      </footer>
    </section>}
  </CatalogContainer>;
}
