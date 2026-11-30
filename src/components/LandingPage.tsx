import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  CheckCircle2,
  FileCheck2,
  Globe,
  Mic,
  Package,
  QrCode,
  ShieldCheck,
  Sparkles,
  Store,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import type { LanguageCode } from '../../shared/types.ts';
import { SUPPORTED_LANGUAGES, TRANSLATIONS } from '../i18n/translations.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

interface LandingPageProps {
  language: LanguageCode;
  onLanguageChange: (lang: LanguageCode) => void;
  onGetStarted: () => void;
  onSignIn: () => void;
  onExploreDemo: () => void;
}

interface DemoSample {
  lang: string;
  code: LanguageCode;
  spoken: string;
  intent: string;
  entity: string;
  amount: string;
  mode: string;
}

const INTERACTIVE_DEMOS: DemoSample[] = [
  {
    lang: 'हिन्दी (Hindi)',
    code: 'hi',
    spoken: 'आज 5 किलो बासमती चावल 425 रुपये में UPI से बेचे',
    intent: 'RECORD_SALE',
    entity: 'Basmati Rice · 5 kg (stock auto-deducted)',
    amount: '₹425.00',
    mode: 'UPI Payment',
  },
  {
    lang: 'मराठी (Marathi)',
    code: 'mr',
    spoken: 'रमेश पाटील यांच्या खात्यावर 500 रुपये उधार लिहा',
    intent: 'RECORD_UDHAAR_GIVE',
    entity: 'Customer: Ramesh Patil · Udhaar Ledger',
    amount: '₹500.00',
    mode: 'Customer Credit',
  },
  {
    lang: 'ગુજરાતી (Gujarati)',
    code: 'gu',
    spoken: '350 રૂપિયા ટેમ્પો ભાડું રોકડ ખર્ચ લખો',
    intent: 'RECORD_EXPENSE',
    entity: 'Transport & Delivery · Tempo Freight',
    amount: '₹350.00',
    mode: 'Cash Outflow',
  },
  {
    lang: 'தமிழ் (Tamil)',
    code: 'ta',
    spoken: 'இன்றைய விற்பனை, லாபம் மற்றும் குறைந்த இருப்பை காட்டு',
    intent: 'QUERY_REPORT',
    entity: 'Live Store Summary + Stock Watchlist',
    amount: 'Verified DB Figures',
    mode: 'Spoken Reply Ready',
  },
];

type FooterModalTopic = 'about' | 'contact' | 'privacy' | 'terms' | null;

