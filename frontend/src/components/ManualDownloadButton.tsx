import { Download } from 'lucide-react';
import { appDownloadUrl } from '@/api/client';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

interface Props {
  appname: string;
  prominent?: boolean;
  className?: string;
  onDownload?: () => void;
}

export function ManualDownloadButton({ appname, prominent, className, onDownload }: Props) {
  return (
    <Button
      asChild
      variant={prominent ? 'default' : 'ghost'}
      size={prominent ? 'default' : 'sm'}
      className={cn('rounded-xl', prominent ? 'store-action font-semibold' : 'gap-1.5 px-2 text-[13px] font-medium text-muted-foreground underline-offset-4 hover:text-primary hover:underline', className)}
    >
      <a href={appDownloadUrl(appname)} download aria-description={appname} onClick={onDownload}>
        <Download data-icon="inline-start" aria-hidden />
        {t('下载FPK')}
      </a>
    </Button>
  );
}
