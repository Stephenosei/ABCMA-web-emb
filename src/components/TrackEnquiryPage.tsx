import React, { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  Search,
  ShieldCheck,
  Clock,
  CheckCircle2,
  AlertCircle,
  MessageSquare,
  Building2,
  Phone,
  Loader2,
  Lock,
  Calendar,
  Send,
} from 'lucide-react';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { ENQUIRY_STATUSES, EnquiryStatus, PublicTrackedEnquiryResult } from '../types/cms';
import {
  checkClientRateLimit,
  isValidEnquiryTrackingId,
  normalizeEnquiryTrackingId,
  normalizeGhanaPhoneNumber,
  recordClientRateLimitEvent,
  clearClientRateLimit,
  toSafeErrorMessage,
} from '../utils/security';

interface TrackEnquiryPageProps {
  initialTrackingId?: string;
  onNavigateHome: () => void;
  onNavigateContact: () => void;
}

const STATUS_BADGE_CLASSES: Record<EnquiryStatus, string> = {
  Received: 'bg-sky-50 text-sky-900 border-sky-200',
  'Under Review': 'bg-amber-50 text-amber-900 border-amber-200',
  'In Progress': 'bg-indigo-50 text-indigo-900 border-indigo-200',
  'Awaiting Response': 'bg-orange-50 text-orange-900 border-orange-200',
  Resolved: 'bg-emerald-50 text-emerald-900 border-emerald-200',
  Closed: 'bg-slate-100 text-slate-800 border-slate-300',
};