export const LandingPage: React.FC<LandingPageProps> = ({
  language,
  onLanguageChange,
  onGetStarted,
  onSignIn,
  onExploreDemo,
}) => {
  const t = TRANSLATIONS[language];
  const [selectedDemoIdx, setSelectedDemoIdx] = useState(0);
  const [footerModal, setFooterModal] = useState<FooterModalTopic>(null);
  const activeDemo = INTERACTIVE_DEMOS[selectedDemoIdx];

  useEffect(() => {
    if (!footerModal) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setFooterModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [footerModal]);

  return (
    <div className="min-h-screen vv-page-canvas text-[#291D14] flex flex-col">
      {/* Top Bar Contract: 3 clean zones */}
      <header className="sticky top-0 z-40 vv-warm-header">
        <div className="max-w-7xl mx-auto px-3 sm:px-8 h-16 flex items-center justify-between gap-2 sm:gap-8">
          <a href="#top" className="flex items-center gap-2 sm:gap-2.5 whitespace-nowrap shrink-0 min-w-0">
            <VyapaarLogo size={32} />
            <span className="text-base sm:text-lg font-bold tracking-tight text-[#291D14]">VyapaarVoice</span>
          </a>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-[#5C4328]">
            <a href="#demo" className="hover:text-[#C2410C] transition-colors whitespace-nowrap shrink-0">
              Demo
            </a>
            <a href="#features" className="hover:text-[#C2410C] transition-colors whitespace-nowrap shrink-0">
              Features
            </a>
            <a href="#languages" className="hover:text-[#C2410C] transition-colors whitespace-nowrap shrink-0">
              Languages
            </a>
            <a href="#storefront-card" className="hover:text-[#C2410C] transition-colors whitespace-nowrap shrink-0">
              Business Card
            </a>
          </nav>

          <div className="flex items-center gap-1.5 sm:gap-3 shrink-0">
            <button
              type="button"
              onClick={onSignIn}
              className="px-2.5 sm:px-4 py-2 min-h-[40px] text-xs sm:text-sm font-semibold text-[#3B2313] hover:text-[#C2410C] transition-colors whitespace-nowrap shrink-0"
            >
              {t.landing.signIn}
            </button>
            <button
              type="button"
              onClick={onGetStarted}
              className="px-3 sm:px-4 py-2 min-h-[40px] text-xs sm:text-sm font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 transition-all whitespace-nowrap shrink-0"
            >
              {t.landing.getStarted}
            </button>
          </div>
        </div>
      </header>

      {/* 1. HERO SECTION */}
      <section id="top" className="relative overflow-hidden pt-12 pb-20 sm:pt-16 sm:pb-24">
        <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(ellipse_at_top_right,rgba(251,191,36,0.28),transparent_55%),radial-gradient(ellipse_at_bottom_left,rgba(251,146,60,0.16),transparent_55%)]" />
        <div className="relative max-w-7xl mx-auto px-4 sm:px-8">
          {/* Language Toolbar inside Hero */}
          <div className="flex flex-wrap items-center justify-between gap-4 mb-10 pb-4 border-b border-amber-300/60">
            <div className="text-xs font-medium text-[#5C4328]">
              Build for Bharat · Multilingual Voice-First Business &amp; Accounting Intelligence
            </div>
            <div className="inline-flex items-center gap-2 px-3 py-1.5 bg-[#FFFDF4] border border-amber-300/80 rounded-xl shadow-xs">
              <Globe className="w-3.5 h-3.5 text-orange-600" />
              <select
                aria-label="Select Interface Language"
                value={language}
                onChange={(e) => onLanguageChange(e.target.value as LanguageCode)}
                className="text-xs font-semibold bg-transparent text-[#291D14] focus:outline-none"
              >
                {SUPPORTED_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.nativeName} ({l.englishName})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
            <div className="lg:col-span-6 flex flex-col justify-center space-y-6">
              <h1 className="text-4xl sm:text-5xl font-bold tracking-tight text-[#291D14] leading-[1.1] max-w-2xl">
                {t.landing.heroTitle}
              </h1>
              <p className="text-base sm:text-lg text-[#4A321F] leading-relaxed max-w-xl">
                {t.landing.heroSubtitle}
              </p>

              <div className="flex flex-wrap items-center gap-3.5 pt-2">
                <button
                  type="button"
                  onClick={onGetStarted}
                  className="inline-flex items-center gap-2 px-6 py-3.5 text-sm font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 transition-all whitespace-nowrap shrink-0"
                >
                  <span>{t.landing.getStarted}</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={onExploreDemo}
                  className="inline-flex items-center gap-2 px-6 py-3.5 text-sm font-semibold text-[#3B2313] bg-[#FEF4D4] border border-amber-400/70 rounded-xl hover:bg-[#FDE6B2] transition-colors whitespace-nowrap shrink-0"
                >
                  <span>{t.landing.exploreDemo}</span>
                </button>
              </div>

              <div className="grid grid-cols-3 gap-4 pt-6 border-t border-amber-300/60 text-xs">
                <div>
                  <div className="text-lg font-bold text-[#291D14] tabular-nums">7 Languages</div>
                  <div className="text-[#6E4E37] mt-0.5">Native Indian voice &amp; UI</div>
                </div>
                <div>
                  <div className="text-lg font-bold text-[#291D14] tabular-nums">26 Modules</div>
                  <div className="text-[#6E4E37] mt-0.5">Billing, Udhaar, Audit, QR</div>
                </div>
                <div>
                  <div className="text-lg font-bold text-[#291D14] tabular-nums">Paise-Exact</div>
                  <div className="text-[#6E4E37] mt-0.5">Verified DB &amp; RLS isolation</div>
                </div>
              </div>
            </div>

            {/* 3D Floating Voice & Ledger Showcase Panel */}
            <div className="lg:col-span-6 flex items-center">
              <div className="w-full vv-glass-hero rounded-3xl p-6 sm:p-8 space-y-5">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <div className="w-11 h-11 rounded-2xl vv-amber-glow flex items-center justify-center text-white">
                      <Mic className="w-5 h-5" />
                    </div>
                    <div>
                      <div className="text-sm font-bold text-[#291D14]">Voice Command Preview</div>
                      <div className="text-xs text-[#6E4E37]">Speak · Review Transcript · Confirm &amp; Save</div>
                    </div>
                  </div>
                  <span className="text-xs font-mono font-semibold text-[#C2410C]">INR ₹</span>
                </div>

                <div className="vv-golden-banner rounded-2xl p-5 space-y-3">
                  <div className="text-xs text-[#9A3412] font-semibold">Recognized Shopkeeper Voice</div>
                  <div className="text-base font-bold leading-snug text-[#291D14]">“{activeDemo.spoken}”</div>
                  <div className="pt-3 border-t border-amber-500/30 grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <div className="text-[#6E4E37]">Parsed Action</div>
                      <div className="font-bold text-[#9A3412] mt-0.5">{activeDemo.intent}</div>
                    </div>
                    <div>
                      <div className="text-[#6E4E37]">Extracted Value</div>
                      <div className="font-mono font-bold text-[#291D14] mt-0.5 tabular-nums">{activeDemo.amount}</div>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="vv-surface-butter rounded-2xl p-4">
                    <div className="text-xs text-[#6E4E37]">Accounting Validation</div>
                    <div className="text-sm font-bold text-[#291D14] mt-1">P&amp;L + Stock Synced</div>
                    <div className="text-xs text-[#6E4E37] mt-1">Audit trail logged automatically</div>
                  </div>
                  <div className="vv-surface-apricot rounded-2xl p-4">
                    <div className="text-xs text-[#6E4E37]">Customer Khata</div>
                    <div className="text-sm font-bold text-[#291D14] mt-1">Separate Credit &amp; Pay</div>
                    <div className="text-xs text-[#6E4E37] mt-1">Zero mixing of cash &amp; udhaar</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 2. INTERACTIVE PRODUCT DEMO (Buttery Yellow Band) */}
      <section id="demo" className="py-16 bg-gradient-to-b from-[#FEF6D8] to-[#FDF0C7] border-y border-amber-300/60">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 space-y-8">
          <div className="max-w-2xl">
            <h2 className="text-2xl sm:text-3xl font-bold text-[#291D14]">
              Try Interactive Multilingual Command Parsing
            </h2>
            <p className="text-sm text-[#4A321F] mt-2">
              Select a sample Indian retail voice command below to inspect how VyapaarVoice structures transactions
              for user confirmation before saving.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
            <div className="lg:col-span-5 space-y-2.5">
              {INTERACTIVE_DEMOS.map((sample, idx) => (
                <button
                  key={sample.lang}
                  type="button"
                  onClick={() => setSelectedDemoIdx(idx)}
                  className={`w-full text-left p-4 rounded-2xl border transition-all ${
                    selectedDemoIdx === idx
                      ? 'bg-[#FFE8C8] border-orange-500 shadow-sm'
                      : 'bg-[#FFF9EB] border-amber-300/70 hover:bg-[#FFF1D6]'
                  }`}
                >
                  <div className="text-xs font-semibold text-[#C2410C]">{sample.lang}</div>
                  <div className="text-sm font-medium text-[#291D14] mt-1">“{sample.spoken}”</div>
                </button>
              ))}
            </div>

            <div className="lg:col-span-7 vv-surface-3d rounded-3xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
              <div className="space-y-4">
                <div className="flex items-center justify-between border-b border-amber-300/60 pb-4">
                  <div>
                    <div className="text-xs font-semibold text-[#6E4E37]">Confirmation Preview Card</div>
                    <div className="text-lg font-bold text-[#291D14] mt-0.5">{activeDemo.intent}</div>
                  </div>
                  <span className="text-xs font-medium text-[#C2410C]">{activeDemo.lang}</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="p-4 vv-surface-butter rounded-2xl">
                    <div className="text-xs text-[#6E4E37]">Target Record</div>
                    <div className="text-sm font-semibold text-[#291D14] mt-1">{activeDemo.entity}</div>
                  </div>
                  <div className="p-4 vv-surface-apricot rounded-2xl">
                    <div className="text-xs text-[#6E4E37]">Verified Amount</div>
                    <div className="text-lg font-bold font-mono text-[#291D14] mt-1 tabular-nums">
                      {activeDemo.amount}
                    </div>
                  </div>
                  <div className="p-4 vv-surface-butter rounded-2xl">
                    <div className="text-xs text-[#6E4E37]">Ledger Treatment</div>
                    <div className="text-sm font-semibold text-[#291D14] mt-1">{activeDemo.mode}</div>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 pt-4 border-t border-amber-300/60">
                <span className="text-xs text-[#5C4328]">
                  Nothing is written to your database until you confirm or edit extracted fields.
                </span>
                <button
                  type="button"
                  onClick={onExploreDemo}
                  className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 whitespace-nowrap shrink-0"
                >
                  Open Live Demo Workspace
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. FEATURES SHOWCASE */}
      <section id="features" className="py-16">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 space-y-10">
          <div className="max-w-2xl">
            <h2 className="text-2xl sm:text-3xl font-bold text-[#291D14]">{t.landing.featuresTitle}</h2>
            <p className="text-sm text-[#4A321F] mt-2">
              Every module works together on a shared ledger with zero duplicated data or dummy numbers.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {[
              {
                icon: BookOpen,
                title: 'Sales, Expenses & Unified Ledger',
                desc: 'Multi-item invoicing with discounts, taxes, Cash/UPI/Udhaar split, and spreadsheet-grade searchable ledger with CSV export.',
              },
              {
                icon: Users,
                title: 'Customer Directory & Udhaar Khata',
                desc: 'Track credit issued vs payments received separately, view purchase history, and send multilingual payment reminders.',
              },
              {
                icon: Package,
                title: 'Inventory, Stock Movements & Returns',
                desc: 'Automatic stock deduction on sales, sales return verification preventing over-return, and full stock movement audit log.',
              },
              {
                icon: FileCheck2,
                title: 'Custom Invoice Search & Print/PDF',
                desc: 'Search inside invoices by customer, invoice number, or item name, and print clean GST-ready invoices and payment receipts.',
              },
              {
                icon: ShieldCheck,
                title: 'Smart Accounting Error Detector',
                desc: 'Detects mismatched invoice totals, duplicate entries, missing payment records, and stock discrepancies before month-end.',
              },
              {
                icon: TrendingUp,
                title: 'Health Score, Cash Flow & Stock Demand',
                desc: 'Transparent formula-backed Business Health Score, 30-day cash flow projection, and reorder date estimates per product.',
              },
            ].map((feat) => {
              const Icon = feat.icon;
              return (
                <div key={feat.title} className="vv-surface-3d rounded-3xl p-6 space-y-3">
                  <div className="w-10 h-10 rounded-xl bg-[#FDE4B4] text-[#C2410C] flex items-center justify-center border border-amber-300/60">
                    <Icon className="w-5 h-5" />
                  </div>
                  <h3 className="text-base font-bold text-[#291D14]">{feat.title}</h3>
                  <p className="text-sm text-[#4A321F] leading-relaxed">{feat.desc}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* 4. HOW IT WORKS (Warm Golden Apricot Layered Section) */}
      <section className="py-16 bg-gradient-to-br from-[#FDEFC6] via-[#FFE6C4] to-[#FEDBB0] text-[#291D14] border-y border-amber-300/70">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 space-y-10">
          <div className="max-w-2xl">
            <h2 className="text-2xl sm:text-3xl font-bold text-[#291D14]">{t.landing.howItWorksTitle}</h2>
            <p className="text-sm text-[#4A321F] mt-2">
              Designed for busy shop counters so every entry stays accurate, verified, and auditable.
            </p>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
            {[
              { step: '01', name: 'Speak', detail: 'Record in any of 7 languages' },
              { step: '02', name: 'Understand', detail: 'Extract items, ₹ & party' },
              { step: '03', name: 'Confirm', detail: 'Review or edit transcript' },
              { step: '04', name: 'Save', detail: 'Persist to PostgreSQL RLS' },
              { step: '05', name: 'Analyse', detail: 'Live P&L, audit & forecasts' },
              { step: '06', name: 'Grow', detail: 'AI insights & digital storefront' },
            ].map((item) => (
              <div
                key={item.step}
                className="vv-surface-3d rounded-2xl p-4 space-y-2"
              >
                <div className="text-xs font-mono font-bold text-[#C2410C]">{item.step}</div>
                <div className="text-base font-bold text-[#291D14]">{item.name}</div>
                <div className="text-xs text-[#5C4328] leading-relaxed">{item.detail}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 5. SUPPORTED LANGUAGES (Soft Cream & Ivory Band) */}
      <section id="languages" className="py-16 bg-[#FEF8E4] border-b border-amber-300/60">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 space-y-8">
          <div className="max-w-2xl">
            <h2 className="text-2xl sm:text-3xl font-bold text-[#291D14]">{t.landing.languagesTitle}</h2>
            <p className="text-sm text-[#4A321F] mt-2">
              Switch the entire interface, voice recognition, forms, reports, and AI Co-Pilot across all 7 languages.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {SUPPORTED_LANGUAGES.map((lang) => (
              <button
                key={lang.code}
                type="button"
                onClick={() => onLanguageChange(lang.code)}
                className={`text-left p-5 rounded-2xl border transition-all ${
                  language === lang.code
                    ? 'vv-surface-apricot border-orange-500 shadow-sm'
                    : 'bg-[#FFFDF5] border-amber-300/70 hover:bg-[#FEF3C7]/70'
                }`}
              >
                <div className="text-lg font-bold text-[#291D14]">{lang.nativeName}</div>
                <div className="text-xs text-[#6E4E37] mt-0.5">
                  {lang.englishName} · {lang.bcp47}
                </div>
                <div className="text-xs text-[#C2410C] font-semibold mt-3">
                  {language === lang.code ? 'Active Interface Language' : 'Click to switch UI'}
                </div>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* 6. BUSINESS INTELLIGENCE & 7. DIGITAL BUSINESS CARD SHOWCASE */}
      <section id="storefront-card" className="py-16">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          <div className="lg:col-span-6 vv-surface-3d rounded-3xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
            <div className="space-y-4">
              <div className="w-10 h-10 rounded-xl bg-[#FDE4B4] text-[#C2410C] flex items-center justify-center border border-amber-300/60">
                <BarChart3 className="w-5 h-5" />
              </div>
              <h2 className="text-2xl font-bold text-[#291D14]">{t.landing.biTitle}</h2>
              <p className="text-sm text-[#4A321F] leading-relaxed">
                Ask the AI Business Co-Pilot plain questions about your real sales, top credit customers, or net profit.
                Run the Accounting Error Detector and Financial Audit Assistant to reconcile every rupee.
              </p>
              <ul className="space-y-2 text-sm text-[#3B2313]">
                <li className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-orange-600 shrink-0" />
                  <span>Profit &amp; Loss separates Gross Sales, Returns, Discounts, COGS &amp; Expenses</span>
                </li>
                <li className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-orange-600 shrink-0" />
                  <span>Sales Returns restore stock &amp; adjust customer credit safely</span>
                </li>
                <li className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-orange-600 shrink-0" />
                  <span>30-day Cash Flow Forecast &amp; per-item Stockout Date Prediction</span>
                </li>
              </ul>
            </div>
            <div>
              <button
                type="button"
                onClick={onGetStarted}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105"
              >
                <Sparkles className="w-4 h-4" />
                <span>Start Free Business Workspace</span>
              </button>
            </div>
          </div>

          <div className="lg:col-span-6 vv-golden-banner rounded-3xl p-6 sm:p-8 flex flex-col justify-between space-y-6">
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="w-10 h-10 rounded-xl bg-[#FFF7E2] text-[#C2410C] flex items-center justify-center border border-amber-400/60">
                  <Store className="w-5 h-5" />
                </div>
                <span className="text-xs font-mono font-semibold text-[#9A3412]">QR + Public Storefront</span>
              </div>
              <h2 className="text-2xl font-bold text-[#291D14]">{t.landing.cardTitle}</h2>
              <p className="text-sm text-[#4A321F] leading-relaxed">
                Design a digital shop card using AI or custom golden-orange templates, generate a real scannable QR
                code, and share your Mini Storefront URL with local customers.
              </p>
            </div>

            <div className="bg-gradient-to-br from-orange-600 via-amber-500 to-yellow-400 rounded-2xl p-5 text-[#291D14] flex items-center justify-between gap-4 shadow-lg">
              <div className="space-y-1 min-w-0">
                <div className="text-xs font-semibold uppercase tracking-wide text-[#431407]/85">
                  Sample Digital Card
                </div>
                <div className="text-lg font-bold truncate">Sharma Kirana &amp; General Store</div>
                <div className="text-xs font-medium text-[#431407]/90">Kothrud, Pune · 7:30 AM – 10:00 PM</div>
                <div className="text-xs font-mono pt-1">?store=sharma-kirana-pune</div>
              </div>
              <div className="w-16 h-16 bg-[#FFFDF5] rounded-xl flex items-center justify-center shrink-0 shadow-sm border border-amber-200">
                <QrCode className="w-10 h-10 text-[#291D14]" />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 8. WORKING FOOTER (Warm Golden Butter & Peach Footer) */}
      <footer className="mt-auto bg-gradient-to-b from-[#FDECC4] to-[#FADCA6] text-[#3B2313] border-t border-amber-400/50">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 py-12 grid grid-cols-1 md:grid-cols-4 gap-8">
          <div className="space-y-3">
            <div className="flex items-center gap-2.5 text-[#291D14] font-bold text-lg">
              <VyapaarLogo size={28} />
              <span>VyapaarVoice</span>
            </div>
            <p className="text-xs text-[#5C4328] leading-relaxed">
              AI-powered multilingual voice business management and accounting platform for Indian small businesses.
            </p>
          </div>

          <div className="space-y-2 text-xs">
            <div className="font-semibold text-[#291D14]">Platform</div>
            <div>
              <a href="#features" className="hover:text-[#C2410C] transition-colors">
                Features Overview
              </a>
            </div>
            <div>
              <a href="#languages" className="hover:text-[#C2410C] transition-colors">
                7 Indian Languages
              </a>
            </div>
            <div>
              <button type="button" onClick={onExploreDemo} className="hover:text-[#C2410C] transition-colors">
                Interactive Demo Mode
              </button>
            </div>
          </div>

          <div className="space-y-2 text-xs">
            <div className="font-semibold text-[#291D14]">Company &amp; Legal</div>
            <div>
              <button type="button" onClick={() => setFooterModal('about')} className="hover:text-[#C2410C]">
                About VyapaarVoice
              </button>
            </div>
            <div>
              <button type="button" onClick={() => setFooterModal('contact')} className="hover:text-[#C2410C]">
                Contact Support
              </button>
            </div>
            <div>
              <button type="button" onClick={() => setFooterModal('privacy')} className="hover:text-[#C2410C]">
                Privacy Policy
              </button>
            </div>
            <div>
              <button type="button" onClick={() => setFooterModal('terms')} className="hover:text-[#C2410C]">
                Terms of Service
              </button>
            </div>
          </div>

          <div className="space-y-3 text-xs">
            <div className="font-semibold text-[#291D14]">Start Using VyapaarVoice</div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={onSignIn}
                className="px-3.5 py-2 rounded-lg bg-[#FFFDF4] border border-amber-400/70 text-[#291D14] hover:bg-[#FEF3C7] font-semibold"
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={onGetStarted}
                className="px-3.5 py-2 rounded-lg vv-amber-glow text-white font-semibold"
              >
                Get Started
              </button>
            </div>
          </div>
        </div>
        <div className="border-t border-amber-400/40 py-4 px-4 sm:px-8 text-center text-xs text-[#6E4E37]">
          VyapaarVoice · Your Business. Your Voice. Your Growth.
        </div>
      </footer>

      {/* Footer Info Modal */}
      {footerModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Information dialog"
          onClick={(e) => {
            if (e.target === e.currentTarget) setFooterModal(null);
          }}
          className="fixed inset-0 z-50 bg-[#3B2313]/45 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="vv-surface-3d vv-animate-modal rounded-2xl max-w-lg w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-amber-300/60 pb-3">
              <h3 className="text-lg font-bold text-[#291D14]">
                {footerModal === 'about'
                  ? 'About VyapaarVoice'
                  : footerModal === 'contact'
                    ? 'Contact Support'
                    : footerModal === 'privacy'
                      ? 'Privacy Policy'
                      : 'Terms of Service'}
              </h3>
              <button
                type="button"
                aria-label="Close modal"
                onClick={() => setFooterModal(null)}
                className="p-1.5 text-[#6E4E37] hover:text-[#291D14] rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-sm text-[#4A321F] leading-relaxed space-y-2">
              {footerModal === 'about' && (
                <p>
                  VyapaarVoice empowers Kirana stores, retail shops, pharmacies, and independent vendors across India
                  to manage billing, customer udhaar, inventory, profit &amp; loss, and customer-facing storefronts using
                  voice commands in 7 Indian languages.
                </p>
              )}
              {footerModal === 'contact' && (
                <p>
                  For account assistance, feature requests, or bug reports, sign in and open the Feedback &amp; Support
                  module inside your workspace, or email support@vyapaarvoice.in.
                </p>
              )}
              {footerModal === 'privacy' && (
                <p>
                  Each business account is strictly isolated using PostgreSQL Row-Level Security (RLS) scoped to verified
                  business membership. Public storefronts expose only the business card details and active product list
                  explicitly published by the shop owner.
                </p>
              )}
              {footerModal === 'terms' && (
                <p>
                  AI insights, health scores, cash flow projections, and stock demand estimates are operational decision
                  aids derived from your recorded business data and do not constitute certified statutory tax or credit
                  filings.
                </p>
              )}
            </div>
            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setFooterModal(null)}
                className="px-4 py-2 text-xs font-semibold vv-amber-glow text-white rounded-xl"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
