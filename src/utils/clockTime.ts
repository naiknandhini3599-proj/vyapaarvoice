export type ClockFormatMode = '12h' | '24h';
export type ClockMeridiem = 'AM' | 'PM';

export interface ParsedClockTime {
  hour24: number;
  minute: number;
}

export function normalizeTime24(raw?: string | null, fallback = '09:00'): string {
  const parsed = parseTime24(raw, fallback);
  return formatTime24(parsed.hour24, parsed.minute);
}

export function parseTime24(raw?: string | null, fallback = '09:00'): ParsedClockTime {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(raw || '').trim());
  if (match) {
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return { hour24: h, minute: m };
    }
  }
  const fbMatch = /^(\d{1,2}):(\d{2})/.exec(fallback);
  if (fbMatch) {
    return {
      hour24: Math.min(23, Math.max(0, Number(fbMatch[1]))),
      minute: Math.min(59, Math.max(0, Number(fbMatch[2]))),
    };
  }
  return { hour24: 9, minute: 0 };
}

export function formatTime24(hour24: number, minute: number): string {
  const h = ((Math.trunc(hour24) % 24) + 24) % 24;
  const m = ((Math.trunc(minute) % 60) + 60) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function to12HourParts(hour24: number): { hour12: number; meridiem: ClockMeridiem } {
  const h = ((Math.trunc(hour24) % 24) + 24) % 24;
  const meridiem: ClockMeridiem = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return { hour12, meridiem };
}

export function to24Hour(hour12: number, meridiem: ClockMeridiem): number {
  const h12 = Math.min(12, Math.max(1, Math.trunc(hour12)));
  if (meridiem === 'AM') {
    return h12 === 12 ? 0 : h12;
  }
  return h12 === 12 ? 12 : h12 + 12;
}

export function formatDisplayClockTime(time24: string | undefined, format: ClockFormatMode = '12h'): string {
  const { hour24, minute } = parseTime24(time24);
  const mm = String(minute).padStart(2, '0');
  if (format === '24h') {
    return `${String(hour24).padStart(2, '0')}:${mm}`;
  }
  const { hour12, meridiem } = to12HourParts(hour24);
  return `${hour12}:${mm} ${meridiem}`;
}

export function getDialAngleDegrees(
  value: number,
  stage: 'hour' | 'minute',
  format: ClockFormatMode
): number {
  if (stage === 'minute') {
    return ((((Math.trunc(value) % 60) + 60) % 60) / 60) * 360;
  }
  if (format === '12h') {
    const h12 = to12HourParts(value).hour12;
    return (h12 % 12) * 30;
  }
  return (((Math.trunc(value) % 12) + 12) % 12) * 30;
}

export function pointerOffsetToClockValue(
  dx: number,
  dy: number,
  stage: 'hour' | 'minute',
  format: ClockFormatMode,
  meridiem: ClockMeridiem,
  radiusPx: number
): number {
  // Angle in degrees where 0 deg is 12 o'clock (top), increasing clockwise
  const rawDeg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
  const deg = ((rawDeg % 360) + 360) % 360;

  if (stage === 'minute') {
    const m = Math.round(deg / 6) % 60;
    return m;
  }

  const sector = Math.round(deg / 30) % 12; // 0 => 12 (or 00), 1..11
  if (format === '12h') {
    const h12 = sector === 0 ? 12 : sector;
    return to24Hour(h12, meridiem);
  }

  const dist = Math.hypot(dx, dy);
  const isInnerRing = dist < radiusPx * 0.62;
  if (isInnerRing) {
    // Inner ring holds 00 (at 12 o'clock) and 13..23
    return sector === 0 ? 0 : sector + 12;
  }
  // Outer ring holds 12 (at 12 o'clock) and 1..11
  return sector === 0 ? 12 : sector;
}
