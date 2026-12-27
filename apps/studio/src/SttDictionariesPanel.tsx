import { type FormEvent, useEffect, useRef, useState } from "react";
import { ConfirmClearDialog } from "./ConfirmClearDialog";
import { ApiError, mutateWithCsrfRetry, rateLimitMessage } from "./apiClient";
import { runBoundedRequest } from "./jobMutationRequest";
import {
  parseSttDictionaryCollection,
  requestSttDictionaries,
  type SttDictionary,
  type SttDictionaryEntryKind,
} from "./sttContracts";

type Props = {
  csrf: string;
  onCsrf: (csrf: string) => void;
};

const KINDS = new Set<SttDictionaryEntryKind>([
  "term",
  "surname",
  "name",
  "abbreviation",
]);

const countRules = new Intl.PluralRules("ru");

function entryCountLabel(count: number) {
  const form = countRules.select(count);
  return `${count} ${form === "one" ? "запись" : form === "few" ? "записи" : "записей"}`;
}

type DictionarySave = {
  targetId: string | null;
  baselineIds: Set<string>;
  payload: Pick<SttDictionary, "name" | "entries">;
};

function normalizeDictionaryText(value: string) {
  // Python str.split also treats these four information separators as whitespace.
  // eslint-disable-next-line no-control-regex
  return value.split(/[\p{White_Space}\u001c-\u001f]+/u).filter(Boolean).join(" ");
}

function matchesSave(dictionary: SttDictionary, attempt: DictionarySave) {
  return dictionary.name === attempt.payload.name &&
    dictionary.entries.length === attempt.payload.entries.length &&
    dictionary.entries.every((entry, index) =>
      entry.kind === attempt.payload.entries[index].kind &&
      entry.value === attempt.payload.entries[index].value,
    );
}

function editorText(dictionary: SttDictionary) {
  return dictionary.entries
    .map((entry) => `${entry.kind}: ${entry.value}`)
    .join("\n");
}

function parseEntries(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf(":");
      const kind = line.slice(0, separator).trim() as SttDictionaryEntryKind;
      const value = normalizeDictionaryText(line.slice(separator + 1));
      if (separator < 1 || !KINDS.has(kind) || !value) {
        throw new Error("invalid_dictionary_line");
      }
      return { kind, value };
    });
}

async function readDictionaries() {
  const result = await runBoundedRequest(requestSttDictionaries);
  if (result.status !== "completed") throw new Error("dictionary_list_timeout");
  return result.value;
}

