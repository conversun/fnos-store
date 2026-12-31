import { useCallback, useEffect, useRef, useState } from 'react';
import { Cable, Check, CircleAlert, CircleCheck, CircleDashed, Clock3, Container, Github, History, Loader2, RefreshCw, Settings2 } from 'lucide-react';
import {
  checkMirrors, fetchSettings, updateSettings,
  type AppOperation, type MirrorCheckResponse, type MirrorCheckResult, type MirrorKind, type Settings,
} from '@/api/client';
import { t, useLocale } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { Button } from './ui/button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { LocalizedDialogContent } from './LocalizedDialogContent';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';

const kinds = ['github', 'docker'] as const;
const labels = { github: 'GitHub', docker: 'Docker' };
const fields = { github: 'mirror', docker: 'docker_mirror' } as const;
const cacheKey = `fnos-mirrors:${location.pathname}`;
const lifetime = 30 * 60 * 1000;

interface Probe {
  configuration: string;
  time: number;
  results?: MirrorCheckResponse;
}

// The endpoint tests every option at once. Changing the selection alone does
// not invalidate the other timings. Keep custom addresses out of web storage.
function configuration(settings: Settings) {
  const addresses = `${settings.custom_github_mirror ?? ''}\n${settings.custom_docker_mirror ?? ''}`;
  let id = 0;
  for (const char of addresses) id = (Math.imul(31, id) + char.charCodeAt(0)) | 0;
  return JSON.stringify([id, settings.mirror_options?.map(m => m.key), settings.docker_mirror_options?.map(m => m.key)]);
}

function cachedProbe(): Probe | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(cacheKey) ?? 'null');
    if (value && Date.now() - value.time < lifetime &&
      (!value.results || (Array.isArray(value.results.github_mirrors) && Array.isArray(value.results.docker_mirrors)))) return value;
  } catch { /* Embedded browsers may restrict session storage. */ }
}

function options(settings: Settings, kind: MirrorKind) {
  const list = kind === 'github' ? settings.mirror_options : settings.docker_mirror_options;
  const custom = kind === 'github' ? settings.custom_github_mirror : settings.custom_docker_mirror;
  return (list ?? []).filter(item => item.key !== 'custom' || !!custom?.trim());
}

function name(settings: Settings | undefined, kind: MirrorKind, key?: string) {
  if (!settings || !key) return '—';
  if (key === 'direct') return t('直连');
  if (key === 'custom') return t('自定义');
  return options(settings, kind).find(item => item.key === key)?.label || key;
}

function health(result: MirrorCheckResult | undefined, pending: boolean, failed: boolean) {
  if (pending) return { text: t('检测中'), Icon: Loader2, style: 'text-primary', spin: true };
  if (failed) return { text: t('测速失败'), Icon: CircleAlert, style: 'text-warning' };
  if (!result) return { text: t('未检测'), Icon: CircleDashed, style: 'text-muted-foreground' };
  if (result.status !== 'ok') return { text: t('不可用'), Icon: CircleAlert, style: 'text-destructive' };
  return result.latency_ms > 1000
    ? { text: t('较慢'), Icon: Clock3, style: 'text-warning' }
    : { text: t('正常'), Icon: CircleCheck, style: 'text-success' };
}

interface Props {
  operations?: ReadonlyMap<string, AppOperation>;
  idle: boolean;
  settingsVisible: boolean;
  onSettings: () => void;
  onSaved: (kind: MirrorKind) => void;
}

