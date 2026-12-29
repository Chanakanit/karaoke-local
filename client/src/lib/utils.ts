import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { DownloadStatus, SearchProvider } from '@/types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatBytesToMB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getStatusMeta(status: DownloadStatus): {
  label: string;
  dotClass: string;
  textClass: string;
  badgeClass: string;
} {
  switch (status) {
    case 'ready':
      return {
        label: 'พร้อมเล่น (Local)',
        dotClass: 'bg-[#16A34A]',
        textClass: 'text-[#15803D]',
        badgeClass: 'border-[#BBF7D0] bg-[#F0FDF4] text-[#15803D]',
      };
    case 'downloading':
      return {
        label: 'กำลังโหลด...',
        dotClass: 'bg-[#D97706] animate-pulse',
        textClass: 'text-[#B45309]',
        badgeClass: 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]',
      };
    case 'fallback_iframe':
      return {
        label: 'IFrame Mode',
        dotClass: 'bg-[#0284C7]',
        textClass: 'text-[#0369A1]',
        badgeClass: 'border-[#BAE6FD] bg-[#F0F9FF] text-[#0369A1]',
      };
    case 'error':
      return {
        label: 'ผิดพลาด',
        dotClass: 'bg-[#DC2626]',
        textClass: 'text-[#B91C1C]',
        badgeClass: 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]',
      };
    case 'pending':
    default:
      return {
        label: 'รอคิวโหลด',
        dotClass: 'bg-[#A8A29E]',
        textClass: 'text-[#6E6C66]',
        badgeClass: 'border-[#E6E5E0] bg-[#F5F5F2] text-[#6E6C66]',
      };
  }
}

export function getProviderLabel(provider: SearchProvider | null): {
  label: string;
  tone: string;
} {
  switch (provider) {
    case 'direct':
      return {
        label: 'Direct URL',
        tone: 'border-[#FCD9CE] bg-[#FFF4F0] text-[#D4380D]',
      };
    case 'youtubei':
      return {
        label: 'Tier 1 • YouTubei',
        tone: 'border-[#BBF7D0] bg-[#F0FDF4] text-[#15803D]',
      };
    case 'yt-search':
      return {
        label: 'Tier 2 • yt-search',
        tone: 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]',
      };
    case 'yt-dlp':
      return {
        label: 'Tier 3 • yt-dlp',
        tone: 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]',
      };
    case 'cache':
      return {
        label: 'Tier 4 • Offline Cache',
        tone: 'border-[#BAE6FD] bg-[#F0F9FF] text-[#0369A1]',
      };
    default:
      return {
        label: 'ยังไม่ได้ค้นหา',
        tone: 'border-[#E6E5E0] bg-[#F7F7F5] text-[#6E6C66]',
      };
  }
}
