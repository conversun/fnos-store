import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import {
  ArrowDownToLine, ArrowUpDown, BookOpen, Brain, CheckCircle2, Clapperboard, Compass, Film,
  Globe, LayoutGrid, Menu, MessageCircle, Network, PanelLeftClose, PanelLeftOpen,
  RefreshCw, Search, Settings, Store, Wrench, X, type LucideIcon,
} from 'lucide-react';
import { t, useLocale } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import AppList from './AppList';
import MirrorSwitcher from './MirrorSwitcher';
import type { MirrorKind } from '@/api/client';
import { LocalizedSheetContent } from './LocalizedSheetContent';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Sheet, SheetTitle, SheetTrigger } from './ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';

const filters = [
  { key: 'discover', label: '发现', icon: Compass },
  { key: 'all', label: '全部', icon: LayoutGrid },
  { key: 'installed', label: '已安装', icon: CheckCircle2 },
  { key: 'update_available', label: '有更新', icon: RefreshCw },
] as const;

type Filter = typeof filters[number]['key'];

const categories = [
  { key: 'ai', label: 'AI', icon: Brain },
  { key: 'media', label: '媒体服务', icon: Film },
  { key: 'automation', label: '媒体自动化', icon: Clapperboard },
  { key: 'download', label: '下载传输', icon: ArrowDownToLine },
  { key: 'content', label: '内容管理', icon: BookOpen },
  { key: 'network', label: '网络工具', icon: Network },
  { key: 'system', label: '系统工具', icon: Wrench },
  { key: 'browser', label: '浏览器', icon: Globe },
  { key: 'store', label: '应用商店', icon: Store },
] as const;

interface Props extends Omit<ComponentProps<typeof AppList>, 'emptyMessage' | 'onReset'> {
  lastCheck: string;
  checking: boolean;
  onCheck: () => void;
  storeHasUpdate: boolean;
  onSettings: () => void;
  settingsVisible: boolean;
  mirrorsIdle: boolean;
  onMirrorSaved: (kind: MirrorKind) => void;
  children?: ReactNode;
}

/** Browsers that block site storage throw on access. */
function readCollapsed() {
  try {
    return localStorage.getItem('sidebar-collapsed') === 'true';
  } catch {
    return false;
  }
}