export default function MirrorSwitcher({ idle, settingsVisible, onSettings, onSaved, operations }: Props) {
  useLocale();
  const [settings, setSettings] = useState<Settings>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [kind, setKind] = useState<MirrorKind>();
  const [savingKey, setSavingKey] = useState<string>();
  const saving = !!savingKey;
  const [saveFailed, setSaveFailed] = useState(false);
  const [probe, setProbe] = useState(cachedProbe);
  const [expiredProbe, setExpiredProbe] = useState<Probe>();
  const [testing, setTesting] = useState(false);
  const request = useRef(0);
  const testingRef = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const config = settings && configuration(settings);
  const current = probe?.configuration === config ? probe : undefined;
  const expired = !!current && expiredProbe === current;
  const hasOptions = !!(settings?.mirror_options?.length || settings?.docker_mirror_options?.length);

  const refreshSettings = useCallback(() => {
    const id = ++request.current;
    let cancelled = false;
    void fetchSettings().then(data => {
      if (!cancelled && id === request.current) {
        setSettings(data);
        setLoadFailed(false);
      }
    }, () => {
      if (!cancelled && id === request.current) setLoadFailed(true);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!settingsVisible) return refreshSettings();
  }, [settingsVisible, refreshSettings]);

  // Expire displayed results even in a tab left open. Do not schedule another
  // automatic network probe on expiry. Opening the panel can refresh it.
  useEffect(() => {
    if (!probe) return;
    const timer = window.setTimeout(() => setExpiredProbe(probe), Math.max(0, probe.time + lifetime - Date.now()));
    return () => window.clearTimeout(timer);
  }, [probe]);

  const test = useCallback(async () => {
    if (!config || testingRef.current) return;
    testingRef.current = true;
    setTesting(true);
    const next: Probe = { configuration: config, time: Date.now() };
    try {
      next.results = await checkMirrors();
    } catch { /* A failed probe is cached too. Only an explicit retry repeats it. */ }
    setProbe(next);
    try { sessionStorage.setItem(cacheKey, JSON.stringify(next)); } catch { /* In-memory cache still works. */ }
    testingRef.current = false;
    setTesting(false);
  }, [config]);

  useEffect(() => {
    if (!idle || settingsVisible || !hasOptions || current || testing || loadFailed) return;
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => void test());
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(() => void test(), 1000);
    return () => window.clearTimeout(id);
  }, [idle, settingsVisible, hasOptions, current, testing, loadFailed, test]);

  /** Whether a running transfer uses another mirror than the selected one. */
  function canMoveTransfer(target: MirrorKind) {
    const stage = target === 'github' ? 'downloading' : 'pulling';
    const selected = settings && options(settings, target).find(option => option.key === settings[fields[target]])?.label;
    return !!operations && Array.from(operations.values()).some(({ step, mirror }) => step === stage && !!mirror && mirror !== selected);
  }

  async function choose(target: MirrorKind, key: string) {
    if (saving || !settings) return;
    if (settings[fields[target]] === key) {
      if (canMoveTransfer(target)) {
        // Reopen the expiring switch action without rewriting preferences.
        setKind(undefined);
        onSaved(target);
      }
      return;
    }
    setSavingKey(key);
    setSaveFailed(false);
    request.current++;
    try {
      // PUT replaces all preferences. Read a fresh snapshot and whitelist only
      // writable values so another tab's edits and the access token survive.
      const fresh = await fetchSettings();
      if (!options(fresh, target).some(option => option.key === key)) throw new Error('Mirror no longer configured');
      const next = { ...fresh, [fields[target]]: key };
      const { check_interval_hours, mirror, docker_mirror, custom_github_mirror, custom_docker_mirror, install_volume } = next;
      await updateSettings({ check_interval_hours, mirror, docker_mirror, custom_github_mirror, custom_docker_mirror, install_volume });
      setSettings(next);
      setKind(undefined);
      onSaved(target);
    } catch {
      setSaveFailed(true);
    } finally {
      setSavingKey(undefined);
    }
  }

  function status(target: MirrorKind, key?: string) {
    if (key === 'direct') {
      return { text: t('不参与测速'), Icon: Cable, style: 'text-muted-foreground', spin: false, result: undefined };
    }
    if (expired && !testing) {
      return { text: t('已过期'), Icon: History, style: 'text-muted-foreground', spin: false, result: undefined };
    }
    const result = current?.results?.[`${target}_mirrors`]?.find(item => item.key === key);
    return { ...health(result, testing && !!key, !!key && !!current && !current.results), result };
  }

  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-1">
        {kinds.map(target => {
          const key = settings?.[fields[target]];
          const route = name(settings, target, key);
          const { Icon, text, style, spin } = loadFailed
            ? { Icon: CircleAlert, text: t('加载设置失败'), style: 'text-destructive', spin: false }
            : status(target, key);
          const Brand = target === 'github' ? Github : Container;
          const label = `${labels[target]} · ${route} · ${text}`;
          return (
            <button type="button" key={target} aria-haspopup="dialog" aria-label={label} title={label}
              className="flex h-full items-center gap-1 px-2 rounded-xl hover:bg-card focus-visible:z-10 xl:gap-1.5 xl:px-3"
              onClick={event => {
                trigger.current = event.currentTarget;
                setKind(target);
                setSaveFailed(false);
                void refreshSettings();
                if (current && Date.now() - current.time >= lifetime && idle) void test();
              }}>
              <Brand aria-hidden className="size-4 shrink-0" />
              <span className="hidden max-w-24 truncate text-xs font-semibold sm:max-lg:block min-[1100px]:block">{route}</span>
              <Icon aria-hidden className={cn('size-3.5 shrink-0', style, spin && 'animate-spin')} />
              <span className={cn('hidden max-w-20 truncate text-xs min-[1440px]:block', style)}>{text}</span>
            </button>
          );
        })}
      </div>
      <Dialog open={!!kind} onOpenChange={open => { if (!open && !saving) setKind(undefined); }}>
        <LocalizedDialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 p-5 sm:p-6"
          onCloseAutoFocus={event => {
            event.preventDefault();
            trigger.current?.focus({ preventScroll: true });
          }}>
          <DialogHeader className="pr-6 text-left">
            <DialogTitle className="text-xl font-bold">{t('下载加速')}</DialogTitle>
            <DialogDescription>{t('点击线路即可保存。自定义地址请在设置中填写。')}</DialogDescription>
          </DialogHeader>
          {loadFailed ? (
            <div role="alert" className="flex items-center justify-between gap-2 text-sm text-destructive">
              {t('加载设置失败')}
              <Button variant="secondary" className="rounded-xl shadow-none" onClick={refreshSettings}>{t('重试')}</Button>
            </div>
          ) : !settings ? <Loader2 className="animate-spin" /> : (
            <Tabs value={kind} onValueChange={value => setKind(value as MirrorKind)} className="flex min-h-0 flex-col gap-3">
              <TabsList aria-label={t('加速线路')} className="h-11 shrink-0 rounded-xl bg-secondary">
                {kinds.map(target => (
                  <TabsTrigger key={target} value={target} disabled={saving} className="h-full flex-1 rounded-lg data-[state=active]:shadow-none data-[state=active]:bg-foreground data-[state=active]:text-background">
                    {labels[target]}
                  </TabsTrigger>
                ))}
              </TabsList>
              {kinds.map(target => (
                <TabsContent key={target} value={target} className="mt-0 min-h-0 space-y-1 overflow-y-auto p-0.5">
                  {options(settings, target).map(option => {
                    const selected = settings[fields[target]] === option.key;
                    const { Icon, text, style, spin, result } = status(target, option.key);
                    return (
                      <button type="button" key={option.key} aria-pressed={selected} disabled={saving}
                        className={cn('flex min-h-11 w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm hover:bg-muted',
                          selected && 'bg-accent font-semibold text-primary hover:bg-accent')}
                        onClick={() => void choose(target, option.key)}>
                        <span className="min-w-0 flex-1 break-words">
                          {name(settings, target, option.key)}
                          {selected && canMoveTransfer(target) && (
                            <span className="block text-xs font-medium">{t('切换进行中的下载…')}</span>
                          )}
                        </span>
                        <span className={cn('flex shrink-0 items-center gap-1 text-xs font-medium tabular-nums', style)}>
                          <Icon aria-hidden className={cn('size-4', spin && 'animate-spin')} />
                          {text}{!testing && result?.status === 'ok' && ` · ${result.latency_ms} ms`}
                        </span>
                        {option.key === savingKey && <Loader2 className="size-4 shrink-0 animate-spin" />}
                        {selected && <Check aria-hidden className="size-4 shrink-0" />}
                      </button>
                    );
                  })}
                </TabsContent>
              ))}
            </Tabs>
          )}
          {(saveFailed || (current && !expired && !current.results && !testing)) && (
            <p role="alert" className="text-sm text-destructive">{saveFailed ? t('保存设置失败') : t('检测失败，请重试')}</p>
          )}
          <div className="flex items-center justify-between gap-2 pt-1">
            <Button variant="ghost" disabled={saving} onClick={() => { trigger.current = null; setKind(undefined); onSettings(); }}>
              <Settings2 />{t('更多设置')}
            </Button>
            <Button variant="secondary" className="h-10 rounded-xl shadow-none" disabled={testing || saving || !settings || loadFailed} onClick={test}>
              <RefreshCw className={cn(testing && 'animate-spin')} />{testing ? t('检测中') : t('测速')}
            </Button>
          </div>
        </LocalizedDialogContent>
      </Dialog>
    </>
  );
}
