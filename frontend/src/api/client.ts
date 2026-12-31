import { apiUrl } from './base';
import { t } from '../lib/i18n';
import { mutationFetch } from './mutation';

export interface AppInfo {
  appname: string;
  display_name: string;
  description?: string;
  installed: boolean;
  installed_version: string;
  latest_version: string;
  /**
   * Package versions. `installed_version` / `latest_version` are UPSTREAM
   * strings produced by two different sources and can disagree for the same
   * package (headscale reports installed 0.29.7 against catalog 0.29.3 while
   * both sides are 0.29.3-rN packages). The fpk pair below is what the backend
   * actually compares, so prefer it for display.
   */
  installed_fpk_version?: string;
  available_version?: string;
  has_update: boolean;
  update_ignored?: boolean;
  /** Installed per the on-disk scan but unknown to app center (#312): the card offers 清理残留. */
  half_registered?: boolean;
  platform: string;
  release_url: string;
  third_party?: boolean;
  source_url?: string;
  link_only?: boolean;
  download_available?: boolean;
  release_notes: string;
  status: string;
  service_port?: number;
  homepage?: string;
  icon_url?: string;
  updated_at?: string;
  download_count?: number;
  app_type?: string;
  category?: string;
  post_install_note?: string;
}

/**
 * The installed version to SHOW. Prefers the package version the backend
 * compares on, so it lines up with `available_version` instead of pairing two
 * unrelated upstream strings. Falls back to the upstream version for packages
 * built before fpk_version existed.
 */
export const installedVersionLabel = (app: AppInfo): string =>
  app.installed_fpk_version || app.installed_version;

/** The version an update would move the app TO. */
export const availableVersionLabel = (app: AppInfo): string =>
  app.available_version || app.latest_version;

export interface AppsResponse {
  apps: AppInfo[];
  last_check: string;
  /** false on fnOS builds where an in-store update would destroy the app. */
  upgrade_allowed?: boolean;
  upgrade_blocked_reason?: string;
}

export interface CheckResponse {
  status: string;
  checked: number;
  updates_available: number;
}

export interface PackageRisk {
  appname: string;
  version: string;
  status: string;
  reason: string;
  fingerprint: string;
}

export interface UpdateProgress {
  mirror?: string;
  type?: string;
  step: string;
  code?: string;
  appname?: string;
  package_risk?: PackageRisk;
  progress?: number;
  message?: string;
  new_version?: string;
  app?: string;
  error?: string;
  speed?: number;
  downloaded?: number;
  total?: number;
  /** Ends a streamed install form lookup. */
  wizard?: AppWizard;
}

export interface AppOperation {
  mirror?: string;
  step: string;
  progress: number;
  message: string;
  cancel?: () => void;
  speed?: number;
  downloaded?: number;
  total?: number;
}

export const fetchApps = async (): Promise<AppsResponse> => {
  const response = await fetch(apiUrl('/api/apps'));
  if (!response.ok) {
    throw new Error(`${t('加载应用失败')}: ${response.statusText}`);
  }
  return response.json();
};

export const triggerCheck = async (): Promise<CheckResponse> => {
  const response = await mutationFetch(apiUrl('/api/check'), {
    method: 'POST',
  });
  if (!response.ok) {
    throw new Error(`${t('检查更新失败')}: ${response.statusText}`);
  }
  return response.json();
};

export type SSECallback = (event: UpdateProgress) => void;

export interface SSEHandle {
  promise: Promise<void>;
  cancel: () => void;
}

async function readSSE(response: Response, onEvent: SSECallback): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error(t('无响应内容'));
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let pendingData = '';

  const dispatchPending = () => {
    if (!pendingData) return;
    try {
      onEvent(JSON.parse(pendingData));
    } catch (e) {
      // Don't silently drop terminal events ('done' / 'error') -- log so
      // we can debug a UI stuck in a spinner. Truncate the raw payload to
      // avoid leaking large/sensitive data into the browser console.
      const preview = pendingData.length > 200
        ? pendingData.slice(0, 200) + `...(+${pendingData.length - 200} chars)`
        : pendingData;
      console.warn('streamSSE: failed to parse event payload', e, 'preview:', preview);
    }
    pendingData = '';
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        // Trim trailing CR so CRLF-style streams (some proxies/servers) parse correctly.
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line.startsWith('data: ')) {
          // SSE spec: multiple consecutive data: lines are joined with newline.
          pendingData += (pendingData ? '\n' : '') + line.slice(6);
        } else if (line === '' && pendingData) {
          dispatchPending();
        }
      }
    }
    // EOF flush: if the stream ends after a 'data:' line but BEFORE the
    // blank-line terminator (e.g. server killed mid-event), dispatch what
    // we have. Without this, the final 'done' / 'error' event can be lost,
    // leaving the UI stuck on a spinner.
    buffer += decoder.decode();
    if (buffer) {
      const tail = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      if (tail.startsWith('data: ')) {
        pendingData += (pendingData ? '\n' : '') + tail.slice(6);
      }
    }
    dispatchPending();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Stream a POST endpoint's SSE body.
 *
 * `url` must already be mount-point resolved by the caller (`apiUrl(...)`).
 * Resolving it a second time here would double-apply the prefix and produce
 * `/store/store/api/...` behind a sub-path proxy.
 */
