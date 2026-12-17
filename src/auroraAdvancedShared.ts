export type AdvancedDevice = {
  serial: string;
  label?: string;
  state?: string;
  physical_serial?: string | null;
};

export type AdvancedHost = {
  requireSerial: () => string | null;
  devices: () => AdvancedDevice[];
  toast: (message: string, tone?: "info" | "success" | "danger") => void;
  confirm: (title: string, message: string, confirmLabel: string, onConfirm: () => void, danger?: boolean) => void;
  dialog: (title: string, body: string) => void;
  closeDialog: () => void;
  refresh: () => void;
  toggleMirror: () => Promise<void>;
  toggleRecording: (serial?: string | null) => Promise<void>;
  screenshot: () => Promise<void>;
  isRecording: (serial?: string | null) => boolean;
  applySessionOptions: (serial?: string | null) => Promise<void>;
};

export type AdvancedFeature = {
  views: string[];
  render: (view: string) => string;
  mounted?: (view: string) => void;
  owns: (action: string, element: HTMLElement) => boolean;
  act: (action: string, element: HTMLElement) => Promise<void> | void;
};

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
}

export function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!Number.isFinite(bytes) || (bytes ?? 0) < 0) return "大小未知";
  const value = bytes ?? 0;
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let scaled = value / 1024;
  let index = 0;
  while (scaled >= 1024 && index < units.length - 1) {
    scaled /= 1024;
    index += 1;
  }
  return `${scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2)} ${units[index]}`;
}

export function formatTime(value: number | null | undefined): string {
  if (!value) return "时间未知";
  const date = new Date(value > 10_000_000_000 ? value : value * 1000);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function remoteParent(path: string): string {
  const normalized = path.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) return "/";
  return normalized.slice(0, index);
}

export function remoteJoin(dir: string, name: string): string {
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

export function localName(path: string): string {
  return baseName(path);
}

export type FormField = {
  name: string;
  label: string;
  value?: string | number;
  type?: "text" | "number" | "time" | "select" | "textarea";
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  hint?: string;
  options?: Array<{ value: string; label: string }>;
};

export function openFormDialog(
  host: AdvancedHost,
  title: string,
  fields: FormField[],
  submitLabel: string,
  onSubmit: (values: Record<string, string>) => void | Promise<void>,
): void {
  host.dialog(title, `<form id="aa-form" class="stack" novalidate>
    ${fields.map((field) => {
      const id = `aa-field-${field.name}`;
      const value = escapeHtml(field.value ?? "");
      const common = `id="${id}" name="${escapeHtml(field.name)}" ${field.required ? "required" : ""}`;
      let control = "";
      if (field.type === "select") {
        control = `<select class="select" ${common}>${(field.options ?? []).map((option) => `<option value="${escapeHtml(option.value)}" ${String(field.value ?? "") === option.value ? "selected" : ""}>${escapeHtml(option.label)}</option>`).join("")}</select>`;
      } else if (field.type === "textarea") {
        control = `<textarea class="input" rows="5" ${common} placeholder="${escapeHtml(field.placeholder ?? "")}">${value}</textarea>`;
      } else {
        control = `<input class="input" ${common} type="${field.type ?? "text"}" value="${value}" placeholder="${escapeHtml(field.placeholder ?? "")}" ${field.min !== undefined ? `min="${field.min}"` : ""} ${field.max !== undefined ? `max="${field.max}"` : ""} ${field.step !== undefined ? `step="${field.step}"` : ""}>`;
      }
      return `<div class="setting-copy"><label for="${id}"><strong>${escapeHtml(field.label)}</strong></label>${field.hint ? `<small>${escapeHtml(field.hint)}</small>` : ""}${control}</div>`;
    }).join("")}
    <p class="small muted" id="aa-form-error" role="alert" hidden></p>
    <div class="row-actions" style="justify-content:flex-end">
      <button class="btn secondary" type="button" data-close-tool>取消</button>
      <button class="btn primary" type="submit">${escapeHtml(submitLabel)}</button>
    </div>
  </form>`);
  const form = document.getElementById("aa-form") as HTMLFormElement | null;
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form).entries()) as Record<string, string>;
    const error = document.getElementById("aa-form-error");
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (error) error.hidden = true;
    if (submit) submit.disabled = true;
    try {
      await onSubmit(values);
      host.closeDialog();
    } catch (cause) {
      if (error) {
        error.hidden = false;
        error.textContent = errorText(cause, "输入或操作没有完成。");
      }
      if (submit) submit.disabled = false;
    }
  });
  window.setTimeout(() => form?.querySelector<HTMLInputElement>("input,select,textarea")?.focus(), 0);
}

export function emptyState(title: string, detail: string, action = ""): string {
  return `<div class="empty"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(detail)}</p>${action}</div>`;
}

export function notice(text: string | null, error: string | null): string {
  if (error) return `<p class="field-error" role="alert">${escapeHtml(error)}</p>`;
  if (text) return `<p class="small" role="status">${escapeHtml(text)}</p>`;
  return "";
}
