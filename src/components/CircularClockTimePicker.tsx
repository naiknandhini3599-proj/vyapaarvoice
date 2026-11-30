import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, X } from 'lucide-react';
import {
  formatDisplayClockTime,
  formatTime24,
  getDialAngleDegrees,
  parseTime24,
  pointerOffsetToClockValue,
  to12HourParts,
  to24Hour,
  type ClockFormatMode,
  type ClockMeridiem,
} from '../utils/clockTime.ts';

interface CircularClockTimePickerProps {
  value: string;
  onChange: (nextTime24: string) => void;
  compact?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}

const CLOCK_FORMAT_STORAGE_KEY = 'vv_clock_picker_format';
const DIAL_SIZE = 256;
const DIAL_CENTER = DIAL_SIZE / 2;
const OUTER_RADIUS = 96;
const INNER_RADIUS = 62;

const HOUR_12_STOPS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const HOUR_24_OUTER_STOPS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const HOUR_24_INNER_STOPS = [0, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23];
const MINUTE_STOPS = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];

function readSavedClockFormat(): ClockFormatMode {
  if (typeof window === 'undefined') return '12h';
  try {
    const saved = window.localStorage.getItem(CLOCK_FORMAT_STORAGE_KEY);
    return saved === '24h' ? '24h' : '12h';
  } catch {
    return '12h';
  }
}