function streamSSE(url: string, onEvent: SSECallback, fingerprint?: string): SSEHandle {
  const controller = new AbortController();

  const promise = (async () => {
    const response = await mutationFetch(url, {
      method: 'POST',
      signal: controller.signal,
      ...(fingerprint && {
        headers: { 'X-FNOS-Package-Confirmation': fingerprint },
        redirect: 'error',
      }),
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const message = typeof body === 'object' && body !== null
        && 'error' in body && typeof body.error === 'string'
        ? body.error.trim()
        : '';
      throw new Error(`${message || response.statusText.trim() || t('请求失败')} (HTTP ${response.status})`);
    }

    await readSSE(response, onEvent);
  })();

  return { promise, cancel: () => controller.abort() };
}

/** One answer to an app's install wizard. */
export interface WizardParam {
  key: string;
  value: string;
}

/** An app's install-time form, as the app itself declares it. */
export interface AppWizard {
  appname: string;
  version?: string;
  has_wizard: boolean;
  requires_package_confirmation?: boolean;
  package_risk?: PackageRisk;
  /** Raw fnOS wizard definition; rendered as-is so new field types keep working. */
  content?: WizardStep[];
  install_volume_id?: number;
  error?: string;
}

export interface WizardStep {
  stepTitle?: string;
  items?: WizardItem[];
}

export interface WizardItem {
  placeholder?: string;
  type: string;
  field?: string;
  label?: string;
  helpText?: string;
  initValue?: string;
  rules?: { required?: boolean; message?: string; min?: number; max?: number; pattern?: string }[];
}

export const appDownloadUrl = (appname: string) => apiUrl(`/api/apps/${encodeURIComponent(appname)}/download`);

// Older catalogs have no availability flag. Local-only entries have neither
// a release nor an installable/update version.
export function hasPackageDownload(app: AppInfo): boolean {
  if (app.link_only) return false;
  if (app.download_available !== undefined) return app.download_available;
  return /^https?:\/\/[^/\s]+\/\S+/i.test(app.release_url)
    || ((!app.installed || app.has_update || !!app.update_ignored) && !!availableVersionLabel(app)?.trim());
}

/**
 * Get an app's install form. The catalog usually answers at once; otherwise the
 * store has to download the package first and reports how far it is.
 */
export const fetchWizard = async (appname: string, signal?: AbortSignal, onProgress?: SSECallback): Promise<AppWizard> => {
  const r = await fetch(apiUrl(`/api/apps/${appname}/wizard`), {
    signal, cache: 'no-store', headers: { Accept: 'text/event-stream, application/json' },
  });
  let wizard: AppWizard = { appname, has_wizard: false };
  if (!r.ok) return wizard;
  if (!r.headers.get('Content-Type')?.includes('text/event-stream')) return r.json();
  await readSSE(r, event => {
    if (event.step === 'wizard' && event.wizard) wizard = event.wizard;
    else onProgress?.(event);
  });
  return wizard;
};

export const installApp = (appname: string, onEvent: SSECallback, wizard?: WizardParam[], fingerprint?: string): SSEHandle => {
  const qs = wizard && wizard.length ? `?wizard=${encodeURIComponent(JSON.stringify(wizard))}` : '';
  return streamSSE(apiUrl(`/api/apps/${appname}/install${qs}`), onEvent, fingerprint);
};

export const updateApp = (appname: string, onEvent: SSECallback, fingerprint?: string): SSEHandle => {
  return streamSSE(apiUrl(`/api/apps/${appname}/update`), onEvent, fingerprint);
};

export const uninstallApp = (appname: string, onEvent: SSECallback): SSEHandle => {
  return streamSSE(apiUrl(`/api/apps/${appname}/uninstall`), onEvent);
};

export async function cleanupApp(appname: string): Promise<{ removed: string[]; docker_note?: string; warning?: string }> {
  const res = await mutationFetch(apiUrl(`/api/apps/${encodeURIComponent(appname)}/cleanup`), { method: 'POST' });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: '' }));
    throw new Error(body.error || `${t('清理失败')}: ${res.status}`);
  }
  return res.json();
}

export const reloadApps = (onEvent: SSECallback): SSEHandle => {
  return streamSSE(apiUrl('/api/apps/reload'), onEvent);
};

