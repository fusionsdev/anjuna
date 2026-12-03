import { type BrandRevisionsResponse, type BrandSummary, type ChecklistItemName, type ConversionsReportResponse, type LifecycleBrandSummary, type InstallWithReceipts, type CoreListError, type CoreListErrorCode } from "@anjuna/contracts";
import { BadgeCheck, Globe, Route, Webhook } from "lucide-react";
import { Fragment, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, stepsFromChecklist, type BrandChecklists, type ChecklistStep, type Me } from "../api";
import { brandSpendFresh, checklistFlags } from "../home-metrics";
import { adsChip, stageStatuses, stageUnknowns } from "../brand-stages";
import { useAdsCampaigns, useBrandDeadCount, useNoGclid, useUploadFacts } from "../brand-facts";
import { BrandTable, type BrandTableRow } from "../components/BrandTable";
import { CsvButton } from "../components/CsvButton";
import type { CsvColumn } from "../csv";
import { isCurrentOperationResult, isCurrentRefresh, lifecycleMutationAvailability, nextAction, reduceLifecycleState, shouldRecoverAcceptedInstall, type LifecycleRow, type LifecycleState, type NextAction } from "../lifecycle-state";
import { type ConfirmOptions, useConfirm } from "../components/ConfirmDialog";
import { InstallProgress } from "../components/InstallProgress";
import { RowMenu, type RowMenuItem } from "../components/RowMenu";
import { StatusBadge } from "../components/StatusBadge";
import { Toast } from "../components/Toast";
import { flowGateLabel, operationLabel, statusBadgeTone, statusLabel } from "../labels";
import { DuplicateDialog } from "../wizard/DuplicateDialog";
import { FastInstall } from "./FastInstall";
import { EmptyState } from "../components/EmptyState";
import { finalUrl, siteUrl } from "../final-url";
import { isPlainLeftClick, navigate, routePath } from "../router";
import { useBrandActions, type BrandAction } from "../useBrandActions";
import { BRAND_CHIPS, brandHealth, isDemoBrand, matchesBrandSearch, sortBrands, type BrandChip, type BrandSortMode } from "../brand-health";
import { isDraft, listedInBrands, matchesListChip } from "../task-counts";
import { BRAND_PERIODS, BrandStatsRow, SpendText, brandMoney, brandStats, useFunnelWindow, useFunnelWindowState, useSpendReportState, type BrandPeriod, type BrandStats } from "./BrandStatsRow";
import { BrandFilters } from "./BrandFilters";
import { useBrandScope } from "../useBrandScope";
import { BrandWizard } from "./BrandWizard";
import { ConfigPanel } from "./ConfigPanel";
import "./Brands.css";

type InstallHistoryRow = { install_id: string; status: string; error: string | null };

async function installHistory(brandId: string): Promise<InstallHistoryRow[]> {
  const response = await fetch(`/api/brands/${encodeURIComponent(brandId)}/installs`, { credentials: "same-origin" });
  const body = await response.json();
  if (!response.ok) throw new ApiError(response.status, body as ApiError["body"]);
  return (body as { installs: InstallHistoryRow[] }).installs;
}

// Only Test sold is a manual action (a verified lead_id). The other rows are computed by the server:
// drain_route from the Core route, leadsgate_postbacks from the tenant token, final_url from the install smoke step.
const computedChecklistItems: ChecklistItemName[] = ["drain_route", "leadsgate_postbacks", "final_url"];
const checklistRefreshMs = 60_000;
/** The step icons of the checklist cards (design BrandDetailPanel). */
const CHECKLIST_ICON = { drain_route: Route, leadsgate_postbacks: Webhook, test_sold: BadgeCheck, final_url: Globe } as const;
const checklistItems: Array<{ item: ChecklistItemName; label: string; pending?: string }> = [
  { item: "drain_route", label: "เส้นทางส่งยอดขาย", pending: "อัตโนมัติเมื่อ Owner ตั้ง Google Ads account และ conversion action" },
  { item: "leadsgate_postbacks", label: "ผลจากผู้ซื้อ", pending: "อัตโนมัติเมื่อ Core ใช้รหัสผลจากผู้ซื้อ (postback token) ของ tenant" },
  { item: "test_sold", label: "ยืนยันการทดสอบการขาย" },
  { item: "final_url", label: "Final URL suffix keyword={keyword}", pending: "อัตโนมัติเมื่อ smoke test ของการติดตั้งผ่าน" },
];

/**
 * The fix button of a failing checklist step, run through useBrandActions (a dialog that names the brand and its domain).
 * leadsgate_postbacks is automatic and has none. final_url retries only a failed install. drain_route opens the route form, which only the Owner may save.
 */
export function checklistFix(item: ChecklistItemName, ctx: { owner: boolean; installFailed: boolean }): { action: BrandAction; label: string; reason?: string } | null {
  switch (item) {
    case "test_sold": return { action: "test-sold", label: "ยืนยันการทดสอบการขาย" };
    case "drain_route": return { action: "set-route", label: "ตั้งเส้นทางส่งยอดขาย", ...(ctx.owner ? {} : { reason: "เฉพาะเจ้าของตั้งเส้นทางได้" }) };
    case "final_url": return ctx.installFailed ? { action: "retry-install", label: "ลองติดตั้งใหม่" } : null;
    default: return null;
  }
}

/** A whole number with thousands separators. An unknown number is "—". */
const count = (value: number | null) => (value === null ? "—" : Math.round(value).toLocaleString("en-US"));
/** Dollars: whole dollars from 100 up, cents below. An unknown amount is "—". */
function usd(value: number | null): string {
  if (value === null) return "—";
  const text = Math.abs(value) >= 100 || Number.isInteger(value) ? Math.round(Math.abs(value)).toLocaleString("en-US") : Math.abs(value).toFixed(2);
  return `${value < 0 ? "−$" : "$"}${text}`;
}

const coreListLabel: Record<CoreListErrorCode, string> = {
  core_binding_missing: "ไม่พบการเชื่อมต่อ Core lifecycle (Core lifecycle binding is missing)",
  core_list_fetch_failed: "ดึงรายการแบรนด์จาก Core ไม่สำเร็จ (Core brand list fetch failed)",
  core_list_response_invalid: "ข้อมูลรายการแบรนด์จาก Core ไม่ถูกต้อง (Core brand list response is invalid)",
  core_list_account_missing: "ยังไม่ได้ตั้งค่าบัญชีสำหรับรายการแบรนด์ Core (Core brand list account is not configured)",
};

/**
 * One gating for the detail panel and the brand row menu, so they cannot drift.
 * The selected row uses the detail inputs (install detail, pendingOperation, recovery_required).
 * Any other row uses brand.status, brand.latest_install?.status and recoveryRequired false. Retry and Recover need the install detail only the selected row has;
 * a brand without a form artifact keeps a disabled Install the menu hides and the handler refuses.
 */
export type BrandActionKey = "install" | "rollback" | "redeploy" | "redeployLatest" | "recover" | "resumeWizard" | "editWizard" | "deleteDraft" | "duplicate" | "retry" | "timeline" | "openSite" | "copyFinalUrl" | "runtimeConfig";
/** disabled without a reason: the action cannot run for any role (Install without a form artifact). disabled with a reason: this role may not run it. */
export interface BrandActionItem { key: BrandActionKey; label: string; group: "deploy" | "other"; tone?: "danger"; disabled?: boolean; reason?: string }
const ownerOnlyReason: Partial<Record<BrandActionKey, string>> = {
  rollback: "เฉพาะเจ้าของย้อนกลับแบรนด์ได้",
  redeploy: "เฉพาะเจ้าของติดตั้งแบรนด์ใหม่ได้",
  redeployLatest: "เฉพาะเจ้าของติดตั้งแบรนด์ใหม่ได้",
  recover: "เฉพาะเจ้าของกู้คืนได้",
  editWizard: "เฉพาะเจ้าของติดตั้งแบรนด์ใหม่ได้",
  deleteDraft: "เฉพาะเจ้าของลบฉบับร่างได้",
};
export interface BrandActionGating {
  brand: LifecycleBrandSummary;
  installStatus?: InstallWithReceipts["status"];
  pendingOperation?: boolean;
  recoveryRequired?: boolean;
  role: Me["role"];
  hasSite: boolean;
  hasRuntime: boolean;
  hasRedeployLatest?: boolean;
  hasResumeWizard?: boolean;
  hasDuplicate?: boolean;
  hasDeleteDraft?: boolean;
  hasRetryTarget?: boolean;
  hasCopy?: boolean;
}
export function brandActionItems(g: BrandActionGating): BrandActionItem[] {
  const { brand } = g;
  const actions = lifecycleMutationAvailability(brand.status, g.installStatus, g.pendingOperation, g.recoveryRequired);
  const owner = g.role === "owner";
  const managed = brand.status !== "unmanaged";
  const items: BrandActionItem[] = [];
  // The server still refuses an employee. The panel shows the action disabled with the reason instead of hiding it.
  const ownerOnly = (item: BrandActionItem): BrandActionItem => (owner ? item : { ...item, disabled: true, reason: ownerOnlyReason[item.key] });
  const missingArtifact = brand.bundle_form_version == null || brand.payload_version == null;
  if (managed && actions.install) items.push({ key: "install", label: "ติดตั้ง", group: "deploy", ...(missingArtifact ? { disabled: true } : {}) });
  if (managed && actions.rollback) items.push(ownerOnly({ key: "rollback", label: "ย้อนกลับ", group: "deploy" }));
  if (managed && brand.status === "live" && actions.rollback) {
    items.push(ownerOnly({ key: "redeploy", label: "ติดตั้งใหม่", group: "deploy" }));
    if (brand.newer_form && g.hasRedeployLatest) items.push(ownerOnly({ key: "redeployLatest", label: "ติดตั้งใหม่พร้อมฟอร์มล่าสุด", group: "deploy" }));
  }
  if (managed && actions.recover) items.push(ownerOnly({ key: "recover", label: "กู้คืน", group: "deploy", tone: "danger" }));
  if (managed && actions.retry && g.hasRetryTarget) items.push({ key: "retry", label: "ลองใหม่", group: "deploy" });
  if (managed && (brand.status === "draft" || brand.status === "failed") && g.hasResumeWizard) items.push({ key: "resumeWizard", label: "ทำต่อในวิซาร์ด", group: "other" });
  // A live brand's wizard finishes with a redeploy, so it has the ติดตั้งใหม่ gating: live, no running operation, owner.
  if (managed && brand.status === "live" && actions.rollback && g.hasResumeWizard) items.push(ownerOnly({ key: "editWizard", label: "แก้ไขในวิซาร์ด", group: "other" }));
  if (managed && g.hasDuplicate) items.push({ key: "duplicate", label: "ทำสำเนา", group: "other" });
  // The server deletes a draft no install ever touched; latest_install null says so.
  if (brand.status === "draft" && brand.latest_install === null && g.installStatus === undefined && !g.pendingOperation && g.hasDeleteDraft) items.push(ownerOnly({ key: "deleteDraft", label: "ลบฉบับร่าง", group: "other", tone: "danger" }));
  items.push({ key: "timeline", label: "ไทม์ไลน์", group: "other" });
  if (g.hasSite) {
    items.push({ key: "openSite", label: "เปิดเว็บไซต์", group: "other" });
    if (g.hasCopy) items.push({ key: "copyFinalUrl", label: "คัดลอก Final URL", group: "other" });
  }
  if (g.hasRuntime) items.push({ key: "runtimeConfig", label: "ตั้งค่าแบรนด์", group: "other" });
  return items;
}

