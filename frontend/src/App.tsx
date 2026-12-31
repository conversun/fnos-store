import React, { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, Settings, Loader2, CircleX, CircleCheck, WifiOff, ExternalLink } from 'lucide-react';
import { Button } from './components/ui/button';
import StoreCatalog from './components/StoreCatalog';
import { focusDialog } from '@/lib/dialogFocus';
import { switchActiveDownloads, type MirrorKind } from './api/client';
import { AppIcon } from './components/AppIcon';
import AppDetailDialog from './components/AppDetailDialog';
import ProgressOverlay from './components/ProgressOverlay';
import SettingsDialog from './components/SettingsDialog';
import WizardDialog, { type WizardProgress } from './components/WizardDialog';
import PackageRiskDialog from './components/PackageRiskDialog';
import { ManualDownloadButton } from './components/ManualDownloadButton';
import { storeAppName, fetchApps, triggerCheck, installApp, updateApp, uninstallApp, cleanupApp, fetchStatus, fetchStoreUpdate, triggerStoreUpdate, reloadApps, ignoreUpdate, unignoreUpdate, fetchWizard } from './api/client';
import type { AppInfo, AppOperation, SSECallback, AppWizard, WizardParam, PackageRisk, UpdateProgress } from './api/client';
import { toast } from "sonner"
import { Toaster } from "@/components/ui/sonner"
import { ReportFailureDialog } from './components/ReportFailureDialog';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { LocalizedDialogContent as DialogContent } from './components/LocalizedDialogContent';
import { t, useLocale, localizeMessage, stepText } from '@/lib/i18n';
import { cn } from "@/lib/utils"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

type PackageOperation = 'install' | 'update';

interface PackagePrompt {
  id: number;
  operation: PackageOperation;
  risk: PackageRisk;
  resolve: (fingerprint?: string) => void;
}

function showManualInstall(appname: string, name: string, operation: PackageOperation) {
  toast.info(t('{name} 需要确认安装包签名', { name }), {
    id: `manual-install-${appname}`,
    duration: 15000,
    description: (
      <div className="flex flex-col gap-2">
        <p>{t('请在系统「应用中心 → 手动安装」中选择下载的 FPK 并确认签名。')}</p>
        {operation === 'update' && <p>{t('升级时请保留数据，不要先卸载应用。')}</p>}
        <ManualDownloadButton appname={appname} prominent />
      </div>
    ),
  });
}

// Wait for the first stream to close before starting a confirmed POST. A
// second challenge (including a changed package) always falls back to manual.
async function runPackageRequest(
  send: (handler: SSECallback, fingerprint?: string) => Promise<void>,
  onEvent: SSECallback,
  onChallenge: (event: UpdateProgress, alreadyConfirmed: boolean) => Promise<string | undefined>,
  fingerprint?: string,
) {
  const attempt = async (confirmation?: string) => {
    let challenge: UpdateProgress | undefined;
    let ended = false;
    await send(event => {
      if (ended) return;
      ended = event.step === 'error' || event.step === 'done';
      if (event.step === 'error' && event.code === 'package_confirmation_required') {
        challenge = event;
      } else {
        onEvent(event);
      }
    }, confirmation);
    return challenge;
  };
  const first = await attempt(fingerprint);
  if (!first) return;
  const accepted = await onChallenge(first, !!fingerprint);
  if (!accepted || fingerprint) return;
  const second = await attempt(accepted);
  if (second) await onChallenge(second, true);
}