function formatDateTime(value?: string | null): string {
  if (!value) return '—';
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleString('en-GH', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

export const TrackEnquiryPage: React.FC<TrackEnquiryPageProps> = ({
  initialTrackingId = '',
  onNavigateHome,
  onNavigateContact,
}) => {
  const [trackingIdInput, setTrackingIdInput] = useState(() =>
    normalizeEnquiryTrackingId(initialTrackingId)
  );
  const [phoneInput, setPhoneInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [result, setResult] = useState<PublicTrackedEnquiryResult | null>(null);

  useEffect(() => {
    if (initialTrackingId) {
      setTrackingIdInput(normalizeEnquiryTrackingId(initialTrackingId));
    }
  }, [initialTrackingId]);

  const handleTrackSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setErrorMessage(null);
      setResult(null);

      const cleanId = normalizeEnquiryTrackingId(trackingIdInput);
      const phoneCheck = normalizeGhanaPhoneNumber(phoneInput);

      if (!isValidEnquiryTrackingId(cleanId)) {
        setErrorMessage(
          'Enter a valid ABCMA Tracking ID in the format ABCMA-YYYY-XXXXXX (for example, ABCMA-2026-8KX729).'
        );
        return;
      }

      if (!phoneCheck.valid || !phoneCheck.normalized) {
        setErrorMessage(
          phoneCheck.error ||
            'Enter the Ghanaian mobile phone number submitted with your enquiry for verification.'
        );
        return;
      }

      const clientRl = checkClientRateLimit('public:track_enquiry', 15 * 60 * 1000);
      if (clientRl.blocked) {
        const mins = Math.max(1, Math.ceil(clientRl.retryAfterSeconds / 60));
        setErrorMessage(
          `Too many verification attempts. Please wait approximately ${mins} minute(s) before trying again.`
        );
        return;
      }

      if (!isSupabaseConfigured || !supabase) {
        setErrorMessage(
          'Public enquiry tracking is temporarily unavailable because the portal backend is not connected.'
        );
        return;
      }

      setLoading(true);
      try {
        const { data, error } = await supabase.rpc('track_enquiry_public', {
          p_tracking_id: cleanId,
          p_phone_number: phoneCheck.normalized,
        });

        if (error) {
          const msg = error.message || '';
          const missingMigration =
            error.code === 'PGRST202' || /track_enquiry_public/i.test(msg);
          setErrorMessage(
            missingMigration
              ? 'Public enquiry tracking setup is pending database migration. Please contact the system administrator.'
              : toSafeErrorMessage(error, 'Unable to verify enquiry details right now.')
          );
          return;
        }

        const tracked = (data && typeof data === 'object'
          ? data
          : null) as PublicTrackedEnquiryResult | null;

        if (!tracked || !tracked.found) {
          recordClientRateLimitEvent('public:track_enquiry', {
            maxAttempts: 6,
            windowMs: 15 * 60 * 1000,
            lockoutMs: 15 * 60 * 1000,
          });
          setErrorMessage(
            tracked?.message ||
              'No matching enquiry was found. Please verify both your Tracking ID and submitted mobile phone number.'
          );
          return;
        }

        clearClientRateLimit('public:track_enquiry');
        setResult(tracked);
      } catch (err) {
        setErrorMessage(
          toSafeErrorMessage(
            err,
            'Network error checking your enquiry status. Verify your connection and try again.'
          )
        );
      } finally {
        setLoading(false);
      }
    },
    [trackingIdInput, phoneInput]
  );

  const activeStageIndex = result?.inquiry_status
    ? Math.max(0, ENQUIRY_STATUSES.indexOf(result.inquiry_status))
    : 0;

  return (
    <section className="py-10 lg:py-14 bg-transparent min-h-[calc(100vh-140px)]">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 space-y-6">
        {/* Breadcrumb & Back */}
        <div className="space-y-4">
          <nav className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <button
              type="button"
              onClick={onNavigateHome}
              className="hover:text-emerald-800 transition-colors cursor-pointer"
            >
              Home
            </button>
            <span>/</span>
            <span className="text-slate-800 font-semibold">Track Official Enquiry</span>
          </nav>

          <button
            type="button"
            onClick={onNavigateHome}
            className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg bg-white/90 backdrop-blur-sm border border-slate-200 text-xs font-semibold text-slate-700 hover:text-emerald-800 hover:border-emerald-300 shadow-sm transition-all cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Home</span>
          </button>
        </div>

        {/* Page Title Header */}
        <div className="bg-slate-900 text-white rounded-2xl p-6 sm:p-8 border border-slate-800 shadow-lg">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-5">
            <div className="space-y-2 max-w-2xl">
              <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-emerald-400">
                <ShieldCheck className="w-4 h-4" />
                <span>Citizen Enquiry Status Verification</span>
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold font-serif-civic text-white">
                Track Your Official ABCMA Enquiry
              </h1>
              <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                Enter your SMS Tracking ID and the mobile phone number used at submission to inspect live administrative progress and official updates.
              </p>
            </div>
            <div className="bg-slate-800/80 border border-slate-700 rounded-xl px-4 py-3 text-xs text-slate-300 shrink-0 max-w-xs space-y-1">
              <div className="font-semibold text-white flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-emerald-400" />
                <span>Privacy Protection</span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Both your unique Tracking ID and registered Ghanaian mobile number are required before any status record is displayed.
              </p>
            </div>
          </div>
        </div>

        {/* Verification Form */}
        <form
          onSubmit={handleTrackSubmit}
          className="bg-white/95 backdrop-blur-md border border-slate-200 rounded-2xl p-6 sm:p-7 shadow-sm space-y-5"
        >
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
            <div className="md:col-span-5">
              <label
                htmlFor="track-enquiry-id"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                Enquiry Tracking ID *
              </label>
              <input
                id="track-enquiry-id"
                type="text"
                maxLength={24}
                required
                disabled={loading}
                value={trackingIdInput}
                onChange={(e) => setTrackingIdInput(e.target.value.toUpperCase())}
                placeholder="e.g. ABCMA-2026-8KX729"
                className="w-full px-3.5 py-2.5 text-sm font-mono uppercase border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700 text-slate-900 bg-white"
              />
            </div>

            <div className="md:col-span-4">
              <label
                htmlFor="track-enquiry-phone"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                Registered Mobile Number *
              </label>
              <input
                id="track-enquiry-phone"
                type="tel"
                maxLength={25}
                required
                disabled={loading}
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
                placeholder="e.g. 0241234567"
                className="w-full px-3.5 py-2.5 text-sm font-mono border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-700 text-slate-900 bg-white"
              />
            </div>

            <div className="md:col-span-3">
              <button
                type="submit"
                disabled={loading}
                className="w-full px-5 py-2.5 bg-emerald-800 hover:bg-emerald-900 disabled:opacity-60 text-white text-xs sm:text-sm font-bold rounded-xl shadow-sm transition-colors inline-flex items-center justify-center gap-2 cursor-pointer min-h-[44px]"
              >
                {loading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Verifying...</span>
                  </>
                ) : (
                  <>
                    <Search className="w-4 h-4" />
                    <span>Check Status</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {errorMessage && (
            <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-3 text-xs text-rose-900">
              <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-bold">Verification Notice</div>
                <p className="leading-relaxed">{errorMessage}</p>
              </div>
            </div>
          )}
        </form>

        {/* Verified Enquiry Result */}
        {result?.found && result.inquiry_status && (
          <div className="space-y-6">
            {/* Overview & Stage Stepper Card */}
            <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-7 shadow-sm space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-5 border-b border-slate-200">
                <div className="space-y-1.5">
                  <div className="text-[11px] font-mono font-semibold text-slate-500 uppercase tracking-wider">
                    Verified Enquiry Record
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <h2 className="text-xl sm:text-2xl font-bold font-mono text-slate-950">
                      {result.tracking_id}
                    </h2>
                    <span
                      className={`text-xs font-bold px-3 py-1 rounded-lg border ${
                        STATUS_BADGE_CLASSES[result.inquiry_status]
                      }`}
                    >
                      {result.inquiry_status}
                    </span>
                  </div>
                  {result.subject && (
                    <p className="text-sm font-semibold text-slate-800 pt-1">
                      Subject: {result.subject}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs bg-slate-50 border border-slate-200 rounded-xl p-3.5 shrink-0">
                  <div>
                    <span className="text-slate-500 block">Submitted Date</span>
                    <span className="font-mono font-semibold text-slate-900 inline-flex items-center gap-1 mt-0.5">
                      <Calendar className="w-3.5 h-3.5 text-emerald-700" />
                      {formatDateTime(result.submitted_at)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Verified Phone</span>
                    <span className="font-mono font-semibold text-slate-900 inline-flex items-center gap-1 mt-0.5">
                      <Phone className="w-3.5 h-3.5 text-emerald-700" />
                      {result.masked_phone || 'Verified'}
                    </span>
                  </div>
                  {result.recipient_unit && (
                    <div className="sm:col-span-2 pt-1 border-t border-slate-200/80">
                      <span className="text-slate-500 block">Assigned Office / Unit</span>
                      <span className="font-semibold text-slate-800 inline-flex items-center gap-1 mt-0.5">
                        <Building2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                        {result.recipient_unit}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* 6-Stage Progress Indicator */}
              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-slate-600 uppercase tracking-wider">
                  Enquiry Resolution Stages
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                  {ENQUIRY_STATUSES.map((stage, idx) => {
                    const isCompletedOrCurrent = idx <= activeStageIndex;
                    const isCurrent = stage === result.inquiry_status;
                    return (
                      <div
                        key={stage}
                        className={`rounded-xl border px-3 py-2.5 text-xs transition-colors ${
                          isCurrent
                            ? 'bg-emerald-800 border-emerald-900 text-white shadow-sm'
                            : isCompletedOrCurrent
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                              : 'bg-slate-50 border-slate-200 text-slate-500'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1 mb-1">
                          <span className="font-mono text-[10px] opacity-80">0{idx + 1}</span>
                          {isCompletedOrCurrent && (
                            <CheckCircle2
                              className={`w-3.5 h-3.5 ${
                                isCurrent ? 'text-amber-300' : 'text-emerald-700'
                              }`}
                            />
                          )}
                        </div>
                        <div className="font-semibold leading-snug">{stage}</div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Latest Public Administrative Update */}
              <div className="bg-emerald-50/80 border border-emerald-200 rounded-xl p-4 sm:p-5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-bold uppercase tracking-wider text-emerald-900 flex items-center gap-1.5">
                    <MessageSquare className="w-4 h-4 text-emerald-700" />
                    <span>Latest Administrative Update</span>
                  </div>
                  <span className="text-[11px] font-mono text-emerald-800">
                    {formatDateTime(result.latest_public_update_at || result.status_updated_at)}
                  </span>
                </div>
                <p className="text-sm text-slate-900 leading-relaxed font-medium">
                  {result.latest_public_update ||
                    'Your official enquiry is being handled by Ablekuma Central Municipal Assembly.'}
                </p>
              </div>
            </div>

            {/* Chronological Public Status History */}
            <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-7 shadow-sm space-y-5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    Public Status History
                  </h3>
                  <p className="text-xs text-slate-500">
                    Official milestone log recorded by ABCMA Client Service &amp; assigned directorates.
                  </p>
                </div>
                <Clock className="w-4 h-4 text-slate-400 shrink-0" />
              </div>

              {Array.isArray(result.updates) && result.updates.length > 0 ? (
                <ol className="relative border-l-2 border-emerald-200 ml-2.5 space-y-5 pl-6">
                  {[...result.updates].reverse().map((upd, index) => (
                    <li key={upd.id} className="relative">
                      <span
                        className={`absolute -left-[31px] top-1 w-3.5 h-3.5 rounded-full border-2 ${
                          index === 0
                            ? 'bg-emerald-700 border-emerald-200'
                            : 'bg-white border-emerald-500'
                        }`}
                      />
                      <div className="bg-slate-50 border border-slate-200/90 rounded-xl p-4 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span
                            className={`text-[11px] font-bold px-2.5 py-0.5 rounded border ${
                              STATUS_BADGE_CLASSES[upd.status_at_update] ||
                              'bg-slate-100 text-slate-800 border-slate-200'
                            }`}
                          >
                            {upd.status_at_update}
                          </span>
                          <span className="text-[11px] font-mono text-slate-500">
                            {formatDateTime(upd.created_at)}
                          </span>
                        </div>
                        <p className="text-xs sm:text-sm text-slate-800 leading-relaxed">
                          {upd.message}
                        </p>
                      </div>
                    </li>
                  ))}
                </ol>
              ) : (
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-600">
                  Enquiry received on {formatDateTime(result.submitted_at)}. Further administrative updates will appear here as your case progresses.
                </div>
              )}
            </div>
          </div>
        )}

        {/* Helpful Footer Callout */}
        <div className="bg-white/90 border border-slate-200 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-0.5">
            <div className="text-sm font-bold text-slate-900">
              Need to submit a new official enquiry?
            </div>
            <p className="text-xs text-slate-600">
              Reach our Client Service Unit directly to receive an SMS confirmation and Tracking ID.
            </p>
          </div>
          <button
            type="button"
            onClick={onNavigateContact}
            className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer shrink-0"
          >
            <Send className="w-3.5 h-3.5 text-emerald-400" />
            <span>Go to Contact Us</span>
          </button>
        </div>
      </div>
    </section>
  );
};