export const CircularClockTimePicker: React.FC<CircularClockTimePickerProps> = ({
  value,
  onChange,
  compact = false,
  disabled = false,
  ariaLabel = 'Select reminder time',
}) => {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<ClockFormatMode>(() => readSavedClockFormat());
  const [stage, setStage] = useState<'hour' | 'minute'>('hour');
  const [draftHour24, setDraftHour24] = useState<number>(() => parseTime24(value).hour24);
  const [draftMinute, setDraftMinute] = useState<number>(() => parseTime24(value).minute);
  const [isDragging, setIsDragging] = useState(false);

  const dialRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const parsed = parseTime24(value);
    if (!open) {
      setDraftHour24(parsed.hour24);
      setDraftMinute(parsed.minute);
    }
  }, [value, open]);

  const handleOpen = () => {
    if (disabled) return;
    const parsed = parseTime24(value);
    setDraftHour24(parsed.hour24);
    setDraftMinute(parsed.minute);
    setStage('hour');
    setOpen(true);
  };

  const handleFormatChange = (nextFmt: ClockFormatMode) => {
    setFormat(nextFmt);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(CLOCK_FORMAT_STORAGE_KEY, nextFmt);
      } catch {
        // Ignore storage error
      }
    }
  };

  const { hour12, meridiem } = useMemo(() => to12HourParts(draftHour24), [draftHour24]);

  const handleMeridiemSelect = (nextMeridiem: ClockMeridiem) => {
    setDraftHour24(to24Hour(hour12, nextMeridiem));
  };

  const updateFromPointer = (clientX: number, clientY: number) => {
    const el = dialRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = clientX - cx;
    const dy = clientY - cy;
    const nextVal = pointerOffsetToClockValue(dx, dy, stage, format, meridiem, rect.width / 2);
    if (stage === 'hour') {
      setDraftHour24(nextVal);
    } else {
      setDraftMinute(nextVal);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic event without pointer capture
    }
    updateFromPointer(e.clientX, e.clientY);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    updateFromPointer(e.clientX, e.clientY);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    setIsDragging(false);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }
    if (stage === 'hour') {
      setStage('minute');
    }
  };

  const handleCommit = () => {
    onChange(formatTime24(draftHour24, draftMinute));
    setOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault();
      if (stage === 'hour') {
        setDraftHour24((prev) => (prev + 1) % 24);
      } else {
        setDraftMinute((prev) => (prev + 1) % 60);
      }
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault();
      if (stage === 'hour') {
        setDraftHour24((prev) => (prev + 23) % 24);
      } else {
        setDraftMinute((prev) => (prev + 59) % 60);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      handleCommit();
    }
  };

  const activeAngleDeg = getDialAngleDegrees(
    stage === 'hour' ? draftHour24 : draftMinute,
    stage,
    format
  );
  const isInner24Hour =
    stage === 'hour' && format === '24h' && (draftHour24 === 0 || draftHour24 >= 13);
  const handLength = isInner24Hour ? INNER_RADIUS : OUTER_RADIUS;
  const rad = ((activeAngleDeg - 90) * Math.PI) / 180;
  const tipX = DIAL_CENTER + Math.cos(rad) * handLength;
  const tipY = DIAL_CENTER + Math.sin(rad) * handLength;

  const displayTriggerText = formatDisplayClockTime(value, format);
  const hourBoxText =
    format === '12h' ? String(hour12).padStart(2, '0') : String(draftHour24).padStart(2, '0');
  const minuteBoxText = String(draftMinute).padStart(2, '0');

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={handleOpen}
        aria-label={ariaLabel}
        className={`inline-flex items-center justify-between gap-2 text-left bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] hover:border-orange-500 focus-visible:outline-2 focus-visible:outline-orange-600 disabled:opacity-60 tabular-nums transition-colors ${
          compact ? 'px-2.5 py-1.5 text-xs rounded-lg min-h-[34px]' : 'px-3 py-2 text-xs rounded-xl min-h-[38px]'
        } w-full`}
      >
        <span className="font-semibold truncate">{displayTriggerText}</span>
        <Clock className="w-3.5 h-3.5 text-orange-600 shrink-0" />
      </button>

      {open && (
        <div
          className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Choose reminder time"
          onKeyDown={handleKeyDown}
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="vv-surface-3d w-full max-w-[332px] rounded-3xl p-5 space-y-4 shadow-2xl border border-amber-300/90">
            {/* Header & 12h/24h switcher */}
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#9A3412]">
                Select Reminder Time
              </div>
              <div className="flex items-center gap-1.5">
                <div className="inline-flex p-0.5 rounded-lg bg-amber-100/90 border border-amber-200 text-[11px] font-bold">
                  <button
                    type="button"
                    onClick={() => handleFormatChange('12h')}
                    className={`px-2 py-0.5 rounded-md transition-colors ${
                      format === '12h' ? 'bg-[#FFFDF5] text-[#9A3412] shadow-xs' : 'text-[#6E4E37]'
                    }`}
                  >
                    12h
                  </button>
                  <button
                    type="button"
                    onClick={() => handleFormatChange('24h')}
                    className={`px-2 py-0.5 rounded-md transition-colors ${
                      format === '24h' ? 'bg-[#FFFDF5] text-[#9A3412] shadow-xs' : 'text-[#6E4E37]'
                    }`}
                  >
                    24h
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label="Close time picker"
                  className="p-1 text-[#6E4E37] hover:text-[#291D14] rounded-lg"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Digital interactive readout + AM/PM */}
            <div className="flex items-center justify-between gap-2 bg-[#FFFDF5] border border-amber-200/90 rounded-2xl p-3">
              <div className="flex items-center gap-1 tabular-nums">
                <button
                  type="button"
                  onClick={() => setStage('hour')}
                  className={`px-3 py-1.5 rounded-xl text-2xl font-bold transition-colors ${
                    stage === 'hour'
                      ? 'bg-orange-600 text-white shadow-xs'
                      : 'bg-amber-100/70 text-[#291D14] hover:bg-amber-200/70'
                  }`}
                >
                  {hourBoxText}
                </button>
                <span className="text-2xl font-bold text-[#6E4E37] px-0.5">:</span>
                <button
                  type="button"
                  onClick={() => setStage('minute')}
                  className={`px-3 py-1.5 rounded-xl text-2xl font-bold transition-colors ${
                    stage === 'minute'
                      ? 'bg-orange-600 text-white shadow-xs'
                      : 'bg-amber-100/70 text-[#291D14] hover:bg-amber-200/70'
                  }`}
                >
                  {minuteBoxText}
                </button>
              </div>

              {format === '12h' ? (
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    onClick={() => handleMeridiemSelect('AM')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors ${
                      meridiem === 'AM'
                        ? 'bg-orange-600 text-white border-orange-600'
                        : 'bg-amber-50 text-[#4A321F] border-amber-300/80 hover:bg-amber-100'
                    }`}
                  >
                    AM
                  </button>
                  <button
                    type="button"
                    onClick={() => handleMeridiemSelect('PM')}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors ${
                      meridiem === 'PM'
                        ? 'bg-orange-600 text-white border-orange-600'
                        : 'bg-amber-50 text-[#4A321F] border-amber-300/80 hover:bg-amber-100'
                    }`}
                  >
                    PM
                  </button>
                </div>
              ) : (
                <div className="text-[11px] font-semibold text-[#6E4E37] text-right leading-tight">
                  24-hour
                  <br />
                  ({formatDisplayClockTime(formatTime24(draftHour24, draftMinute), '12h')})
                </div>
              )}
            </div>

            {/* Stage Hint */}
            <div className="text-center text-[11px] font-semibold text-[#6E4E37]">
              {stage === 'hour' ? 'Tap or drag to choose hour' : 'Tap or drag to choose minutes'}
            </div>

            {/* Circular Analogue Dial */}
            <div className="flex justify-center">
              <div
                ref={dialRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={() => setIsDragging(false)}
                style={{ width: DIAL_SIZE, height: DIAL_SIZE }}
                className="relative rounded-full bg-[#FEF8E8] border-2 border-amber-300/90 shadow-inner select-none touch-none cursor-pointer"
              >
                {/* SVG Clock Hand */}
                <svg
                  width={DIAL_SIZE}
                  height={DIAL_SIZE}
                  viewBox={`0 0 ${DIAL_SIZE} ${DIAL_SIZE}`}
                  className="absolute inset-0 pointer-events-none"
                >
                  <line
                    x1={DIAL_CENTER}
                    y1={DIAL_CENTER}
                    x2={tipX}
                    y2={tipY}
                    stroke="#EA580C"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    className={isDragging ? '' : 'transition-all duration-150 ease-out'}
                  />
                  <circle
                    cx={tipX}
                    cy={tipY}
                    r={18}
                    fill="#EA580C"
                    className={isDragging ? '' : 'transition-all duration-150 ease-out'}
                  />
                  {stage === 'minute' && draftMinute % 5 !== 0 && (
                    <circle cx={tipX} cy={tipY} r={3} fill="#FFFDF5" />
                  )}
                  <circle cx={DIAL_CENTER} cy={DIAL_CENTER} r={4.5} fill="#EA580C" />
                </svg>

                {/* Radial Numbers */}
                {stage === 'hour' ? (
                  <>
                    {(format === '12h' ? HOUR_12_STOPS : HOUR_24_OUTER_STOPS).map((numVal, idx) => {
                      const angle = (idx * 30 - 90) * (Math.PI / 180);
                      const x = DIAL_CENTER + Math.cos(angle) * OUTER_RADIUS;
                      const y = DIAL_CENTER + Math.sin(angle) * OUTER_RADIUS;
                      const isSelected = format === '12h' ? hour12 === numVal : draftHour24 === numVal;
                      return (
                        <div
                          key={`outer-${numVal}`}
                          style={{ left: x, top: y }}
                          className={`absolute -translate-x-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold tabular-nums pointer-events-none transition-colors ${
                            isSelected ? 'text-white' : 'text-[#291D14]'
                          }`}
                        >
                          {numVal}
                        </div>
                      );
                    })}
                    {format === '24h' &&
                      HOUR_24_INNER_STOPS.map((numVal, idx) => {
                        const angle = (idx * 30 - 90) * (Math.PI / 180);
                        const x = DIAL_CENTER + Math.cos(angle) * INNER_RADIUS;
                        const y = DIAL_CENTER + Math.sin(angle) * INNER_RADIUS;
                        const isSelected = draftHour24 === numVal;
                        return (
                          <div
                            key={`inner-${numVal}`}
                            style={{ left: x, top: y }}
                            className={`absolute -translate-x-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold tabular-nums pointer-events-none transition-colors ${
                              isSelected ? 'text-white' : 'text-[#6E4E37]'
                            }`}
                          >
                            {numVal === 0 ? '00' : numVal}
                          </div>
                        );
                      })}
                  </>
                ) : (
                  MINUTE_STOPS.map((minVal, idx) => {
                    const angle = (idx * 30 - 90) * (Math.PI / 180);
                    const x = DIAL_CENTER + Math.cos(angle) * OUTER_RADIUS;
                    const y = DIAL_CENTER + Math.sin(angle) * OUTER_RADIUS;
                    const isSelected = draftMinute === minVal;
                    return (
                      <div
                        key={`min-${minVal}`}
                        style={{ left: x, top: y }}
                        className={`absolute -translate-x-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold tabular-nums pointer-events-none transition-colors ${
                          isSelected ? 'text-white' : 'text-[#291D14]'
                        }`}
                      >
                        {String(minVal).padStart(2, '0')}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Footer Controls */}
            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() => setStage((s) => (s === 'hour' ? 'minute' : 'hour'))}
                className="px-3 py-2 text-[11px] font-semibold text-[#9A3412] hover:bg-amber-100/70 rounded-xl"
              >
                {stage === 'hour' ? 'Set Minutes →' : '← Back to Hours'}
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-amber-100/80 text-[#3B2313] rounded-xl hover:bg-amber-200"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleCommit}
                  className="px-4 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
