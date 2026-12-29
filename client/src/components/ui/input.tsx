import * as React from 'react';
import { cn } from '@/lib/utils';

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, type, ...props }, ref) => {
  return (
    <input
      type={type}
      className={cn(
        'flex h-9 w-full rounded-md border border-[#E6E5E0] bg-white px-3 py-1 text-sm text-[#141413] placeholder:text-[#9A9891] transition-colors shadow-[0_1px_1px_rgba(0,0,0,0.02)] hover:border-[#D4D3CC] focus-visible:outline-none focus-visible:border-[#141413] focus-visible:ring-2 focus-visible:ring-[#141413]/8 disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      ref={ref}
      {...props}
    />
  );
});
Input.displayName = 'Input';
