import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-xs font-medium transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FA4616]/30 focus-visible:ring-offset-1 focus-visible:ring-offset-white disabled:pointer-events-none disabled:opacity-40 cursor-pointer select-none',
  {
    variants: {
      variant: {
        default:
          'bg-[#141413] text-white hover:bg-[#2A2A28] active:bg-black shadow-[0_1px_2px_rgba(0,0,0,0.08)]',
        accent:
          'bg-[#FA4616] text-white hover:bg-[#E03A0E] active:bg-[#C8320A] shadow-[0_1px_2px_rgba(250,70,22,0.2)]',
        secondary:
          'bg-[#F2F2EE] text-[#141413] hover:bg-[#E8E7E1] active:bg-[#DFDED7]',
        outline:
          'border border-[#E6E5E0] bg-white text-[#141413] hover:bg-[#F7F7F5] hover:border-[#D4D3CC] shadow-[0_1px_1px_rgba(0,0,0,0.02)]',
        ghost:
          'bg-transparent text-[#6E6C66] hover:bg-[#F2F2EE] hover:text-[#141413]',
        destructive:
          'border border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C] hover:bg-[#FEE2E2]',
      },
      size: {
        default: 'h-8 px-3 py-1.5',
        sm: 'h-7 px-2.5 text-xs',
        lg: 'h-11 px-6 text-sm',
        icon: 'h-8 w-8',
        'icon-sm': 'h-7 w-7',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';
