import React, { useState, useEffect, useCallback, useRef } from 'react';
import { LayoutGrid, CheckCircle2, RefreshCw, Settings, MessageCircle, Menu, ChevronsLeft, ChevronsRight, Search, X, Film, ArrowDownToLine, BookOpen, Wrench, Globe, LayoutList, ArrowUpDown, Loader2, CircleX, CircleCheck, WifiOff, ExternalLink, Package, Compass, Brain, Clapperboard, Network } from 'lucide-react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { Badge } from './components/ui/badge';
import AppList from './components/AppList';
import AppDetailDialog from './components/AppDetailDialog';
import ProgressOverlay from './components/ProgressOverlay';
import SettingsDialog from './components/SettingsDialog';
import WizardDialog from './components/WizardDialog';
import PackageRiskDialog from './components/PackageRiskDialog';
import { ManualDownloadButton } from './components/ManualDownloadButton';
import RecommendedAppCard from './components/RecommendedAppCard';
import { storeAppName, fetchApps, triggerCheck, installApp, updateApp, uninstallApp, cleanupApp, fetchStatus, fetchStoreUpdate, triggerStoreUpdate, reloadApps, ignoreUpdate, unignoreUpdate, fetchRecommended, fetchWizard } from './api/client';
import type { AppInfo, AppOperation, SSECallback, RecommendedApp, AppWizard, WizardParam, PackageRisk, UpdateProgress } from './api/client';
import { toast } from "sonner"
import { Toaster } from "@/components/ui/sonner"
import { ReportFailureDialog } from './components/ReportFailureDialog';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { LocalizedDialogContent as DialogContent } from './components/LocalizedDialogContent';
import { LocalizedSheetContent as SheetContent } from './components/LocalizedSheetContent';
import { Sheet, SheetTrigger, SheetTitle } from "@/components/ui/sheet"
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from "@/components/ui/tooltip"
import { t, useLocale, localizeMessage, stepText } from '@/lib/i18n';
import { cn } from "@/lib/utils"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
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

const CATEGORIES = [
  { key: 'ai', label: 'AI', icon: Brain },
  { key: 'media', label: '媒体服务', icon: Film },
  { key: 'automation', label: '媒体自动化', icon: Clapperboard },
  { key: 'download', label: '下载传输', icon: ArrowDownToLine },
  { key: 'content', label: '内容管理', icon: BookOpen },
  { key: 'network', label: '网络工具', icon: Network },
  { key: 'system', label: '系统工具', icon: Wrench },
  { key: 'browser', label: '浏览器', icon: Globe },
] as const;

type CategoryKey = typeof CATEGORIES[number]['key'];

