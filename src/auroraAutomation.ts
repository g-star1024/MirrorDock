import { invoke } from "@tauri-apps/api/core";
import { open as openFilePicker, save as saveFilePicker } from "@tauri-apps/plugin-dialog";
import {
  emptyState,
  errorText,
  escapeHtml,
  formatTime,
  notice,
  openFormDialog,
  type AdvancedFeature,
  type AdvancedHost,
  type FormField,
} from "./auroraAdvancedShared";
import {
  RECORD_PLANS_STORAGE_KEY,
  RECORD_PLAN_DURATION_MAX,
  REPLAY_STORAGE_KEY,
  INJECTABLE_KEYCODES,
  clampWaitMs,
  dateKey,
  describeStep,
  isRecordPlanDue,
  isValidRecordPlanDuration,
  newLocalId,
  parseImportedReplays,
  readRecordPlans,
  readReplays,
  replaysToJson,
  validateReplayScript,
  writeRecordPlans,
  writeReplays,
  type RecordPlan,
  type ReplayStep,
  type ReplayScript,
} from "./inputAutomation";

type Rerender = (...views: string[]) => void;

type PlanExecution = {
  planId: string;
  planName: string;
  at: number;
  message: string;
  error: boolean;
  active: boolean;
};

type PlannedStop = {
  planId: string;
  planName: string;
  at: number;
  serial: string;
};

type ReplayRunState = {
  active: boolean;
  scriptId: string | null;
  index: number;
  total: number;
  message: string | null;
  error: boolean;
};

const MAX_STEPS = 500;
const PLAN_CHECK_MS = 20_000;

const planAliases: Record<string, string> = {
  "schedule-add": "plan-new",
  "schedule-new": "plan-new",
  "schedule-edit": "plan-edit",
  "schedule-toggle": "plan-toggle",
  "schedule-run": "plan-run",
  "schedule-delete": "plan-delete",
  "schedule-log": "plan-log",
  "schedule-clear-log": "plan-clear-log",
};

const replayAliases: Record<string, string> = {
  "replay-new": "replay-new",
  "replay-delete": "replay-delete",
  "replay-edit": "replay-rename",
  "replay-save": "replay-save",
  "replay-import": "replay-import",
  "replay-export": "replay-export",
  "replay-run": "replay-run",
  "replay-stop": "replay-stop",
  "replay-add-step": "step-new",
  "replay-edit-step": "step-edit",
  "replay-delete-step": "step-delete",
  "replay-up": "step-up",
  "replay-down": "step-down",
  "replay-record": "replay-record-unsupported",
};

const planActionNames = [
  "plan-new",
  "plan-edit",
  "plan-toggle",
  "plan-run",
  "plan-delete",
  "plan-log",
  "plan-clear-log",
];

const replayActionNames = [
  "replay-new",
  "replay-rename",
  "replay-delete",
  "replay-select",
  "replay-save",
  "replay-import",
  "replay-export",
  "replay-run",
  "replay-stop",
  "replay-validate",
  "replay-record-unsupported",
  "step-new",
  "step-edit",
  "step-delete",
  "step-up",
  "step-down",
];

const legacyViews: Record<string, "schedule" | "replay"> = {};
for (const action of Object.keys(planAliases)) legacyViews[action] = "schedule";
for (const action of Object.keys(replayAliases)) legacyViews[action] = "replay";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function storageMatches(key: string, value: unknown): boolean {
  try {
    return window.localStorage.getItem(key) === JSON.stringify(value);
  } catch {
    return false;
  }
}

function joinNotices(...messages: Array<string | null>): string | null {
  const merged = messages.filter((message): message is string => Boolean(message)).join(" ");
  return merged || null;
}

function numberField(values: Record<string, string>, name: string, label: string): number {
  const raw = values[name]?.trim() ?? "";
  const value = Number(raw);
  if (!raw || !Number.isFinite(value)) throw new Error(`${label}必须是有效数字。`);
  return value;
}

function uniqueId(used: Set<string>): string {
  let id = newLocalId();
  while (used.has(id)) id = newLocalId();
  return id;
}

