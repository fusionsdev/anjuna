/** Fast Mode: one ZIP with a domain, name and keyword. The server seals it, creates the brand and starts the install. */
import { TEMPLATE_ZIP_LIMITS, type TemplateSubmitIssue } from "@anjuna/contracts";
import { useState } from "react";
import { ZoneCheckResponse } from "../../shared/wizard";
import { ApiError, api } from "../api";
import { wizardErrorText } from "../wizard/messages";
import { ZoneStatus } from "../wizard/StepPanels";

const FIELDS = [
  { key: "domain", label: "โดเมน", placeholder: "example.com", required: true },
  { key: "name", label: "ชื่อแบรนด์", placeholder: "Example Lending", required: true },
  { key: "keyword_default", label: "คีย์เวิร์ด", placeholder: "Loan Options", required: true },
  { key: "phone", label: "โทรศัพท์", placeholder: "", required: false },
  { key: "address", label: "ที่อยู่", placeholder: "", required: false },
  { key: "email", label: "อีเมล", placeholder: "", required: false },
] as const;
type FieldKey = (typeof FIELDS)[number]["key"];
export type FastInstallForm = Record<FieldKey, string>;

const EMPTY: FastInstallForm = { domain: "", name: "", keyword_default: "", phone: "", address: "", email: "" };
const MESSAGES: Record<string, string> = {
  template_already_reviewed: "ZIP นี้เป็นเทมเพลตที่อนุมัติแล้ว ให้สร้างแบรนด์ด้วยวิซาร์ด",
  template_awaiting_approval: "ZIP นี้กำลังตรวจในหน้าเทมเพลต รอให้ตรวจเสร็จแล้วกดอีกครั้ง",
  fast_seal_unavailable: "ระบบตรวจ ZIP ไม่ตอบ ลองใหม่อีกครั้ง",
  needs_build: "อัปโหลดโฟลเดอร์ dist ที่ build แล้ว",
  cross_origin: "คำขอถูกปฏิเสธ โหลดหน้าใหม่แล้วลองอีกครั้ง",
};

type Failure = { text: string; issues?: TemplateSubmitIssue[]; fields?: { path: string; message: string }[]; zone?: ZoneCheckResponse; brandId?: string };

function IssueList({ issues, label }: { issues: TemplateSubmitIssue[]; label: string }) {
  return <ul aria-label={label}>{issues.map((issue, index) => <li key={index} style={{ overflowWrap: "anywhere" }}>
    <code>{issue.rule}</code>{issue.file && <> · <code>{issue.file}</code></>} · {issue.message} <span className="hint">{issue.fix}</span>
  </li>)}</ul>;
}