export default function StoreCatalog({ apps, lastCheck, checking, onCheck, storeHasUpdate, onSettings, settingsVisible, mirrorsIdle, onMirrorSaved, children, ...actions }: Props) {
  const locale = useLocale();
  const [filter, setFilter] = useState<Filter>('all');
  const [category, setCategory] = useState<typeof categories[number]>();
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('default');
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [query, filter, category, sort]);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.altKey || event.metaKey || event.isComposing
        || document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"]')
        || (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]'))) return;
      event.preventDefault();
      search.current?.select();
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);

  const term = query.trim().toLowerCase();
  const matches = apps.filter(app => !term || [app.display_name, app.appname, app.description]
    .some(value => value?.toLowerCase().includes(term)));
  const groups = {
    discover: matches.filter(app => app.third_party),
    all: matches,
    installed: matches.filter(app => app.installed),
    update_available: matches.filter(app => app.has_update),
  };
  // Each count previews a click while keeping the other filters unchanged.
  const inCategory = (items: typeof apps) => items.filter(app => !category || app.category === category.key);
  const results = inCategory(groups[filter]);
  const sectionTitle = {
    all: t('全部应用'),
    installed: t('已安装应用'),
    update_available: t('可用更新'),
    discover: t('第三方应用'),
  };
  switch (sort) {
    case 'downloads': results.sort((a, b) => (b.download_count ?? 0) - (a.download_count ?? 0)); break;
    case 'name': results.sort((a, b) => a.display_name.localeCompare(b.display_name, locale)); break;
    case 'updated': results.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')); break;
  }
  function emptyMessage() {
    if (term) return t('未找到匹配「{query}」的应用', { query: query.trim() });
    if (category) {
      const name = t(category.label);
      if (filter === 'discover') return t('「{category}」中暂无第三方应用', { category: name });
      if (filter === 'installed') return t('「{category}」中暂无已安装的应用', { category: name });
      if (filter === 'update_available') return t('「{category}」中没有可更新的应用', { category: name });
      return t('「{category}」中暂无可用应用', { category: name });
    }
    if (filter === 'discover') return t('暂无第三方应用');
    if (filter === 'installed') return t('暂无已安装的应用');
    if (filter === 'update_available') return t('所有应用都是最新版本');
    return t('暂无可用应用');
  }

  function resetFilters() {
    setQuery('');
    setCategory(undefined);
    setFilter('all');
  }

  const lastChecked = lastCheck ? new Date(lastCheck).toLocaleString(locale, {
    dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23',
  }) : t('从未');

  function navigation(mobile: boolean) {
    const compact = collapsed && !mobile;
    const toggle = compact ? t('展开侧栏') : t('收起侧栏');
    function item(label: string, Icon: LucideIcon, onClick: () => void, active?: boolean, count?: number, notify?: boolean) {
      return (
        <Tooltip key={label}>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              className={cn(
                'h-11 w-full justify-start gap-3 rounded-xl px-3 text-[15px] font-medium md:h-10 [&_svg]:size-[18px]',
                locale === 'en' && 'md:max-xl:gap-2 md:max-xl:text-sm',
                compact && 'justify-center px-0',
                active && 'font-semibold',
              )}
              aria-label={compact ? label : undefined}
              aria-pressed={active}
              onClick={() => { setMenuOpen(false); onClick(); }}
            >
              <span className="relative">
                <Icon aria-hidden />
                {notify && <span className="absolute -top-1 -right-1 size-2 rounded-full bg-amber-300" />}
              </span>
              {!compact && (
                <>
                  <span className="truncate">{label}</span>
                  {count != null && (
                    <span className={cn('ml-auto text-[13px] tabular-nums', !active && 'text-muted-foreground')}>
                      {count}
                    </span>
                  )}
                </>
              )}
            </Button>
          </TooltipTrigger>
          {compact && <TooltipContent side="right">{label} {count}</TooltipContent>}
        </Tooltip>
      );
    }

    return (
      <TooltipProvider delayDuration={200}>
        <div className={cn('flex h-20 shrink-0 items-center gap-2 px-4 xl:gap-3 xl:px-5', compact && 'justify-center px-0 xl:px-0')}>
          {!compact && (
            <>
              <img src="./vite.svg" alt="" className="size-9 shrink-0 rounded-xl" />
              <span className="text-lg font-bold tracking-tight whitespace-nowrap xl:text-xl">fnOS Apps</span>
            </>
          )}
          {!mobile && (
            <Button variant="ghost" size="icon" className={cn('text-muted-foreground', !compact && 'ml-auto -mr-1.5')}
              aria-label={toggle} title={toggle}
              onClick={() => {
                setCollapsed(!collapsed);
                try {
                  localStorage.setItem('sidebar-collapsed', String(!collapsed));
                } catch { /* Still collapses for this visit. */ }
              }}
            >
              {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
            </Button>
          )}
        </div>
        <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto p-3 pt-0" aria-label={t('导航')}>
          {!compact && <h2 className="px-3 py-3 text-xs font-semibold tracking-wider text-muted-foreground">{t('分类')}</h2>}
          {item(t('全部分类'), LayoutGrid, () => setCategory(undefined), !category, groups[filter].length)}
          {categories.map(cat => {
            if (cat.key === 'store' && !apps.some(app => app.category === 'store')) return null;
            const count = groups[filter].filter(app => app.category === cat.key).length;
            return item(t(cat.label), cat.icon, () => setCategory(cat), category === cat, count);
          })}
        </nav>
        <div className="space-y-1 p-3 pt-5">
          {item(t('问题反馈'), MessageCircle, () => window.open('https://github.com/conversun/fnos-apps/issues/new?template=bug-report.yml', '_blank', 'noopener,noreferrer'))}
          {item(t('设置'), Settings, onSettings, undefined, undefined, storeHasUpdate)}
          {!compact && (
            <p className="flex flex-wrap gap-x-1 px-3 py-2 text-xs text-muted-foreground">
              <span>{t('上次检查')}</span><span>{lastChecked}</span>
            </p>
          )}
        </div>
      </TooltipProvider>
    );
  }

  return (
    <div className="flex min-h-dvh bg-canvas">
      <aside className={cn('store-nav sticky top-0 hidden h-dvh shrink-0 flex-col md:flex', collapsed ? 'w-16' : 'w-56 xl:w-60')}>
        {navigation(false)}
      </aside>
      <Tabs className="min-w-0 flex-1" value={filter} onValueChange={value => setFilter(value as Filter)}>
        <header className="@container sticky top-0 z-10 bg-canvas/95 px-3 pb-3 backdrop-blur-xl sm:px-5 lg:px-7 lg:pb-5">
          <div className="flex flex-wrap items-center gap-2 py-3 md:gap-3 md:pt-6 md:pb-5">
            <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
              <SheetTrigger asChild>
                <Button variant="ghost" size="icon" className="-ml-2 md:hidden" aria-label={t('打开导航')}>
                  <Menu />
                </Button>
              </SheetTrigger>
              <LocalizedSheetContent side="left" className="store-nav flex w-64 flex-col gap-0 border-0 p-0 data-[state=closed]:duration-150 data-[state=open]:duration-200">
                <SheetTitle className="sr-only">{t('导航')}</SheetTitle>
                {navigation(true)}
              </LocalizedSheetContent>
            </Sheet>
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <h1 className="truncate text-xl font-bold tracking-tight sm:text-2xl xl:text-[28px]">
                {category ? t(category.label) : sectionTitle[filter]}
              </h1>
              {category && (
                <Button size="icon" variant="ghost" className="size-8 rounded-full text-muted-foreground"
                  aria-label={t('清除分类')} title={t('清除分类')} onClick={() => setCategory(undefined)}>
                  <X />
                </Button>
              )}
            </div>
            <div className="order-last flex w-full items-center gap-2 rounded-[14px] bg-card lg:order-none lg:w-auto lg:gap-3">
              <div className="relative min-w-0 flex-1 lg:w-52 2xl:w-80">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input ref={search} aria-label={t('搜索应用...')} placeholder={t('搜索应用...')}
                  className="h-11 rounded-[14px] border-0 px-9 shadow-none"
                  value={query} onChange={event => setQuery(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) setQuery(''); }}
                />
                {query ? (
                  <Button variant="ghost" size="icon" aria-label={t('清除搜索')}
                    className="absolute top-1/2 right-0 -translate-y-1/2 rounded-lg text-muted-foreground"
                    onClick={() => { setQuery(''); search.current?.focus(); }}>
                    <X />
                  </Button>
                ) : <kbd className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground md:block">/</kbd>}
              </div>
              <Select value={sort} onValueChange={setSort}>
                <SelectTrigger aria-label={t('排序')} className="h-11 w-auto gap-2 rounded-[14px] border-0 font-medium shadow-none hover:bg-accent focus:ring-0">
                  <ArrowUpDown className="size-4 text-muted-foreground" /><SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">{t('默认')}</SelectItem>
                  <SelectItem value="downloads">{t('下载量')}</SelectItem>
                  <SelectItem value="name">{t('名称')}</SelectItem>
                  <SelectItem value="updated">{t('最近更新')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <MirrorSwitcher idle={mirrorsIdle} settingsVisible={settingsVisible} onSettings={onSettings} onSaved={onMirrorSaved}
              operations={actions.appOperations} />
            <Button variant="ghost" className="h-11 rounded-[14px] bg-card px-3 font-semibold text-primary xl:px-4" disabled={checking} onClick={onCheck}
              title={`${t('上次检查')} ${lastChecked}`}>
              <RefreshCw className={cn(checking && 'animate-spin')} />
              <span className="sr-only xl:not-sr-only">{checking ? t('检查中...') : t('立即检查')}</span>
            </Button>
          </div>
          <TabsList aria-label={t('筛选应用')}
            className="flex h-10 w-full justify-between gap-0.5 bg-transparent p-0 text-secondary-foreground sm:w-fit sm:gap-2">
            {filters.map(({ key, label, icon: Icon }) => {
              const count = inCategory(groups[key]).length;
              return (
                <TabsTrigger
                  key={key} value={key} aria-label={t(label)}
                  aria-description={count === 1 ? t('1 个应用') : t('{count} 个应用', { count })}
                  className="h-full grow gap-1 rounded-xl px-0.5 text-xs font-semibold transition-colors hover:bg-card data-[state=active]:bg-foreground data-[state=active]:text-background data-[state=active]:shadow-none sm:gap-1.5 sm:px-2 sm:text-sm @min-[36rem]:px-3 @min-[42rem]:px-4"
                >
                  <Icon aria-hidden className="hidden size-4 @min-[36rem]:block" />
                  {t(label)}
                  <span className={cn('rounded-md px-0.5 text-[11px] leading-4 tabular-nums sm:px-1.5 sm:text-xs sm:leading-5',
                    filter === key ? 'bg-background/15' : 'text-muted-foreground',
                    key === 'update_available' && filter !== key && count > 0 && 'bg-primary text-primary-foreground')}>
                    {count}
                  </span>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </header>
        <main className="px-3 pb-6 sm:px-5 lg:px-7">
          {filters.map(({ key }) => (
            <TabsContent key={key} value={key} className="mt-0 rounded-xl">
              {children ?? (
                <AppList {...actions} apps={results} emptyMessage={emptyMessage()}
                  onReset={term || category || filter !== 'all' ? resetFilters : undefined} />
              )}
            </TabsContent>
          ))}
        </main>
      </Tabs>
    </div>
  );
}