const App: React.FC = () => {
  const locale = useLocale();
  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = `fnOS Apps - ${t('应用商店')}`;
  }, [locale]);
  const [apps, setApps] = useState<AppInfo[]>([]);
  // false on fnOS builds whose update path destroys the app (see backend
  // platform.UpgradeCapability). Surfaced so the UI does not offer an update
  // button that can only ever fail.
  const [upgradeAllowed, setUpgradeAllowed] = useState(true);
  const [loadStatus, setLoadStatus] = useState<'loading' | 'loaded' | 'retrying' | 'failed'>('loading');
  const [loadMessages, setLoadMessages] = useState<{text: string; status: 'info' | 'success' | 'error'}[]>([]);
  const [checking, setChecking] = useState<boolean>(false);
  const [lastCheck, setLastCheck] = useState<string>('');
  const [reportTarget, setReportTarget] = useState<{ app: string; step: string; error: string } | null>(null);

  const [appOperations, setAppOperations] = useState<Map<string, AppOperation>>(new Map());
  const [selfUpdateActive, setSelfUpdateActive] = useState(false);
  const [selfUpdateState, setSelfUpdateState] = useState<{message: string; progress: number; speed?: number; downloaded?: number; total?: number; mirror?: string} | null>(null);
  // selfUpdateActiveRef tracks whether the self-update OVERLAY should be shown.
  // It can be set optimistically (handleStoreUpdate sets it BEFORE the SSE opens).
  // selfUpdateRestartSeenRef tracks whether the backend has actually emitted the
  // 'self_update' SSE event - meaning the server is committed to killing itself
  // and a subsequent connection drop is EXPECTED, not a failure.
  // Catch blocks must read selfUpdateRestartSeenRef (not selfUpdateActiveRef)
  // when deciding whether to suppress the error toast, otherwise pre-SSE failures
  // (HTTP 409, network errors) get silently swallowed.
  const selfUpdateActiveRef = useRef(false);
  const selfUpdateRestartSeenRef = useRef(false);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadHandleRef = useRef<{ cancel: () => void } | null>(null);
  const appOperationsRef = useRef<Map<string, AppOperation>>(new Map());
  const [packagePrompts, setPackagePrompts] = useState<PackagePrompt[]>([]);
  const packagePrompt = packagePrompts[0];
  const promptId = useRef(0);

  const [settingsVisible, setSettingsVisible] = useState(false);
  const [storeHasUpdate, setStoreHasUpdate] = useState(false);
  const [pendingUninstallApp, setPendingUninstallApp] = useState<AppInfo | null>(null);
  const [pendingCleanupApp, setPendingCleanupApp] = useState<AppInfo | null>(null);
  // Apps can declare an install-time form (fnos/wizard/install). When one
  // exists we ask first, then install with the answers — matching what the
  // native App Center does. Previously the store silently accepted defaults,
  // so an app needing a token or password came up misconfigured.
  const wizardRequest = useRef<AbortController | null>(null);
  const wizardQueue = useRef(Promise.resolve());
  const wizardWaiting = useRef(new Set<string>());
  const [wizard, setWizard] = useState<{
    app: AppInfo;
    definition: AppWizard | null;
    progress?: WizardProgress;
    submit?: (params: WizardParam[]) => void;
  } | null>(null);
  const [detail, setDetail] = useState<{ app: AppInfo; trigger: HTMLButtonElement } | null>(null);
  const detailApp = detail ? apps.find(app => app.appname === detail.app.appname) ?? detail.app : null;
  const [successInfo, setSuccessInfo] = useState<{app: AppInfo; operation: 'install' | 'update'} | null>(null);
  useEffect(() => {
    loadApps();
    fetchStoreUpdate().then(info => setStoreHasUpdate(info.has_update)).catch(() => {});
    return () => {
      // Cleanup on unmount: cancel pending poll timer and any in-flight reload SSE
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      reloadHandleRef.current?.cancel();
      reloadHandleRef.current = null;
      wizardRequest.current?.abort();
    };
  }, []);

  const setAppOp = useCallback((appname: string, op: AppOperation | null) => {
    // The guard must also cover a second click before React's next render.
    const next = new Map(appOperationsRef.current);
    if (op === null) next.delete(appname);
    else next.set(appname, op);
    appOperationsRef.current = next;
    setAppOperations(next);
  }, []);

  const confirmPackage = useCallback(async (
    app: Pick<AppInfo, 'appname' | 'display_name'>,
    operation: PackageOperation,
    source: AppWizard | UpdateProgress,
    alreadyConfirmed = false,
  ) => {
    const risk = source.package_risk;
    if (alreadyConfirmed || !risk || risk.status !== 'unsigned'
      || risk.appname !== app.appname || (source.appname !== undefined && source.appname !== app.appname)
      || typeof risk.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(risk.fingerprint)
      || typeof risk.version !== 'string' || !risk.version.trim()
      || risk.reason !== 'signature_missing') {
      showManualInstall(app.appname, app.display_name, operation);
      return;
    }
    // Independent streams can finish together. Never replace another app's
    // pending decision, or let a previous click resolve the next prompt.
    const id = ++promptId.current;
    return new Promise<string | undefined>(resolve => {
      setPackagePrompts(queue => [...queue, { id, risk, operation, resolve }]);
    });
  }, []);

  const clearSelfUpdate = useCallback(() => {
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = null;
    selfUpdateRestartSeenRef.current = false;
    selfUpdateActiveRef.current = false;
    setSelfUpdateActive(false);
    setSelfUpdateState(null);
  }, []);

  const pollForRestart = useCallback(() => {
    // Dedup: createSSEHandler and handleStoreUpdate may both call this.
    if (pollTimerRef.current) return;

    let retries = 0;
    const poll = async () => {
      pollTimerRef.current = null;
      try {
        await fetchStatus();
        if (selfUpdateRestartSeenRef.current) window.location.reload();
      } catch {
        if (!selfUpdateRestartSeenRef.current) return;
        retries++;
        if (retries > 30) {
          setSelfUpdateState({ message: t('重启超时，请手动刷新页面'), progress: 100 });
          return;
        }
        setSelfUpdateState({ message: t('正在重启...'), progress: 100 });
        pollTimerRef.current = setTimeout(poll, 2000);
      }
    };
    pollTimerRef.current = setTimeout(poll, 2000);
  }, []);

  const loadApps = async (autoReload = true) => {
    try {
      const data = await fetchApps();
      setApps(data.apps);
      setUpgradeAllowed(data.upgrade_allowed !== false);
      setLastCheck(data.last_check);
      if (data.apps.length > 0) {
        setLoadStatus('loaded');
      } else if (!data.last_check && autoReload) {
        triggerReload();
      } else {
        setLoadStatus('loaded');
      }
    } catch (error) {
      console.error('Failed to load apps:', error);
      triggerReload();
    }
  };

  const triggerReload = () => {
    // Cancel any in-flight reload SSE before starting a new one.
    reloadHandleRef.current?.cancel();

    setLoadStatus('retrying');
    setLoadMessages([]);

    const handle = reloadApps((data) => {
      if (data.step === 'trying') {
        setLoadMessages(prev => [...prev, { text: data.message || '', status: 'info' }]);
      } else if (data.step === 'failed') {
        setLoadMessages(prev => {
          const updated = [...prev];
          if (updated.length > 0) {
            updated[updated.length - 1] = { text: data.message || '', status: 'error' };
          }
          return updated;
        });
      } else if (data.step === 'success') {
        setLoadMessages(prev => {
          const updated = [...prev];
          if (updated.length > 0) {
            updated[updated.length - 1] = { text: data.message || '', status: 'success' };
          }
          return updated;
        });
      } else if (data.step === 'done') {
        setLoadMessages(prev => [...prev, { text: data.message || '', status: 'success' }]);
        loadApps(false);
      } else if (data.step === 'error') {
        setLoadMessages(prev => [...prev, { text: data.message || '', status: 'error' }]);
        setLoadStatus('failed');
      }
    });
    reloadHandleRef.current = handle;

    handle.promise.catch(() => {
      setLoadStatus('failed');
      setLoadMessages(prev => [...prev, { text: t('网络连接失败'), status: 'error' }]);
    }).finally(() => {
      if (reloadHandleRef.current === handle) {
        reloadHandleRef.current = null;
      }
    });
  };

  const createSSEHandler = useCallback((app: AppInfo, operation: 'install' | 'update' | 'uninstall'): SSECallback => (data) => {
    const appname = app.appname;

    if (data.step === 'self_update') {
      setSelfUpdateActive(true);
      selfUpdateActiveRef.current = true;
      selfUpdateRestartSeenRef.current = true;
      setSelfUpdateState({ message: data.message || t('商店正在更新，请稍候...'), progress: 100 });
      pollForRestart();
      return;
    }

    if (data.step === 'error') {
      const lastStep = appOperationsRef.current.get(appname)?.step || 'starting';
      toast.error(t('应用操作失败'), {
        description: `${t('原始诊断信息')}: ${data.message || t('发生未知错误')}`,
        action: {
          label: t('上报'),
          onClick: () => setReportTarget({ app: appname, step: lastStep, error: data.message || t('发生未知错误') })
        }
      });
      return;
    }

    if (data.step === 'done') {
      if (operation === 'uninstall') {
        toast.success(t('{name} 已卸载', { name: app.display_name }));
      } else {
        setSuccessInfo({ app, operation });
      }
      return;
    }

    setAppOp(appname, {
      step: data.step || 'processing',
      mirror: data.mirror,
      progress: data.progress || 0,
      message: data.message || stepText(data.step),
      speed: data.speed,
      downloaded: data.downloaded,
      total: data.total,
      cancel: appOperationsRef.current.get(appname)?.cancel,
    });
  }, [pollForRestart, setAppOp]);

  const handleCheck = async () => {
    setChecking(true);
    try {
      await triggerCheck();
      await loadApps();
    } catch (error) {
      console.error('Check failed:', error);
      toast.error(t('检查更新失败'));
    } finally {
      setChecking(false);
    }
  };

  const onMirrorSaved = (kind: MirrorKind) => {
    const stage = kind === 'github' ? 'downloading' : 'pulling';
    const running = [...appOperationsRef.current.values()].some(op => op.step === stage);
    const title = t('已切换 {name} 线路', { name: kind === 'github' ? 'GitHub' : 'Docker' });
    const id = `mirror-${kind}`;
    if (!running) {
      toast.success(title, { id });
      return;
    }
    toast.info(title, {
      id, duration: 15000,
      description: t('进行中的下载继续使用原线路'),
      action: {
        label: t('立即切换'),
        onClick: async () => {
          try {
            const { switched } = await switchActiveDownloads(kind);
            if (switched.length) toast.success(t('已切换 {count} 个下载任务', { count: switched.length }));
            else toast.info(t('没有可切换的下载任务'));
          } catch {
            toast.error(t('切换线路失败'));
          }
        },
      },
    });
  };

  const runAppOperation = useCallback(async (
    app: AppInfo, operation: PackageOperation, params?: WizardParam[], fingerprint?: string,
  ) => {
    const appname = app.appname;
    if (appOperationsRef.current.has(appname)) return;
    const handler = createSSEHandler(app, operation);
    let cancelled = false;
    let restarting = false;
    try {
      await runPackageRequest((onEvent, confirmation) => {
        const handle = operation === 'install'
          ? installApp(appname, onEvent, params, confirmation)
          : updateApp(appname, onEvent, confirmation);
        setAppOp(appname, {
          step: 'starting',
          progress: 0,
          message: t(operation === 'install' ? '正在安装 {name}...' : '正在更新 {name}...', { name: app.display_name }),
          cancel: () => {
            cancelled = true;
            handle.cancel();
          },
        });
        return handle.promise;
      }, event => {
        if (cancelled) return;
        if (event.step === 'self_update') restarting = true;
        handler(event);
      }, async (event, alreadyConfirmed) => {
        if (cancelled) return;
        if (restarting) {
          clearSelfUpdate();
          restarting = false;
        }
        setAppOp(appname, { step: 'confirming', progress: 0, message: t('此安装包未签名') });
        return confirmPackage(app, operation, event, alreadyConfirmed);
      }, fingerprint);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        toast.info(t('已取消'));
        return;
      }
      if (restarting) return;
      console.error(error);
      toast.error(t(operation === 'install' ? '安装请求失败' : '更新请求失败'), {
        action: {
          label: t('上报'),
          onClick: () => setReportTarget({ app: app.appname, step: 'request', error: error instanceof Error ? error.message : String(error) })
        }
      });
    } finally {
      if (appOperationsRef.current.has(appname)) {
        setAppOp(appname, null);
        if (!selfUpdateActiveRef.current) loadApps();
      }
    }
  }, [clearSelfUpdate, confirmPackage, createSSEHandler, setAppOp]);

  const askAndInstall = useCallback(async (app: AppInfo, request: AbortController) => {
    // Most lookups are answered from the catalog; do not flash a dialog for them.
    const showLoading = setTimeout(() => {
      if (!request.signal.aborted) setWizard(current => current ?? { app, definition: null });
    }, 250);
    // A lookup failure must never block installing, so anything unexpected
    // falls through to a plain install.
    const w = await fetchWizard(app.appname, request.signal, ({ step, progress, downloaded, total, speed, mirror }) => {
      if (request.signal.aborted || (step !== 'downloading' && step !== 'preparing')) return;
      setWizard({ app, definition: null, progress: { step, progress, downloaded, total, speed, mirror } });
    }).catch(() => null);
    clearTimeout(showLoading);
    if (request.signal.aborted) return;
    setWizard(null);
    let fingerprint: string | undefined;
    if (w?.requires_package_confirmation || w?.package_risk) {
      fingerprint = await confirmPackage(app, 'install', w);
      if (!fingerprint || request.signal.aborted) return;
    }
    let params: WizardParam[] | undefined;
    if (w?.has_wizard && (w.content?.length ?? 0) > 0) {
      params = await new Promise<WizardParam[] | undefined>(resolve => {
        request.signal.addEventListener('abort', () => resolve(undefined), { once: true });
        setWizard({ app, definition: w, submit: resolve });
      });
      if (request.signal.aborted) return;
      setWizard(null);
    }
    void runAppOperation(app, 'install', params, fingerprint);
  }, [confirmPackage, runAppOperation]);

  // Lookups share one dialog, so a second app waits for the first one's form
  // instead of replacing it.
  const handleInstall = useCallback((app: AppInfo) => {
    const waiting = wizardWaiting.current;
    if (appOperationsRef.current.has(app.appname) || waiting.has(app.appname)) return;
    waiting.add(app.appname);
    wizardQueue.current = wizardQueue.current.then(async () => {
      const request = new AbortController();
      wizardRequest.current = request;
      try {
        await askAndInstall(app, request);
      } catch (error) {
        console.error(error);
      } finally {
        waiting.delete(app.appname);
      }
    });
  }, [askAndInstall]);

  const handleUpdate = useCallback((app: AppInfo) => runAppOperation(app, 'update'), [runAppOperation]);

  const handleUninstall = (app: AppInfo) => {
    setPendingUninstallApp(app);
  };

  const confirmUninstall = useCallback(async () => {
    if (!pendingUninstallApp) return;
    const app = pendingUninstallApp;
    setPendingUninstallApp(null);

    const appname = app.appname;
    const handler = createSSEHandler(app, 'uninstall');

    setAppOp(appname, {
      step: 'uninstalling',
      progress: 0,
      message: t('正在卸载 {name}...', { name: app.display_name }),
    });

    const handle = uninstallApp(appname, handler);

    try {
      await handle.promise;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        toast.info(t('已取消'));
        setAppOp(appname, null);
        return;
      }
      console.error(error);
      toast.error(t('卸载请求失败'), {
        action: {
          label: t('上报'),
          onClick: () => setReportTarget({ app: app.appname, step: 'request', error: error instanceof Error ? error.message : String(error) })
        }
      });
    } finally {
      if (appOperationsRef.current.has(appname)) {
        setAppOp(appname, null);
        loadApps();
      }
    }
  }, [pendingUninstallApp, createSSEHandler, setAppOp]);

  const handleCleanup = (app: AppInfo) => {
    setPendingCleanupApp(app);
  };

  const confirmCleanup = useCallback(async () => {
    if (!pendingCleanupApp) return;
    const app = pendingCleanupApp;
    setPendingCleanupApp(null);
    toast.info(t('正在清理 {name} 的残留...', { name: app.display_name }));
    try {
      const res = await cleanupApp(app.appname);
      if (res.warning) {
        toast.warning(t('已清理，但 {warning}', { warning: localizeMessage(res.warning) }));
      } else {
        toast.success(t('已清理 {name} 残留（{count} 项）', { name: app.display_name, count: res.removed.length }));
      }
    } catch (e) {
      toast.error(t('清理失败'), {
        description: e instanceof Error ? `${t('原始诊断信息')}: ${e.message}` : undefined,
      });
    }
    loadApps(false);
  }, [pendingCleanupApp]);

  const handleCancelOp = useCallback((app: AppInfo) => {
    appOperationsRef.current.get(app.appname)?.cancel?.();
  }, []);

  const handleIgnoreUpdate = useCallback(async (app: AppInfo) => {
    try {
      await ignoreUpdate(app.appname);
      await loadApps();
      toast.success(t('{name} 已忽略更新', { name: app.display_name }));
    } catch {
      toast.error(t('忽略更新失败'));
    }
  }, []);

  const handleUnignoreUpdate = useCallback(async (app: AppInfo) => {
    try {
      await unignoreUpdate(app.appname);
      await loadApps();
      toast.success(t('{name} 已取消忽略更新', { name: app.display_name }));
    } catch {
      toast.error(t('取消忽略更新失败'));
    }
  }, []);

  const handleStoreUpdate = useCallback(async () => {
    if (selfUpdateActiveRef.current) return;
    const handler: SSECallback = data => {
      if (data.step === 'self_update') {
        selfUpdateRestartSeenRef.current = true;
        setSelfUpdateState({ message: t('商店正在重启...'), progress: 100 });
        pollForRestart();
        return;
      }
      if (data.step === 'error') {
        clearSelfUpdate();
        toast.error(t('商店更新失败'), {
          description: data.message ? `${t('原始诊断信息')}: ${data.message}` : undefined,
        });
        return;
      }
      if (data.step === 'done') {
        if (!selfUpdateRestartSeenRef.current) clearSelfUpdate();
        return;
      }
      setSelfUpdateState({
        message: stepText(data.step),
        mirror: data.mirror,
        progress: data.progress || 0,
        speed: data.speed,
        downloaded: data.downloaded,
        total: data.total,
      });
    };

    try {
      await runPackageRequest((onEvent, fingerprint) => {
        setSelfUpdateActive(true);
        selfUpdateActiveRef.current = true;
        setSelfUpdateState({ message: t('正在更新商店...'), progress: 0 });
        return triggerStoreUpdate(onEvent, fingerprint).promise;
      }, handler, (event, alreadyConfirmed) => {
        clearSelfUpdate();
        const appname = (!event.package_risk && event.appname) || storeAppName;
        return confirmPackage({ appname, display_name: 'fnOS Apps' }, 'update', event, alreadyConfirmed);
      });
    } catch (error) {
      // Only suppress the toast if the backend actually emitted the self_update
      // event - otherwise pre-SSE failures (HTTP 409, network errors) would be
      // silently swallowed and the overlay would be stuck at 0% forever.
      if (selfUpdateRestartSeenRef.current) {
        return;
      }
      console.error(error);
      toast.error(t('商店更新失败'));
    } finally {
      if (!selfUpdateRestartSeenRef.current) clearSelfUpdate();
    }
  }, [clearSelfUpdate, confirmPackage, pollForRestart]);

  return (
    <>
      <StoreCatalog
        apps={apps}
        lastCheck={lastCheck}
        checking={checking}
        onCheck={handleCheck}
        storeHasUpdate={storeHasUpdate}
        onSettings={() => setSettingsVisible(true)}
        settingsVisible={settingsVisible}
        mirrorsIdle={loadStatus === 'loaded' && !wizard && !selfUpdateActive &&
          ![...appOperations.values()].some(op => op.step === 'downloading' || op.step === 'pulling')}
        onMirrorSaved={onMirrorSaved}
        onInstall={handleInstall}
        onUpdate={handleUpdate}
        onUninstall={handleUninstall}
        onCleanup={handleCleanup}
        onDetail={(app, trigger) => setDetail({ app, trigger })}
        onCancelOp={handleCancelOp}
        upgradeAllowed={upgradeAllowed}
        appOperations={appOperations}
      >
        {loadStatus === 'loaded' ? null : loadStatus === 'loading' ? (
          <div role="status" className="flex min-h-64 flex-col items-center justify-center gap-4">
            <Loader2 className="size-9 animate-spin text-primary" />
            <p className="text-sm font-semibold">{t('正在加载应用列表...')}</p>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center h-64 max-w-sm mx-auto">
            {loadStatus === 'retrying' && (
              <Loader2 className="h-8 w-8 animate-spin text-primary mb-6" />
            )}
            {loadStatus === 'failed' && (
              <WifiOff className="h-8 w-8 text-muted-foreground mb-6" />
            )}
            <div className="w-full space-y-2 mb-6">
              {loadMessages.map((msg, i) => (
                <div key={i} className="flex items-center gap-2 text-sm">
                  {msg.status === 'info' && i === loadMessages.length - 1 ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-primary shrink-0" />
                  ) : msg.status === 'success' ? (
                    <CircleCheck className="h-3.5 w-3.5 text-success shrink-0" />
                  ) : msg.status === 'error' ? (
                    <CircleX className="h-3.5 w-3.5 text-destructive shrink-0" />
                  ) : (
                    <div className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className={cn(
                    msg.status === 'error' ? 'text-destructive' :
                    msg.status === 'success' ? 'text-success' :
                    'text-muted-foreground'
                  )}>{localizeMessage(msg.text)}</span>
                </div>
              ))}
            </div>
            {loadStatus === 'failed' && (
              <div className="flex gap-2">
                <Button size="sm" onClick={triggerReload}>
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                  {t('重试')}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setSettingsVisible(true)}>
                  <Settings className="mr-1.5 h-3.5 w-3.5" />
                  {t('更换加速节点')}
                </Button>
              </div>
            )}
          </div>
        )}
      </StoreCatalog>

      {selfUpdateActive && selfUpdateState && (
        <ProgressOverlay
          visible={true}
          message={selfUpdateState.message}
          progress={selfUpdateState.progress}
          speed={selfUpdateState.speed}
          mirror={selfUpdateState.mirror}
          downloaded={selfUpdateState.downloaded}
          total={selfUpdateState.total}
        />
      )}
      
      {settingsVisible && (
        <SettingsDialog
            visible={settingsVisible}
            onClose={() => setSettingsVisible(false)}
            onStoreUpdate={handleStoreUpdate}
            onMirrorSaved={onMirrorSaved}
        />
      )}

      {wizard && (
        <WizardDialog
          appDisplayName={wizard.app.display_name}
          wizard={wizard.definition}
          loading={!wizard.definition}
          progress={wizard.progress}
          onCancel={() => {
            wizardRequest.current?.abort();
            setWizard(null);
          }}
          onConfirm={params => wizard.submit?.(params)}
        />
      )}

      {packagePrompt && !wizard && !selfUpdateActive && (
        <PackageRiskDialog
          key={packagePrompt.id}
          appDisplayName={apps.find(app => app.appname === packagePrompt.risk.appname)?.display_name}
          operation={packagePrompt.operation}
          risk={packagePrompt.risk}
          onDecision={accepted => {
            setPackagePrompts(queue => queue.filter(item => item !== packagePrompt));
            packagePrompt.resolve(accepted ? packagePrompt.risk.fingerprint : undefined);
          }}
        />
      )}
      
      <AlertDialog open={!!pendingUninstallApp} onOpenChange={(open) => !open && setPendingUninstallApp(null)}>
        <AlertDialogContent tabIndex={-1} onOpenAutoFocus={focusDialog} className="gap-6 outline-none">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('确认卸载')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('确定要卸载 {name} 吗？此操作无法撤销。', { name: pendingUninstallApp?.display_name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 sm:space-x-0">
            <AlertDialogCancel className="mt-0 h-10 rounded-xl border-0 bg-secondary text-secondary-foreground shadow-none">{t('取消')}</AlertDialogCancel>
            <AlertDialogAction className="h-10 rounded-xl bg-destructive text-destructive-foreground shadow-none hover:bg-destructive/90" onClick={confirmUninstall}>
              {t('确认卸载')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!pendingCleanupApp} onOpenChange={(open) => !open && setPendingCleanupApp(null)}>
        <AlertDialogContent tabIndex={-1} onOpenAutoFocus={focusDialog} className="gap-6 outline-none">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('确认清理残留')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('{name} 在应用中心已无注册（卸载会失败），此操作将删除其磁盘残留（含数据目录）。确定继续吗？', { name: pendingCleanupApp?.display_name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 sm:space-x-0">
            <AlertDialogCancel className="mt-0 h-10 rounded-xl border-0 bg-secondary text-secondary-foreground shadow-none">{t('取消')}</AlertDialogCancel>
            <AlertDialogAction className="h-10 rounded-xl bg-destructive text-destructive-foreground shadow-none hover:bg-destructive/90" onClick={confirmCleanup}>
              {t('确认清理')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AppDetailDialog
        app={detailApp}
        open={!!detailApp}
        onOpenChange={open => !open && setDetail(null)}
        trigger={detail?.trigger}
        onInstall={handleInstall}
        onUpdate={handleUpdate}
        upgradeAllowed={upgradeAllowed}
        onIgnoreUpdate={handleIgnoreUpdate}
        onUnignoreUpdate={handleUnignoreUpdate}
        onUninstall={handleUninstall}
        operation={detailApp ? appOperations.get(detailApp.appname) : undefined}
      />

      {successInfo && !packagePrompt && !wizard && !selfUpdateActive && (
        <Dialog open={!!successInfo} onOpenChange={(open) => !open && setSuccessInfo(null)}>
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <div className="flex items-center gap-3">
                <AppIcon app={successInfo.app} />
                <div className="flex-1 min-w-0">
                  <DialogTitle className="text-base">{successInfo.app.display_name}</DialogTitle>
                  <div className="flex items-center gap-1.5 mt-1">
                    <CircleCheck className="h-3.5 w-3.5 text-success" />
                    <span className="text-sm text-success">
                      {successInfo.operation === 'install' ? t('安装成功') : t('更新成功')}
                    </span>
                  </div>
                </div>
              </div>
            </DialogHeader>

            {successInfo.operation === 'install' && successInfo.app.post_install_note && (
              <div className="bg-muted/50 rounded-lg p-3 text-sm text-muted-foreground leading-relaxed">
                {successInfo.app.post_install_note}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              {successInfo.app.service_port && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-xl px-4 shadow-none"
                  onClick={() => {
                    window.open(`${window.location.protocol}//${window.location.hostname}:${successInfo.app.service_port}`, '_blank');
                    setSuccessInfo(null);
                  }}
                >
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                  {t('打开')}
                </Button>
              )}
              <Button
                size="sm"
                className="rounded-xl px-4 shadow-none"
                onClick={() => setSuccessInfo(null)}
              >
                {t('确定')}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}

      <ReportFailureDialog
        open={!!reportTarget}
        onClose={() => setReportTarget(null)}
        app={reportTarget?.app || ''}
        step={reportTarget?.step || ''}
        errorMessage={reportTarget?.error || ''}
      />
      <Toaster containerAriaLabel={t('通知')} />
    </>
  );
};

export default App;
