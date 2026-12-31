import { Monitor, Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { t, useLocale } from '@/lib/i18n';

const themes = [
  { value: 'system', label: '自动', Icon: Monitor },
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'dark', label: '深色', Icon: Moon },
] as const;

export function ThemeSetting() {
  useLocale();
  const { theme = 'system', setTheme } = useTheme();
  return (
    <fieldset className="flex shrink-0 flex-col gap-2" aria-describedby="store-theme-help">
      <legend className="mb-2 text-sm font-semibold">{t('外观')}</legend>
      <div className="grid grid-cols-3 gap-1 rounded-xl bg-secondary p-1">
        {themes.map(({ value, label, Icon }) => (
          <label key={value} className="relative flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-sm font-medium text-secondary-foreground hover:bg-background/60 has-checked:bg-foreground has-checked:text-background has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-background">
            <input type="radio" name="store-theme" value={value} checked={theme === value}
              onChange={() => setTheme(value)} className="sr-only" />
            <Icon aria-hidden className="size-4" />
            {t(label)}
          </label>
        ))}
      </div>
      <p id="store-theme-help" className="text-xs text-muted-foreground">
        {t('「自动」跟随设备的深浅色。立即生效，并保存在此浏览器中。')}
      </p>
    </fieldset>
  );
}
