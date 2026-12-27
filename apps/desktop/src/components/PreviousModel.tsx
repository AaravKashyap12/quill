import { useEffect, useState } from "react";
import { deleteLocalScribe, getLocalScribeStatus } from "../tauri";
import { SettingRow } from "./SettingRow";

// Older installs can reclaim the optional model without losing speech models.
export function PreviousModel() {
  const [bytes, setBytes] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    void getLocalScribeStatus().then((status) => {
      if (active && !status.downloading) setBytes(status.installed ? status.downloadBytes : status.partialBytes);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  async function remove() {
    setBusy(true);
    setError(false);
    try {
      await deleteLocalScribe();
      setBytes(0);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  if (!bytes) return null;
  return (
    <div className="settings-group">
      <SettingRow label="Previous cleanup model"
        description="Quill no longer needs the Qwen model. Removing it keeps your speech models and dictionary.">
        <div className="inline-control">
          {error && <span role="alert">Couldn’t remove the model.</span>}
          {confirm && <button type="button" className="ghost-action" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>}
          <button type="button" className="ghost-action" disabled={busy}
            onClick={() => confirm ? void remove() : setConfirm(true)}>
            {confirm ? "Remove model" : "Free " + Math.max(1, Math.round(bytes / 1_000_000)) + " MB"}
          </button>
        </div>
      </SettingRow>
    </div>
  );
}