export function SttDictionariesPanel({ csrf, onCsrf }: Props) {
  const [dictionaries, setDictionaries] = useState<SttDictionary[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [message, setMessage] = useState("");
  const [success, setSuccess] = useState(false);
  const [verification, setVerification] = useState<DictionarySave | null>(null);
  const activeRequest = useRef(false);
  const listGeneration = useRef(0);
  const [editorId, setEditorId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [name, setName] = useState("");
  const [entries, setEntries] = useState("");
  const [pending, setPending] = useState(false);
  const [deleteCandidate, setDeleteCandidate] = useState<SttDictionary | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const addButton = useRef<HTMLButtonElement>(null);

  async function load() {
    const request = ++listGeneration.current;
    setState("loading");
    setMessage("");
    setSuccess(false);
    try {
      const current = await readDictionaries();
      if (request !== listGeneration.current) return;
      setDictionaries(current);
      setState("ready");
    } catch {
      if (request !== listGeneration.current) return;
      setState("error");
      setMessage("Не удалось загрузить пользовательские словари.");
    }
  }

  useEffect(() => {
    void load();
    return () => { listGeneration.current++; };
  }, []);

  function closeEditor() {
    setVerification(null);
    setEditorOpen(false);
    setEditorId(null);
    setName("");
    setEntries("");
  }

  function cancelEditor() {
    if (verification) {
      setState("error");
      setMessage("Список словарей мог измениться. Повторите загрузку, чтобы проверить его.");
    } else {
      setMessage("");
    }
    closeEditor();
  }

  function edit(dictionary: SttDictionary) {
    setEditorOpen(true);
    setEditorId(dictionary.id);
    setName(dictionary.name);
    setEntries(editorText(dictionary));
    setMessage("");
  }

  function confirmSave(text: string) {
    closeEditor();
    setSuccess(true);
    setMessage(text);
  }

  async function verifySave(attempt: DictionarySave) {
    setVerification(attempt);
    try {
      const current = await readDictionaries();
      setDictionaries(current);
      const matching = current.filter((dictionary) =>
        (attempt.targetId
          ? dictionary.id === attempt.targetId
          : !attempt.baselineIds.has(dictionary.id)) && matchesSave(dictionary, attempt),
      );
      if (matching.length === 1) {
        confirmSave("Сохранённые данные словаря подтверждены.");
        return;
      }
      setVerification(null);
      setMessage("Сохранение не подтверждено. Проверьте список словарей и повторите сохранение при необходимости.");
    } catch {
      setMessage("Не удалось проверить сохранение словаря. Черновик сохранён в форме.");
    }
  }

  async function checkSave() {
    if (!verification || activeRequest.current) return;
    activeRequest.current = true;
    setPending(true);
    setMessage("");
    try {
      await verifySave(verification);
    } finally {
      activeRequest.current = false;
      setPending(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (activeRequest.current || verification || state !== "ready") return;
    setSuccess(false);
    const normalizedName = normalizeDictionaryText(name);
    let parsedEntries;
    try {
      parsedEntries = parseEntries(entries);
      if (!normalizedName || parsedEntries.length === 0) throw new Error("empty");
    } catch {
      setMessage(
        "Укажите название и хотя бы одну строку вида term: термин, surname: фамилия, name: имя или abbreviation: сокращение.",
      );
      return;
    }
    const attempt: DictionarySave = {
      targetId: editorId,
      baselineIds: new Set(dictionaries.map((dictionary) => dictionary.id)),
      payload: { name: normalizedName, entries: parsedEntries },
    };
    activeRequest.current = true;
    setPending(true);
    setMessage("");
    try {
      const result = await runBoundedRequest((signal) => mutateWithCsrfRetry(
        editorId ? `/stt/dictionaries/${editorId}` : "/stt/dictionaries",
        csrf,
        onCsrf,
        {
          method: editorId ? "PUT" : "POST",
          body: JSON.stringify(attempt.payload),
          signal,
        },
      ));
      const saved = result.status === "completed"
        ? parseSttDictionaryCollection({ dictionaries: [result.value] })?.[0]
        : undefined;
      if (!saved || !matchesSave(saved, attempt) ||
          (editorId ? saved.id !== editorId : attempt.baselineIds.has(saved.id))) {
        await verifySave(attempt);
        return;
      }
      setDictionaries((current) => editorId
        ? current.map((dictionary) => dictionary.id === editorId ? saved : dictionary)
        : [...current, saved],
      );
      confirmSave("Словарь сохранён.");
      try {
        setDictionaries(await readDictionaries());
      } catch {
        setMessage("Словарь сохранён. Не удалось обновить остальной список.");
      }
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        if (error.status === 409) {
          setMessage("Словарь с таким названием уже существует.");
        } else if (error.status === 422) {
          setMessage("Не удалось сохранить словарь. Проверьте название и записи.");
        } else if (error.status === 429) {
          setMessage(rateLimitMessage(error));
        } else {
          setMessage("Запрос на сохранение словаря отклонён. Обновите страницу и проверьте доступ.");
        }
      } else {
        await verifySave(attempt);
      }
    } finally {
      activeRequest.current = false;
      setPending(false);
    }
  }

  async function remove(dictionary: SttDictionary) {
    if (activeRequest.current) return;
    activeRequest.current = true;
    setDeleteError("");
    setPending(true);
    setMessage("");
    try {
      await mutateWithCsrfRetry(
        `/stt/dictionaries/${dictionary.id}`,
        csrf,
        onCsrf,
        { method: "DELETE" },
      );
      if (editorId === dictionary.id) closeEditor();
      await load();
      setDeleteCandidate(null);
      setSuccess(true);
      setMessage("Словарь удалён.");
    } catch {
      setDeleteError("Не удалось удалить словарь.");
    } finally {
      activeRequest.current = false;
      setPending(false);
    }
  }

  return (
    <section className="card" aria-labelledby="stt-dictionaries-title">
      <h3 id="stt-dictionaries-title">Словари распознавания</h3>
      <p className="muted">
        Добавьте важные термины, фамилии, имена и сокращения. Совместимые режимы
        передадут выбранные словари провайдеру вместе с задачей.
      </p>
      {state === "loading" && <p role="status">Загружаем словари…</p>}
      {state === "error" && (
        <button type="button" onClick={() => void load()}>
          Повторить загрузку
        </button>
      )}
      {state === "ready" && dictionaries.length === 0 && !editorOpen && (
        <p className="muted">Словари пока не созданы.</p>
      )}
      {dictionaries.map((dictionary) => (
        <div className="split" key={dictionary.id}>
          <span>
            <b>{dictionary.name}</b> · {entryCountLabel(dictionary.entries.length)}
          </span>
          <span className="actions">
            <button type="button" disabled={pending || Boolean(verification) || state !== "ready"} onClick={() => edit(dictionary)}>
              Изменить
            </button>
            <button
              type="button"
              className="danger"
              disabled={pending || Boolean(verification) || state !== "ready"}
              onClick={() => { setDeleteError(""); setDeleteCandidate(dictionary); }}
            >
              Удалить
            </button>
          </span>
        </div>
      ))}
      {!editorOpen && (
        <button
          ref={addButton}
          type="button"
          disabled={pending || state !== "ready"}
          onClick={() => {
            setEditorOpen(true);
            setEditorId(null);
            setName("Новый словарь");
            setEntries("");
            setMessage("");
          }}
        >
          Добавить словарь
        </button>
      )}
      {deleteCandidate && <ConfirmClearDialog
        title={`Удалить словарь «${deleteCandidate.name}»?`}
        description="Словарь исчезнет из списка. Вы сможете создать его заново."
        pending={pending}
        error={deleteError}
        confirmLabel="Удалить"
        pendingLabel="Удаляем…"
        cancelLabel="Отмена"
        fallbackFocus={() => addButton.current?.focus()}
        onConfirm={() => void remove(deleteCandidate)}
        onCancel={() => setDeleteCandidate(null)}
      />}
      {editorOpen && (
        <form className="stack" onSubmit={save}>
          <label>
            Название
            <input
              value={name}
              maxLength={120}
              disabled={pending || Boolean(verification)}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>
          <label>
            Записи — по одной в строке
            <textarea
              value={entries}
              rows={6}
              disabled={pending}
              placeholder={"term: VoiceOps\nsurname: Иванов\nname: Алёна\nabbreviation: API"}
              onChange={(event) => setEntries(event.target.value)}
              required
            />
          </label>
          <div className="actions">
            {verification ? (
              <button type="button" className="primary" disabled={pending} onClick={() => void checkSave()}>
                {pending ? "Проверяем…" : "Проверить сохранение"}
              </button>
            ) : (
              <button className="primary" disabled={pending || state !== "ready"}>
                {pending ? "Сохраняем…" : "Сохранить словарь"}
              </button>
            )}
            <button type="button" disabled={pending} onClick={cancelEditor}>
              Отмена
            </button>
          </div>
        </form>
      )}
      {message && (
        <p className={success ? "notice" : "error"} role="status">
          {message}
        </p>
      )}
    </section>
  );
}