export function createAutomationFeature(host: AdvancedHost, rerender: Rerender): AdvancedFeature {
  let plans = readRecordPlans();
  let planNotice: string | null = null;
  let planError: string | null = null;
  let planStorageWarning: string | null = null;
  let selectedPlanId: string | null = null;
  let planBusyId: string | null = null;
  let plannedStop: PlannedStop | null = null;
  let timer: number | null = null;
  let checking = false;
  const lastRunByPlan: Record<string, string> = {};
  const lastExecution: Record<string, PlanExecution> = {};
  let executionHistory: PlanExecution[] = [];

  let replays = readReplays();
  let selectedReplayId: string | null = null;
  let replayNotice: string | null = null;
  let replayError: string | null = null;
  let replayStorageWarning: string | null = null;
  let cancelRequested = false;
  const runState: ReplayRunState = {
    active: false,
    scriptId: null,
    index: 0,
    total: 0,
    message: null,
    error: false,
  };

  function commitPlans(next: RecordPlan[]): void {
    writeRecordPlans(next);
    plans = next;
    planStorageWarning = storageMatches(RECORD_PLANS_STORAGE_KEY, next)
      ? null
      : "计划未能写入本机 localStorage；当前内存中仍可使用，但应用退出后会丢失。";
  }

  function commitReplays(next: ReplayScript[]): void {
    writeReplays(next);
    replays = next;
    replayStorageWarning = storageMatches(REPLAY_STORAGE_KEY, next)
      ? null
      : "脚本未能写入本机 localStorage；当前内存中仍可使用，但应用退出后会丢失。";
  }

  function currentReplay(): ReplayScript | null {
    return replays.find((script) => script.id === selectedReplayId) ?? replays[0] ?? null;
  }

  function planById(id: string | undefined): RecordPlan | undefined {
    return id ? plans.find((plan) => plan.id === id) : undefined;
  }

  function planFromElement(element: HTMLElement, useSelection = true): RecordPlan | undefined {
    const holder = element.closest<HTMLElement>("[data-plan-id],[data-id]");
    const id = element.dataset.planId ?? element.dataset.id ?? holder?.dataset.planId ?? holder?.dataset.id;
    const direct = planById(id);
    if (direct) return direct;
    const rawIndex = element.dataset.planIndex ?? holder?.dataset.planIndex ?? element.dataset.index;
    const index = rawIndex === undefined ? rowIndex(element) : Number(rawIndex);
    if (index !== null && Number.isInteger(index) && index >= 0) return plans[index];
    return useSelection ? planById(selectedPlanId ?? undefined) : undefined;
  }

  function stepIndexFromElement(element: HTMLElement): number | null {
    const holder = element.closest<HTMLElement>("[data-step-index],[data-index]");
    const raw = element.dataset.stepIndex ?? element.dataset.index ?? holder?.dataset.stepIndex ?? holder?.dataset.index;
    if (raw !== undefined) {
      const index = Number(raw);
      return Number.isInteger(index) && index >= 0 ? index : null;
    }
    return rowIndex(element);
  }

  function rowIndex(element: HTMLElement): number | null {
    const row = element.closest("tr");
    const parent = row?.parentElement;
    if (!row || !parent) return null;
    return Array.from(parent.children).filter((child) => child.tagName === "TR").indexOf(row);
  }

  function beginPlanExecution(plan: RecordPlan, scheduled: boolean): PlanExecution {
    const execution: PlanExecution = {
      planId: plan.id,
      planName: plan.name,
      at: Date.now(),
      message: scheduled ? "到点检查通过，正在请求开始录制。" : "正在请求立即录制一次。",
      error: false,
      active: true,
    };
    lastExecution[plan.id] = execution;
    executionHistory = [execution, ...executionHistory].slice(0, 40);
    return execution;
  }

  async function startPlan(plan: RecordPlan, scheduled: boolean): Promise<void> {
    const targetSerial = host.requireSerial();
    if (!targetSerial) return;
    if (planBusyId || plannedStop || host.isRecording(null)) {
      if (!scheduled) {
        planError = "已有录制正在进行或正在切换，请先停止当前录制后再运行计划。";
        rerender("schedule");
      }
      return;
    }
    planError = null;
    planNotice = null;
    selectedPlanId = plan.id;
    planBusyId = plan.id;
    const execution = beginPlanExecution(plan, scheduled);
    rerender("schedule");
    try {
      await host.toggleRecording(targetSerial);
      // host.toggleRecording 自身负责 IPC 错误提示；稍等状态回写后再按同一 serial 核验。
      await sleep(300);
      if (host.isRecording(targetSerial)) {
        plannedStop = { planId: plan.id, planName: plan.name, at: Date.now() + plan.durationMin * 60_000, serial: targetSerial };
        execution.message = `已确认录制中，将在 ${plan.durationMin} 分钟后自动停止；应用退出后无法执行该停止操作。`;
      } else {
        execution.error = true;
        execution.message = "开始命令已结束，但宿主仍显示未录制；请查看录制区域的实际错误或输出状态。";
      }
    } catch (error) {
      execution.error = true;
      execution.message = `开始录制失败：${errorText(error, "未知错误")}`;
    } finally {
      execution.active = false;
      planBusyId = null;
      rerender("schedule");
    }
  }

  async function stopPlannedRecording(stop: PlannedStop): Promise<void> {
    planBusyId = stop.planId;
    const execution: PlanExecution = {
      planId: stop.planId,
      planName: stop.planName,
      at: Date.now(),
      message: "计划时长已到，正在请求停止录制。",
      error: false,
      active: true,
    };
    lastExecution[stop.planId] = execution;
    executionHistory = [execution, ...executionHistory].slice(0, 40);
    plannedStop = null;
    rerender("schedule");
    try {
      if (!host.isRecording(stop.serial)) {
        execution.message = "计划停止时间已到，但该计划设备已不在录制；不会操作其他设备，也不会误开始新录制。";
        return;
      }
      await host.toggleRecording(stop.serial);
      await sleep(300);
      if (host.isRecording(stop.serial)) {
        execution.error = true;
        execution.message = "停止命令已结束，但宿主仍显示录制中；请立即在录制区域确认真实状态并手动停止。";
      } else {
        execution.message = "已确认停止录制。";
      }
    } catch (error) {
      execution.error = true;
      execution.message = `停止录制失败：${errorText(error, "请手动停止")}`;
    } finally {
      execution.active = false;
      planBusyId = null;
      rerender("schedule");
    }
  }

  async function checkPlans(): Promise<void> {
    if (checking || planBusyId) return;
    checking = true;
    try {
      if (plannedStop && Date.now() >= plannedStop.at) {
        await stopPlannedRecording(plannedStop);
        return;
      }
      if (plannedStop || host.isRecording(null)) return;
      const now = new Date();
      const due = plans.find((plan) => isRecordPlanDue(plan, now, lastRunByPlan[plan.id]));
      if (!due) return;
      // 在第一个 await 前写入当天标记，确保同一计划只自动触发一次。
      lastRunByPlan[due.id] = dateKey(now);
      await startPlan(due, true);
    } finally {
      checking = false;
    }
  }

  function editPlan(plan: RecordPlan | null): void {
    if (planBusyId) return;
    const now = new Date();
    const defaultTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const fields: FormField[] = [
      { name: "name", label: "计划名称", value: plan?.name ?? `录制计划 ${plans.length + 1}`, required: true },
      { name: "time", label: "每天触发时间", type: "time", value: plan?.time ?? defaultTime, required: true },
      {
        name: "durationMin",
        label: "录制时长（分钟）",
        type: "number",
        value: plan?.durationMin ?? 30,
        min: 1,
        max: RECORD_PLAN_DURATION_MAX,
        step: 1,
        required: true,
      },
      {
        name: "network",
        label: "网络限制标记",
        type: "select",
        value: plan?.network ?? "any",
        options: [
          { value: "any", label: "不限制" },
          { value: "wifi", label: "仅 Wi-Fi（当前版本不检测网络，不会据此拦截）" },
        ],
        hint: "保留旧版计划字段；当前没有可靠的 Wi-Fi 状态检查，因此该选项不会伪装成已执行的网络限制。",
      },
    ];
    openFormDialog(host, plan ? "编辑录制计划" : "新建录制计划", fields, "保存计划", (values) => {
      const time = values.time.trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("请输入有效的 HH:MM 时间。");
      const durationMin = numberField(values, "durationMin", "录制时长");
      if (!isValidRecordPlanDuration(durationMin)) throw new Error(`录制时长必须是 1–${RECORD_PLAN_DURATION_MAX} 的整数分钟。`);
      const network: "wifi" | "any" = values.network === "wifi" ? "wifi" : "any";
      const name = values.name.trim();
      if (!name) throw new Error("计划名称不能为空。");
      if (plan) {
        commitPlans(plans.map((item) => item.id === plan.id ? { ...item, name, time, durationMin, network } : item));
      } else {
        const id = newLocalId();
        commitPlans([...plans, { id, name, time, durationMin, enabled: true, network }]);
        selectedPlanId = id;
      }
      planError = null;
      planNotice = "计划已保存；应用保持运行时才会自动检查。";
      rerender("schedule");
    });
  }

  function togglePlan(plan: RecordPlan): void {
    commitPlans(plans.map((item) => item.id === plan.id ? { ...item, enabled: !item.enabled } : item));
    planNotice = plan.enabled ? `已停用「${plan.name}」。` : `已启用「${plan.name}」。`;
    planError = null;
    rerender("schedule");
  }

  function deletePlan(plan: RecordPlan): void {
    host.confirm("删除录制计划", `确定删除「${plan.name}」？此操作只删除计划，不会停止已经开始的录制。`, "删除计划", () => {
      commitPlans(plans.filter((item) => item.id !== plan.id));
      delete lastExecution[plan.id];
      delete lastRunByPlan[plan.id];
      if (selectedPlanId === plan.id) selectedPlanId = null;
      planNotice = plannedStop?.planId === plan.id
        ? "计划已删除；已安排的自动停止仍会执行，也可以随时用录制按钮手动停止。"
        : "计划已删除。";
      rerender("schedule");
    }, true);
  }

  function showPlanLog(): void {
    const rows = executionHistory.length
      ? executionHistory.map((item) => `<div style="padding:10px 0;border-bottom:1px solid var(--border)"><strong>${escapeHtml(item.planName)}</strong><span class="cell-sub"> · ${escapeHtml(formatTime(item.at))}</span><p class="small ${item.error ? "field-error" : "muted"}" style="margin:5px 0 0">${escapeHtml(item.message)}</p></div>`).join("")
      : emptyState("还没有执行记录", "本次 Aurora 运行期间的真实计划执行结果会显示在这里。");
    host.dialog("计划执行记录", `<div class="stack">${rows}<div class="row-actions" style="justify-content:flex-end"><button class="btn primary" data-close-tool>关闭</button></div></div>`);
  }

  function renderSchedule(): string {
    const pending = plannedStop ? `<p class="small">「${escapeHtml(plannedStop.planName)}」将在 ${escapeHtml(new Date(plannedStop.at).toLocaleTimeString("zh-CN", { hour12: false }))} 自动停止。</p>` : "";
    const rows = plans.map((plan) => {
      const last = lastExecution[plan.id];
      const busy = planBusyId === plan.id;
      return `<tr data-plan-id="${escapeHtml(plan.id)}">
        <td class="cell-title">${escapeHtml(plan.name)}<span class="cell-sub" style="display:block">${plan.network === "wifi" ? "Wi-Fi 标记（不检测）" : "不限制网络"}</span></td>
        <td><strong>${escapeHtml(plan.time)}</strong><span class="cell-sub" style="display:block">${plan.durationMin} 分钟</span></td>
        <td><span class="badge ${plan.enabled ? "ok" : "neutral"}">${plan.enabled ? "已启用" : "已停用"}</span></td>
        <td class="cell-sub">${last ? `${escapeHtml(formatTime(last.at))} · ${escapeHtml(last.message)}` : "本次运行尚未触发"}</td>
        <td><div class="row-actions">
          <button class="btn sm secondary" data-aa="plan-run" data-plan-id="${escapeHtml(plan.id)}" ${planBusyId || host.isRecording(null) ? "disabled" : ""}>${busy ? "切换中…" : "立即运行"}</button>
          <button class="btn sm secondary" data-aa="plan-edit" data-plan-id="${escapeHtml(plan.id)}" ${planBusyId ? "disabled" : ""}>编辑</button>
          <button class="btn sm secondary" data-aa="plan-toggle" data-plan-id="${escapeHtml(plan.id)}" ${planBusyId ? "disabled" : ""}>${plan.enabled ? "停用" : "启用"}</button>
          <button class="btn sm danger" data-aa="plan-delete" data-plan-id="${escapeHtml(plan.id)}" ${planBusyId ? "disabled" : ""}>删除</button>
        </div></td>
      </tr>`;
    }).join("");
    return `<section class="card">
      <div class="card-head"><div><h2>定时录制</h2><span class="cell-sub">沿用原有计划格式与每天一次的触发日期键</span></div><div class="row-actions"><button class="btn sm secondary" data-aa="plan-log">执行记录</button><button class="btn sm primary" data-aa="plan-new" ${planBusyId ? "disabled" : ""}>新建计划</button></div></div>
      <div class="card-body">
        <div class="alert info"><strong>仅在应用运行时调度。</strong><span>每 20 秒检查一次，只在到点后的 5 分钟窗口内触发；同一天成功标记前不会重复自动运行。应用退出后不会唤醒或执行计划，到点时已有录制则不会强行开始新录制。</span></div>
        ${pending}
        ${notice(joinNotices(planNotice, planStorageWarning), planError)}
        ${plans.length ? `<div class="table-wrap"><table><caption>录制计划</caption><thead><tr><th>名称</th><th>时间 / 时长</th><th>状态</th><th>最近真实执行</th><th class="ops-cell">操作</th></tr></thead><tbody>${rows}</tbody></table></div>` : emptyState("还没有录制计划", "新建每天定时录制计划；不会展示虚构的 upcoming 执行。", `<button class="btn primary" data-aa="plan-new">新建计划</button>`)}
        <p class="footer-note">计划结束时通过同一个真实录制入口停止；若宿主状态未确认停止，请手动检查，不要仅凭计划界面判断录制已结束。</p>
      </div>
    </section>`;
  }

  function updateReplay(script: ReplayScript, steps: ReplayStep[]): void {
    commitReplays(replays.map((item) => item.id === script.id ? { ...item, steps, updatedAt: Date.now() } : item));
    replayError = null;
  }

  function newReplay(): void {
    openFormDialog(host, "新建回放脚本", [
      { name: "name", label: "脚本名称", required: true, value: `回放 ${replays.length + 1}` },
    ], "创建脚本", (values) => {
      const name = values.name.trim();
      if (!name) throw new Error("脚本名称不能为空。");
      const id = newLocalId();
      commitReplays([...replays, { id, name, steps: [], updatedAt: Date.now() }]);
      selectedReplayId = id;
      replayNotice = "脚本已创建；请逐步添加按键、点击或滑动。每个步骤可单独设置执行前等待。";
      replayError = null;
      rerender("replay");
    });
  }

  function renameReplay(script: ReplayScript): void {
    openFormDialog(host, "重命名回放脚本", [
      { name: "name", label: "脚本名称", required: true, value: script.name },
    ], "保存名称", (values) => {
      const name = values.name.trim();
      if (!name) throw new Error("脚本名称不能为空。");
      commitReplays(replays.map((item) => item.id === script.id ? { ...item, name, updatedAt: Date.now() } : item));
      replayNotice = "脚本名称已更新。";
      replayError = null;
      rerender("replay");
    });
  }

  function deleteReplay(script: ReplayScript): void {
    if (runState.active && runState.scriptId === script.id) {
      replayError = "脚本正在执行，请先停止后再删除。";
      rerender("replay");
      return;
    }
    host.confirm("删除回放脚本", `确定删除「${script.name}」及其 ${script.steps.length} 个步骤？`, "删除脚本", () => {
      commitReplays(replays.filter((item) => item.id !== script.id));
      if (selectedReplayId === script.id) selectedReplayId = null;
      replayNotice = "脚本已删除。";
      replayError = null;
      rerender("replay");
    }, true);
  }

  function stepForm(script: ReplayScript, index: number | null): void {
    if (script.steps.length >= MAX_STEPS && index === null) {
      replayError = `每个脚本最多 ${MAX_STEPS} 步。`;
      rerender("replay");
      return;
    }
    const step = index === null ? null : script.steps[index] ?? null;
    const keycode = step?.kind === "key" ? step.keycode : INJECTABLE_KEYCODES[0]?.value ?? "KEYCODE_BACK";
    const fields: FormField[] = [
      {
        name: "kind",
        label: "动作类型",
        type: "select",
        value: step?.kind ?? "key",
        options: [
          { value: "key", label: "实体按键" },
          { value: "tap", label: "屏幕点击" },
          { value: "swipe", label: "屏幕滑动" },
        ],
        hint: "没有独立的等待动作；waitMs 是每个动作执行前的真实等待时间。",
      },
      { name: "waitMs", label: "执行前等待（毫秒，0–60000）", type: "number", value: step?.waitMs ?? 300, min: 0, max: 60_000, step: 1 },
      {
        name: "keycode",
        label: "按键（key 类型使用）",
        type: "select",
        value: keycode,
        options: INJECTABLE_KEYCODES.map((item) => ({ value: item.value, label: `${item.label} · ${item.value}` })),
      },
      { name: "x", label: "点击 X（tap 使用）", type: "number", value: step?.kind === "tap" ? step.x : 540, min: 0, max: 9999, step: 1 },
      { name: "y", label: "点击 Y（tap 使用）", type: "number", value: step?.kind === "tap" ? step.y : 1200, min: 0, max: 9999, step: 1 },
      { name: "x1", label: "起点 X（swipe 使用）", type: "number", value: step?.kind === "swipe" ? step.x1 : 540, min: 0, max: 9999, step: 1 },
      { name: "y1", label: "起点 Y（swipe 使用）", type: "number", value: step?.kind === "swipe" ? step.y1 : 1600, min: 0, max: 9999, step: 1 },
      { name: "x2", label: "终点 X（swipe 使用）", type: "number", value: step?.kind === "swipe" ? step.x2 : 540, min: 0, max: 9999, step: 1 },
      { name: "y2", label: "终点 Y（swipe 使用）", type: "number", value: step?.kind === "swipe" ? step.y2 : 800, min: 0, max: 9999, step: 1 },
      { name: "duration", label: "滑动时长 ms（swipe 使用，50–60000）", type: "number", value: step?.kind === "swipe" ? step.duration : 300, min: 50, max: 60_000, step: 1 },
    ];
    openFormDialog(host, step ? `编辑第 ${(index ?? 0) + 1} 步` : "添加回放步骤", fields, step ? "保存步骤" : "添加步骤", (values) => {
      const kind = values.kind;
      const waitMs = clampWaitMs(numberField(values, "waitMs", "等待时间"));
      let nextStep: ReplayStep;
      if (kind === "key") {
        nextStep = { kind: "key", keycode: values.keycode, waitMs };
      } else if (kind === "tap") {
        nextStep = {
          kind: "tap",
          x: numberField(values, "x", "点击 X"),
          y: numberField(values, "y", "点击 Y"),
          waitMs,
        };
      } else if (kind === "swipe") {
        nextStep = {
          kind: "swipe",
          x1: numberField(values, "x1", "起点 X"),
          y1: numberField(values, "y1", "起点 Y"),
          x2: numberField(values, "x2", "终点 X"),
          y2: numberField(values, "y2", "终点 Y"),
          duration: numberField(values, "duration", "滑动时长"),
          waitMs,
        };
      } else {
        throw new Error("不支持的步骤类型。");
      }
      const validation = validateReplayScript([nextStep]);
      if (validation) throw new Error(validation);
      const steps = [...script.steps];
      if (index === null) steps.push(nextStep);
      else steps[index] = nextStep;
      updateReplay(script, steps);
      replayNotice = index === null ? "步骤已添加。" : "步骤已保存。";
      rerender("replay");
    });
  }

  function deleteStep(script: ReplayScript, index: number): void {
    const step = script.steps[index];
    if (!step) return;
    host.confirm("删除回放步骤", `确定删除第 ${index + 1} 步：${describeStep(step)}？`, "删除步骤", () => {
      updateReplay(script, script.steps.filter((_, stepIndex) => stepIndex !== index));
      replayNotice = `已删除第 ${index + 1} 步。`;
      rerender("replay");
    }, true);
  }

  function moveStep(script: ReplayScript, index: number, delta: -1 | 1): void {
    const target = index + delta;
    if (index < 0 || target < 0 || target >= script.steps.length) return;
    const steps = [...script.steps];
    const [step] = steps.splice(index, 1);
    if (!step) return;
    steps.splice(target, 0, step);
    updateReplay(script, steps);
    rerender("replay");
  }

  async function importReplays(): Promise<void> {
    try {
      const selected = await openFilePicker({
        title: "导入回放脚本",
        multiple: false,
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (typeof selected !== "string" || selected.length === 0) return;
      const rawText = await invoke<string>("read_import_file", { path: selected });
      const imported = parseImportedReplays(JSON.parse(rawText) as unknown);
      if (imported === null) throw new Error("格式不正确：需要 MirrorDock 回放脚本 JSON。");
      if (imported.length === 0) throw new Error("没有找到可导入的有效脚本。");
      const oversized = imported.find((script) => script.steps.length > MAX_STEPS);
      if (oversized) throw new Error(`「${oversized.name}」超过 ${MAX_STEPS} 步，未导入任何内容。`);
      const used = new Set(replays.map((script) => script.id));
      const copies = imported.map((script) => {
        const id = uniqueId(used);
        used.add(id);
        return { ...script, id, updatedAt: Date.now() };
      });
      commitReplays([...replays, ...copies]);
      selectedReplayId = copies[0]?.id ?? null;
      const invalidCount = copies.filter((script) => validateReplayScript(script.steps) !== null).length;
      replayNotice = `已从文件导入 ${copies.length} 个脚本副本${invalidCount ? `，其中 ${invalidCount} 个仍需添加或修正步骤后才能执行` : "，全部通过执行前校验"}。`;
      replayError = null;
    } catch (error) {
      replayNotice = null;
      replayError = errorText(error, "读取或解析导入文件没有成功；没有做任何改动。");
    } finally {
      rerender("replay");
    }
  }

  async function exportReplays(): Promise<void> {
    if (replays.length === 0) {
      replayError = "当前没有可导出的脚本。";
      rerender("replay");
      return;
    }
    try {
      const path = await saveFilePicker({
        title: "导出回放脚本",
        defaultPath: "mirrordock-replays.json",
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (!path) return;
      await invoke("write_export_file", { path, contents: replaysToJson(replays) });
      replayNotice = "回放脚本已导出，可以在其他电脑上用「导入」恢复。";
      replayError = null;
    } catch (error) {
      replayError = errorText(error, "导出没有完成。");
    } finally {
      rerender("replay");
    }
  }

  async function interruptibleWait(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (!cancelRequested && Date.now() < deadline) {
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    return !cancelRequested;
  }

  async function invokeStep(serial: string, step: ReplayStep): Promise<void> {
    if (step.kind === "key") {
      await invoke("inject_device_key", { serial, keycode: step.keycode });
    } else if (step.kind === "tap") {
      await invoke("inject_device_tap", { serial, x: step.x, y: step.y });
    } else {
      await invoke("inject_device_swipe", {
        serial,
        x1: step.x1,
        y1: step.y1,
        x2: step.x2,
        y2: step.y2,
        durationMs: step.duration,
      });
    }
  }

  async function runReplay(script: ReplayScript, requestedId?: string): Promise<void> {
    if (runState.active) return;
    if (requestedId) selectedReplayId = script.id;
    const validation = validateReplayScript(script.steps);
    if (validation) {
      replayError = validation;
      replayNotice = null;
      rerender("replay");
      return;
    }
    if (script.steps.length > MAX_STEPS) {
      replayError = `每个脚本最多 ${MAX_STEPS} 步。`;
      rerender("replay");
      return;
    }
    const serial = host.requireSerial();
    if (!serial) {
      replayError = "请先选择并连接一台已授权设备。";
      rerender("replay");
      return;
    }
    const steps = [...script.steps];
    cancelRequested = false;
    replayError = null;
    replayNotice = null;
    runState.active = true;
    runState.scriptId = script.id;
    runState.index = 0;
    runState.total = steps.length;
    runState.message = `准备在设备 ${serial} 上执行，共 ${steps.length} 步。`;
    runState.error = false;
    rerender("replay");
    try {
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        if (!step) break;
        runState.index = index;
        runState.message = `第 ${index + 1}/${steps.length} 步：等待 ${step.waitMs}ms`;
        rerender("replay");
        const waited = await interruptibleWait(step.waitMs);
        if (!waited) {
          runState.message = `已在第 ${index + 1} 步注入前停止；此前已经发送的操作不会撤销。`;
          return;
        }
        if (cancelRequested) {
          runState.message = "停止请求已生效；已经发出的设备注入无法撤回。";
          return;
        }
        runState.message = `第 ${index + 1}/${steps.length} 步：${describeStep(step)}`;
        rerender("replay");
        await invokeStep(serial, step);
      }
      runState.index = steps.length;
      runState.message = `全部 ${steps.length} 步已成功发送到设备 ${serial}。`;
      host.toast("回放步骤已全部发送。", "success");
    } catch (error) {
      replayError = `第 ${runState.index + 1}/${steps.length} 步执行失败：${errorText(error, "设备注入失败")}`;
      runState.error = true;
      runState.message = "回放已中止；已发送的步骤不会自动回滚。";
    } finally {
      runState.active = false;
      cancelRequested = false;
      rerender("replay");
    }
  }

  function stopReplay(): void {
    if (!runState.active) return;
    cancelRequested = true;
    runState.message = "已请求停止；等待中的步骤会立即取消，正在进行的 ADB 注入结束后不会继续下一步。";
    rerender("replay");
  }

  function validateCurrent(script: ReplayScript | null): void {
    if (!script) return;
    const error = validateReplayScript(script.steps);
    replayError = error;
    replayNotice = error ? null : `「${script.name}」校验通过，共 ${script.steps.length} 步，可以执行。`;
    rerender("replay");
  }

  function renderReplay(): string {
    const script = currentReplay();
    if (!script) {
      return `<section class="card"><div class="card-head"><div><h2>操作回放</h2><span class="cell-sub">按键、点击、滑动与每步等待</span></div><button class="btn sm primary" data-aa="replay-new">新建脚本</button></div><div class="card-body">${notice(joinNotices(replayNotice, replayStorageWarning), replayError)}${emptyState("还没有回放脚本", "不会录制手机触摸，也没有虚构的动作样本；请新建脚本并手动添加步骤，或导入真实 JSON。", `<div class="row-actions"><button class="btn primary" data-aa="replay-new">新建脚本</button><button class="btn secondary" data-aa="replay-import">导入 JSON</button></div>`)}</div></section>`;
    }
    const locked = runState.active && runState.scriptId === script.id;
    const validation = validateReplayScript(script.steps);
    const options = replays.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === script.id ? "selected" : ""}>${escapeHtml(item.name)}（${item.steps.length} 步）</option>`).join("");
    const rows = script.steps.map((step, index) => `<tr data-step-index="${index}">
      <td>${index + 1}</td>
      <td class="cell-title">${escapeHtml(describeStep(step))}</td>
      <td>${step.waitMs} ms</td>
      <td><div class="row-actions">
        <button class="btn sm ghost" data-aa="step-up" data-step-index="${index}" ${index === 0 || locked ? "disabled" : ""}>上移</button>
        <button class="btn sm ghost" data-aa="step-down" data-step-index="${index}" ${index === script.steps.length - 1 || locked ? "disabled" : ""}>下移</button>
        <button class="btn sm secondary" data-aa="step-edit" data-step-index="${index}" ${locked ? "disabled" : ""}>编辑</button>
        <button class="btn sm danger" data-aa="step-delete" data-step-index="${index}" ${locked ? "disabled" : ""}>删除</button>
      </div></td>
    </tr>`).join("");
    const progress = runState.total > 0 ? Math.round((Math.min(runState.index, runState.total) / runState.total) * 100) : 0;
    return `<section class="card">
      <div class="card-head"><div><h2>操作回放</h2><span class="cell-sub">通过真实 ADB 注入执行，不支持录制手机触摸</span></div><div class="row-actions"><button class="btn sm secondary" data-aa="replay-import">导入</button><button class="btn sm secondary" data-aa="replay-export">导出全部</button><button class="btn sm primary" data-aa="replay-new">新建</button></div></div>
      <div class="card-body">
        <div class="row-actions" style="flex-wrap:wrap;margin-bottom:12px">
          <select class="select" id="aa-replay-select" data-aa-change="replay-select" aria-label="选择回放脚本" style="min-width:220px">${options}</select>
          <button class="btn sm secondary" data-aa="replay-rename">重命名</button>
          <button class="btn sm danger" data-aa="replay-delete" ${locked ? "disabled" : ""}>删除脚本</button>
          <button class="btn sm secondary" data-aa="replay-validate">校验</button>
          <button class="btn sm secondary" data-aa="step-new" ${locked || script.steps.length >= MAX_STEPS ? "disabled" : ""}>添加步骤</button>
          <span style="flex:1"></span>
          <button class="btn sm primary" data-aa="replay-run" ${runState.active || validation !== null ? "disabled" : ""}>${locked ? "执行中…" : "执行脚本"}</button>
          <button class="btn sm danger" data-aa="replay-stop" ${runState.active ? "" : "disabled"}>停止</button>
        </div>
        ${notice(joinNotices(replayNotice, replayStorageWarning), replayError)}
        ${runState.message ? `<div class="alert ${runState.error ? "danger" : "info"}"><span>${escapeHtml(runState.message)}</span></div>` : ""}
        ${runState.active || runState.total > 0 ? `<div style="height:6px;background:var(--border);border-radius:99px;overflow:hidden;margin:10px 0"><div style="height:100%;width:${progress}%;background:var(--accent)"></div></div><p class="small muted">当前进度 ${Math.min(runState.index + (runState.active ? 1 : 0), runState.total)} / ${runState.total}</p>` : ""}
        ${validation && !runState.active ? `<p class="field-error">执行前校验：${escapeHtml(validation)}</p>` : `<p class="small muted">校验通过：${script.steps.length} 步；上限 ${MAX_STEPS} 步。</p>`}
        ${script.steps.length ? `<div class="table-wrap"><table><caption>${escapeHtml(script.name)} 的步骤</caption><thead><tr><th>#</th><th>动作</th><th>前置等待</th><th class="ops-cell">操作</th></tr></thead><tbody>${rows}</tbody></table></div>` : emptyState("脚本还是空的", "添加按键、点击或滑动步骤；每个动作的 waitMs 会在注入前真实等待。", `<button class="btn primary" data-aa="step-new">添加第一步</button>`)}
        <p class="footer-note">坐标沿用现有协议的 0–9999 范围。停止不会撤销已发送的注入，也不会中断已经发出的那一次 ADB 命令。</p>
      </div>
    </section>`;
  }

  const owned = new Set([...planActionNames, ...replayActionNames, ...Object.keys(planAliases), ...Object.keys(replayAliases)]);

  // 功能在 Aurora 启动时只创建一次；即使用户没有打开计划页，也保持运行期调度。
  if (timer === null) timer = window.setInterval(() => { void checkPlans(); }, PLAN_CHECK_MS);

  return {
    views: ["schedule", "replay"],
    render(view) {
      return view === "schedule" ? renderSchedule() : renderReplay();
    },
    mounted(view) {
      if (view === "schedule") void checkPlans();
    },
    owns(action) {
      if (owned.has(action)) return true;
      return Boolean(legacyViews[action] && document.querySelector(`[data-advanced-mount="${legacyViews[action]}"]`));
    },
    async act(action, element) {
      const canonical = planAliases[action] ?? replayAliases[action] ?? action;
      if (canonical === "plan-new") { editPlan(null); return; }
      if (canonical === "plan-edit") {
        const plan = planFromElement(element);
        if (plan) editPlan(plan);
        return;
      }
      if (canonical === "plan-toggle") {
        const plan = planFromElement(element);
        if (plan) togglePlan(plan);
        return;
      }
      if (canonical === "plan-run") {
        const plan = planFromElement(element, false);
        if (plan) await startPlan(plan, false);
        else { planError = "无法确定要运行哪一条计划，请使用计划行内的按钮。"; rerender("schedule"); }
        return;
      }
      if (canonical === "plan-delete") {
        const plan = planFromElement(element, false);
        if (plan) deletePlan(plan);
        return;
      }
      if (canonical === "plan-log") { showPlanLog(); return; }
      if (canonical === "plan-clear-log") {
        executionHistory = [];
        for (const id of Object.keys(lastExecution)) delete lastExecution[id];
        planNotice = "本次运行的执行记录已清空。";
        rerender("schedule");
        return;
      }

      if (canonical === "replay-new") { newReplay(); return; }
      if (canonical === "replay-select") {
        const select = element.matches("select") ? element as HTMLSelectElement : document.querySelector<HTMLSelectElement>("#aa-replay-select");
        if (select) selectedReplayId = select.value;
        replayError = null;
        replayNotice = null;
        rerender("replay");
        return;
      }
      if (canonical === "replay-rename") {
        const script = replayFromElement(element) ?? currentReplay();
        if (script) renameReplay(script);
        return;
      }
      if (canonical === "replay-delete") {
        const script = replayFromElement(element) ?? currentReplay();
        if (script) deleteReplay(script);
        return;
      }
      if (canonical === "replay-import") { importReplays(); return; }
      if (canonical === "replay-export") { exportReplays(); return; }
      if (canonical === "replay-run") {
        const script = replayFromElement(element) ?? currentReplay();
        if (script) await runReplay(script, element.dataset.replayId ?? element.dataset.id);
        return;
      }
      if (canonical === "replay-stop") { stopReplay(); return; }
      if (canonical === "replay-validate" || canonical === "replay-save") {
        validateCurrent(currentReplay());
        return;
      }
      if (canonical === "replay-record-unsupported") {
        replayError = "当前没有录制手机触摸的能力，不会生成虚假步骤。请使用“添加步骤”或导入真实 JSON。";
        rerender("replay");
        return;
      }
      if (canonical === "step-new") {
        const script = currentReplay();
        if (script) stepForm(script, null);
        return;
      }
      if (canonical === "step-edit" || canonical === "step-delete" || canonical === "step-up" || canonical === "step-down") {
        const script = currentReplay();
        const index = stepIndexFromElement(element);
        if (!script || index === null || !script.steps[index]) return;
        if (canonical === "step-edit") stepForm(script, index);
        else if (canonical === "step-delete") deleteStep(script, index);
        else moveStep(script, index, canonical === "step-up" ? -1 : 1);
      }
    },
  };

  function replayFromElement(element: HTMLElement): ReplayScript | undefined {
    const holder = element.closest<HTMLElement>("[data-replay-id],[data-script-id],[data-id]");
    const id = element.dataset.replayId ?? element.dataset.scriptId ?? element.dataset.id
      ?? holder?.dataset.replayId ?? holder?.dataset.scriptId ?? holder?.dataset.id;
    return id ? replays.find((script) => script.id === id) : undefined;
  }
}
