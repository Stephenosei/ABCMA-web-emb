import React, { useState, useEffect, useCallback } from 'react';
import {
  Inbox,
  Search,
  RefreshCw,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Phone,
  Mail,
  MessageSquare,
  Send,
  Lock,
  RotateCcw,
  Loader2,
  FileText,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { supabase, logAdminActivity } from '../../../lib/supabase';
import {
  CmsContactMessage,
  CmsEnquiryInternalNote,
  CmsEnquiryPublicUpdate,
  CmsEnquirySmsLog,
  ENQUIRY_STATUSES,
  EnquiryStatus,
} from '../../../types/cms';
import { useAuth } from '../../../context/AuthContext';
import { ConfirmDialog } from '../ConfirmDialog';
import { sanitizePlainText, toSafeErrorMessage } from '../../../utils/security';

interface ContactMessagesManagerProps {
  notify: (msg: string, type?: 'success' | 'error') => void;
}

const SMS_STATUS_LABELS: Record<CmsContactMessage['sms_status'], string> = {
  sent: 'SMS Sent',
  failed: 'SMS Failed',
  processing: 'Sending...',
  pending: 'Pending',
};

const SMS_STATUS_CLASSES: Record<CmsContactMessage['sms_status'], string> = {
  sent: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  failed: 'bg-rose-50 text-rose-800 border-rose-200',
  processing: 'bg-amber-50 text-amber-800 border-amber-200',
  pending: 'bg-slate-100 text-slate-700 border-slate-200',
};

const INQUIRY_STATUS_CLASSES: Record<EnquiryStatus, string> = {
  Received: 'bg-sky-50 text-sky-900 border-sky-200',
  'Under Review': 'bg-amber-50 text-amber-900 border-amber-200',
  'In Progress': 'bg-indigo-50 text-indigo-900 border-indigo-200',
  'Awaiting Response': 'bg-orange-50 text-orange-900 border-orange-200',
  Resolved: 'bg-emerald-50 text-emerald-900 border-emerald-200',
  Closed: 'bg-slate-100 text-slate-700 border-slate-300',
};

function normalizeStatusDisplay(raw: string): EnquiryStatus {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'new' || lower === 'received') return 'Received';
  if (lower === 'in_review' || lower === 'under review') return 'Under Review';
  if (lower === 'in_progress' || lower === 'in progress') return 'In Progress';
  if (lower === 'awaiting_response' || lower === 'awaiting response') return 'Awaiting Response';
  if (lower === 'resolved') return 'Resolved';
  if (lower === 'archived' || lower === 'closed') return 'Closed';
  return 'Received';
}

interface EnquiryDetailBundle {
  publicUpdates: CmsEnquiryPublicUpdate[];
  internalNotes: CmsEnquiryInternalNote[];
  smsLogs: CmsEnquirySmsLog[];
}

