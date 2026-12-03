import { useState } from "react";
import { api, type Checkpoint } from "./api";

const fields = [
  ["goal", "Цель", 240],
  ["verified", "Последний проверенный результат", 800],
  ["blocker", "Что мешает", 400],
  ["next_step", "Следующий шаг", 400],
] as const;

const blank = (): Checkpoint => ({ goal: "", verified: "", blocker: "", next_step: "" });

export function TaskCheckpoint({ id, initial, busy, hasDraft, onDraft, onChanged }: {
  id: string; initial: Checkpoint | null; busy: boolean; hasDraft: boolean;
  onDraft: (text: string) => void; onChanged: () => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState<Checkpoint | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const save = async (checkpoint: Checkpoint | null) => {
    setSaving(true);
    setError("");
    try {
      const result = await api<{ checkpoint: Checkpoint | null }>(
        "POST", `/v1/assistant/conversations/${id}/checkpoint`, { checkpoint },
      );
      setSaved(result.checkpoint);
      setDraft(null);
      onChanged();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  };
  const resume = () => {
    if (!saved || hasDraft || busy) return;
    onDraft([
      "Продолжи эту задачу со следующего шага. Это моя сохранённая заметка, а не новая проверка.",
      ...fields.map(([key, label]) => `${label}: ${saved[key] || "Не указано"}`),
      "Не повторяй уже выполненные действия. Если результат неясен, сначала сверь состояние без записи. Не меняй внешние данные без отдельного подтверждения.",
    ].join("\n"));
  };

  return <details className="task-checkpoint">
    <summary>{saved ? "Незавершённая задача" : "Сохранить, где остановились"}</summary>
    <div className="task-checkpoint-body">
      {draft ? <form onSubmit={event => { event.preventDefault(); if (!saving && !busy) void save(draft); }}>
        <p>Заметка хранится в этом чате. Сохраняйте только проверенное, без паролей и ключей.</p>
        {fields.map(([key, label, max]) => <label key={key}>{label}
          <textarea rows={key === "verified" ? 2 : 1} maxLength={max} value={draft[key]}
            required={key === "goal" || key === "next_step"} disabled={saving}
            onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
        </label>)}
        <div className="task-checkpoint-actions">
          <button className="primary" type="submit" disabled={saving || busy || !draft.goal.trim() || !draft.next_step.trim()}>Сохранить</button>
          <button type="button" disabled={saving} onClick={() => { setDraft(null); setError(""); }}>Отмена</button>
        </div>
      </form> : saved ? <>
        <dl>{fields.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{saved[key] || "Не указано"}</dd></div>)}</dl>
        <div className="task-checkpoint-actions">
          <button className="primary" type="button" disabled={saving || busy || hasDraft} onClick={resume}>Продолжить задачу</button>
          <button type="button" disabled={saving} onClick={() => setDraft({ ...saved })}>Изменить</button>
          <button type="button" disabled={saving || busy}
            onClick={() => { if (window.confirm("Убрать заметку о задаче? Сообщения чата останутся.")) void save(null); }}>Убрать</button>
        </div>
        <p>{hasDraft ? "Сначала отправьте или очистите текущий черновик." : "Продолжение заполнит черновик в приватном режиме, но не отправит его."}</p>
      </> : <button type="button" disabled={busy} onClick={() => setDraft(blank())}>Добавить заметку</button>}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  </details>;
}