type SortKey = 'default' | 'downloads' | 'name' | 'updated';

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
  const [selfUpdateState, setSelfUpdateState] = useState<{message: string; progress: number; speed?: number; downloaded?: number; total?: number} | null>(null);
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
  const [activeFilter, setActiveFilter] = useState<'all' | 'installed' | 'update_available' | 'recommended'>('all');
  const [recommendedApps, setRecommendedApps] = useState<RecommendedApp[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<CategoryKey | null>(null);
  const [pendingUninstallApp, setPendingUninstallApp] = useState<AppInfo | null>(null);
  const [pendingCleanupApp, setPendingCleanupApp] = useState<AppInfo | null>(null);
  // Apps can declare an install-time form (fnos/wizard/install). When one
  // exists we ask first, then install with the answers — matching what the
  // native App Center does. Previously the store silently accepted defaults,
  // so an app needing a token or password came up misconfigured.
  const wizardRequest = useRef<AbortController | null>(null);
  const [wizard, setWizard] = useState<{
    app: AppInfo;
    definition: AppWizard | null;
    submit?: (params: WizardParam[]) => void;
  } | null>(null);
  const [detailApp, setDetailApp] = useState<AppInfo | null>(null);
  const [successInfo, setSuccessInfo] = useState<{app: AppInfo; operation: 'install' | 'update'} | null>(null);
  const [sortBy, setSortBy] = useState<SortKey>('default');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    localStorage.getItem('sidebar-collapsed') === 'true'
  );

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      localStorage.setItem('sidebar-collapsed', String(next));
      return next;
    });
  }, []);

  useEffect(() => {
    loadApps();
    fetchStoreUpdate().then(info => setStoreHasUpdate(info.has_update)).catch(() => {});
    fetchRecommended().then(data => setRecommendedApps(data.apps)).catch(() => {});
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

  const handleInstall = useCallback(async (app: AppInfo) => {
    if (appOperationsRef.current.has(app.appname)) return;
    // Probe for an install form first. A lookup failure must never block
    // installing, so anything unexpected falls through to a plain install.
    wizardRequest.current?.abort();
    const request = new AbortController();
    wizardRequest.current = request;
    setWizard({ app, definition: null });
    const w = await fetchWizard(app.appname, request.signal).catch(() => null);
    if (request.signal.aborted) return;
    setWizard(null);
    let fingerprint: string | undefined;
    if (w?.requires_package_confirmation || w?.package_risk) {
      fingerprint = await confirmPackage(app, 'install', w);
      if (!fingerprint || request.signal.aborted) return;
    }
    if (w?.has_wizard && (w.content?.length ?? 0) > 0) {
      setWizard({
        app, definition: w,
        submit: params => {
          if (request.signal.aborted) return;
          setWizard(null);
          void runAppOperation(app, 'install', params, fingerprint);
        },
      });
      return;
    }
    void runAppOperation(app, 'install', undefined, fingerprint);
  }, [confirmPackage, runAppOperation]);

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

  const filteredApps = apps.filter(app => {
    if (activeFilter === 'installed' && !app.installed) return false;
    if (activeFilter === 'update_available' && !app.has_update) return false;
    if (activeCategory && app.category !== activeCategory) return false;

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const name = (app.display_name || '').toLowerCase();
      const appname = (app.appname || '').toLowerCase();
      const desc = (app.description || '').toLowerCase();
      if (!name.includes(q) && !appname.includes(q) && !desc.includes(q)) return false;
    }

    return true;
  }).sort((a, b) => {
    switch (sortBy) {
      case 'downloads':
        return (b.download_count ?? 0) - (a.download_count ?? 0);
      case 'name':
        return (a.display_name || '').localeCompare(b.display_name || '');
      case 'updated':
        return (b.updated_at || '').localeCompare(a.updated_at || '');
      default:
        return 0;
    }
  });

  const counts = {
      all: apps.length,
      installed: apps.filter(a => a.installed).length,
      update_available: apps.filter(a => a.has_update).length,
      recommended: recommendedApps.length
  };

  const categoryCounts = CATEGORIES.reduce((acc, cat) => {
    acc[cat.key] = apps.filter(a => a.category === cat.key).length;
    return acc;
  }, {} as Record<string, number>);

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col md:flex-row">
      <aside className={cn(
        "hidden md:flex shrink-0 flex-col bg-card border-r border-border h-screen sticky top-0 transition-all duration-300 overflow-hidden",
        sidebarCollapsed ? "w-[68px]" : "w-64"
      )}>
        <TooltipProvider delayDuration={0}>
         <div className={cn("border-b border-border shrink-0", sidebarCollapsed ? "p-3 flex items-center justify-center" : "p-6")}>
           {sidebarCollapsed ? (
             <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t('展开侧栏')} title={t('展开侧栏')} onClick={toggleSidebar}>
               <ChevronsRight className="h-4 w-4" />
             </Button>
           ) : (
             <div className="flex items-start justify-between gap-2">
               <div className="min-w-0">
                 <h1 className="text-xl font-semibold tracking-tight whitespace-nowrap">fnOS Apps</h1>
                 <p className="text-sm text-muted-foreground mt-1.5 break-words">
                    {t('上次检查')}: {lastCheck ? new Date(lastCheck).toLocaleString(locale) : t('从未')}
                 </p>
               </div>
               <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0 -mr-2 -mt-1" aria-label={t('收起侧栏')} title={t('收起侧栏')} onClick={toggleSidebar}>
                 <ChevronsLeft className="h-4 w-4" />
               </Button>
             </div>
           )}
         </div>

         <div className="flex-1 overflow-y-auto">
          <nav className={cn("space-y-1", sidebarCollapsed ? "p-2" : "p-4")}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={activeFilter === 'recommended' ? 'secondary' : 'ghost'}
                  className={cn("w-full h-10 shadow-none text-blue-600 hover:text-blue-700 dark:text-blue-500 dark:hover:text-blue-400", sidebarCollapsed ? "justify-center px-0" : "justify-start px-3")}
                  onClick={() => { setActiveFilter('recommended'); setActiveCategory(null); }}
                >
                  <Compass className={cn("h-4 w-4 shrink-0", !sidebarCollapsed && "mr-3")} />
                  {!sidebarCollapsed && (
                    <>
                      <span className="flex-1 text-left whitespace-nowrap">{t('发现')}</span>
                      <span className="ml-auto text-xs opacity-80 tabular-nums">{counts.recommended}</span>
                    </>
                  )}
                </Button>
              </TooltipTrigger>
              {sidebarCollapsed && <TooltipContent side="right">{t('发现')} ({counts.recommended})</TooltipContent>}
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={activeFilter === 'all' ? 'secondary' : 'ghost'}
                  className={cn("w-full h-10 shadow-none", sidebarCollapsed ? "justify-center px-0" : "justify-start px-3")}
                  onClick={() => setActiveFilter('all')}
                >
                  <LayoutGrid className={cn("h-4 w-4 shrink-0", !sidebarCollapsed && "mr-3")} />
                  {!sidebarCollapsed && (
                    <>
                      <span className="flex-1 text-left whitespace-nowrap">{t('全部')}</span>
                      <span className="ml-auto text-xs text-muted-foreground tabular-nums">{counts.all}</span>
                    </>
                  )}
                </Button>
              </TooltipTrigger>
              {sidebarCollapsed && <TooltipContent side="right">{t('全部')} ({counts.all})</TooltipContent>}
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={activeFilter === 'installed' ? 'secondary' : 'ghost'}
                  className={cn("w-full h-10 shadow-none", sidebarCollapsed ? "justify-center px-0" : "justify-start px-3")}
                  onClick={() => setActiveFilter('installed')}
                >
                  <CheckCircle2 className={cn("h-4 w-4 shrink-0", !sidebarCollapsed && "mr-3")} />
                  {!sidebarCollapsed && (
                    <>
                      <span className="flex-1 text-left whitespace-nowrap">{t('已安装')}</span>
                      <span className="ml-auto text-xs text-muted-foreground tabular-nums">{counts.installed}</span>
                    </>
                  )}
                </Button>
              </TooltipTrigger>
              {sidebarCollapsed && <TooltipContent side="right">{t('已安装')} ({counts.installed})</TooltipContent>}
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={activeFilter === 'update_available' ? 'secondary' : 'ghost'}
                  className={cn("w-full h-10 shadow-none", sidebarCollapsed ? "justify-center px-0" : "justify-start px-3")}
                  onClick={() => setActiveFilter('update_available')}
                >
                  <div className="relative shrink-0">
                    <RefreshCw className={cn("h-4 w-4", !sidebarCollapsed && "mr-3")} />
                    {sidebarCollapsed && counts.update_available > 0 && (
                      <span className="absolute -top-1 -right-1 h-2 w-2 rounded-full bg-destructive" />
                    )}
                  </div>
                  {!sidebarCollapsed && (
                    <>
                      <span className="flex-1 text-left whitespace-nowrap">{t('有更新')}</span>
                      {counts.update_available > 0 ? (
                        <Badge variant="destructive" className="ml-auto shrink-0">{counts.update_available}</Badge>
                      ) : (
                        <span className="ml-auto text-xs text-muted-foreground tabular-nums">0</span>
                      )}
                    </>
                  )}
                </Button>
              </TooltipTrigger>
              {sidebarCollapsed && (
                <TooltipContent side="right">{t('有更新')} ({counts.update_available})</TooltipContent>
              )}
            </Tooltip>
          </nav>
          
          {activeFilter !== 'recommended' && (
            <div className={cn("border-t border-border", sidebarCollapsed ? "p-2 pt-3" : "px-4 pb-4 pt-3")}>
              {!sidebarCollapsed && (
                <p className="text-xs font-medium text-muted-foreground mb-2 px-3">{t('分类')}</p>
              )}
              <div className="space-y-1">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant={activeCategory === null ? 'secondary' : 'ghost'}
                      className={cn("w-full h-10 shadow-none", sidebarCollapsed ? "justify-center px-0" : "justify-start px-3")}
                      onClick={() => setActiveCategory(null)}
                    >
                      <LayoutList className={cn("h-4 w-4 shrink-0", !sidebarCollapsed && "mr-3")} />
                      {!sidebarCollapsed && (
                        <span className="flex-1 text-left whitespace-nowrap">{t('全部')}</span>
                      )}
                    </Button>
                  </TooltipTrigger>
                  {sidebarCollapsed && <TooltipContent side="right">{t('全部')}</TooltipContent>}
                </Tooltip>
                {CATEGORIES.map(cat => {
                  const Icon = cat.icon;
                  const isActive = activeCategory === cat.key;
                  const count = categoryCounts[cat.key];
                  return (
                    <Tooltip key={cat.key}>
                      <TooltipTrigger asChild>
                        <Button
                          variant={isActive ? 'secondary' : 'ghost'}
                          className={cn("w-full h-10 shadow-none", sidebarCollapsed ? "justify-center px-0" : "justify-start px-3")}
                          onClick={() => setActiveCategory(cat.key)}
                        >
                          <Icon className={cn("h-4 w-4 shrink-0", !sidebarCollapsed && "mr-3")} />
                          {!sidebarCollapsed && (
                            <>
                              <span className="flex-1 text-left whitespace-nowrap">{t(cat.label)}</span>
                              <span className="ml-auto text-xs text-muted-foreground tabular-nums">{count}</span>
                            </>
                          )}
                        </Button>
                      </TooltipTrigger>
                      {sidebarCollapsed && <TooltipContent side="right">{t(cat.label)} ({count})</TooltipContent>}
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          )}
         </div>

         <div className={cn("mt-auto border-t border-border space-y-1", sidebarCollapsed ? "p-2" : "p-4")}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  className={cn(
                    "w-full h-10 shadow-none text-muted-foreground hover:text-foreground",
                    sidebarCollapsed ? "justify-center px-0" : "justify-start px-3"
                  )}
                  onClick={() => window.open('https://github.com/conversun/fnos-apps/issues/new?template=bug-report.yml', '_blank')}
                >
                  <MessageCircle className={cn("h-4 w-4 shrink-0", !sidebarCollapsed && "mr-3")} />
                  {!sidebarCollapsed && <span className="flex-1 text-left whitespace-nowrap">{t('问题反馈')}</span>}
                </Button>
              </TooltipTrigger>
              {sidebarCollapsed && <TooltipContent side="right">{t('问题反馈')}</TooltipContent>}
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  className={cn(
                    "w-full h-10 shadow-none text-muted-foreground hover:text-foreground",
                    sidebarCollapsed ? "justify-center px-0" : "justify-start px-3"
                  )}
                  onClick={() => setSettingsVisible(true)}
                 >
                  <div className="relative shrink-0">
                    <Settings className={cn("h-4 w-4", !sidebarCollapsed && "mr-3")} />
                    {storeHasUpdate && (
                      <span className="absolute -top-1 -right-1 h-2 w-2 rounded-full bg-destructive" />
                    )}
                  </div>
                  {!sidebarCollapsed && <span className="flex-1 text-left whitespace-nowrap">{t('设置')}</span>}
                </Button>
              </TooltipTrigger>
              {sidebarCollapsed && <TooltipContent side="right">{t('设置')}{storeHasUpdate ? ` (${t('有更新')})` : ''}</TooltipContent>}
            </Tooltip>
         </div>
        </TooltipProvider>
       </aside>

      <div className="flex-1 flex flex-col min-w-0 min-h-0 md:min-h-screen">
        <div className="md:hidden bg-card border-b border-border p-4 sticky top-0 z-20 flex flex-col gap-3">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                    <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
                        <SheetTrigger asChild>
                            <Button variant="ghost" size="icon" aria-label={t('打开导航')}>
                                <Menu className="h-5 w-5" />
                            </Button>
                        </SheetTrigger>
                        <SheetContent side="left" className="w-64 p-0 flex flex-col h-full">
                             <SheetTitle className="sr-only">{t('导航')}</SheetTitle>
                             <div className="p-6 border-b border-border shrink-0">
                                <h1 className="text-xl font-semibold tracking-tight">fnOS Apps</h1>
                                <p className="text-sm text-muted-foreground mt-1.5">
                                   {t('上次检查')}: {lastCheck ? new Date(lastCheck).toLocaleString(locale) : t('从未')}
                                </p>
                             </div>
                             <div className="flex-1 overflow-y-auto min-h-0">
                              <nav className="p-4 space-y-1">
                                 <Button
                                   variant={activeFilter === 'recommended' ? 'secondary' : 'ghost'}
                                   className="w-full justify-start h-10 px-3 shadow-none text-blue-600 hover:text-blue-700 dark:text-blue-500 dark:hover:text-blue-400"
                                   onClick={() => { setActiveFilter('recommended'); setActiveCategory(null); setMobileMenuOpen(false); }}
                                 >
                                    <Compass className="mr-3 h-4 w-4 shrink-0" />
                                    <span className="flex-1 text-left">{t('发现')}</span>
                                    <span className="ml-auto text-xs opacity-80 tabular-nums">{counts.recommended}</span>
                                 </Button>
                                 <Button
                                   variant={activeFilter === 'all' ? 'secondary' : 'ghost'}
                                   className="w-full justify-start h-10 px-3 shadow-none"
                                   onClick={() => { setActiveFilter('all'); setMobileMenuOpen(false); }}
                                 >
                                    <LayoutGrid className="mr-3 h-4 w-4 shrink-0" />
                                    <span className="flex-1 text-left">{t('全部')}</span>
                                    <span className="ml-auto text-xs text-muted-foreground tabular-nums">{counts.all}</span>
                                 </Button>
                                 <Button
                                   variant={activeFilter === 'installed' ? 'secondary' : 'ghost'}
                                   className="w-full justify-start h-10 px-3 shadow-none"
                                   onClick={() => { setActiveFilter('installed'); setMobileMenuOpen(false); }}
                                 >
                                    <CheckCircle2 className="mr-3 h-4 w-4 shrink-0" />
                                    <span className="flex-1 text-left">{t('已安装')}</span>
                                    <span className="ml-auto text-xs text-muted-foreground tabular-nums">{counts.installed}</span>
                                 </Button>
                                 <Button
                                   variant={activeFilter === 'update_available' ? 'secondary' : 'ghost'}
                                   className="w-full justify-start h-10 px-3 shadow-none"
                                   onClick={() => { setActiveFilter('update_available'); setMobileMenuOpen(false); }}
                                 >
                                    <RefreshCw className="mr-3 h-4 w-4 shrink-0" />
                                    <span className="flex-1 text-left">{t('有更新')}</span>
                                    {counts.update_available > 0 ? (
                                      <Badge variant="destructive" className="ml-auto shrink-0">{counts.update_available}</Badge>
                                    ) : (
                                      <span className="ml-auto text-xs text-muted-foreground tabular-nums">0</span>
                                    )}
                                 </Button>
                              </nav>
                              {activeFilter !== 'recommended' && (
                                <div className="px-4 pt-3 border-t border-border pb-4">
                                  <p className="text-xs font-medium text-muted-foreground mb-2 px-3">{t('分类')}</p>
                                  <div className="space-y-1">
                                    <Button
                                      variant={activeCategory === null ? 'secondary' : 'ghost'}
                                      className="w-full justify-start h-10 px-3 shadow-none"
                                      onClick={() => { setActiveCategory(null); setMobileMenuOpen(false); }}
                                    >
                                      <LayoutList className="mr-3 h-4 w-4 shrink-0" />
                                      <span className="flex-1 text-left">{t('全部')}</span>
                                    </Button>
                                    {CATEGORIES.map(cat => {
                                      const Icon = cat.icon;
                                      const isActive = activeCategory === cat.key;
                                      const count = categoryCounts[cat.key];
                                      return (
                                        <Button
                                          key={cat.key}
                                          variant={isActive ? 'secondary' : 'ghost'}
                                          className="w-full justify-start h-10 px-3 shadow-none"
                                          onClick={() => { setActiveCategory(cat.key); setMobileMenuOpen(false); }}
                                        >
                                          <Icon className="mr-3 h-4 w-4 shrink-0" />
                                          <span className="flex-1 text-left">{t(cat.label)}</span>
                                          <span className="ml-auto text-xs text-muted-foreground tabular-nums">{count}</span>
                                        </Button>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}
                             </div>
                              {/* Safe-area bottom keeps 设置 above the Android gesture/nav bar (issue #7) */}
                              <div className="p-4 pb-[max(1rem,env(safe-area-inset-bottom))] border-t border-border space-y-1 shrink-0">
                                 <Button
                                   variant="ghost"
                                   className="w-full justify-start h-10 px-3 shadow-none text-muted-foreground hover:text-foreground"
                                   onClick={() => window.open('https://github.com/conversun/fnos-apps/issues/new?template=bug-report.yml', '_blank')}
                                 >
                                    <MessageCircle className="mr-3 h-4 w-4 shrink-0" />
                                    <span className="flex-1 text-left">{t('问题反馈')}</span>
                                 </Button>
                                 <Button
                                   variant="ghost"
                                   className="w-full justify-start h-10 px-3 shadow-none text-muted-foreground hover:text-foreground"
                                   onClick={() => { setSettingsVisible(true); setMobileMenuOpen(false); }}
                                 >
                                    <div className="relative shrink-0 mr-3">
                                      <Settings className="h-4 w-4" />
                                      {storeHasUpdate && (
                                        <span className="absolute -top-1 -right-1 h-2 w-2 rounded-full bg-destructive" />
                                      )}
                                    </div>
                                    <span className="flex-1 text-left">{t('设置')}</span>
                                 </Button>
                              </div>
                        </SheetContent>
                    </Sheet>
                    <h1 className="text-xl font-bold">fnOS Apps</h1>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleCheck}
                  disabled={checking}
                  aria-label={t('检查更新')}
                >
                  <RefreshCw className={cn("h-5 w-5", checking && "animate-spin")} />
                </Button>
            </div>
            {activeFilter !== 'recommended' && (
              <>
                <div className="relative">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
                  <Input
                    type="text"
                    aria-label={t('搜索应用...')}
                       placeholder={t('搜索应用...')}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="w-full pl-8 pr-8 h-9 shadow-none"
                  />
                  {searchQuery && (
                    <button
                      aria-label={t('清除搜索')}
                         onClick={() => setSearchQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
                <Select value={sortBy} onValueChange={(v) => setSortBy(v as SortKey)}>
                  <SelectTrigger aria-label={t('排序')} className="w-full h-9 shadow-none">
                    <ArrowUpDown className="h-3.5 w-3.5 mr-1.5" />
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">{t('默认')}</SelectItem>
                    <SelectItem value="downloads">{t('下载量')}</SelectItem>
                    <SelectItem value="name">{t('名称')}</SelectItem>
                    <SelectItem value="updated">{t('最近更新')}</SelectItem>
                  </SelectContent>
                </Select>
              </>
            )}
        </div>

        <header className="hidden md:flex flex-wrap gap-4 bg-card border-b border-border px-8 py-4 justify-between items-center sticky top-0 z-10">
           <h2 className="text-lg font-medium shrink-0">
              {activeFilter === 'recommended' && t('发现应用')}
              {activeFilter === 'all' && t('全部应用')}
              {activeFilter === 'installed' && t('已安装应用')}
              {activeFilter === 'update_available' && t('可用更新')}
              {activeFilter !== 'recommended' && activeCategory && (
                <span className="text-muted-foreground font-normal">{' · '}{t(CATEGORIES.find(c => c.key === activeCategory)?.label ?? '全部')}</span>
              )}
           </h2>
           <div className="flex flex-wrap items-center gap-3">
               {activeFilter !== 'recommended' && (
                 <>
                   <div className="relative">
                     <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
                     <Input
                       type="text"
                       aria-label={t('搜索应用...')}
                    placeholder={t('搜索应用...')}
                       value={searchQuery}
                       onChange={(e) => setSearchQuery(e.target.value)}
                        className="w-56 pl-8 pr-8 h-9 shadow-none"
                     />
                     {searchQuery && (
                       <button
                         aria-label={t('清除搜索')}
                      onClick={() => setSearchQuery('')}
                         className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                       >
                         <X className="h-4 w-4" />
                       </button>
                     )}
                   </div>
                   <Select value={sortBy} onValueChange={(v) => setSortBy(v as SortKey)}>
                     <SelectTrigger aria-label={t('排序')} className="w-32 h-9 shadow-none">
                       <ArrowUpDown className="h-3.5 w-3.5 mr-1.5" />
                       <SelectValue />
                     </SelectTrigger>
                     <SelectContent>
                       <SelectItem value="default">{t('默认')}</SelectItem>
                       <SelectItem value="downloads">{t('下载量')}</SelectItem>
                       <SelectItem value="name">{t('名称')}</SelectItem>
                       <SelectItem value="updated">{t('最近更新')}</SelectItem>
                     </SelectContent>
                   </Select>
                 </>
               )}
               <Button 
                 onClick={handleCheck} 
                 disabled={checking}
               >
                 {checking ? (
                   <>
                     <RefreshCw className="mr-2 h-4 w-4 animate-spin" />
                     {t('检查中...')}
                   </>
                 ) : (
                   <>
                     <RefreshCw className="mr-2 h-4 w-4" />
                     {t('立即检查')}
                   </>
                 )}
               </Button>
           </div>
        </header>

        <main className="flex-grow p-4 md:p-8 overflow-y-auto">
          {activeFilter === 'recommended' ? (
            recommendedApps.length > 0 ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {recommendedApps.map(app => (
                  <RecommendedAppCard key={app.name} app={app} />
                ))}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center h-64">
                <Compass className="h-12 w-12 text-muted-foreground/50 mb-4" />
                <p className="text-muted-foreground font-medium">{t('暂无推荐应用')}</p>
                <p className="text-sm text-muted-foreground mt-1">{t('请稍后再来看看')}</p>
              </div>
            )
          ) : loadStatus === 'loaded' ? (
            <AppList
               apps={filteredApps}
               loading={false}
               onInstall={handleInstall}
               onUpdate={handleUpdate}
               onUninstall={handleUninstall}
               onCleanup={handleCleanup}
               onDetail={setDetailApp}
               onCancelOp={handleCancelOp}
               upgradeAllowed={upgradeAllowed}
               filterType={activeFilter}
               appOperations={appOperations}
               searchQuery={searchQuery}
             />
          ) : loadStatus === 'loading' ? (
            <div className="flex flex-col items-center justify-center h-64">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-4" />
              <p className="text-sm text-muted-foreground">{t('正在加载应用列表...')}</p>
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
                      <CircleCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                    ) : msg.status === 'error' ? (
                      <CircleX className="h-3.5 w-3.5 text-destructive shrink-0" />
                    ) : (
                      <div className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className={cn(
                      msg.status === 'error' ? 'text-destructive' :
                      msg.status === 'success' ? 'text-emerald-500' :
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
                  <Button size="sm" variant="outline" onClick={() => setSettingsVisible(true)}>
                    <Settings className="mr-1.5 h-3.5 w-3.5" />
                    {t('更换加速节点')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {selfUpdateActive && selfUpdateState && (
        <ProgressOverlay
          visible={true}
          message={selfUpdateState.message}
          progress={selfUpdateState.progress}
          speed={selfUpdateState.speed}
          downloaded={selfUpdateState.downloaded}
          total={selfUpdateState.total}
        />
      )}
      
      {settingsVisible && (
        <SettingsDialog
            visible={settingsVisible}
            onClose={() => setSettingsVisible(false)}
            onStoreUpdate={handleStoreUpdate}
        />
      )}

      {wizard && (
        <WizardDialog
          appDisplayName={wizard.app.display_name}
          wizard={wizard.definition}
          loading={!wizard.definition}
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
          operation={packagePrompt.operation}
          risk={packagePrompt.risk}
          onDecision={accepted => {
            setPackagePrompts(queue => queue.filter(item => item !== packagePrompt));
            packagePrompt.resolve(accepted ? packagePrompt.risk.fingerprint : undefined);
          }}
        />
      )}
      
      <AlertDialog open={!!pendingUninstallApp} onOpenChange={(open) => !open && setPendingUninstallApp(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('确认卸载')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('确定要卸载 {name} 吗？此操作无法撤销。', { name: pendingUninstallApp?.display_name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('取消')}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmUninstall}>
              {t('确认卸载')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!pendingCleanupApp} onOpenChange={(open) => !open && setPendingCleanupApp(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('确认清理残留')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('{name} 在应用中心已无注册（卸载会失败），此操作将删除其磁盘残留（含数据目录）。确定继续吗？', { name: pendingCleanupApp?.display_name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('取消')}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmCleanup}>
              {t('确认清理')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AppDetailDialog
        app={detailApp}
        open={!!detailApp}
        onOpenChange={(open) => !open && setDetailApp(null)}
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
                {successInfo.app.icon_url ? (
                  <img
                    src={successInfo.app.icon_url}
                    alt={successInfo.app.display_name}
                    className="w-12 h-12 rounded-xl object-cover bg-background dark:bg-muted/60 dark:ring-1 dark:ring-border/50 shrink-0"
                  />
                ) : (
                  <div className="w-12 h-12 bg-muted/60 rounded-xl flex items-center justify-center text-muted-foreground shrink-0">
                    <Package className="h-6 w-6 opacity-40" />
                  </div>
                )}
                <div className="flex-1 min-w-0">
                  <DialogTitle className="text-base">{successInfo.app.display_name}</DialogTitle>
                  <div className="flex items-center gap-1.5 mt-1">
                    <CircleCheck className="h-3.5 w-3.5 text-emerald-500" />
                    <span className="text-sm text-emerald-600">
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
                  variant="outline"
                  size="sm"
                  className="rounded-full px-4"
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
                className="rounded-full px-4"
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
    </div>
  );
};

export default App;
