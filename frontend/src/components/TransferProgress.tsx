import type { ComponentProps } from 'react';
import { Progress as ProgressBar } from './ui/progress';

// The generated component consumes value for its transform without forwarding
// it to Radix. Expose the same percentage to assistive technology.
export function Progress({ value, ...props }: ComponentProps<typeof ProgressBar>) {
  const percent = value == null ? undefined : Math.min(100, Math.max(0, value));
  return (
    <ProgressBar {...props} value={percent} aria-valuenow={percent}
      data-state={percent == null ? 'indeterminate' : percent === 100 ? 'complete' : 'loading'} />
  );
}
