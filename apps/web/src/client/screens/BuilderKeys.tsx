import type { BuilderKeySummary } from "@anjuna/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, type Me } from "../api";
import { useConfirm } from "../components/ConfirmDialog";

const REVEAL_MS = 30_000;

export function BuilderKeysScreen({ me }: { me: Me }) {
  const [keys, setKeys] = useState<BuilderKeySummary[] | null>(null);
  const [label, setLabel] = useState("");
  const [fastInstall, setFastInstall] = useState(false);
  const [newFastKey, setNewFastKey] = useState<BuilderKeySummary | null>(null);
  const [creating, setCreating] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revealedId, setRevealedId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  const revealTimer = useRef<number | undefined>(undefined);
  const [confirm, confirmDialog] = useConfirm();

  const load = useCallback(() => api.builderKeys().then((r) => setKeys(r.keys), (e) => setMsg(e instanceof ApiError ? e.thai : "โหลดไม่สำเร็จ")), []);
  useEffect(() => void load(), [load]);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  useEffect(() => () => window.clearTimeout(revealTimer.current), []);

  // One revealed id and one timer: revealing a row replaces the previous one, and the timer hides it after REVEAL_MS.
  function toggleReveal(k: BuilderKeySummary) {
    window.clearTimeout(revealTimer.current);
    if (revealedId === k.key_id) {
      setRevealedId(null);
      return;
    }
    setRevealedId(k.key_id);
    revealTimer.current = window.setTimeout(() => setRevealedId(null), REVEAL_MS);
  }

  async function run(fn: () => Promise<unknown>) {
    setMsg(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setMsg(e instanceof ApiError ? e.thai : "ไม่สำเร็จ");
    }
  }

  async function revoke(k: BuilderKeySummary) {
    const ok = await confirm({
      title: `ยกเลิกคีย์ ${k.label}?`,
      body: "bolt.new ที่ใช้คีย์นี้จะเชื่อมต่อไม่ได้ทันที",
      confirmLabel: "ยกเลิกคีย์ (Revoke key)",
      tone: "danger",
    });
    if (ok) await run(() => api.revokeBuilderKey(k.key_id));
  }

  async function copy(k: BuilderKeySummary) {
    if (!k.secret) return;
    setMsg(null);
    try {
      await navigator.clipboard.writeText(k.secret);
    } catch {
      setMsg("คัดลอกไม่สำเร็จ (Copy failed)");
      return;
    }
    setCopiedId(k.key_id);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedId((id) => (id === k.key_id ? null : id)), 2000);
  }

  return (
    <>
      <h1 aria-label="คีย์ Builder (Builder keys)">คีย์ Builder</h1>
      <p className="hint">ให้ bolt.new ส่งเทมเพลตเข้ามาตรวจได้เอง · หนึ่งคนต่อหนึ่งคีย์ · คีย์โชว์แค่ 4 ตัวท้าย กดดูคีย์เพื่อดูเต็ม แล้วจะซ่อนเองใน 30 วินาที</p>
      {msg && <div className="note neg" style={{ background: "var(--badbg)", color: "var(--bad)" }}>{msg}</div>}
      <section className="panel" style={{ marginTop: 16 }}><div className="tw stack-table"><table>
        <thead>
          <tr><th>ชื่อ</th><th>คีย์</th><th>สร้างเมื่อ</th><th>ใช้ล่าสุด</th><th>สถานะ</th><th /></tr>
        </thead>
        <tbody>
          {(keys ?? []).map((k) => (
            <tr key={k.key_id}>
              <td>{k.label}{k.fast_install && <span className="pill p-mute">Fast Mode</span>}</td>
              <td>
                {k.secret ? (
                  <>
                    <code style={{ display: "inline-block", maxWidth: "min(100%, 30ch)", overflowWrap: "anywhere", padding: "2px 6px", border: "1px solid var(--line)", borderRadius: 6, background: "var(--paper)", fontSize: 13 }}>{revealedId === k.key_id ? k.secret : `•••• ${k.secret.slice(-4)}`}</code>{" "}
                    <button
                      className="btn"
                      aria-label={revealedId === k.key_id ? `ซ่อนคีย์ ${k.label}` : `ดูคีย์ ${k.label}`}
                      aria-pressed={revealedId === k.key_id}
                      onClick={() => toggleReveal(k)}
                    >
                      {revealedId === k.key_id ? "ซ่อน" : "ดูคีย์"}
                    </button>{" "}
                    <button className="btn" aria-label={`คัดลอกคีย์ ${k.label}`} onClick={() => void copy(k)}>
                      {copiedId === k.key_id ? "คัดลอกแล้ว" : "คัดลอก"}
                    </button>
                  </>
                ) : (
                  <span className="hint">{k.fast_install ? "แสดงตอนสร้างครั้งเดียว" : "ไม่ได้เก็บไว้ สร้างคีย์ใหม่ (Not stored, create a new key)"}</span>
                )}
              </td>
              <td className="hint">{k.created_at}</td>
              <td className="hint">{k.last_used_at ?? "ยังไม่เคยใช้ (Never)"}</td>
              <td><span className={`pill ${k.revoked_at ? "p-mute" : "p-live"}`}>{k.revoked_at ? "ยกเลิกแล้ว (Revoked)" : "ใช้งาน (Active)"}</span></td>
              <td>
                {me.role === "owner" && !k.revoked_at && (
                  <button
                    className="btn neg"
                    aria-label={`ยกเลิกคีย์ ${k.label} (Revoke)`}
                    onClick={() => void revoke(k)}
                  >
                    ยกเลิก (Revoke)
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table></div></section>
      <div className="panel" style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: 12, marginTop: 16 }}>
        <h2 style={{ flexBasis: "100%" }}>สร้างคีย์ใหม่</h2>
        <label style={{ flex: "1 1 220px" }}>ชื่อคีย์<input aria-label="ชื่อคีย์ (Key label)" placeholder="เช่น Somchai (bolt.new)" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} /></label>
        {me.role === "owner" && <label><input type="checkbox" checked={fastInstall} onChange={(e) => setFastInstall(e.target.checked)} /> อนุญาตให้ bolt.new ติดตั้ง Fast Mode</label>}
        <button
          className="btn pri"
          disabled={!label.trim() || creating}
          onClick={() => {
            setCreating(true);
            void run(async () => {
              const key = await api.createBuilderKey(label.trim(), fastInstall);
              if (key.fast_install) setNewFastKey(key);
              setLabel("");
              setFastInstall(false);
            }).finally(() => setCreating(false));
          }}
        >
          สร้างคีย์ (Create key)
        </button>
      </div>
      {newFastKey && <div className="note" role="status">
        <p>คัดลอกคีย์ Fast Mode ไปใส่ในการตั้งค่า MCP ของ bolt.new คีย์นี้แสดงตอนสร้างครั้งเดียว</p>
        <code style={{ overflowWrap: "anywhere" }}>{newFastKey.secret}</code>{" "}
        <button type="button" className="btn" onClick={() => void copy(newFastKey)}>{copiedId === newFastKey.key_id ? "คัดลอกแล้ว" : "คัดลอกคีย์ Fast Mode"}</button>{" "}
        <button type="button" className="btn" onClick={() => setNewFastKey(null)}>ปิด</button>
      </div>}
      {confirmDialog}
    </>
  );
}