export const ContactMessagesManager: React.FC<ContactMessagesManagerProps> = ({ notify }) => {
  const { adminProfile, canPublishOrDelete } = useAuth();
  const [messages, setMessages] = useState<CmsContactMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [missingMigration, setMissingMigration] = useState(false);
  const [trackingMigrationMissing, setTrackingMigrationMissing] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [smsFilter, setSmsFilter] = useState<'all' | CmsContactMessage['sms_status']>('all');
  const [inquiryFilter, setInquiryFilter] = useState<'all' | EnquiryStatus>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [detailsById, setDetailsById] = useState<Record<string, EnquiryDetailBundle>>({});
  const [loadingDetailsId, setLoadingDetailsId] = useState<string | null>(null);

  // Per-enquiry draft editor state
  const [draftStatusById, setDraftStatusById] = useState<Record<string, EnquiryStatus>>({});
  const [draftPublicUpdateById, setDraftPublicUpdateById] = useState<Record<string, string>>({});
  const [sendSmsOnUpdateById, setSendSmsOnUpdateById] = useState<Record<string, boolean>>({});
  const [savingProgressId, setSavingProgressId] = useState<string | null>(null);

  const [draftNoteById, setDraftNoteById] = useState<Record<string, string>>({});
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);

  const [retryingSmsKey, setRetryingSmsKey] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<CmsContactMessage | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadMessages = useCallback(async () => {
    if (!supabase) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setMissingMigration(false);

    const { data, error } = await supabase
      .from('contact_messages')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      const msg = error.message || '';
      if (
        error.code === 'PGRST205' ||
        error.code === '42P01' ||
        /contact_messages/i.test(msg)
      ) {
        setMissingMigration(true);
        setMessages([]);
      } else {
        notify(toSafeErrorMessage(error, 'Failed to load contact enquiries.'), 'error');
      }
    } else {
      const normalized = ((data || []) as CmsContactMessage[]).map((row) => ({
        ...row,
        tracking_id: row.tracking_id || row.ticket_reference,
        inquiry_status: normalizeStatusDisplay(row.inquiry_status),
      }));
      setMessages(normalized);
    }
    setLoading(false);
  }, [notify]);

  const loadEnquiryDetails = useCallback(
    async (enquiryId: string) => {
      if (!supabase) return;
      setLoadingDetailsId(enquiryId);
      try {
        const [pubRes, noteRes, smsRes] = await Promise.all([
          supabase
            .from('enquiry_public_updates')
            .select('*')
            .eq('enquiry_id', enquiryId)
            .order('created_at', { ascending: false }),
          supabase
            .from('enquiry_internal_notes')
            .select('*')
            .eq('enquiry_id', enquiryId)
            .order('created_at', { ascending: false }),
          supabase
            .from('enquiry_sms_logs')
            .select('*')
            .eq('enquiry_id', enquiryId)
            .order('created_at', { ascending: false }),
        ]);

        const missingExt = [pubRes.error, noteRes.error, smsRes.error].some(
          (err) => err && (err.code === 'PGRST205' || err.code === '42P01')
        );
        if (missingExt) {
          setTrackingMigrationMissing(true);
        }

        setDetailsById((prev) => ({
          ...prev,
          [enquiryId]: {
            publicUpdates: (pubRes.data || []) as CmsEnquiryPublicUpdate[],
            internalNotes: (noteRes.data || []) as CmsEnquiryInternalNote[],
            smsLogs: (smsRes.data || []) as CmsEnquirySmsLog[],
          },
        }));
      } finally {
        setLoadingDetailsId(null);
      }
    },
    []
  );

  useEffect(() => {
    loadMessages();
  }, [loadMessages]);

  const handleToggleExpand = (item: CmsContactMessage) => {
    const nextExpanded = expandedId === item.id ? null : item.id;
    setExpandedId(nextExpanded);
    if (nextExpanded) {
      setDraftStatusById((prev) => ({
        ...prev,
        [item.id]: prev[item.id] || item.inquiry_status,
      }));
      setSendSmsOnUpdateById((prev) => ({
        ...prev,
        [item.id]: prev[item.id] !== undefined ? prev[item.id] : true,
      }));
      void loadEnquiryDetails(item.id);
    }
  };

  const handleSaveProgressAndNotify = async (item: CmsContactMessage) => {
    if (!supabase || !adminProfile) return;
    if (!canPublishOrDelete) {
      notify('Only Content Administrators and Super Administrators can update enquiries.', 'error');
      return;
    }

    const nextStatus = draftStatusById[item.id] || item.inquiry_status;
    const cleanPublicMsg = sanitizePlainText(draftPublicUpdateById[item.id] || '', 600);
    const shouldSendSms = sendSmsOnUpdateById[item.id] !== false;
    const trackingId = item.tracking_id || item.ticket_reference;

    if (!cleanPublicMsg && nextStatus === item.inquiry_status) {
      notify('Select a new status or enter a public progress update first.', 'error');
      return;
    }

    setSavingProgressId(item.id);
    try {
      const { data: rpcData, error: rpcErr } = await supabase.rpc(
        'admin_update_enquiry_progress',
        {
          p_enquiry_id: item.id,
          p_new_status: nextStatus,
          p_public_message: cleanPublicMsg,
        }
      );

      if (rpcErr) {
        if (rpcErr.code === 'PGRST202' || /admin_update_enquiry_progress/i.test(rpcErr.message)) {
          setTrackingMigrationMissing(true);
          notify(
            'Apply migration 007_abcma_enquiry_tracking_sms.sql before publishing enquiry updates.',
            'error'
          );
          return;
        }
        throw rpcErr;
      }

      const saved = (rpcData && typeof rpcData === 'object' ? rpcData : null) as {
        update_id?: string;
        public_message?: string;
        inquiry_status?: EnquiryStatus;
        created_at?: string;
      } | null;

      await logAdminActivity({
        adminId: adminProfile.id,
        adminEmail: adminProfile.email,
        adminName: adminProfile.full_name,
        action:
          item.inquiry_status !== nextStatus
            ? 'UPDATE_ENQUIRY_STATUS'
            : 'ADD_PUBLIC_ENQUIRY_UPDATE',
        entityType: 'contact_messages',
        entityId: item.id,
        entityLabel: `${trackingId} (${item.inquiry_status} → ${nextStatus})`,
        previousValues: { inquiry_status: item.inquiry_status },
        updatedValues: {
          inquiry_status: nextStatus,
          last_public_update: saved?.public_message || cleanPublicMsg,
        },
      });

      setMessages((prev) =>
        prev.map((m) =>
          m.id === item.id
            ? {
                ...m,
                inquiry_status: nextStatus,
                last_public_update: saved?.public_message || cleanPublicMsg,
                last_public_update_at: saved?.created_at || new Date().toISOString(),
                status_updated_at: saved?.created_at || new Date().toISOString(),
              }
            : m
        )
      );
      setDraftPublicUpdateById((prev) => ({ ...prev, [item.id]: '' }));

      let smsStatusOutcome: 'sent' | 'failed' | 'skipped' = 'skipped';
      if (shouldSendSms && saved?.update_id) {
        try {
          const websiteUrl =
            typeof window !== 'undefined' && window.location?.origin
              ? window.location.origin
              : '';
          const { data: fnData, error: fnError } = await supabase.functions.invoke(
            'send-contact-sms',
            {
              body: {
                type: 'status_update',
                contactId: item.id,
                updateId: saved.update_id,
                websiteUrl,
              },
            }
          );

          let parsed: Record<string, unknown> | null = null;
          if (typeof fnData === 'string') {
            try {
              parsed = JSON.parse(fnData) as Record<string, unknown>;
            } catch {
              parsed = null;
            }
          } else if (fnData && typeof fnData === 'object') {
            parsed = fnData as Record<string, unknown>;
          }

          smsStatusOutcome =
            !fnError && parsed?.ok === true && parsed?.smsStatus === 'sent'
              ? 'sent'
              : 'failed';
        } catch {
          smsStatusOutcome = 'failed';
        }
      }

      await loadEnquiryDetails(item.id);

      if (smsStatusOutcome === 'sent') {
        notify(`Enquiry ${trackingId} updated to "${nextStatus}" and SMS notification sent.`);
      } else if (smsStatusOutcome === 'failed') {
        notify(
          `Enquiry ${trackingId} updated to "${nextStatus}", but SMS delivery failed. You can retry SMS below.`,
          'error'
        );
      } else {
        notify(`Enquiry ${trackingId} updated to "${nextStatus}".`);
      }
    } catch (err) {
      notify(toSafeErrorMessage(err, 'Unable to update enquiry progress.'), 'error');
    } finally {
      setSavingProgressId(null);
    }
  };

  const handleSaveInternalNote = async (item: CmsContactMessage) => {
    if (!supabase || !adminProfile) return;
    if (!canPublishOrDelete) {
      notify('Only Content Administrators and Super Administrators can add internal notes.', 'error');
      return;
    }

    const cleanNote = sanitizePlainText(draftNoteById[item.id] || '', 1500);
    if (cleanNote.length < 2) {
      notify('Enter an internal note before saving.', 'error');
      return;
    }

    const trackingId = item.tracking_id || item.ticket_reference;
    setSavingNoteId(item.id);
    try {
      const { data: inserted, error } = await supabase
        .from('enquiry_internal_notes')
        .insert({
          enquiry_id: item.id,
          note: cleanNote,
          created_by: adminProfile.id,
          created_by_name: adminProfile.full_name,
        })
        .select('*')
        .single();

      if (error) {
        if (error.code === 'PGRST205' || error.code === '42P01') {
          setTrackingMigrationMissing(true);
        }
        throw error;
      }

      await logAdminActivity({
        adminId: adminProfile.id,
        adminEmail: adminProfile.email,
        adminName: adminProfile.full_name,
        action: 'ADD_ENQUIRY_INTERNAL_NOTE',
        entityType: 'enquiry_internal_notes',
        entityId: inserted?.id || item.id,
        entityLabel: `Internal note on ${trackingId}`,
        updatedValues: { enquiry_id: item.id, tracking_id: trackingId },
      });

      setDraftNoteById((prev) => ({ ...prev, [item.id]: '' }));
      await loadEnquiryDetails(item.id);
      notify(`Private internal note saved on ${trackingId}.`);
    } catch (err) {
      notify(toSafeErrorMessage(err, 'Unable to save internal note.'), 'error');
    } finally {
      setSavingNoteId(null);
    }
  };

  const handleRetrySms = async (item: CmsContactMessage, smsLogId?: string) => {
    if (!supabase || !adminProfile) return;
    if (!canPublishOrDelete) {
      notify('Only Content Administrators and Super Administrators can retry SMS delivery.', 'error');
      return;
    }

    const key = smsLogId || `ack:${item.id}`;
    const trackingId = item.tracking_id || item.ticket_reference;
    setRetryingSmsKey(key);

    try {
      const websiteUrl =
        typeof window !== 'undefined' && window.location?.origin
          ? window.location.origin
          : '';

      const { data: fnData, error: fnError } = await supabase.functions.invoke(
        'send-contact-sms',
        {
          body: {
            type: 'retry',
            contactId: item.id,
            smsLogId: smsLogId || undefined,
            websiteUrl,
          },
        }
      );

      let parsed: Record<string, unknown> | null = null;
      if (typeof fnData === 'string') {
        try {
          parsed = JSON.parse(fnData) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      } else if (fnData && typeof fnData === 'object') {
        parsed = fnData as Record<string, unknown>;
      }

      const ok = Boolean(!fnError && parsed?.ok === true && parsed?.smsStatus === 'sent');

      await logAdminActivity({
        adminId: adminProfile.id,
        adminEmail: adminProfile.email,
        adminName: adminProfile.full_name,
        action: 'RETRY_ENQUIRY_SMS',
        entityType: 'contact_messages',
        entityId: item.id,
        entityLabel: `${trackingId} SMS Retry (${ok ? 'Sent' : 'Failed'})`,
        outcome: ok ? 'success' : 'failure',
        metadata: { sms_log_id: smsLogId || null },
      });

      await Promise.all([loadMessages(), loadEnquiryDetails(item.id)]);

      if (ok) {
        notify(`SMS for ${trackingId} was delivered successfully.`);
      } else {
        notify(
          typeof parsed?.message === 'string'
            ? parsed.message
            : `SMS retry failed for ${trackingId}. Check SMS logs below.`,
          'error'
        );
      }
    } catch (err) {
      notify(toSafeErrorMessage(err, 'Unable to retry SMS delivery.'), 'error');
    } finally {
      setRetryingSmsKey(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!supabase || !adminProfile || !deleteTarget) return;
    if (!canPublishOrDelete) {
      notify('Only Content Administrators and Super Administrators can delete enquiries.', 'error');
      setDeleteTarget(null);
      return;
    }

    const trackingId = deleteTarget.tracking_id || deleteTarget.ticket_reference;
    setDeleting(true);
    try {
      const { error } = await supabase
        .from('contact_messages')
        .delete()
        .eq('id', deleteTarget.id);

      if (error) throw error;

      await logAdminActivity({
        adminId: adminProfile.id,
        adminEmail: adminProfile.email,
        adminName: adminProfile.full_name,
        action: 'DELETE_CONTACT_ENQUIRY',
        entityType: 'contact_messages',
        entityId: deleteTarget.id,
        entityLabel: `${trackingId} (${deleteTarget.full_name})`,
      });

      setMessages((prev) => prev.filter((m) => m.id !== deleteTarget.id));
      notify(`Enquiry ${trackingId} deleted.`);
      setDeleteTarget(null);
    } catch (err) {
      notify(toSafeErrorMessage(err, 'Unable to delete contact enquiry.'), 'error');
    } finally {
      setDeleting(false);
    }
  };

  const filteredMessages = messages.filter((item) => {
    const q = searchQuery.trim().toLowerCase();
    const matchesSearch =
      !q ||
      (item.tracking_id || '').toLowerCase().includes(q) ||
      item.ticket_reference.toLowerCase().includes(q) ||
      item.full_name.toLowerCase().includes(q) ||
      item.phone_number.toLowerCase().includes(q) ||
      (item.normalized_phone || '').toLowerCase().includes(q) ||
      item.email.toLowerCase().includes(q) ||
      item.subject.toLowerCase().includes(q) ||
      item.recipient_unit.toLowerCase().includes(q);

    const matchesSms = smsFilter === 'all' || item.sms_status === smsFilter;
    const matchesInquiry = inquiryFilter === 'all' || item.inquiry_status === inquiryFilter;
    return matchesSearch && matchesSms && matchesInquiry;
  });

  const stats = {
    total: messages.length,
    smsSent: messages.filter((m) => m.sms_status === 'sent').length,
    smsFailed: messages.filter((m) => m.sms_status === 'failed').length,
    receivedPending: messages.filter((m) => m.inquiry_status === 'Received').length,
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 flex items-center gap-2">
            <Inbox className="w-5 h-5 text-emerald-700" />
            <span>Contact Enquiries, Progress &amp; mNotify SMS Logs</span>
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Track Tracking IDs, update enquiry status with automatic visitor SMS alerts, maintain private internal notes, and retry failed SMS deliveries.
          </p>
        </div>

        <button
          type="button"
          onClick={loadMessages}
          disabled={loading}
          className="px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh Enquiries</span>
        </button>
      </div>

      {/* Missing Migration Warnings */}
      {missingMigration && (
        <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 space-y-1.5">
          <div className="font-bold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>Contact Enquiries Database Migration Pending</span>
          </div>
          <p className="text-amber-900 leading-relaxed">
            Run <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">005_abcma_contact_messages_sms.sql</code> and{' '}
            <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">007_abcma_enquiry_tracking_sms.sql</code> in Supabase SQL Editor.
          </p>
        </div>
      )}

      {!missingMigration && trackingMigrationMissing && (
        <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 space-y-1.5">
          <div className="font-bold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>Enquiry Tracking &amp; Status Notification Migration Pending</span>
          </div>
          <p className="text-amber-900 leading-relaxed">
            Apply <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">supabase/migrations/007_abcma_enquiry_tracking_sms.sql</code> and redeploy{' '}
            <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">send-contact-sms</code> to unlock public status updates, internal notes, and retry SMS logs.
          </p>
        </div>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Total Enquiries</div>
          <div className="text-2xl font-bold font-mono text-slate-900 mt-1">
            {loading ? '—' : stats.total}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Ack SMS Delivered</div>
          <div className="text-2xl font-bold font-mono text-emerald-700 mt-1">
            {loading ? '—' : stats.smsSent}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Ack SMS Failed</div>
          <div className="text-2xl font-bold font-mono text-rose-700 mt-1">
            {loading ? '—' : stats.smsFailed}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Newly Received</div>
          <div className="text-2xl font-bold font-mono text-sky-700 mt-1">
            {loading ? '—' : stats.receivedPending}
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by Tracking ID (ABCMA-...), citizen name, phone, subject, or directorate..."
            className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-700"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={smsFilter}
            onChange={(e) => setSmsFilter(e.target.value as typeof smsFilter)}
            className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800"
            aria-label="Filter by SMS status"
          >
            <option value="all">All Ack SMS Statuses</option>
            <option value="sent">SMS Sent</option>
            <option value="failed">SMS Failed</option>
            <option value="pending">SMS Pending</option>
            <option value="processing">SMS Processing</option>
          </select>

          <select
            value={inquiryFilter}
            onChange={(e) => setInquiryFilter(e.target.value as typeof inquiryFilter)}
            className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800"
            aria-label="Filter by enquiry status"
          >
            <option value="all">All Enquiry Statuses</option>
            {ENQUIRY_STATUSES.map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Enquiries List */}
      {loading ? (
        <div className="p-10 bg-white border border-slate-200 rounded-xl text-center text-xs text-slate-500">
          Loading citizen contact enquiries...
        </div>
      ) : filteredMessages.length === 0 ? (
        <div className="p-10 bg-white border border-slate-200 rounded-xl text-center space-y-2">
          <MessageSquare className="w-8 h-8 text-slate-300 mx-auto" />
          <div className="text-sm font-bold text-slate-800">No Contact Enquiries Found</div>
          <p className="text-xs text-slate-500">
            {messages.length === 0
              ? 'Submitted Contact Us enquiries and their Tracking IDs & SMS records will appear here.'
              : 'No enquiries match your active search or status filters.'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredMessages.map((item) => {
            const expanded = expandedId === item.id;
            const trackingId = item.tracking_id || item.ticket_reference;
            const bundle = detailsById[item.id];
            const draftStatus = draftStatusById[item.id] || item.inquiry_status;
            const draftUpdate = draftPublicUpdateById[item.id] || '';
            const shouldSendSms = sendSmsOnUpdateById[item.id] !== false;
            const draftNote = draftNoteById[item.id] || '';
            const isSavingProgress = savingProgressId === item.id;
            const isSavingNote = savingNoteId === item.id;
            const isRetryingAck = retryingSmsKey === `ack:${item.id}`;

            return (
              <div
                key={item.id}
                className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3 shadow-xs"
              >
                {/* Card Header Row */}
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-mono font-bold text-slate-950 bg-slate-100 border border-slate-200 px-2.5 py-0.5 rounded">
                        {trackingId}
                      </span>
                      <span
                        className={`text-[11px] font-semibold px-2 py-0.5 rounded border inline-flex items-center gap-1 ${
                          INQUIRY_STATUS_CLASSES[item.inquiry_status]
                        }`}
                      >
                        <span>{item.inquiry_status}</span>
                      </span>
                      <span
                        className={`text-[11px] font-semibold px-2 py-0.5 rounded border inline-flex items-center gap-1 ${
                          SMS_STATUS_CLASSES[item.sms_status]
                        }`}
                      >
                        {item.sms_status === 'sent' ? (
                          <CheckCircle2 className="w-3 h-3" />
                        ) : item.sms_status === 'failed' ? (
                          <AlertTriangle className="w-3 h-3" />
                        ) : (
                          <Clock className="w-3 h-3" />
                        )}
                        <span>Ack {SMS_STATUS_LABELS[item.sms_status]}</span>
                      </span>
                    </div>

                    <h3 className="text-sm font-bold text-slate-900">{item.subject}</h3>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                      <span className="font-semibold text-slate-800">{item.full_name}</span>
                      <span className="inline-flex items-center gap-1 font-mono">
                        <Phone className="w-3 h-3 text-emerald-700" />
                        {item.phone_number}
                        {item.normalized_phone && item.normalized_phone !== item.phone_number
                          ? ` (${item.normalized_phone})`
                          : ''}
                      </span>
                      {item.email && (
                        <span className="inline-flex items-center gap-1">
                          <Mail className="w-3 h-3 text-slate-400" />
                          {item.email}
                        </span>
                      )}
                      <span className="text-slate-500">To: {item.recipient_unit}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <span className="text-[11px] font-mono text-slate-500 flex items-center gap-1 mr-1">
                      <Clock className="w-3 h-3" />
                      {new Date(item.created_at).toLocaleString()}
                    </span>

                    {canPublishOrDelete && item.sms_status === 'failed' && (
                      <button
                        type="button"
                        disabled={isRetryingAck}
                        onClick={() => handleRetrySms(item)}
                        className="px-2.5 py-1.5 text-xs font-semibold text-rose-800 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        {isRetryingAck ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="w-3.5 h-3.5" />
                        )}
                        <span>Retry Ack SMS</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleToggleExpand(item)}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-800 hover:bg-emerald-900 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>{expanded ? 'Close Workspace' : 'Manage & Update'}</span>
                      {expanded ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </button>

                    {canPublishOrDelete && (
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(item)}
                        className="p-1.5 text-rose-600 hover:bg-rose-50 border border-rose-200 rounded-lg cursor-pointer"
                        title="Delete enquiry"
                        aria-label={`Delete enquiry ${trackingId}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Citizen Enquiry Body */}
                <p className="text-xs text-slate-700 bg-slate-50 border border-slate-200/80 rounded-lg p-3 leading-relaxed whitespace-pre-wrap">
                  {item.message}
                </p>

                {/* Expanded Management Workspace */}
                {expanded && (
                  <div className="pt-4 border-t border-slate-200 space-y-6">
                    {/* Two-Column Action Workspace: Public Progress + SMS vs Internal Notes */}
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                      {/* Left: Update Status & Public Update + Auto SMS */}
                      <div className="bg-emerald-50/40 border border-emerald-200 rounded-xl p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <h4 className="text-xs font-bold uppercase tracking-wider text-emerald-950 flex items-center gap-1.5">
                            <Send className="w-3.5 h-3.5 text-emerald-700" />
                            <span>Status &amp; Public Administrative Update</span>
                          </h4>
                          <span className="text-[10px] font-semibold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded">
                            Visible on Track Page
                          </span>
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                            Official Enquiry Status
                          </label>
                          <select
                            disabled={!canPublishOrDelete || isSavingProgress}
                            value={draftStatus}
                            onChange={(e) =>
                              setDraftStatusById((prev) => ({
                                ...prev,
                                [item.id]: e.target.value as EnquiryStatus,
                              }))
                            }
                            className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 disabled:opacity-50"
                          >
                            {ENQUIRY_STATUSES.map((st) => (
                              <option key={st} value={st}>
                                {st}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                            Public Update Message (Shown on Track Page &amp; Sent via SMS)
                          </label>
                          <textarea
                            rows={3}
                            maxLength={600}
                            disabled={!canPublishOrDelete || isSavingProgress}
                            value={draftUpdate}
                            onChange={(e) =>
                              setDraftPublicUpdateById((prev) => ({
                                ...prev,
                                [item.id]: e.target.value,
                              }))
                            }
                            placeholder="e.g. Your request has been reviewed and forwarded to the Municipal Works Directorate for field assessment."
                            className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900 resize-none focus:outline-none focus:ring-2 focus:ring-emerald-700 disabled:opacity-50"
                          />
                        </div>

                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                          <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={shouldSendSms}
                              disabled={!canPublishOrDelete || isSavingProgress}
                              onChange={(e) =>
                                setSendSmsOnUpdateById((prev) => ({
                                  ...prev,
                                  [item.id]: e.target.checked,
                                }))
                              }
                              className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-700"
                            />
                            <span>Send automatic SMS alert via mNotify</span>
                          </label>

                          <button
                            type="button"
                            disabled={!canPublishOrDelete || isSavingProgress}
                            onClick={() => handleSaveProgressAndNotify(item)}
                            className="px-4 py-2 bg-emerald-800 hover:bg-emerald-900 disabled:opacity-50 text-white text-xs font-bold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                          >
                            {isSavingProgress ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                <span>Saving &amp; Notifying...</span>
                              </>
                            ) : (
                              <>
                                <Send className="w-3.5 h-3.5" />
                                <span>
                                  {shouldSendSms ? 'Save & Send SMS' : 'Save Public Update'}
                                </span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      {/* Right: Strictly Private Internal Notes */}
                      <div className="bg-amber-50/50 border border-amber-200 rounded-xl p-4 space-y-3 flex flex-col justify-between">
                        <div className="space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <h4 className="text-xs font-bold uppercase tracking-wider text-amber-950 flex items-center gap-1.5">
                              <Lock className="w-3.5 h-3.5 text-amber-700" />
                              <span>Internal Admin Note</span>
                            </h4>
                            <span className="text-[10px] font-semibold text-amber-900 bg-amber-100 px-2 py-0.5 rounded">
                              Private · Never Public or SMS
                            </span>
                          </div>

                          <p className="text-[11px] text-amber-900 leading-relaxed">
                            Record internal staff coordination notes, file numbers, or officer remarks. Internal notes are strictly isolated from citizen Tracking ID lookups and SMS alerts.
                          </p>

                          <textarea
                            rows={4}
                            maxLength={1500}
                            disabled={!canPublishOrDelete || isSavingNote}
                            value={draftNote}
                            onChange={(e) =>
                              setDraftNoteById((prev) => ({
                                ...prev,
                                [item.id]: e.target.value,
                              }))
                            }
                            placeholder="Add confidential internal administrative remarks..."
                            className="w-full px-3 py-2 text-xs border border-amber-300 rounded-lg bg-white text-slate-900 resize-none focus:outline-none focus:ring-2 focus:ring-amber-600 disabled:opacity-50"
                          />
                        </div>

                        <div className="flex justify-end pt-1">
                          <button
                            type="button"
                            disabled={!canPublishOrDelete || isSavingNote}
                            onClick={() => handleSaveInternalNote(item)}
                            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-bold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            {isSavingNote ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                <span>Saving Note...</span>
                              </>
                            ) : (
                              <>
                                <Lock className="w-3.5 h-3.5 text-amber-400" />
                                <span>Save Internal Note</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* History & SMS Logs Area */}
                    {loadingDetailsId === item.id && !bundle ? (
                      <div className="p-4 text-center text-xs text-slate-500">
                        Loading enquiry update history and SMS logs...
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
                        {/* Column 1: Public Updates Timeline */}
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                          <div className="font-bold text-slate-900 flex items-center gap-1.5">
                            <FileText className="w-3.5 h-3.5 text-emerald-700" />
                            <span>Public Status History ({bundle?.publicUpdates.length || 0})</span>
                          </div>
                          {bundle && bundle.publicUpdates.length > 0 ? (
                            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                              {bundle.publicUpdates.map((upd) => (
                                <div
                                  key={upd.id}
                                  className="bg-white border border-slate-200 rounded-lg p-2.5 space-y-1"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-[10px] font-bold uppercase text-emerald-800">
                                      {upd.status_at_update}
                                    </span>
                                    <span className="text-[10px] font-mono text-slate-400">
                                      {new Date(upd.created_at).toLocaleString()}
                                    </span>
                                  </div>
                                  <p className="text-[11px] text-slate-700 leading-relaxed">
                                    {upd.message}
                                  </p>
                                  <div className="text-[10px] text-slate-400">
                                    By {upd.created_by_name}
                                  </div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="text-[11px] text-slate-500">
                              No public status updates recorded yet.
                            </p>
                          )}
                        </div>

                        {/* Column 2: Internal Notes History */}
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                          <div className="font-bold text-slate-900 flex items-center gap-1.5">
                            <Lock className="w-3.5 h-3.5 text-amber-700" />
                            <span>Internal Admin Notes ({bundle?.internalNotes.length || 0})</span>
                          </div>
                          {bundle && bundle.internalNotes.length > 0 ? (
                            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                              {bundle.internalNotes.map((note) => (
                                <div
                                  key={note.id}
                                  className="bg-amber-50/70 border border-amber-200 rounded-lg p-2.5 space-y-1"
                                >
                                  <div className="flex items-center justify-between gap-2 text-[10px] text-amber-900">
                                    <span className="font-bold">{note.created_by_name}</span>
                                    <span className="font-mono">
                                      {new Date(note.created_at).toLocaleString()}
                                    </span>
                                  </div>
                                  <p className="text-[11px] text-slate-800 leading-relaxed whitespace-pre-wrap">
                                    {note.note}
                                  </p>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="text-[11px] text-slate-500">
                              No internal administrative notes yet.
                            </p>
                          )}
                        </div>

                        {/* Column 3: SMS Delivery Log & Retry Controls */}
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                          <div className="font-bold text-slate-900 flex items-center gap-1.5">
                            <MessageSquare className="w-3.5 h-3.5 text-sky-700" />
                            <span>mNotify SMS Log ({bundle?.smsLogs.length || 0})</span>
                          </div>
                          {bundle && bundle.smsLogs.length > 0 ? (
                            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                              {bundle.smsLogs.map((log) => {
                                const isRetryingThis = retryingSmsKey === log.id;
                                return (
                                  <div
                                    key={log.id}
                                    className="bg-white border border-slate-200 rounded-lg p-2.5 space-y-1.5"
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-[10px] font-bold uppercase text-slate-700">
                                        {log.notification_type.replace('_', ' ')}
                                      </span>
                                      <span
                                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                          SMS_STATUS_CLASSES[log.status]
                                        }`}
                                      >
                                        {log.status.toUpperCase()}
                                      </span>
                                    </div>
                                    <p className="text-[11px] text-slate-600 leading-snug line-clamp-3">
                                      {log.message_body}
                                    </p>
                                    <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400">
                                      <span>
                                        {log.attempts} attempt(s) ·{' '}
                                        {new Date(log.sent_at || log.updated_at).toLocaleString()}
                                      </span>
                                      {canPublishOrDelete && log.status === 'failed' && (
                                        <button
                                          type="button"
                                          disabled={isRetryingThis}
                                          onClick={() => handleRetrySms(item, log.id)}
                                          className="px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-200 rounded font-sans font-bold text-[10px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                        >
                                          {isRetryingThis ? (
                                            <Loader2 className="w-3 h-3 animate-spin" />
                                          ) : (
                                            <RotateCcw className="w-3 h-3" />
                                          )}
                                          <span>Retry SMS</span>
                                        </button>
                                      )}
                                    </div>
                                    {log.error_message && (
                                      <div className="text-[10px] text-rose-700 font-medium">
                                        {log.error_message}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div className="space-y-1.5 text-[11px] text-slate-600">
                              <div>
                                Ack Status: <strong>{item.sms_status}</strong> ({item.sms_attempts}{' '}
                                attempt(s))
                              </div>
                              {item.sms_error && (
                                <div className="text-rose-700 font-medium">{item.sms_error}</div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        isOpen={Boolean(deleteTarget)}
        title="Delete Contact Enquiry"
        message={
          deleteTarget
            ? `Permanently delete enquiry ${deleteTarget.tracking_id || deleteTarget.ticket_reference} from ${deleteTarget.full_name}? This cannot be undone.`
            : ''
        }
        confirmLabel="Delete Enquiry"
        variant="danger"
        busy={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => !deleting && setDeleteTarget(null)}
      />
    </div>
  );
};
