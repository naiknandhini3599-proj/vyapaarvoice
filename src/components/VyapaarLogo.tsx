import React from 'react';

interface VyapaarLogoProps {
  size?: number;
  className?: string;
}

/**
 * Original VyapaarVoice brand mark combining:
 * - Letter "V" foundation
 * - Voice sound-wave bars
 * - Business growth upward trajectory
 * Palette: Golden Yellow + Warm Orange + Deep Charcoal
 */
export const VyapaarLogo: React.FC<VyapaarLogoProps> = ({ size = 36, className = '' }) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 44 44"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="VyapaarVoice Logo"
    >
      <defs>
        <linearGradient id="vv-gold-orange" x1="2" y1="2" x2="42" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FBBF24" />
          <stop offset="52%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#EA580C" />
        </linearGradient>
        <linearGradient id="vv-inner-sheen" x1="8" y1="4" x2="36" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.4" />
          <stop offset="100%" stopColor="#7C2D12" stopOpacity="0.12" />
        </linearGradient>
      </defs>
      {/* 3D Rounded Emblem Base */}
      <rect x="2" y="2" width="40" height="40" rx="12" fill="url(#vv-gold-orange)" />
      <rect x="2.75" y="2.75" width="38.5" height="38.5" rx="11.25" stroke="url(#vv-inner-sheen)" strokeWidth="1.5" />

      {/* Voice Soundwave Bars inside emblem */}
      <rect x="11.5" y="16" width="2.8" height="8" rx="1.4" fill="#FFFBEB" opacity="0.88" />
      <rect x="16.2" y="11.5" width="2.8" height="12.5" rx="1.4" fill="#FFFFFF" />
      <rect x="20.9" y="14" width="2.8" height="9.5" rx="1.4" fill="#FFF7ED" opacity="0.92" />

      {/* Letter V + Upward Growth Arrow */}
      <path
        d="M9.5 14.5L19.8 33L32.8 11.5"
        stroke="#1C1917"
        strokeWidth="3.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M27.2 11.5H33.5V17.8"
        stroke="#1C1917"
        strokeWidth="3.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Highlight Spark */}
      <circle cx="33.5" cy="11.5" r="2.2" fill="#FFFBEB" />
    </svg>
  );
};