export function FastInstall({ onClose, onStarted, onOpenBrand }: { onClose: () => void; onStarted: (brandId: string, installId: string) => void; onOpenBrand: (brandId: string) => void }) {
  const [form, setForm] = useState<FastInstallForm>(EMPTY);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [warnings, setWarnings] = useState<TemplateSubmitIssue[] | null>(null);
  const tooLarge = file !== null && file.size > TEMPLATE_ZIP_LIMITS.maxArchiveBytes;
  const ready = file !== null && !tooLarge && FIELDS.every((f) => !f.required || form[f.key].trim() !== "");

  // Warnings belong to the values and the file they were read for.
  const changed = () => { setFailure(null); setWarnings(null); };

  async function submit(confirmWarnings: boolean) {
    if (!file || !ready || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const started = await api.fastInstall(form, file, confirmWarnings);
      onStarted(started.brand_id, started.install_id);
      return;
    } catch (e) {
      const body = e instanceof ApiError ? (e.body as Record<string, unknown> | null) : null;
      const error = typeof body?.error === "string" ? body.error : "";
      const issues = Array.isArray(body?.issues) ? body.issues : [];
      const brandId = typeof body?.brand_id === "string" ? body.brand_id : undefined;
      if (error === "confirm_warnings" && Array.isArray(body?.warnings)) setWarnings(body.warnings as TemplateSubmitIssue[]);
      else {
        setWarnings(null);
        const zone = ZoneCheckResponse.safeParse(body?.zone);
        if (error === "template_rejected") setFailure({ text: "ZIP ไม่ผ่านการตรวจ แก้ตามรายการแล้วอัปโหลดใหม่", issues: issues as TemplateSubmitIssue[] });
        else if (error === "zone_not_ready" && zone.success) setFailure({ text: "โดเมนยังติดตั้งไม่ได้", zone: zone.data });
        else if (error === "invalid" && issues.length > 0) setFailure({ text: "ข้อมูลไม่ถูกต้อง", fields: issues as { path: string; message: string }[] });
        else if (error === "conflict" && brandId) setFailure({ text: "โดเมนนี้มีแบรนด์อยู่แล้ว", brandId });
        else if (brandId) setFailure({ text: "สร้างแบรนด์แล้ว แต่เริ่มติดตั้งไม่สำเร็จ เปิดแบรนด์แล้วกดติดตั้งอีกครั้ง", brandId });
        else setFailure({ text: MESSAGES[error] ?? wizardErrorText(e) });
      }
    }
    setBusy(false);
  }

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100, display: "grid", placeItems: "center", padding: 16, overflowY: "auto", background: "color-mix(in srgb, var(--ink) 35%, transparent)" }} role="dialog" aria-modal="true" aria-label="Fast Mode">
      <form className="panel" style={{ width: "100%", maxWidth: 640, maxHeight: "calc(100dvh - 32px)", overflowY: "auto", display: "grid", gap: 12 }} noValidate onSubmit={(e) => { e.preventDefault(); void submit(false); }}>
        <h2>Fast Mode</h2>
        <p className="hint">อัปโหลด landing ที่ build แล้ว ระบบจะติดตั้งฟอร์มและลงทะเบียนเว็บให้ โดยไม่ต้องรออนุมัติเทมเพลต</p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: 12 }}>
          {FIELDS.map((f) => (
            <label key={f.key}>{f.label}{f.required ? "" : " (ไม่บังคับ)"}
              <input aria-label={f.label} value={form[f.key]} placeholder={f.placeholder} required={f.required} disabled={busy}
                onChange={(e) => { const value = e.target.value; setForm((previous) => ({ ...previous, [f.key]: value })); changed(); }} />
            </label>
          ))}
        </div>
        <p className="hint">ถ้าเว้นว่าง เว็บจะใช้ข้อความติดต่อที่อยู่ใน ZIP</p>
        <label>ไฟล์ ZIP
          <input aria-label="ไฟล์ ZIP" type="file" accept=".zip,application/zip" required disabled={busy} onChange={(e) => { setFile(e.target.files?.[0] ?? null); changed(); }} />
        </label>
        {tooLarge && <p className="neg" role="alert">ไฟล์ใหญ่เกิน 30 MB</p>}
        {failure && <div className="note neg" style={{ background: "var(--badbg)", color: "var(--bad)" }} role="alert">
          <p>{failure.text}</p>
          {failure.issues && <IssueList issues={failure.issues} label="รายการที่ต้องแก้" />}
          {failure.fields && <ul>{failure.fields.map((f, index) => <li key={index}><code>{f.path}</code> · {f.message}</li>)}</ul>}
          {failure.zone && <ZoneStatus zone={{ state: "done", result: failure.zone }} />}
          {failure.brandId && <button type="button" className="btn" onClick={() => onOpenBrand(failure.brandId!)}>เปิดแบรนด์</button>}
        </div>}
        {warnings && <div className="note" role="alert">
          <p>พบคำเตือน {warnings.length} รายการ ตรวจก่อนติดตั้ง</p>
          <IssueList issues={warnings} label="คำเตือน" />
          <button type="button" className="btn danger" disabled={busy} onClick={() => void submit(true)}>ติดตั้งทั้งที่มีคำเตือน</button>
        </div>}
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button type="submit" className="btn pri" disabled={busy || !ready}>{busy ? "กำลังตรวจและติดตั้ง" : "ติดตั้ง"}</button>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>ยกเลิก</button>
        </div>
      </form>
    </div>
  );
}