/**
 * wizardRequest: a counter the app raises to open the New brand wizard from its menu.
 * wizardRoute: true while the URL is /brands/new, so back and forward open and close the wizard.
 * routeBrandId: the brand id in the URL path; onSelectBrand and onWizardClosed keep the URL in step with the screen.
 * onNewBrand: the app opens /brands/new for the New brand button, so the wizard has a URL. Without it the button opens the wizard here.
 * routeChip and onChip: the `?chip=` of the URL and the setter that writes it. Without onChip the screen keeps the chip itself (it renders alone in tests).
 * onCountsChanged: called after a write that may change a sidebar badge (a brand action, a route set, the wizard closed or finished).
 */
export function BrandLifecycle({ me, wizardRequest = 0, wizardRoute = false, routeBrandId, onSelectBrand, onWizardClosed, onNewBrand, routeChip, onChip, onCountsChanged }: {
  me: Me;
  wizardRequest?: number;
  wizardRoute?: boolean;
  routeBrandId?: string | null;
  onSelectBrand?: (brandId: string) => void;
  onWizardClosed?: () => void;
  onNewBrand?: () => void;
  routeChip?: BrandChip | null;
  onChip?: (chip: BrandChip) => void;
  onCountsChanged?: () => void;
}) {
  const [fastOpen, setFastOpen] = useState(false);
  const [wizard, setWizard] = useState<{ brandId?: string; initialStep?: number } | null>(null);
  const [duplicateOf, setDuplicateOf] = useState<LifecycleBrandSummary | null>(null);
  const [brands, setBrands] = useState<LifecycleBrandSummary[]>([]);
  const [listLoaded, setListLoaded] = useState(false);
  const [runtimeBrands, setRuntimeBrands] = useState<BrandSummary[]>([]);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [coreListError, setCoreListError] = useState<CoreListError | null>(null);
  // Every live brand's checklist in one read. Null while loading or when the read failed: unknown, so nothing is raised and no step is offered.
  const [checklists, setChecklists] = useState<BrandChecklists | null>(null);
  const [configBrandId, setConfigBrandId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [state, setState] = useState<LifecycleState>();
  const [install, setInstall] = useState<InstallWithReceipts | undefined>();
  const [installError, setInstallError] = useState<string | null>(null);
  const [recovering, setRecoveringState] = useState(false);
  // Mirrors `recovering` for effects that run in the commit that selected a brand, where the state value is still the old one.
  const recoveringRef = useRef(false);
  const setRecovering = (value: boolean) => { recoveringRef.current = value; setRecoveringState(value); };
  const [refresh, setRefresh] = useState(0);
  const [pendingOperation, setPendingOperation] = useState<{ brandId: string; generation: number; installId: string } | null>(null);
  // A deploy item chosen on a non-selected row selects that brand first; the item runs once the selection has committed,
  // through the same handlers and tracking as the detail buttons.
  const queuedDeploy = useRef<{ key: BrandActionKey; brandId: string } | null>(null);
  // The four steps of the selected brand. Empty while loading.
  const [steps, setSteps] = useState<ChecklistStep[]>([]);
  // undefined while loading, null when the request failed (a core-only brand has no factory revisions).
  const [revisions, setRevisions] = useState<BrandRevisionsResponse | null | undefined>();
  const [revisionsRetrying, setRevisionsRetrying] = useState(false);
  // The Final URL, shown in a read-only input after the clipboard was missing or refused it.
  const [manualCopyUrl, setManualCopyUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Each toast has its own id, which keys the Toast: an equal text from a second action restarts the full countdown.
  const [toast, setToast] = useState<{ id: number; kind: "ok" | "err"; text: string } | null>(null);
  const toastSeq = useRef(0);
  const showToast = (kind: "ok" | "err", text: string) => setToast({ id: (toastSeq.current += 1), kind, text });
  const dismissToast = useCallback(() => setToast(null), []);
  // Brands whose pause or resume request is in flight; the row button stays off so one confirm sends one request.
  const [toggling, setToggling] = useState<ReadonlySet<string>>(new Set());
  const operationGeneration = useRef(0);
  const checklistSeq = useRef(0);
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  // The brand and current_revision_id the latest revisions fetch was issued for, and a sequence number so only the latest fetch commits.
  const revisionsFetch = useRef<{ brandId: string; currentRevisionId: string | null; seq: number } | null>(null);
  // A failed row-menu copy on another brand selects that brand first; the URL rides along and lands in its detail field.
  const pendingManualCopy = useRef<{ brandId: string; url: string } | null>(null);
  const [confirm, confirmDialog, cancelConfirm] = useConfirm();
  // Set route opens the brand's runtime config through the shared action path. Install tracking keeps its own handlers below: they need the selected brand's state.
  // After a fix succeeds only the acted brand's data is read again. The selection reset stays out of it: it would close an open config of the brand on screen.
  function onActionDone(action: BrandAction, acted: Array<{ id: string }>) {
    void load();
    onCountsChanged?.();
    const current = selectedIdRef.current;
    if (!current || !acted.some((brand) => brand.id === current)) return;
    // A retry starts an install, which the selection reset picks up through the history read.
    if (action === "retry-install") setRefresh((value) => value + 1);
    else refreshChecklist(current);
  }
  function refreshChecklist(brandId: string) {
    const seq = ++checklistSeq.current;
    void api.checklist(brandId).then((result) => {
      if (seq !== checklistSeq.current || selectedIdRef.current !== brandId) return;
      setSteps(stepsFromChecklist(result));
    }, () => undefined);
  }
  const brandActions = useBrandActions({ onSetRoute: (brand) => setConfigBrandId(brand.id), onDone: onActionDone });
  // undefined is loading and null is failed, so the detail panel can say which.
  const weekState = useFunnelWindowState("7d", refresh);
  const weekFunnel = weekState ?? null;
  const [period, setPeriod] = useState<BrandPeriod>("7d");
  // The chip is in the URL (`?chip=`), so a Home card opens the list already filtered and Back returns to it. Sort and search are view preferences.
  const [ownChip, setOwnChip] = useState<BrandChip>("all");
  const chip = onChip ? (routeChip ?? "all") : ownChip;
  const setChip = (next: BrandChip) => (onChip ? onChip(next) : setOwnChip(next));
  const [sort, setSort] = useState<BrandSortMode>("issues");
  const [search, setSearch] = useState("");
  // The brand scope (sidebar control) decides which brands show: paused and retired brands and demo<digits> brands are hidden by default.
  // The "แสดงแบรนด์ทดลอง" box on this screen is the scope's own demo toggle.
  const brandScope = useBrandScope();
  const showDemo = brandScope.scope.showDemo;
  const setShowDemo = (value: boolean) => brandScope.setScope({ ...brandScope.scope, showDemo: value });
  // load() is memoised on the selection, so it reads the checkbox through a ref.
  const showDemoRef = useRef(showDemo);
  showDemoRef.current = showDemo;
  const owner = me.role === "owner";
  // The clock behind the freshness of the AdKit numbers. A brand with nothing left to do never re-renders on its own, so a timer moves it on.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  // The 7-day period reuses the week report, so one request serves both.
  const ownState = useFunnelWindowState(period === "7d" ? null : period, refresh);
  const periodState = period === "7d" ? weekState : ownState;
  const periodFunnel = periodState ?? null;
  // The spend API answers 403 to an Employee, so only the Owner asks, and only the Owner sees money columns.
  const spendState = useSpendReportState(period, owner, refresh);
  const spend = spendState ?? null;
  // The stage dots read 30 days of the funnel and of the conversion rows, whatever period the money columns show.
  const stageFunnel = useFunnelWindow("30d", refresh);
  // Today's spend and the campaigns decide the Google Ads chip; the upload facts are exact per brand (brand-facts.ts).
  const spendToday = useSpendReportState("today", owner, refresh) ?? null;
  const dead = useBrandDeadCount(selectedId, period, owner, refresh);
  const adsData = useAdsCampaigns(refresh);
  // The gclid warning is about paid clicks, so only brands that spend today are asked.
  const spendingIds = useMemo(() => (spendToday ? [...new Set(spendToday.brands.filter((row) => row.cost > 0).map((row) => row.brand_id))].sort() : []), [spendToday]);
  const noGclid = useNoGclid(spendingIds, refresh);
  const brandIds = useMemo(() => brands.map((b) => b.brand_id), [brands]);
  const uploadFacts = useUploadFacts(brandIds, refresh);

  useEffect(() => { if (wizardRequest > 0) setWizard({}); }, [wizardRequest]);
  // The wizard replaces this screen's JSX, which hides {confirmDialog}; close an open question so it cannot come back later.
  useEffect(() => { if (wizard) cancelConfirm(); }, [wizard]);
  // Entering /brands/new shows the new-brand wizard, in place of a resumed draft (brandId set) if one is open.
  // A resumed draft is not the new-brand route, so leaving /brands/new keeps it open.
  useEffect(() => setWizard((w) => (wizardRoute ? (w?.brandId ? {} : (w ?? {})) : w && !w.brandId ? null : w)), [wizardRoute]);
  useEffect(() => {
    if (routeBrandId && routeBrandId !== selectedId) setSelectedId(routeBrandId);
    // The route is the source of truth: a resumed draft stays open only while the URL names its brand. On /brands/new the new-brand wizard takes its place.
    setWizard((w) => (w?.brandId && w.brandId !== routeBrandId ? (wizardRoute ? {} : null) : w));
  }, [routeBrandId]);
  // Back from an unknown brand id: drop the dead selection so load() picks the first brand. It also runs when the list arrives
  // after the route change. A valid selection stays.
  useEffect(() => {
    if (!routeBrandId && listLoaded && selectedId && !brands.some((b) => b.brand_id === selectedId)) setSelectedId(null);
  }, [routeBrandId, listLoaded, brands]);

  const load = useCallback(async (token = { selectedId, generation: operationGeneration.current }) => {
    try {
      const [lifecycle, runtime, batch] = await Promise.allSettled([api.lifecycleBrands(), api.brands(), api.checklists()]);
      if (!isCurrentRefresh(token.selectedId, token.generation, selectedId, operationGeneration.current)) return;
      if (lifecycle.status === "rejected") throw lifecycle.reason;
      const result = lifecycle.value;
      setBrands(result.brands);
      setListLoaded(true);
      setCoreListError(result.core_error ?? null);
      setChecklists(batch.status === "fulfilled" ? batch.value : null);
      if (runtime.status === "fulfilled") {
        setRuntimeBrands(runtime.value.brands);
        setRuntimeError(null);
      } else {
        setRuntimeError("โหลด runtime config ไม่สำเร็จ กรุณารีเฟรช");
      }
      // A hidden demo brand is never selected for the operator: with only demo brands and the box off, nothing is selected.
      const first = result.brands.find((brand) => showDemoRef.current || !isDemoBrand(brand));
      if (!selectedId && !routeBrandId && first) setSelectedId(first.brand_id);
    } catch (e) {
      if (isCurrentRefresh(token.selectedId, token.generation, selectedId, operationGeneration.current)) {
        setError(e instanceof ApiError ? e.thai : "โหลด lifecycle ไม่สำเร็จ");
      }
    }
  }, [selectedId]);
  const selected = useMemo(() => brands.find((b) => b.brand_id === selectedId), [brands, selectedId]);
  // A layout effect: the per-brand reset must run in the commit that first shows the brand's controls, before
  // any click can reach them. A passive effect runs after that commit, so a quick click on Runtime config,
  // Install or Redeploy was overwritten by the reset.
  useLayoutEffect(() => {
    let active = true;
    operationGeneration.current += 1;
    // A dialog opened for the previous brand must not stay open over this one, and a read still pending for it must not open one.
    cancelConfirm();
    brandActions.invalidate();
    setState(undefined);
    setInstall(undefined);
    setInstallError(null);
    setPendingOperation(null);
    setConfigBrandId(null);
    setSteps([]);
    setRevisions(undefined);
    setManualCopyUrl(null);
    if (pendingManualCopy.current && selected?.brand_id === pendingManualCopy.current.brandId) {
      setManualCopyUrl(pendingManualCopy.current.url);
      pendingManualCopy.current = null;
    }
    if (!selected) { setRecovering(false); return () => { active = false; }; }
    setRecovering(true);
    const token = operationToken();
    setState(reduceLifecycleState(undefined, { type: "brand", brand: selected }));
    fetchRevisions(selected.brand_id, selected.current_revision_id, () => active);
    void api.checklist(selected.brand_id).then((result) => {
      if (!active) return;
      setSteps(stepsFromChecklist(result));
    }, () => undefined);
    void (async () => {
      try {
        const history = await installHistory(selected.brand_id);
        if (!active || !canCommit(token, selected.brand_id)) return;
        // The API returns newest first. An active operation takes precedence
        // over terminal history; otherwise show the latest attempt, even if
        // a dispatch failure left the factory brand live or draft.
        const latest = history.find((row) => row.status === "queued" || row.status === "running") ?? history[0];
        if (!latest) return;
        setInstallError(latest.error);
        // Only an active install is polled. A terminal one is read once below and never polled.
        if (latest.status === "queued" || latest.status === "running") {
          setPendingOperation({ brandId: selected.brand_id, generation: token.generation, installId: latest.install_id });
        }
        const detail = await api.installDetail(latest.install_id);
        if (active && detail.install_id === latest.install_id) commitInstallDetail(detail, token);
      } catch (e) {
        if (active && canCommit(token, selected.brand_id)) setError(e instanceof ApiError ? e.thai : "โหลดประวัติ install ไม่สำเร็จ");
      } finally {
        if (active && canCommit(token, selected.brand_id)) setRecovering(false);
      }
    })();
    return () => { active = false; };
  }, [selected?.brand_id, refresh]);
  // A refreshed brand list gives `selected` a new object with the same brand_id; sync the server runtime status without the reset above.
  useEffect(() => {
    if (!selected) return;
    setState((previous) => previous && previous.brand?.brand_id === selected.brand_id ? reduceLifecycleState(previous, { type: "brand_refresh", brand: selected }) : previous);
  }, [selected]);
  useEffect(() => { void load(); }, [load, refresh]);
  // Computed rows (drain_route, leadsgate_postbacks, final_url) turn true server-side after the page loaded (the VPS drain creates the
  // conversion action within ~10 minutes). While one is open and the tab is visible, re-read the checklist every 60 s.
  const computedOpen = Boolean(selected) && computedChecklistItems.some((item) => !steps.find((step) => step.item === item)?.done);
  useEffect(() => {
    if (!selected || !computedOpen) return;
    const brandId = selected.brand_id;
    let active = true;
    let inFlight = false;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || inFlight) return;
      const token = operationToken();
      const seq = ++checklistSeq.current;
      inFlight = true;
      void api.checklist(brandId).then((result) => {
        // An attest that started after this poll bumped the counter: this response is older than that write and is dropped.
        if (!active || seq !== checklistSeq.current || !canCommit(token, brandId)) return;
        // Every step merges, test_sold too: this read can drop an action's refresh by taking the counter, so it must carry what that refresh would.
        // A finished step is never reopened by an older answer.
        const fresh = stepsFromChecklist(result);
        setSteps((previous) => previous.length === 0 ? fresh : previous.map((step) => {
          const next = fresh.find((s) => s.item === step.item);
          return next && (next.done || !step.done) ? next : step;
        }));
      }, () => undefined).finally(() => { inFlight = false; });
    }, checklistRefreshMs);
    return () => { active = false; clearInterval(timer); };
  }, [selected?.brand_id, computedOpen]);
  // A rollback, redeploy or install moves the brand's current revision without changing the selection: reload so the
  // rollback target named in the confirm is the one the server would pick now.
  // It compares with the value the latest fetch was issued for, not with the loaded data, so a move that lands while the
  // first fetch is in flight still gets one more fetch, and a response that stays behind cannot loop.
  useEffect(() => {
    if (!selected) return;
    const last = revisionsFetch.current;
    if (last && last.brandId === selected.brand_id && last.currentRevisionId === selected.current_revision_id) return;
    let active = true;
    fetchRevisions(selected.brand_id, selected.current_revision_id, () => active);
    return () => { active = false; };
  }, [selected?.brand_id, selected?.current_revision_id]);
  useEffect(() => {
    const pending = pendingOperation && pendingOperation.brandId === selectedId && pendingOperation.generation === operationGeneration.current
      ? pendingOperation
      : undefined;
    if (!shouldRecoverAcceptedInstall(pending?.brandId, pending?.installId, selectedId, install, state)) return;
    if (!selectedId) return;
    // Once a newer dispatch is accepted, always poll that accepted operation;
    // the displayed install may still be an older terminal attempt.
    const installId = pending!.installId;
    const token = { selectedId, generation: operationGeneration.current };
    let active = true;
    let attempts = 0;
    const maxAttempts = 120;
    // Stop reading at a terminal status even when the answer can no longer be shown (operator moved on, newer
    // operation): only a re-render with a still-pending install starts a new timer.
    const stop = () => { active = false; window.clearInterval(timer); };
    const timer = window.setInterval(() => { void api.installDetail(installId).then((next) => {
      attempts += 1;
      if (!active) return;
      const terminal = next.install_id === installId && (next.status === "ready" || next.status === "failed" || next.status === "rolled_back");
      if (terminal || attempts >= maxAttempts) stop();
      if (!canCommit(token, next.brand_id) || next.install_id !== installId) return;
      commitInstallDetail(next, token);
      if (terminal) void load(token);
    }, () => {
      attempts += 1;
      if (!active || attempts < maxAttempts) return;
      stop();
      if (canCommit(token, selectedId)) {
        setPendingOperation(null);
        setError("ติดตาม lifecycle ไม่สำเร็จภายในเวลาที่กำหนด");
      }
    }); }, 3000);
    return stop;
  }, [install, pendingOperation, selectedId, state, load]);

  function fetchRevisions(brandId: string, currentRevisionId: string | null, isActive: () => boolean, retrying = false) {
    const seq = (revisionsFetch.current?.seq ?? 0) + 1;
    revisionsFetch.current = { brandId, currentRevisionId, seq };
    setRevisionsRetrying(retrying);
    const latest = () => isActive() && revisionsFetch.current?.seq === seq;
    void api.brandRevisions(brandId).then(
      (result) => { if (latest()) { setRevisions(result); setRevisionsRetrying(false); } },
      () => { if (latest()) { setRevisions(null); setRevisionsRetrying(false); } },
    );
  }
  // The failed state stays mounted while the retry runs, so the focused Retry button keeps focus.
  function retryRevisions() {
    if (!selected || revisionsRetrying) return;
    const brandId = selected.brand_id;
    fetchRevisions(brandId, selected.current_revision_id, () => selectedIdRef.current === brandId, true);
  }
  function operationToken() {
    return { selectedId, generation: operationGeneration.current };
  }
  function canCommit(token: { selectedId: string | null; generation: number }, resultBrandId: string) {
    return isCurrentOperationResult(token.selectedId, token.generation, selectedId, operationGeneration.current, resultBrandId);
  }
  function commitInstallDetail(detail: InstallWithReceipts, token: { selectedId: string | null; generation: number }, retry?: { install_id: string; compensation_install_id?: string }) {
    if (!canCommit(token, detail.brand_id)) return false;
    setInstall(detail);
    if (detail.status !== "queued" && detail.status !== "running") setPendingOperation(null);
    setState((previous) => {
      const next = reduceLifecycleState(previous, { type: "install", install: detail });
      return retry ? reduceLifecycleState(next, { type: "retry", ...retry }) : next;
    });
    return true;
  }
  async function act(action: () => Promise<unknown>) {
    const token = operationToken();
    try {
      setError(null);
      await action();
      await load(token);
    } catch (e) {
      if (isCurrentRefresh(token.selectedId, token.generation, selectedId, operationGeneration.current)) {
        setError(e instanceof ApiError ? e.thai : "ดำเนินการไม่สำเร็จ");
      }
    }
  }
  async function dispatchOperation(action: () => Promise<{ install_id: string }>, retryOf?: string) {
    if (!selected) return;
    operationGeneration.current += 1;
    const token = operationToken();
    let installId: string | undefined;
    setRecovering(true);
    try {
      setError(null);
      setInstallError(null);
      const result = await action();
      installId = result.install_id;
      if (canCommit(token, selected.brand_id)) setPendingOperation({ brandId: selected.brand_id, generation: token.generation, installId: result.install_id });
      const detail = await api.installDetail(result.install_id);
      if (detail.install_id === installId && commitInstallDetail(detail, token, retryOf ? { install_id: retryOf, compensation_install_id: installId } : undefined)) await load(token);
    } catch (e) {
      if (!canCommit(token, selected.brand_id)) return;
      // A rejected dispatch still creates an install row. Preserve its ID and
      // recover its failed detail so Retry is reachable without a reload.
      const failure = e instanceof ApiError ? e.body as (ApiError["body"] & { install_id?: unknown; active_install_id?: unknown }) : null;
      const failedId = failure?.install_id ?? failure?.active_install_id;
      const message = failure?.message ?? (e instanceof ApiError ? e.thai : "ดำเนินการไม่สำเร็จ");
      setError(message);
      if (!installId && typeof failedId === "string") {
        installId = failedId;
        setError(null);
        setInstallError(message);
        setPendingOperation({ brandId: selected.brand_id, generation: token.generation, installId });
        try {
          const detail = await api.installDetail(installId);
          if (detail.install_id === installId) commitInstallDetail(detail, token);
        } catch { /* The existing poll recovers a transient detail failure. */ }
      } else if (!installId) setPendingOperation(null);
    } finally {
      if (canCommit(token, selected.brand_id)) setRecovering(false);
    }
  }
  /** Asks first. False when declined, or when the brand changed while the dialog was open (the generation moved on). */
  async function confirmForBrand(options: ConfirmOptions): Promise<boolean> {
    const generation = operationGeneration.current;
    const ok = await confirm(options);
    return ok && operationGeneration.current === generation;
  }
  async function rollback(brand: LifecycleBrandSummary | undefined = selected) {
    if (!brand) return;
    const brandId = brand.brand_id;
    const loaded = revisions?.brand_id === brandId ? revisions : undefined;
    const targetId = loaded?.rollback_target_revision_id ?? null;
    const target = targetId ? loaded?.revisions.find((r) => r.revision_id === targetId) : undefined;
    // Unknown (loading or failed) keeps the confirm open: the server picks the target and is the authority.
    const body: ReactNode = !loaded ? "ยังไม่ทราบเวอร์ชันเป้าหมายของการย้อนกลับ (Rollback target unknown: the revision history is loading or could not be loaded)."
      : !targetId ? "ไม่มีเวอร์ชันเป้าหมายให้ย้อนกลับ (No rollback target for this brand)."
      : `ย้อนกลับแบรนด์ไปที่เวอร์ชัน ${target ? `#${target.revision} ` : ""}(${targetId}) (Roll the brand back to revision ${target ? `#${target.revision} ` : ""}(${targetId})).`;
    const ok = await confirmForBrand({
      title: "ย้อนกลับแบรนด์นี้เป็นเวอร์ชันก่อนหน้า?",
      body,
      confirmLabel: "ย้อนกลับ",
      tone: "danger",
      confirmDisabled: Boolean(loaded) && !targetId,
    });
    if (!ok) return;
    await dispatchOperation(() => api.rollbackLifecycle(brandId));
  }
  async function copyFinalUrl(target: LifecycleBrandSummary | undefined = selected) {
    if (!target) return;
    const url = finalUrl(target.hostnames);
    if (!url) return;
    const brandId = target.brand_id;
    const domain = target.hostnames[0];
    // jsdom and a non-HTTPS origin have no navigator.clipboard, and a present one can still reject (permission, focus).
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard) throw new Error("clipboard unavailable");
      await clipboard.writeText(url);
      pendingManualCopy.current = null;
      if (selectedIdRef.current === brandId) setManualCopyUrl(null);
      showToast("ok", `คัดลอก Final URL ของ ${domain} แล้ว (Copied the Final URL for ${domain})`);
    } catch {
      // The read-only field lives in the selected brand's detail: select the row first, then show it there.
      // The selection reset runs after this commit, so the pending URL rides along and is applied there.
      if (selectedIdRef.current !== brandId) {
        pendingManualCopy.current = { brandId, url };
        setSelectedId(brandId);
        onSelectBrand?.(brandId);
      } else {
        setManualCopyUrl(url);
      }
      showToast("err", `คัดลอกอัตโนมัติไม่ได้ กรุณาคัดลอก Final URL ของ ${domain} จากช่องข้างปุ่มเอง (Could not copy; copy the Final URL from the field by hand)`);
    }
  }
  // Pause lives in core and the factory brand stays live, so a paused brand can be redeployed; it stays paused.
  function pausedNote(brandId: string | null = selectedId) {
    return runtimeBrands.find((brand) => brand.brand_id === brandId)?.status === "paused" ? "\n\nแบรนด์นี้ยังคงหยุดชั่วคราว (The brand stays paused.)" : "";
  }
  async function redeploy(target: LifecycleBrandSummary | undefined = selected) {
    if (!target) return;
    const brandId = target.brand_id;
    const ok = await confirmForBrand({
      title: "ติดตั้งแบรนด์นี้ใหม่ด้วยเวอร์ชันเทมเพลตและ form ปัจจุบัน?",
      body: `Redeploy at the current template version and form. If a step fails, it rolls back to the previous version.${pausedNote(brandId)}`,
      confirmLabel: "ติดตั้งใหม่",
    });
    if (!ok) return;
    await dispatchOperation(() => api.redeploy(brandId));
  }
  async function redeployLatest(target: LifecycleBrandSummary | undefined = selected) {
    const newer = target?.newer_form;
    if (!target || !newer) return;
    const brandId = target.brand_id;
    const ok = await confirmForBrand({
      title: `ติดตั้งแบรนด์นี้ใหม่พร้อมฟอร์ม ${newer.bundle_form_version} แทน ${target.bundle_form_version ?? "—"}?`,
      body: `Redeploy with form ${newer.bundle_form_version}, replacing ${target.bundle_form_version ?? "the current form"}. If a step fails, it rolls back to the previous version and form.${pausedNote(brandId)}`,
      confirmLabel: "ติดตั้งใหม่พร้อมฟอร์มล่าสุด",
    });
    if (!ok) return;
    await dispatchOperation(() => api.redeploy(brandId, newer.form_artifact_id));
  }
  async function startInstall(target: LifecycleBrandSummary | undefined = selected) {
    if (!target) return;
    // The detail button is disabled and the menu hides Install for this; refuse here too so no path sends the POST.
    if (target.bundle_form_version == null || target.payload_version == null) return;
    await dispatchOperation(() => api.install(target.brand_id, target.current_revision_id ?? undefined));
  }
  async function retry() {
    if (!selected || !install) return;
    await retryFor(selected, install.install_id);
  }
  async function retryFor(brand: LifecycleBrandSummary, installId?: string) {
    const id = installId ?? (brand.brand_id === selectedIdRef.current ? install?.install_id : brand.latest_install?.install_id);
    if (!id) return;
    await dispatchOperation(async () => { const accepted = await api.retryInstall(id); return accepted; }, id);
  }
  async function recover(target: LifecycleBrandSummary | undefined = selected) {
    if (!target) return;
    const brandId = target.brand_id;
    const ok = await confirmForBrand({
      title: "กู้คืนแบรนด์นี้?",
      body: "Recover runs the compensation install for this brand.",
      confirmLabel: "กู้คืน",
      tone: "danger",
    });
    if (!ok) return;
    await dispatchOperation(() => api.recover(brandId));
  }

  /** Deletes a draft that was never installed. The server refuses any other brand. */
  async function deleteDraft(brand: LifecycleBrandSummary) {
    const name = brand.hostnames[0] ?? brand.name ?? brand.brand_id;
    const ok = await confirm({
      title: "ลบฉบับร่างนี้?",
      body: `${name} ข้อมูลในฉบับร่างจะถูกลบถาวร กู้คืนไม่ได้ และโดเมนจะว่างให้สร้างใหม่`,
      confirmLabel: "ลบฉบับร่าง",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.deleteDraft(brand.brand_id);
      showToast("ok", `ลบฉบับร่าง ${name} แล้ว`);
      setSelectedId((current) => (current === brand.brand_id ? null : current));
      // Read now: the owner may have opened another brand while the request ran.
      if (window.location.pathname === routePath({ view: "brands", brandId: brand.brand_id })) navigate(routePath({ view: "brands", brandId: null }));
      onCountsChanged?.();
    } catch (e) {
      showToast("err", e instanceof ApiError && e.body?.error === "draft_not_deletable" ? "ลบไม่ได้ ฉบับร่างนี้เริ่มติดตั้งแล้ว" : e instanceof ApiError ? e.thai : "ลบฉบับร่างไม่สำเร็จ");
    }
    setRefresh((value) => value + 1);
  }

  /** Pause or resume from the table row. The confirm text matches the ConfigPanel button. */
  async function toggleStatus(runtime: BrandSummary) {
    const pausing = runtime.status === "live";
    const ok = await confirm({
      title: pausing ? "หยุดแบรนด์นี้ชั่วคราว?" : "เปิดแบรนด์นี้ต่อ?",
      body: pausing ? "Pause stops new leads on this brand until it is resumed." : "Resume starts taking leads again.",
      confirmLabel: pausing ? "หยุดชั่วคราว" : "เปิดใช้งานต่อ",
      tone: pausing ? "danger" : "default",
    });
    if (!ok) return;
    const brandId = runtime.brand_id;
    setToggling((previous) => new Set(previous).add(brandId));
    try {
      await api.setStatus(brandId, pausing ? "pause" : "resume");
      showToast("ok", pausing ? "หยุดแบรนด์แล้ว" : "เปิดแบรนด์แล้ว");
      await load();
      onCountsChanged?.();
    } catch (e) {
      showToast("err", e instanceof ApiError ? e.thai : "ไม่สำเร็จ");
    } finally {
      setToggling((previous) => {
        const next = new Set(previous);
        next.delete(brandId);
        return next;
      });
    }
  }

  /** A row menu item acts on its row's brand through the same handlers as the detail buttons. */
  function runDeploy(key: BrandActionKey, brand: LifecycleBrandSummary) {
    switch (key) {
      case "install": void startInstall(brand); break;
      case "rollback": void rollback(brand); break;
      case "redeploy": void redeploy(brand); break;
      case "redeployLatest": void redeployLatest(brand); break;
      case "recover": void recover(brand); break;
      case "retry": void retryFor(brand); break;
    }
  }
  // The selection reset runs in a layout effect, so this passive effect sees the new brand selected with a fresh generation.
  // It waits until the history recovery is done (the detail hides deploy buttons while it runs) and, for Rollback, until the
  // revisions of this brand loaded or failed, then re-checks the shared gating: an item the detail would not offer is dropped.
  useEffect(() => {
    const queued = queuedDeploy.current;
    if (!queued || !selected) return;
    // The row's own click queues and selects in one step, so an effect still pending from the previous brand's commit can run in between: keep the queue while the selection is on its way.
    if (selected.brand_id !== queued.brandId) { if (selectedIdRef.current !== queued.brandId) queuedDeploy.current = null; return; }
    if (recoveringRef.current) return;
    if (queued.key === "rollback" && (revisions === undefined || (revisions !== null && revisions.brand_id !== queued.brandId))) return;
    queuedDeploy.current = null;
    if (rowMenuItems(selected).some((item) => item.key === queued.key && !item.disabled)) runDeploy(queued.key, selected);
  }, [selectedId, selected, recovering, revisions]);
  function rowAction(key: BrandActionKey, brand: LifecycleBrandSummary) {
    const site = siteUrl(brand.hostnames);
    switch (key) {
      case "install":
      case "rollback":
      case "redeploy":
      case "redeployLatest":
      // Retry on another row is queued like the deploys: the install detail only the selected row has decides between Retry and Recover.
      case "retry":
        if (brand.brand_id === selectedIdRef.current) runDeploy(key, brand);
        else {
          queuedDeploy.current = { key, brandId: brand.brand_id };
          selectedIdRef.current = brand.brand_id;
          setSelectedId(brand.brand_id);
          onSelectBrand?.(brand.brand_id);
        }
        break;
      // Recover exists only on the selected row.
      case "recover": if (brand.brand_id === selectedIdRef.current) runDeploy(key, brand); break;
      case "resumeWizard":
      case "editWizard": setWizard({ brandId: brand.brand_id }); break;
      case "duplicate": setDuplicateOf(brand); break;
      case "deleteDraft": void deleteDraft(brand); break;
      case "timeline": navigate(routePath({ view: "brand-timeline", brandId: brand.brand_id })); break;
      case "openSite": if (site) window.open(site, "_blank", "noopener,noreferrer"); break;
      case "copyFinalUrl": void copyFinalUrl(brand); break;
      case "runtimeConfig": setConfigBrandId(brand.brand_id); break;
    }
  }

  /** The row menu gating equals the detail panel: the selected row uses the detail inputs, any other row brand.status and latest_install. Retry and Recover stay on the selected row with install detail loaded; a disabled Install (missing form artifact, no role can run it) is hidden; an action only the Owner may run shows disabled with a reason. */
  function rowMenuItems(brand: LifecycleBrandSummary): RowMenuItem[] {
    const isSelected = brand.brand_id === selectedId;
    const gating = isSelected
      ? {
        installStatus: install?.status,
        pending: recovering || (pendingOperation?.brandId === selectedId && pendingOperation.generation === operationGeneration.current),
        recoveryRequired: install?.recovery_required === true,
      }
      : {
        installStatus: brand.latest_install?.status,
        pending: false,
        recoveryRequired: false,
      };
    const site = siteUrl(brand.hostnames);
    return brandActionItems({
      brand, installStatus: gating.installStatus, pendingOperation: gating.pending, recoveryRequired: gating.recoveryRequired,
      role: me.role, hasSite: site !== null, hasRuntime: runtimeBrands.some((runtime) => runtime.brand_id === brand.brand_id),
      hasRedeployLatest: true, hasResumeWizard: true, hasDuplicate: true, hasDeleteDraft: true,
      hasRetryTarget: isSelected && install !== undefined,
      hasCopy: true,
    }).filter((item) => !item.disabled || item.reason).map((item): RowMenuItem => ({
      key: item.key, label: item.label, group: item.group, tone: item.tone,
      ...(item.disabled ? { disabled: true, reason: item.reason } : {}),
      onSelect: () => rowAction(item.key, brand),
    }));
  }

  /**
   * What the batch read says about one brand: template_approved, drain_route and test_sold for nextAction, checklistFailing for the chip.
   * A brand the batch does not list (not live) or a failed read gives nothing, so it never raises an issue and never blocks.
   */
  function checklistFacts(brandId: string): Pick<LifecycleRow, "template_approved" | "drain_route" | "test_sold"> {
    const entry = checklists?.brands[brandId];
    if (!entry) return {};
    const flags = checklistFlags(entry);
    return { template_approved: entry.template_approved, drain_route: flags.drain_route, test_sold: flags.test_sold };
  }
  /** What nextAction reads for a row. The selected brand adds what only its install detail knows: the newest install status and recovery_required. */
  function rowModel(brand: LifecycleBrandSummary, runtime: BrandSummary | undefined): LifecycleRow {
    const isSelected = brand.brand_id === selectedId;
    return {
      status: brand.status,
      // Without core state every factory brand reads sync_error; core_error already reports that outage once.
      runtime_sync_status: coreListError ? "ready" : brand.runtime_sync_status,
      bundle_form_version: brand.bundle_form_version,
      payload_version: brand.payload_version,
      latest_install: isSelected && install ? { status: install.status } : brand.latest_install,
      paused: runtime?.status === "paused",
      recovery_required: isSelected && install?.recovery_required === true,
      ...checklistFacts(brand.brand_id),
    };
  }
  /** The row's one primary button. Install and Retry wait while an operation or the history read of the selected brand is running; Resume waits for its own request. */
  function rowPrimary(brand: LifecycleBrandSummary, runtime: BrandSummary | undefined): NextAction {
    const action = nextAction(rowModel(brand, runtime), me.role);
    const busy = brand.brand_id === selectedId && (recovering || (pendingOperation?.brandId === selectedId && pendingOperation.generation === operationGeneration.current));
    if (action.disabled) return action;
    if ((action.kind === "install" || action.kind === "retry") && busy) return { ...action, disabled: true };
    if (action.kind === "resume") {
      // Resume flips the runtime status, so it only runs on a runtime row that really is paused.
      if (!runtime) return { ...action, disabled: true, reason: "โหลดข้อมูล runtime ไม่สำเร็จ" };
      if (runtime.status !== "paused") return { ...action, disabled: true, reason: "runtime ยังไม่หยุดชั่วคราว รีเฟรชแล้วลองใหม่" };
      if (toggling.has(brand.brand_id)) return { ...action, disabled: true };
    }
    return action;
  }
  function runPrimary(action: NextAction, brand: LifecycleBrandSummary, runtime: BrandSummary | undefined) {
    switch (action.kind) {
      case "install": rowAction("install", brand); break;
      // A failed install that holds recovery evidence shows Recover; only the selected brand knows that.
      case "retry": if (brand.brand_id === selectedIdRef.current && install?.recovery_required === true) void recover(brand); else rowAction("retry", brand); break;
      case "resume": if (runtime) void toggleStatus(runtime); break;
      case "open":
      case "test-sold": setSelectedId(brand.brand_id); onSelectBrand?.(brand.brand_id); break;
      case "set-route": void brandActions.run("set-route", { id: brand.brand_id, name: brand.name ?? brand.brand_id, domain: brand.hostnames[0] ?? brand.brand_id }); break;
      case "approve-template": navigate(routePath({ view: "templates", templateId: checklists?.brands[brand.brand_id]?.template_waiting_id ?? null })); break;
    }
  }
  /**
   * The menu holds every action but the one the primary button already runs. Pause and Resume join it:
   * Resume is the primary of a paused brand, so a paused brand has no Pause item.
   */
  function menuItemsFor(brand: LifecycleBrandSummary, runtime: BrandSummary | undefined, primary: NextAction): RowMenuItem[] {
    const items = rowMenuItems(brand).filter((item) => !(
      (primary.kind === "install" && item.key === "install")
      || (primary.kind === "retry" && (item.key === "retry" || item.key === "recover"))
    ));
    if (runtime && (runtime.status === "paused" || runtime.status === "live") && primary.kind !== "resume") {
      const pausing = runtime.status === "live";
      // Only the Owner pauses (the server refuses an employee); an employee sees the item disabled with the reason.
      items.push({
        key: "toggleStatus", label: pausing ? "หยุดชั่วคราว" : "เปิดใช้งานต่อ", group: "other", tone: pausing ? "danger" : undefined,
        ...(pausing && !owner ? { disabled: true, reason: "เฉพาะเจ้าของหยุดแบรนด์ได้" } : {}),
        onSelect: () => { if (!toggling.has(brand.brand_id)) void toggleStatus(runtime); },
      });
    }
    return items;
  }

  /** A fix button in the checklist runs its action through the shared dialog path. */
  function fixStep(item: ChecklistItemName) {
    if (!selected) return;
    const fix = checklistFix(item, { owner, installFailed: (install?.status ?? selected.latest_install?.status) === "failed" });
    if (!fix || fix.reason) return;
    void brandActions.run(fix.action, {
      id: selected.brand_id, name: selected.name ?? selected.brand_id, domain: selected.hostnames[0] ?? selected.brand_id,
      installId: install?.install_id ?? selected.latest_install?.install_id ?? null,
    });
  }
  // The AdKit numbers are the Owner's. Spend older than 2 hours reads "—", like every other number of unknown age.
  // Each number says "…" while its source loads and "—" when it failed or has no data.
  const whileLoading = (state: unknown, value: string) => (state === undefined ? "…" : value);
  const adkit: DetailAdkit | undefined = owner && selected ? (() => {
    const fresh = brandSpendFresh(spend, selected.brand_id, new Date(clock));
    const money = brandMoney(selected.brand_id, runtimeBrands, periodFunnel, spend);
    const brandRows = spend ? spend.brands.filter((row) => row.brand_id === selected.brand_id) : [];
    const latest = brandRows.map((row) => row.updated_at).sort().at(-1);
    const stamp = latest ? new Date(latest).toLocaleString("th-TH", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Bangkok" }) : "—";
    const both = spendState === undefined || periodState === undefined;
    return {
      periodLabel: BRAND_PERIODS.find(([key]) => key === period)?.[1] ?? period,
      spendText: whileLoading(spendState, fresh ? money.spendText : "—"), spendEstimated: fresh && money.estimated, profitText: both ? "…" : fresh ? usd(money.profit) : "—",
      leadsText: whileLoading(periodState, count(money.leads)),
      failedText: dead.state === "loading" ? "…" : dead.state === "error" ? "—" : `${dead.count.toLocaleString("en-US")}${dead.more ? "+" : ""}`,
      updatedText: whileLoading(spendState, stamp),
    };
  })() : undefined;
  // The numbers the list no longer shows. Cost per lead is the Owner's; clicks and the 7-day stats are every role's.
  const detailStats: DetailStats | undefined = selected ? (() => {
    const money = brandMoney(selected.brand_id, runtimeBrands, periodFunnel, spend);
    const runtime = runtimeBrands.find((r) => r.brand_id === selected.brand_id);
    return {
      periodLabel: BRAND_PERIODS.find(([key]) => key === period)?.[1] ?? period,
      flowGate: runtime ? flowGateLabel[runtime.flow_gate_mode] : null,
      clicksText: whileLoading(periodState, count(money.clicks)),
      costPerLeadText: owner ? whileLoading(spendState, money.costPerLeadText) : null,
      costEstimated: money.estimated,
      week: brandStats(selected.brand_id, runtimeBrands, weekFunnel),
      name: selected.hostnames[0] ?? selected.name ?? selected.brand_id,
    };
  })() : undefined;
  const runtimeBrand = runtimeBrands.find((brand) => brand.brand_id === selectedId);
  // A row menu opens Runtime config for its own row without selecting it, so the panel follows configBrandId, not the selection.
  const configBrand = configBrandId ? runtimeBrands.find((brand) => brand.brand_id === configBrandId) : undefined;

  // The install the wizard started is picked up by the brand's history recovery, which polls it.
  if (wizard) return <BrandWizard key={wizard.brandId ?? "new"} me={me} brandId={wizard.brandId} initialStep={wizard.initialStep} onClose={() => { setWizard(null); setRefresh((value) => value + 1); onCountsChanged?.(); onWizardClosed?.(); }} onGenerated={(brandId) => { setWizard(null); setSelectedId(brandId); setRefresh((value) => value + 1); onCountsChanged?.(); onSelectBrand?.(brandId); }} />;

  const runtimeList = runtimeError ? null : runtimeBrands;
  const tableRows = brands.map((brand) => ({
    brand,
    name: brand.hostnames[0] ?? brand.name ?? brand.brand_id,
    health: brandHealth(brand, runtimeBrands.find((r) => r.brand_id === brand.brand_id), { coreListFailed: coreListError !== null, ...(checklists?.brands[brand.brand_id] ? { checklistFailing: checklistFlags(checklists.brands[brand.brand_id]).checklistFailing } : {}) }),
    money: brandMoney(brand.brand_id, runtimeList, periodFunnel, spend),
  }));
  // Chip counts follow the demo toggle and the search, so a count never promises rows they have hidden.
  // The scope also hides paused and retired brands, except under the "หยุด" chip, which exists to show them.
  // The scope rule and the chip predicates are the ones the Home cards count with (task-counts.ts).
  const inScopeRow = (row: (typeof tableRows)[number], hideInactive: boolean) =>
    listedInBrands(brandScope.scope, row.brand, runtimeBrands.find((r) => r.brand_id === row.brand.brand_id)?.status, hideInactive);
  const shownRows = tableRows.filter((row) => inScopeRow(row, brandScope.scope.hideInactive));
  const hiddenDemoCount = showDemo ? 0 : tableRows.filter((row) => isDemoBrand(row.brand)).length;
  const searchedRows = shownRows.filter((row) => matchesBrandSearch(row.brand, search));
  const pausedRows = tableRows.filter((row) => inScopeRow(row, false) && matchesBrandSearch(row.brand, search));
  const chipRows = (id: BrandChip) => (id === "paused" ? pausedRows : searchedRows).filter((row) => matchesListChip(id, row.health, row.brand, checklists?.brands[row.brand.brand_id]));
  const chipCounts = Object.fromEntries(BRAND_CHIPS.map(({ id }) => [id, chipRows(id).length])) as Record<BrandChip, number>;
  const sortedRows = sortBrands(
    chipRows(chip),
    sort,
    (row) => ({ health: row.health, domain: row.brand.hostnames[0] ?? row.brand.brand_id, profit: row.money.profit }),
  );
  // One BrandTable row per brand: the seven stage dots, the money of the chosen period, the Google Ads chip, the one primary button and the row menu.
  const rowModels: BrandTableRow[] = sortedRows.map(({ brand, name, money }) => {
    const runtime = runtimeBrands.find((r) => r.brand_id === brand.brand_id);
    // Under the สร้างค้างไว้ chip a draft's one button resumes its wizard, the same path as the menu item ทำต่อในวิซาร์ด.
    const resume = chip === "drafts" && isDraft(brand);
    const primary = rowPrimary(brand, runtime);
    const action = resume
      ? { kind: "resume-wizard", label: "สร้างต่อ", disabled: false, primary: true, onClick: () => rowAction("resumeWizard", brand) }
      : { kind: primary.kind, label: primary.label, disabled: primary.disabled, reason: primary.reason, primary: true, onClick: () => runPrimary(primary, brand, runtime) };
    const menuItems = menuItemsFor(brand, runtime, primary).filter((item) => !(resume && item.key === "resumeWizard"));
    const entry = checklists?.brands[brand.brand_id];
    const funnel30 = stageFunnel?.rows.filter((r) => r.brand === brand.brand_id);
    const upload = uploadFacts?.get(brand.brand_id);
    const stageInput = {
      brand, ...(entry ? { checklist: entry } : {}),
      leads30: funnel30 ? funnel30.reduce((sum, r) => sum + r.submits, 0) : null,
      sold30: funnel30 ? funnel30.reduce((sum, r) => sum + r.sold, 0) : null,
      hasUploaded: upload ? upload.uploaded : null,
      hasDead: upload ? upload.dead : null,
    };
    const stages = stageStatuses(stageInput);
    const paused = runtime?.status === "paused";
    // Cost of today for this brand: 0 when the report answered without it, null when it is not known (employee, failed, loading).
    const todayCost = owner && spendToday ? spendToday.brands.filter((r) => r.brand_id === brand.brand_id).reduce((sum, r) => sum + r.cost, 0) : null;
    const ads = adsChip({ brand, paused, ads: adsData, spendToday: todayCost, noGclid: noGclid.get(brand.brand_id) });
    return {
      id: brand.brand_id,
      title: name,
      ...(brand.name && brand.name !== name ? { subtitle: brand.name } : {}),
      demo: isDemoBrand(brand),
      stages,
      stagesUnknown: stageUnknowns(stageInput),
      ads,
      spend: <SpendText text={money.spendText} estimated={money.estimated} />,
      leads: count(money.leads),
      costPerLead: null,
      action,
      menu: <RowMenu label="จัดการ" items={menuItems} />,
    };
  });

  // The CSV of the brands in the table now. The spend column is written for an owner only, like the table.
  type CsvBrand = { id: string; domain: string; name: string; status: string; ads: string; spend: string; leads: number | null };
  const csvRows: CsvBrand[] = sortedRows.map(({ brand, name, money }, index) => ({
    id: brand.brand_id, domain: brand.hostnames[0] ?? "", name, status: brand.status, ads: rowModels[index]?.ads?.label ?? "", spend: money.spendText, leads: money.leads,
  }));
  const csvColumns: CsvColumn<CsvBrand>[] = [
    { header: "รหัสแบรนด์", value: (r) => r.id },
    { header: "โดเมน", value: (r) => r.domain },
    { header: "ชื่อ", value: (r) => r.name },
    { header: "สถานะ", value: (r) => r.status },
    { header: "Google Ads", value: (r) => r.ads },
    ...(owner ? [{ header: "ค่าโฆษณา", value: (r: CsvBrand) => r.spend }] : []),
    { header: "ลีด", value: (r) => r.leads },
  ];

  return <div className="brands-page">
    <div className="brands-head">
      <div><h1>แบรนด์</h1><p className="brands-sub">{shownRows.length} แบรนด์ เลือกแถวเพื่อดูและแก้ไข</p></div>
      <div className="brands-actions">
        <div className="seg" role="group" aria-label="ช่วงเวลา">{BRAND_PERIODS.map(([key, label]) => <button key={key} type="button" aria-pressed={period === key} onClick={() => setPeriod(key)}>{label}</button>)}</div>
        <CsvButton page="brands" columns={csvColumns} rows={csvRows} />
        <button className="btn" onClick={() => { setError(null); setRefresh((value) => value + 1); }}>รีเฟรช</button>
        {owner && <button className="btn" onClick={() => setFastOpen(true)}>Fast Mode</button>}
        <button className="btn pri" onClick={() => (onNewBrand ? onNewBrand() : setWizard({}))}>แบรนด์ใหม่</button>
      </div>
    </div>
    <BrandFilters chip={chip} onChip={setChip} counts={chipCounts} sort={sort} onSort={setSort} owner={owner} search={search} onSearch={setSearch} showDemo={showDemo} onShowDemo={setShowDemo} />
    {error && <div className="error" role="alert">{error}</div>}
    {pendingOperation?.brandId === selectedId && <p role="status">รหัสติดตั้ง (Install ID): <code>{pendingOperation.installId}</code> · กำลังติดตามสถานะ</p>}
    {installError && <p className="error" role="alert">{installError}</p>}
    {runtimeError && <p className="error" role="alert">{runtimeError}</p>}
    {coreListError && <p className="error" role="alert">{coreListLabel[coreListError.code] ?? coreListError.message}. ใช้รายการแบรนด์จาก Core ไม่ได้ จึงแสดงเฉพาะแบรนด์จาก factory (Core brand list is unavailable) กรุณารีเฟรชเพื่อลองใหม่</p>}
    <div className="brands-grid">
      <section className="panel lifecycle-list">
        {/* The bulk Test sold that the Home card used to open: one dialog for every row this chip shows. */}
        {chip === "test-sold" && sortedRows.length > 0 && <div className="side-actions">
          <button type="button" className="btn pri" onClick={() => void brandActions.runBatch("test-sold", sortedRows.map(({ brand }) => ({ id: brand.brand_id, name: brand.name ?? brand.brand_id, domain: brand.hostnames[0] ?? brand.brand_id })))}>
            {`ทดสอบการขายทั้งหมด ${sortedRows.length} แบรนด์`}
          </button>
        </div>}
        {rowModels.length > 0 && <BrandTable rows={rowModels} showMoney={owner} compact selectedId={selectedId} onSelect={(id) => { setSelectedId(id); onSelectBrand?.(id); }} label="แบรนด์" />}
        {brands.length === 0 && <p className="muted">ยังไม่มีแบรนด์</p>}
        {brands.length > 0 && sortedRows.length === 0 && (
          <EmptyState title="ไม่พบแบรนด์ที่ตรงกับตัวกรอง" hint={hiddenDemoCount > 0 ? `ลองล้างตัวกรองหรือคำค้นหา แบรนด์ทดลอง ${hiddenDemoCount} แบรนด์ถูกซ่อนอยู่ ติ๊ก แสดงแบรนด์ทดลอง เพื่อดู` : "ลองล้างตัวกรองหรือคำค้นหา"}
            action={<button type="button" className="btn" onClick={() => { setChip("all"); setSearch(""); setShowDemo(false); }}>ล้างตัวกรอง</button>} />
        )}
        <p className="muted small">ปุ่มหลักของแต่ละแถวคือขั้นตอนถัดไปของแบรนด์ ปุ่ม ⋯ รวมการทำงานอื่น</p>
        <p className="hint">{owner ? `${sort === "profit" ? "เรียงจากกำไรน้อยที่สุดก่อน " : ""}ค่าโฆษณาจาก AdKit อัปเดตทุกชั่วโมง ` : ""}เครื่องหมาย — คือยังไม่มีข้อมูล</p>
      </section>
      <div className="brands-aside">
        {selected
          ? <LifecycleDetail me={me} brand={selected} state={state} install={install} pendingOperation={recovering || (pendingOperation?.brandId === selected.brand_id && pendingOperation.generation === operationGeneration.current)} steps={steps} revisions={revisions} revisionsRetrying={revisionsRetrying} onRetryRevisions={retryRevisions} onCopyFinalUrl={() => void copyFinalUrl()} manualCopyUrl={manualCopyUrl} onFix={fixStep} adkit={adkit} onInstall={() => void startInstall()} onRollback={() => void rollback()} onRedeploy={() => void redeploy()} onRedeployLatest={() => void redeployLatest()} onRetry={() => void retry()} onRecover={() => void recover()} onResumeWizard={() => setWizard({ brandId: selected.brand_id })} onDuplicate={() => setDuplicateOf(selected)} onDeleteDraft={() => void deleteDraft(selected)} stats={detailStats} paused={runtimeBrand?.status === "paused"} runtime={runtimeBrand ? { status: runtimeBrand.status, stats7d: runtimeBrand.stats_7d, onConfig: () => setConfigBrandId(runtimeBrand.brand_id) } : undefined} />
          // A failed Core list may hide a Core-only brand, so the id is not known to be missing.
          : listLoaded && !coreListError && routeBrandId
            ? <section className="panel brand-side"><p role="alert">ไม่พบแบรนด์ <code>{routeBrandId}</code> (Brand not found)</p></section>
            : <section className="panel brand-side"><p className="muted">เลือกแบรนด์จากตารางเพื่อดูและแก้ไข</p></section>}
      </div>
    </div>
    {fastOpen && <FastInstall onClose={() => setFastOpen(false)} onStarted={(brandId) => { setFastOpen(false); setSelectedId(brandId); setRefresh((value) => value + 1); onCountsChanged?.(); onSelectBrand?.(brandId); }} onOpenBrand={(brandId) => { setFastOpen(false); setSelectedId(brandId); setRefresh((value) => value + 1); onSelectBrand?.(brandId); }} />}
    {duplicateOf && <DuplicateDialog source={duplicateOf} onClose={() => setDuplicateOf(null)} onDuplicated={(brandId) => { setDuplicateOf(null); setSelectedId(brandId); setWizard({ brandId, initialStep: 0 }); onSelectBrand?.(brandId); }} />}
    {configBrandId && configBrand && <ConfigPanel key={configBrandId} me={me} brandId={configBrandId} brandName={brands.find((brand) => brand.brand_id === configBrandId)?.name} onClose={() => setConfigBrandId(null)} onChanged={() => { void load(); onCountsChanged?.(); }} onOperationStarted={() => setRefresh((value) => value + 1)} />}
    {toast && <Toast key={toast.id} kind={toast.kind} text={toast.text} onDismiss={dismissToast} />}
    {confirmDialog}
    {brandActions.view}
  </div>;
}

/**
 * revisions: undefined while loading, null when the request failed; a failed load leaves the rest of the panel working.
 * onRetryRevisions: the Retry button of a failed revisions load; omitted, the failure shows without one.
 * onCopyFinalUrl: omitted by a caller with no clipboard handling, which then gets no Copy button.
 * manualCopyUrl: the Final URL to show in a read-only input once the clipboard was missing or refused it.
 */
/** The AdKit block of the selected brand (owner only). Each text is "…" while its source loads and "—" when it failed or has no data. */
export interface DetailAdkit {
  periodLabel: string; spendText: string; spendEstimated?: boolean; profitText: string;
  leadsText: string; failedText: string; updatedText: string;
}
/** The "สถิติ" section: the numbers the brand list no longer shows. Cost per lead is the owner's. */
export interface DetailStats {
  periodLabel: string; flowGate: string | null; clicksText: string; costPerLeadText: string | null; costEstimated: boolean;
  week: BrandStats; name: string;
}
/** Runtime config of the brand: shown inside the installation section next to the other brand actions. */
export interface DetailRuntime { status: string; stats7d: { leads: number; sold: number; pending: number }; onConfig: () => void }

export function LifecycleDetail({ me, brand, state, install, pendingOperation = false, steps = [], revisions, revisionsRetrying = false, onRetryRevisions, onCopyFinalUrl, manualCopyUrl, onInstall, onRollback, onRedeploy, onRedeployLatest, onRetry, onRecover, onResumeWizard, onDuplicate, onDeleteDraft, onFix, adkit, stats, runtime, paused = false }: { me: Me; brand: LifecycleBrandSummary; state?: LifecycleState; install?: InstallWithReceipts; pendingOperation?: boolean; steps?: ChecklistStep[]; revisions?: BrandRevisionsResponse | null; revisionsRetrying?: boolean; onRetryRevisions?: () => void; onCopyFinalUrl?: () => void; manualCopyUrl?: string | null; onInstall: () => void; onRollback: () => void; onRedeploy: () => void; onRedeployLatest?: () => void; onRetry: () => void; onRecover: () => void; onResumeWizard?: () => void; onDuplicate?: () => void; onDeleteDraft?: () => void; onFix?: (item: ChecklistItemName) => void; adkit?: DetailAdkit; stats?: DetailStats; runtime?: DetailRuntime; paused?: boolean }) {
  const lifecycleStatus = state?.lifecycle_status ?? (brand.status === "installing" ? "running" : brand.status === "live" ? "ready" : brand.status);
  // The same gating as the row menu; the buttons below keep their labels, order and handlers.
  const actionItems = brandActionItems({
    brand, installStatus: install?.status, pendingOperation, recoveryRequired: install?.recovery_required === true,
    role: me.role, hasSite: siteUrl(brand.hostnames) !== null, hasRuntime: false,
    hasRedeployLatest: onRedeployLatest !== undefined, hasResumeWizard: onResumeWizard !== undefined,
    hasDuplicate: onDuplicate !== undefined, hasDeleteDraft: onDeleteDraft !== undefined, hasRetryTarget: install !== undefined, hasCopy: onCopyFinalUrl !== undefined,
  });
  const showAction = (key: BrandActionKey) => actionItems.some((item) => item.key === key);
  const actionItem = (key: BrandActionKey) => actionItems.find((item) => item.key === key);
  // Disabled and titled for the reason; for an employee these are the owner-only actions.
  const gate = (key: BrandActionKey) => ({ disabled: actionItem(key)?.disabled === true, title: actionItem(key)?.reason });
  const ownerOnlyShown = (["rollback", "redeploy", "redeployLatest", "recover", "editWizard", "deleteDraft"] as const).some((key) => actionItem(key)?.reason !== undefined);
  const isManaged = brand.status !== "unmanaged";
  const missingArtifact = brand.bundle_form_version == null || brand.payload_version == null;
  const site = siteUrl(brand.hostnames);
  const finalUrlFieldId = useId();
  // Pause lives in core and the factory brand stays live, so a paused brand still reads live in its own row.
  const badgeStatus = paused && brand.status === "live" ? "paused" : brand.status;
  return <section className="panel brand-side lifecycle-detail"><div className="side-head"><div><h2>{brand.hostnames[0] ?? brand.name ?? brand.brand_id}</h2>{brand.seal_mode === "fast" && <span className="pill">Fast</span>}<p className="muted">{brand.name && brand.name !== (brand.hostnames[0] ?? brand.name ?? brand.brand_id) && `${brand.name} · `}form <code>{brand.bundle_form_version ?? "—"}</code> · payload <code>{brand.payload_version ?? "—"}</code></p></div><StatusBadge tone={statusBadgeTone[badgeStatus] ?? "mute"} label={statusLabel[badgeStatus] ?? badgeStatus} /></div>
    <div className="status-grid"><div><span className="muted">สถานะ lifecycle</span><strong>{statusLabel[lifecycleStatus] ?? lifecycleStatus}</strong></div><div><span className="muted">การซิงก์ runtime</span><strong>{statusLabel[state?.runtime_sync_status ?? brand.runtime_sync_status] ?? brand.runtime_sync_status}</strong></div></div>
    {adkit && me.role === "owner" && <section className="section" aria-label="ตัวเลขโฆษณา"><h3>ตัวเลขโฆษณา · {adkit.periodLabel}</h3><div className="status-grid">
      <div><span className="muted">ค่าโฆษณา</span><strong><SpendText text={adkit.spendText} estimated={adkit.spendEstimated === true} /></strong></div>
      <div><span className="muted">ลีด</span><strong>{adkit.leadsText}</strong></div>
      <div><span className="muted">อัปโหลดไม่สำเร็จ</span><strong>{adkit.failedText}</strong></div>
      <div><span className="muted">กำไร</span><strong><SpendText text={adkit.profitText} estimated={adkit.spendEstimated === true} /></strong></div>
    </div><p className="muted small">อัปเดตล่าสุด {adkit.updatedText}</p></section>}
    {stats && <section className="section" aria-label="สถิติ"><h3>สถิติ · {stats.periodLabel}</h3><div className="status-grid">
      <div><span className="muted">โฟลว์</span><strong>{stats.flowGate ?? "—"}</strong></div>
      <div><span className="muted">คลิก</span><strong>{stats.clicksText}</strong></div>
      {stats.costPerLeadText !== null && <div><span className="muted">ต้นทุนต่อลีด</span><strong><SpendText text={stats.costPerLeadText} estimated={stats.costEstimated} /></strong></div>}
    </div><BrandStatsRow name={stats.name} stats={stats.week} /></section>}
    <div className="section"><h3>รายการตรวจ</h3><div className="check-grid">{checklistItems.map(({ item, label, pending }) => {
      const step = steps.find((candidate) => candidate.item === item);
      const done = step?.done === true;
      // A failing step carries its own button. It asks in a dialog that names the brand, and is off while an install runs, like the side actions.
      const fix = onFix && !done ? checklistFix(item, { owner: me.role === "owner", installFailed: (install?.status ?? brand.latest_install?.status) === "failed" }) : null;
      const StepIcon = CHECKLIST_ICON[item as keyof typeof CHECKLIST_ICON];
      return <div className={`check-row${done ? " done" : ""}`} key={item}>{StepIcon && <StepIcon size={20} aria-hidden="true" className="check-icon" />}<label><input type="checkbox" checked={done} disabled readOnly />{label} <span className="muted">({item})</span></label>{fix && onFix && <button type="button" className="btn" disabled={fix.reason !== undefined || pendingOperation} title={fix.reason} onClick={() => onFix(item)}>{fix.label}</button>}{item !== "test_sold" && !done && pending && <span className="muted small">{pending}</span>}{step?.evidence && <span className="muted small">หลักฐาน: {step.evidence}</span>}</div>;
    })}</div></div>
    <details className="section install-details" open={Boolean(install && install.status !== "ready") || revisions === null || (isManaged && (brand.status === "draft" || brand.status === "failed" || brand.status === "rolled_back"))}>
      <summary>การติดตั้ง</summary>
    {isManaged && <div className="side-actions">{showAction("install") && <button className="btn pri" disabled={missingArtifact} onClick={onInstall}>ติดตั้ง</button>}{showAction("rollback") && <button className="btn" {...gate("rollback")} onClick={onRollback}>ย้อนกลับ</button>}{showAction("redeploy") && <button className="btn" {...gate("redeploy")} onClick={onRedeploy}>ติดตั้งใหม่</button>}{showAction("redeployLatest") && onRedeployLatest && <button className="btn" {...gate("redeployLatest")} onClick={onRedeployLatest}>ติดตั้งใหม่พร้อมฟอร์มล่าสุด</button>}{showAction("recover") && <button className="btn danger" {...gate("recover")} onClick={onRecover}>กู้คืน</button>}{showAction("resumeWizard") && onResumeWizard && <button className="btn" onClick={onResumeWizard}>ทำต่อในวิซาร์ด</button>}{showAction("editWizard") && onResumeWizard && <button className="btn" {...gate("editWizard")} onClick={onResumeWizard}>แก้ไขในวิซาร์ด</button>}{showAction("duplicate") && onDuplicate && <button className="btn" onClick={onDuplicate}>ทำสำเนา</button>}{showAction("deleteDraft") && onDeleteDraft && <button className="btn danger" {...gate("deleteDraft")} onClick={onDeleteDraft}>ลบฉบับร่าง</button>}{showAction("install") && missingArtifact && <p className="muted small" role="note">ติดตั้งไม่ได้: แบรนด์นี้ยังไม่มี form artifact ที่ยืนยันแล้ว</p>}{ownerOnlyShown && <p className="muted small" role="note">ปุ่มที่กดไม่ได้ใช้ได้เฉพาะเจ้าของ</p>}</div>}
    {/* spec timeline: the managed-only row above would hide it for an unmanaged brand */}
    <div className="side-actions"><a className="btn" href={routePath({ view: "brand-timeline", brandId: brand.brand_id })} onClick={(e) => { if (!isPlainLeftClick(e)) return; e.preventDefault(); navigate(routePath({ view: "brand-timeline", brandId: brand.brand_id })); }}>ไทม์ไลน์</a></div>
    {site && <div className="side-actions">
      <a className="btn" href={site} target="_blank" rel="noopener noreferrer">เปิดเว็บไซต์</a>
      {onCopyFinalUrl && <button type="button" className="btn" onClick={onCopyFinalUrl}>คัดลอก Final URL</button>}
      {manualCopyUrl && <div className="final-url-manual">
        <label htmlFor={finalUrlFieldId}>Final URL สำหรับคัดลอกเอง</label>
        <input id={finalUrlFieldId} className="final-url-field" readOnly autoFocus value={manualCopyUrl} onFocus={(e) => e.currentTarget.select()} />
      </div>}
    </div>}
    {install && <div className="section"><h3>ความคืบหน้าการติดตั้ง</h3><p>รหัสติดตั้ง (Install ID): <code>{install.install_id}</code>{install.operation && ` · ${operationLabel[install.operation]}`}</p><p>สถานะ: <code>{install.status}</code> · runtime: <code>{install.runtime_sync_status}</code></p><InstallProgress install={install} canRetry={showAction("retry")} onRetry={onRetry} /></div>}
    {revisions !== undefined && <section className="section"><h3>ประวัติเวอร์ชัน</h3>
      {revisions === null
        // A core-only brand has no factory revisions, so its failed load is a missing history, not an error.
        ? (isManaged
          ? <div className="revision-error" role={revisionsRetrying ? undefined : "alert"}>
            {revisionsRetrying
              ? <span role="status">กำลังโหลดประวัติเวอร์ชัน… (Loading the revision history…)</span>
              : <span>โหลดประวัติเวอร์ชันไม่สำเร็จ</span>}
            {onRetryRevisions && <button type="button" className="btn" aria-disabled={revisionsRetrying || undefined} aria-label="ลองใหม่ โหลดประวัติเวอร์ชัน" onClick={onRetryRevisions}>ลองใหม่</button>}
          </div>
          : <p className="muted small">แบรนด์นี้ไม่มีประวัติเวอร์ชันของ factory</p>)
        : revisions.revisions.length === 0 ? <p className="muted small">ยังไม่มีเวอร์ชัน</p>
        : <ul className="revision-list">{revisions.revisions.map((r) => <li key={r.revision_id}>
          <div><b>#{r.revision}</b>{r.is_current && <span className="revision-tag current"> ใช้งานอยู่</span>}{r.revision_id === revisions.rollback_target_revision_id && <span className="revision-tag target"> เป้าหมายการย้อนกลับ</span>}</div>
          <div className="muted small">{r.created_at} · {r.created_by}</div>
          <div className="muted small">template <code>{r.template_version_id}</code> · form <code>{r.bundle_form_version ?? "—"}</code> · worker <code>{r.worker_version_id ?? "—"}</code></div>
        </li>)}</ul>}
    </section>}
    {runtime && <div className="section" aria-label="การตั้งค่าและสถิติรันไทม์"><h3>การตั้งค่า runtime</h3>
      <p>สถานะ runtime: {runtime.status}</p>
      <p>สถิติ 7 วัน · ลีด: {runtime.stats7d.leads} · ขายได้: {runtime.stats7d.sold} · รอผล: {runtime.stats7d.pending}</p>
      <button className="btn" onClick={runtime.onConfig}>ตั้งค่าแบรนด์</button></div>}
    </details>
  </section>;
}