export interface MirrorOption {
  key: string;
  label: string;
  description: string;
}

export interface VolumeOption {
  index: number;
  path: string;
  total_bytes: number;
  free_bytes: number;
}

export interface Settings {
  access_protection?: boolean;
  check_interval_hours: number;
  mirror: string;
  mirror_options?: MirrorOption[];
  docker_mirror: string;
  docker_mirror_options?: MirrorOption[];
  custom_github_mirror?: string;
  custom_docker_mirror?: string;
  install_volume: number;
  volume_options?: VolumeOption[];
}

export interface MirrorCheckResult {
  key: string;
  label: string;
  latency_ms: number;
  status: 'ok' | 'timeout' | 'error';
}

export interface MirrorCheckResponse {
  github_mirrors: MirrorCheckResult[];
  docker_mirrors: MirrorCheckResult[];
}

export type MirrorKind = 'github' | 'docker';

export async function switchActiveDownloads(kind: MirrorKind): Promise<{ switched: string[] }> {
  const response = await mutationFetch(apiUrl('/api/downloads/switch'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind }),
  });
  if (!response.ok) throw new Error(`${t('切换线路失败')} (${response.status})`);
  return response.json();
}

export const checkMirrors = async (type?: 'github' | 'docker'): Promise<MirrorCheckResponse> => {
  const params = type ? `?type=${type}` : '';
  const response = await mutationFetch(apiUrl(`/api/mirrors/check${params}`), { method: 'POST' });
  if (!response.ok) {
    throw new Error(`${t('测速失败')}: ${response.statusText}`);
  }
  return response.json();
};


export interface StatusResponse {
  version?: string;
  platform: string;
}

export interface StoreUpdateInfo {
  current_version: string;
  available_version?: string;
  has_update: boolean;
  download_available?: boolean;
}

export const storeAppName = 'fnos-apps-store';

export const fetchSettings = async (): Promise<Settings> => {
  const response = await fetch(apiUrl('/api/settings'));
  if (!response.ok) {
    throw new Error(`${t('加载设置失败')}: ${response.statusText}`);
  }
  return response.json();
};

export const updateSettings = async (settings: { access_token?: string; check_interval_hours: number; mirror: string; docker_mirror: string; custom_github_mirror?: string; custom_docker_mirror?: string; install_volume: number }): Promise<void> => {
  const response = await mutationFetch(apiUrl('/api/settings'), {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(settings),
  });
  if (!response.ok) {
    throw new Error(`${t('保存设置失败')}: ${response.statusText}`);
  }
};

export const fetchStatus = async (): Promise<StatusResponse> => {
  const response = await fetch(apiUrl('/api/status'));
  if (!response.ok) {
    throw new Error(`${t('获取状态失败')}: ${response.statusText}`);
  }
  return response.json();
};

export const fetchStoreUpdate = async (): Promise<StoreUpdateInfo> => {
  const response = await fetch(apiUrl('/api/store-update'));
  if (!response.ok) {
    throw new Error(`${t('获取商店更新失败')}: ${response.statusText}`);
  }
  return response.json();
};

export const triggerStoreUpdate = (onEvent: SSECallback, fingerprint?: string): SSEHandle => {
  return streamSSE(apiUrl('/api/store-update'), onEvent, fingerprint);
};

export const ignoreUpdate = async (appname: string): Promise<void> => {
  const response = await mutationFetch(apiUrl(`/api/apps/${appname}/ignore-update`), { method: 'PUT' });
  if (!response.ok) {
    throw new Error(`${t('忽略更新失败')}: ${response.statusText}`);
  }
};

export const unignoreUpdate = async (appname: string): Promise<void> => {
  const response = await mutationFetch(apiUrl(`/api/apps/${appname}/ignore-update`), { method: 'DELETE' });
  if (!response.ok) {
    throw new Error(`${t('取消忽略更新失败')}: ${response.statusText}`);
  }
};

export interface DiagnosticReport {
  app: string;
  display_name: string;
  version?: string;
  arch: 'x86' | 'ARM';
  app_type?: string;
  failed_step: string;
  error_message: string;
  log_tail: string;
  log_truncated: boolean;
  store_version: string;
  platform: string;
  timestamp: string;
}

export interface DiagnosticResponse {
  report: DiagnosticReport;
  issue_url: string;
}

export async function fetchDiagnostic(app: string, step: string, errorMsg: string): Promise<DiagnosticResponse> {
  const params = new URLSearchParams({ step, error: errorMsg });
  const res = await fetch(apiUrl(`/api/apps/${encodeURIComponent(app)}/diagnostic?${params}`));
  if (!res.ok) throw new Error(`${t('获取诊断信息失败')}: ${res.status}`);
  return res.json();
}
