import { LocalizedDialogContent as DialogContent } from './LocalizedDialogContent';
import { localizeMessage, t, useLocale } from '@/lib/i18n';
import React, { useMemo, useState } from 'react';
import { Loader2, PackagePlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Progress } from './TransferProgress';
import HelpText from './HelpText';
import { formatBytes, formatProgress, formatSpeed } from '@/lib/utils';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import type { AppWizard, WizardItem, WizardParam } from '@/api/client';

/** A pattern this browser cannot compile must not make the form unusable. */
function matches(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return true;
  }
}

export interface WizardProgress {
  step: 'downloading' | 'preparing';
  progress?: number;
  downloaded?: number;
  total?: number;
  speed?: number;
  mirror?: string;
}

interface WizardDialogProps {
  /** App display name, for the title. */
  appDisplayName: string;
  wizard: AppWizard | null;
  loading: boolean;
  progress?: WizardProgress;
  onCancel: () => void;
  onConfirm: (params: WizardParam[]) => void;
}

/**
 * Renders an app's install-time form.
 *
 * Apps declare this themselves (fnos/wizard/install) and the native App Center
 * renders the same definition. Without it the store silently installed with
 * defaults, so an app needing a token or password came up misconfigured.
 *
 * The field types come from fnOS, so unknown ones fall back to a text input
 * rather than being dropped — a field we cannot render is still a field the
 * app may require.
 */
const WizardDialog: React.FC<WizardDialogProps> = ({
  appDisplayName,
  wizard,
  loading,
  progress,
  onCancel,
  onConfirm,
}) => {
  useLocale();
  const [values, setValues] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState(false);

  const items = useMemo<WizardItem[]>(() => {
    const steps = wizard?.content ?? [];
    return steps.flatMap((s) => s?.items ?? []).filter(Boolean);
  }, [wizard]);

  // Seed defaults the app declares.
  const [previousItems, setPreviousItems] = useState<WizardItem[] | null>(null);
  if (items !== previousItems) {
    setPreviousItems(items);
    const seed: Record<string, string> = {};
    for (const it of items) {
      if (it.field && it.initValue !== undefined) seed[it.field] = it.initValue;
    }
    setValues(seed);
    setTouched(false);
  }

  const errorFor = (item: WizardItem): string | null => {
    if (!item.field) return null;
    const v = values[item.field] ?? '';
    for (const rule of item.rules ?? []) {
      if (rule.required && v.trim() === '') return rule.message || t('此项为必填');
      if (rule.min !== undefined && v.length < rule.min) {
        return rule.message || t('至少 {count} 位', { count: rule.min });
      }
      if (rule.max !== undefined && v.length > rule.max) return rule.message || t('最多 {count} 位', { count: rule.max });
      if (rule.pattern && v !== '' && !matches(rule.pattern, v)) return rule.message || t('格式不正确');
    }
    return null;
  };

  const inputItems = items.filter((it) => it.field && it.type !== 'tips');
  const firstError = inputItems.map(errorFor).find((e) => e !== null) ?? null;
  const percentage = progress?.progress ?? (progress?.downloaded != null && progress.total && progress.total > 0
    ? Math.min(100, progress.downloaded * 100 / progress.total) : undefined);
  const stage = progress?.step === 'downloading' ? t('正在下载安装包…') : t('正在读取安装配置…');

  const submit = () => {
    setTouched(true);
    if (firstError) return;
    onConfirm(
      inputItems.map((it) => ({ key: it.field as string, value: values[it.field as string] ?? '' })),
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-5 p-5 sm:max-w-md sm:p-6">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-3 pr-6 text-left text-xl font-bold [overflow-wrap:anywhere]">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-accent text-primary"><PackagePlus className="size-5" /></span>
            {t('安装 {name}', { name: appDisplayName })}
          </DialogTitle>
        </DialogHeader>

        {loading ? (
          <div role="status" className="space-y-3 rounded-xl bg-muted p-4 text-sm font-medium tabular-nums">
            <div className="flex items-center gap-2">
              <Loader2 className="size-5 shrink-0 animate-spin text-primary" />
              {stage}
              {percentage != null && <span className="ml-auto">{Math.round(percentage)}%</span>}
            </div>
            <Progress value={percentage} aria-label={stage} className="h-2 bg-secondary" />
            {progress?.step === 'downloading' && (
              <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground empty:hidden">
                {progress.downloaded != null && (
                  <span>{progress.total ? formatProgress(progress.downloaded, progress.total) : formatBytes(progress.downloaded)}</span>
                )}
                {progress.speed != null && progress.speed > 0 && <span>{formatSpeed(progress.speed)}</span>}
                {progress.mirror && <span className="truncate">{localizeMessage(progress.mirror)}</span>}
              </div>
            )}
          </div>
        ) : (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1">
            {items.map((item, idx) => {
              if (item.type === 'tips') {
                return (
                  <HelpText
                    key={idx}
                    html={item.helpText ?? ''}
                    className="rounded-xl bg-muted p-3 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere] [&_a]:text-primary [&_a]:underline [&_pre]:whitespace-pre-wrap"
                  />
                );
              }
              if (!item.field) return null;
              const err = touched ? errorFor(item) : null;
              return (
                <div key={item.field} className="space-y-1.5">
                  <label htmlFor={`wizard-${item.field}`} className="text-sm font-medium leading-none">
                    {item.label ?? item.field}
                  </label>
                  <Input
                    className="h-10 rounded-xl"
                    id={`wizard-${item.field}`}
                    type={item.type === 'password' ? 'password' : 'text'}
                    // Without it an empty field is only a faint block of colour.
                    placeholder={item.placeholder || (item.rules?.some(rule => rule.required) ? t('请输入') : t('选填'))}
                    value={values[item.field] ?? ''}
                    onChange={(e) =>
                      setValues((v) => ({ ...v, [item.field as string]: e.target.value }))
                    }
                    aria-invalid={err ? true : undefined}
                  />
                  {err && <p className="text-xs text-destructive">{err}</p>}
                </div>
              );
            })}
          </div>
        )}

        <DialogFooter className="shrink-0 flex-row justify-end gap-2 pt-1 sm:space-x-0">
          <Button className="h-10 rounded-xl px-5 shadow-none" variant="secondary" onClick={onCancel}>
            {t('取消')}
          </Button>
          <Button className="store-action h-10 rounded-xl px-5 font-semibold" onClick={submit} disabled={loading}>
            {t('安装')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default WizardDialog;
