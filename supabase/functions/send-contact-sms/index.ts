// @ts-nocheck
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const MNOTIFY_QUICK_SMS_ENDPOINT = 'https://api.mnotify.com/api/sms/quick';
const SENDER_ID = 'ABCMA';
const MAX_RECORD_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours for public initial ack
const DEFAULT_PORTAL_ORIGIN = 'https://abcma.gov.gh';
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'https://abcma.gov.gh',
  'https://www.abcma.gov.gh',
];

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  const cleanOrigin = normalizeOrigin(origin);

  const extra = (Deno.env.get('ALLOWED_ORIGINS') || '')
    .split(',')
    .map((o) => normalizeOrigin(o))
    .filter(Boolean);

  if (DEFAULT_ALLOWED_ORIGINS.includes(cleanOrigin) || extra.includes(cleanOrigin)) {
    return true;
  }

  try {
    const parsed = new URL(cleanOrigin);
    const host = parsed.hostname.toLowerCase();

    if (parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) {
      return true;
    }

    if (parsed.protocol !== 'https:') return false;

    if (host.endsWith('.vercel.app')) return true;
    if (/^ais-(dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/i.test(host)) return true;
    if (host === 'abcma.gov.gh' || host.endsWith('.abcma.gov.gh')) return true;
  } catch {
    return false;
  }

  return false;
}

function resolveSafeTrackUrl(rawWebsiteUrl: unknown, reqOrigin: string | null): string {
  const configuredSiteUrl = (Deno.env.get('PUBLIC_WEBSITE_URL') || '').trim();
  const candidates = [
    typeof rawWebsiteUrl === 'string' ? rawWebsiteUrl.trim() : '',
    reqOrigin || '',
    configuredSiteUrl,
    DEFAULT_PORTAL_ORIGIN,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      const baseOrigin = normalizeOrigin(parsed.origin);
      if (isAllowedOrigin(baseOrigin)) {
        return `${baseOrigin}/track`;
      }
    } catch {
      // Ignore malformed candidate
    }
  }

  return `${DEFAULT_PORTAL_ORIGIN}/track`;
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-supabase-api-version',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
  };

  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = normalizeOrigin(origin);
  }

  return headers;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders,
  });
}

function normalizeGhanaPhoneForMnotify(rawPhone: string): {
  valid: boolean;
  normalized: string | null;
  error?: string;
} {
  const compact = (rawPhone || '').replace(/[\s().-]/g, '').trim();
  if (!compact) {
    return { valid: false, normalized: null, error: 'Phone number is required.' };
  }

  let localNineDigits = '';
  if (compact.startsWith('+233')) {
    localNineDigits = compact.slice(4);
  } else if (compact.startsWith('00233')) {
    localNineDigits = compact.slice(5);
  } else if (compact.startsWith('233') && compact.length === 12) {
    localNineDigits = compact.slice(3);
  } else if (compact.startsWith('0') && compact.length === 10) {
    localNineDigits = compact.slice(1);
  } else {
    return {
      valid: false,
      normalized: null,
      error: 'Phone number does not match a supported Ghanaian mobile format.',
    };
  }

  if (!/^(2[0345678]|5[0345679])\d{7}$/.test(localNineDigits)) {
    return {
      valid: false,
      normalized: null,
      error: 'Phone number must be a valid Ghanaian mobile number.',
    };
  }

  return {
    valid: true,
    normalized: `0${localNineDigits}`,
  };
}

function sanitizeSmsSnippet(rawText: string, maxLen = 220): string {
  return (rawText || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .slice(0, maxLen);
}

function maskPhone(phone: string): string {
  if (!phone || phone.length < 6) return '***';
  return `${phone.slice(0, 3)}****${phone.slice(-3)}`;
}

function scrubSecrets(text: string, apiKey?: string): string {
  let cleaned = (text || '').replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
  if (apiKey && apiKey.length >= 6) {
    cleaned = cleaned.split(apiKey).join('[REDACTED]');
  }
  return cleaned.slice(0, 350);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function getClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return (
    req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-real-ip') ||
    'unknown'
  );
}

function buildAcknowledgementSms(trackingId: string, websiteUrl: string): string {
  return `ABCMA: Your official enquiry has been successfully received. Your Tracking ID is ${trackingId}. Keep this ID safe to check your enquiry progress on our website: ${websiteUrl}. Thank you.`;
}

function buildStatusUpdateSms(
  trackingId: string,
  statusLabel: string,
  publicUpdateMessage: string,
  websiteUrl: string
): string {
  const snippet = sanitizeSmsSnippet(publicUpdateMessage, 220);
  if (snippet) {
    return `ABCMA UPDATE: Your enquiry ${trackingId} is now ${statusLabel}. Update: ${snippet}. Track your enquiry at ${websiteUrl}. Thank you.`;
  }
  return `ABCMA UPDATE: Your enquiry ${trackingId} is now ${statusLabel}. Track your enquiry at ${websiteUrl}. Thank you.`;
}

async function dispatchMnotifySms(params: {
  apiKey: string;
  recipientPhone: string;
  message: string;
}): Promise<{
  ok: boolean;
  providerId: string | null;
  errorReason: string | null;
  httpStatus?: number;
  mnotifyCode?: string;
}> {
  try {
    const endpointUrl = `${MNOTIFY_QUICK_SMS_ENDPOINT}?key=${encodeURIComponent(params.apiKey)}`;
    const mnotifyRes = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        recipient: [params.recipientPhone],
        sender: SENDER_ID,
        message: params.message,
        is_schedule: false,
        schedule_date: '',
      }),
      signal: AbortSignal.timeout(12000),
    });

    const rawResponseText = await mnotifyRes.text();
    let mnotifyJson: Record<string, unknown> | null = null;
    try {
      mnotifyJson = rawResponseText
        ? (JSON.parse(rawResponseText) as Record<string, unknown>)
        : null;
    } catch {
      mnotifyJson = null;
    }

    const acceptedByMnotify =
      mnotifyRes.ok &&
      mnotifyJson?.status === 'success' &&
      String(mnotifyJson?.code ?? '') === '2000';

    if (!acceptedByMnotify) {
      const upstreamDetail =
        typeof mnotifyJson?.message === 'string' && mnotifyJson.message.trim()
          ? mnotifyJson.message.trim()
          : rawResponseText.trim()
            ? rawResponseText.trim()
            : `mNotify rejected SMS (HTTP ${mnotifyRes.status})`;

      return {
        ok: false,
        providerId: null,
        errorReason: scrubSecrets(upstreamDetail, params.apiKey),
        httpStatus: mnotifyRes.status,
        mnotifyCode: mnotifyJson?.code !== undefined ? String(mnotifyJson.code) : undefined,
      };
    }

    const summaryObj = (mnotifyJson?.summary || {}) as Record<string, unknown>;
    const providerId = typeof summaryObj._id === 'string' && summaryObj._id ? summaryObj._id : null;

    return {
      ok: true,
      providerId,
      errorReason: null,
      httpStatus: mnotifyRes.status,
      mnotifyCode: '2000',
    };
  } catch (err) {
    return {
      ok: false,
      providerId: null,
      errorReason: scrubSecrets(
        err instanceof Error ? err.message : 'Network error calling mNotify gateway.',
        params.apiKey
      ),
    };
  }
}

async function authorizeAdminCaller(
  req: Request,
  adminClient: any
): Promise<{
  authorized: boolean;
  statusCode: number;
  adminId?: string;
  error?: string;
}> {
  const authHeader = req.headers.get('authorization') || req.headers.get('Authorization') || '';
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return { authorized: false, statusCode: 401, error: 'Administrator authentication required.' };
  }

  const jwt = authHeader.slice(7).trim();
  if (!jwt) {
    return { authorized: false, statusCode: 401, error: 'Missing bearer token.' };
  }

  const { data: userData, error: userErr } = await adminClient.auth.getUser(jwt);
  if (userErr || !userData?.user?.id) {
    return { authorized: false, statusCode: 401, error: 'Invalid or expired administrator session.' };
  }

  const userId = userData.user.id;
  const { data: profile, error: profileErr } = await adminClient
    .from('admin_profiles')
    .select('id, is_active, role:admin_roles(slug)')
    .eq('id', userId)
    .maybeSingle();

  if (profileErr || !profile || !profile.is_active) {
    return { authorized: false, statusCode: 403, error: 'Active administrator profile required.' };
  }

  const roleObj = Array.isArray(profile.role) ? profile.role[0] : profile.role;
  const roleSlug = roleObj?.slug;
  if (roleSlug !== 'super_admin' && roleSlug !== 'content_admin') {
    return {
      authorized: false,
      statusCode: 403,
      error: 'Insufficient privileges to send enquiry SMS updates.',
    };
  }

  return { authorized: true, statusCode: 200, adminId: profile.id };
}

async function recordSmsLogSafely(
  adminClient: any,
  entry: {
    enquiry_id: string;
    update_id?: string | null;
    notification_type: 'acknowledgement' | 'status_update' | 'retry';
    idempotency_key: string;
    recipient_phone: string;
    message_body: string;
    status: 'pending' | 'processing' | 'sent' | 'failed';
    provider_id?: string | null;
    error_message?: string | null;
    triggered_by?: string | null;
    attempts?: number;
    sent_at?: string | null;
  }
): Promise<string | null> {
  try {
    const { data, error } = await adminClient
      .from('enquiry_sms_logs')
      .upsert(entry, { onConflict: 'idempotency_key' })
      .select('id')
      .maybeSingle();

    if (error) {
      return null;
    }
    return data?.id || null;
  } catch {
    return null;
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  const corsHeaders = buildCorsHeaders(origin);

  if (origin && !isAllowedOrigin(origin)) {
    return new Response(JSON.stringify({ ok: false, error: 'Origin not permitted.' }), {
      status: 403,
      headers: {
        'Content-Type': 'application/json',
        Vary: 'Origin',
      },
    });
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse(405, { ok: false, error: 'Method not allowed.' }, corsHeaders);
  }

  const supabaseUrl = (Deno.env.get('SUPABASE_URL') || '').trim();
  const serviceRoleKey = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  const mnotifyApiKey = (Deno.env.get('MNOTIFY_API_KEY') || '').trim();

  if (!supabaseUrl || !serviceRoleKey) {
    console.error('[send-contact-sms] Missing Supabase server environment variables.');
    return jsonResponse(
      500,
      { ok: false, smsStatus: 'failed', error: 'SMS service configuration incomplete.' },
      corsHeaders
    );
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { ok: false, error: 'Invalid JSON request body.' }, corsHeaders);
  }

  const actionType =
    typeof payload.type === 'string' && payload.type.trim()
      ? payload.type.trim().toLowerCase()
      : 'acknowledgement';

  if (!['acknowledgement', 'status_update', 'retry'].includes(actionType)) {
    return jsonResponse(400, { ok: false, error: 'Unsupported SMS notification type.' }, corsHeaders);
  }

  const rawContactId =
    typeof payload.contactId === 'string'
      ? payload.contactId.trim()
      : typeof payload.contact_id === 'string'
        ? payload.contact_id.trim()
        : '';

  const rawUpdateId =
    typeof payload.updateId === 'string'
      ? payload.updateId.trim()
      : typeof payload.update_id === 'string'
        ? payload.update_id.trim()
        : '';

  const rawSmsLogId =
    typeof payload.smsLogId === 'string'
      ? payload.smsLogId.trim()
      : typeof payload.sms_log_id === 'string'
        ? payload.sms_log_id.trim()
        : '';

  const trackUrl = resolveSafeTrackUrl(payload.websiteUrl, origin);

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // =========================================================================
  // MODE A: ADMIN STATUS UPDATE SMS (ADMIN JWT REQUIRED — PUBLIC UPDATES ONLY)
  // =========================================================================
  if (actionType === 'status_update') {
    const authCheck = await authorizeAdminCaller(req, adminClient);
    if (!authCheck.authorized) {
      return jsonResponse(
        authCheck.statusCode,
        { ok: false, error: authCheck.error },
        corsHeaders
      );
    }

    if (!UUID_REGEX.test(rawContactId) || !UUID_REGEX.test(rawUpdateId)) {
      return jsonResponse(
        400,
        { ok: false, error: 'Valid contactId and updateId are required.' },
        corsHeaders
      );
    }

    const { data: contactRow, error: contactErr } = await adminClient
      .from('contact_messages')
      .select('id, tracking_id, ticket_reference, phone_number, normalized_phone, inquiry_status')
      .eq('id', rawContactId)
      .maybeSingle();

    if (contactErr || !contactRow) {
      return jsonResponse(404, { ok: false, error: 'Enquiry record not found.' }, corsHeaders);
    }

    // Fetch strictly from enquiry_public_updates (NEVER enquiry_internal_notes)
    const { data: publicUpdate, error: updateErr } = await adminClient
      .from('enquiry_public_updates')
      .select('id, enquiry_id, status_at_update, message, created_at')
      .eq('id', rawUpdateId)
      .eq('enquiry_id', rawContactId)
      .maybeSingle();

    if (updateErr || !publicUpdate) {
      return jsonResponse(
        404,
        { ok: false, error: 'Public enquiry update record not found.' },
        corsHeaders
      );
    }

    const trackingId = contactRow.tracking_id || contactRow.ticket_reference;
    const phoneCheck = normalizeGhanaPhoneForMnotify(
      contactRow.normalized_phone || contactRow.phone_number || ''
    );
    const idempotencyKey = `status_update:${rawContactId}:${rawUpdateId}`;

    // Deduplicate against enquiry_sms_logs
    const { data: existingLog } = await adminClient
      .from('enquiry_sms_logs')
      .select('id, status, sent_at')
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();

    if (existingLog?.status === 'sent') {
      return jsonResponse(
        200,
        {
          ok: true,
          alreadySent: true,
          smsStatus: 'sent',
          smsLogId: existingLog.id,
          sentAt: existingLog.sent_at,
          message: 'Status update SMS was already dispatched for this update.',
        },
        corsHeaders
      );
    }

    if (existingLog?.status === 'processing') {
      return jsonResponse(
        409,
        { ok: false, smsStatus: 'processing', error: 'Status update SMS is already in progress.' },
        corsHeaders
      );
    }

    const smsBody = buildStatusUpdateSms(
      trackingId,
      publicUpdate.status_at_update || contactRow.inquiry_status,
      publicUpdate.message || '',
      trackUrl
    );

    if (!phoneCheck.valid || !phoneCheck.normalized) {
      const logId = await recordSmsLogSafely(adminClient, {
        enquiry_id: rawContactId,
        update_id: rawUpdateId,
        notification_type: 'status_update',
        idempotency_key: idempotencyKey,
        recipient_phone: contactRow.phone_number || '',
        message_body: smsBody,
        status: 'failed',
        error_message: phoneCheck.error || 'Invalid Ghanaian mobile number.',
        triggered_by: authCheck.adminId || null,
        attempts: 1,
      });

      return jsonResponse(
        200,
        {
          ok: false,
          smsStatus: 'failed',
          smsLogId: logId,
          error: phoneCheck.error || 'Invalid recipient phone number.',
        },
        corsHeaders
      );
    }

    const normalizedPhone = phoneCheck.normalized;

    if (!mnotifyApiKey) {
      const missingKeyErr = 'MNOTIFY_API_KEY secret is not configured on the server.';
      const logId = await recordSmsLogSafely(adminClient, {
        enquiry_id: rawContactId,
        update_id: rawUpdateId,
        notification_type: 'status_update',
        idempotency_key: idempotencyKey,
        recipient_phone: normalizedPhone,
        message_body: smsBody,
        status: 'failed',
        error_message: missingKeyErr,
        triggered_by: authCheck.adminId || null,
        attempts: 1,
      });

      return jsonResponse(
        200,
        { ok: false, smsStatus: 'failed', smsLogId: logId, error: 'SMS gateway is not configured.' },
        corsHeaders
      );
    }

    const processingLogId = await recordSmsLogSafely(adminClient, {
      enquiry_id: rawContactId,
      update_id: rawUpdateId,
      notification_type: 'status_update',
      idempotency_key: idempotencyKey,
      recipient_phone: normalizedPhone,
      message_body: smsBody,
      status: 'processing',
      triggered_by: authCheck.adminId || null,
      attempts: 1,
    });

    const result = await dispatchMnotifySms({
      apiKey: mnotifyApiKey,
      recipientPhone: normalizedPhone,
      message: smsBody,
    });

    const sentAt = result.ok ? new Date().toISOString() : null;

    await recordSmsLogSafely(adminClient, {
      enquiry_id: rawContactId,
      update_id: rawUpdateId,
      notification_type: 'status_update',
      idempotency_key: idempotencyKey,
      recipient_phone: normalizedPhone,
      message_body: smsBody,
      status: result.ok ? 'sent' : 'failed',
      provider_id: result.providerId,
      error_message: result.errorReason,
      triggered_by: authCheck.adminId || null,
      attempts: 1,
      sent_at: sentAt,
    });

    if (!result.ok) {
      console.error('[send-contact-sms] Status update SMS failed:', {
        contactId: rawContactId,
        updateId: rawUpdateId,
        maskedPhone: maskPhone(normalizedPhone),
        reason: result.errorReason,
      });

      return jsonResponse(
        200,
        {
          ok: false,
          smsStatus: 'failed',
          smsLogId: processingLogId,
          error: 'Status update saved, but SMS notification could not be delivered.',
        },
        corsHeaders
      );
    }

    return jsonResponse(
      200,
      {
        ok: true,
        smsStatus: 'sent',
        smsLogId: processingLogId,
        sentAt,
        message: 'Status update SMS sent successfully.',
      },
      corsHeaders
    );
  }

  // =========================================================================
  // MODE B: ADMIN SMS RETRY (ADMIN JWT REQUIRED — NO DUPLICATE SENDS)
  // =========================================================================
  if (actionType === 'retry') {
    const authCheck = await authorizeAdminCaller(req, adminClient);
    if (!authCheck.authorized) {
      return jsonResponse(
        authCheck.statusCode,
        { ok: false, error: authCheck.error },
        corsHeaders
      );
    }

    if (!mnotifyApiKey) {
      return jsonResponse(
        200,
        { ok: false, smsStatus: 'failed', error: 'SMS gateway is not configured.' },
        corsHeaders
      );
    }

    // B1: Retry specific failed enquiry_sms_logs row
    if (UUID_REGEX.test(rawSmsLogId)) {
      const { data: claimedLogRows, error: claimLogErr } = await adminClient.rpc(
        'claim_retry_sms_log',
        { p_sms_log_id: rawSmsLogId }
      );

      if (claimLogErr) {
        return jsonResponse(
          500,
          { ok: false, smsStatus: 'failed', error: 'Unable to claim SMS retry job.' },
          corsHeaders
        );
      }

      if (!Array.isArray(claimedLogRows) || claimedLogRows.length === 0) {
        return jsonResponse(
          409,
          { ok: false, error: 'SMS log is already sent, processing, or not found.' },
          corsHeaders
        );
      }

      const logRow = claimedLogRows[0];
      const { data: contactRow } = await adminClient
        .from('contact_messages')
        .select('id, tracking_id, ticket_reference, phone_number, normalized_phone, inquiry_status')
        .eq('id', logRow.enquiry_id)
        .maybeSingle();

      if (!contactRow) {
        return jsonResponse(404, { ok: false, error: 'Enquiry record not found.' }, corsHeaders);
      }

      const trackingId = contactRow.tracking_id || contactRow.ticket_reference;
      const phoneCheck = normalizeGhanaPhoneForMnotify(
        contactRow.normalized_phone || contactRow.phone_number || logRow.recipient_phone
      );

      if (!phoneCheck.valid || !phoneCheck.normalized) {
        await adminClient
          .from('enquiry_sms_logs')
          .update({
            status: 'failed',
            error_message: phoneCheck.error || 'Invalid Ghanaian mobile number.',
          })
          .eq('id', rawSmsLogId);

        return jsonResponse(
          200,
          { ok: false, smsStatus: 'failed', error: phoneCheck.error || 'Invalid phone number.' },
          corsHeaders
        );
      }

      const normalizedPhone = phoneCheck.normalized;

      // Always reconstruct trusted server-side SMS body from database records
      let smsMessage = buildAcknowledgementSms(trackingId, trackUrl);
      if (logRow.update_id) {
        const { data: pubUpd } = await adminClient
          .from('enquiry_public_updates')
          .select('status_at_update, message')
          .eq('id', logRow.update_id)
          .eq('enquiry_id', contactRow.id)
          .maybeSingle();

        if (pubUpd) {
          smsMessage = buildStatusUpdateSms(
            trackingId,
            pubUpd.status_at_update || contactRow.inquiry_status,
            pubUpd.message || '',
            trackUrl
          );
        }
      }

      const result = await dispatchMnotifySms({
        apiKey: mnotifyApiKey,
        recipientPhone: normalizedPhone,
        message: smsMessage,
      });

      const sentAt = result.ok ? new Date().toISOString() : null;

      await adminClient
        .from('enquiry_sms_logs')
        .update({
          status: result.ok ? 'sent' : 'failed',
          recipient_phone: normalizedPhone,
          message_body: smsMessage,
          provider_id: result.providerId,
          error_message: result.errorReason,
          sent_at: sentAt,
          triggered_by: authCheck.adminId || null,
        })
        .eq('id', rawSmsLogId);

      if (logRow.notification_type === 'acknowledgement') {
        await adminClient
          .from('contact_messages')
          .update({
            sms_status: result.ok ? 'sent' : 'failed',
            sms_sent_at: sentAt,
            sms_error: result.errorReason,
            sms_provider_id: result.providerId,
            normalized_phone: normalizedPhone,
          })
          .eq('id', contactRow.id);
      }

      return jsonResponse(
        200,
        {
          ok: result.ok,
          smsStatus: result.ok ? 'sent' : 'failed',
          smsLogId: rawSmsLogId,
          sentAt,
          message: result.ok
            ? 'SMS retry delivered successfully.'
            : 'SMS retry attempt failed. See delivery log for details.',
        },
        corsHeaders
      );
    }

    // B2: Retry failed initial acknowledgement SMS by contactId
    if (!UUID_REGEX.test(rawContactId)) {
      return jsonResponse(400, { ok: false, error: 'Valid contactId or smsLogId is required.' }, corsHeaders);
    }

    const { data: claimedRows, error: claimErr } = await adminClient.rpc(
      'claim_retry_contact_sms',
      { p_contact_id: rawContactId }
    );

    if (claimErr) {
      return jsonResponse(
        500,
        { ok: false, smsStatus: 'failed', error: 'Unable to claim enquiry SMS retry.' },
        corsHeaders
      );
    }

    if (!Array.isArray(claimedRows) || claimedRows.length === 0) {
      return jsonResponse(
        409,
        { ok: false, error: 'Enquiry acknowledgement SMS is already sent or currently processing.' },
        corsHeaders
      );
    }

    const contactRow = claimedRows[0];
    const trackingId = contactRow.tracking_id;
    const phoneCheck = normalizeGhanaPhoneForMnotify(
      contactRow.normalized_phone || contactRow.phone_number || ''
    );

    if (!phoneCheck.valid || !phoneCheck.normalized) {
      const errMsg = phoneCheck.error || 'Invalid Ghanaian mobile number.';
      await adminClient
        .from('contact_messages')
        .update({ sms_status: 'failed', sms_error: errMsg })
        .eq('id', rawContactId);

      return jsonResponse(200, { ok: false, smsStatus: 'failed', error: errMsg }, corsHeaders);
    }

    const normalizedPhone = phoneCheck.normalized;
    const smsMessage = buildAcknowledgementSms(trackingId, trackUrl);
    const result = await dispatchMnotifySms({
      apiKey: mnotifyApiKey,
      recipientPhone: normalizedPhone,
      message: smsMessage,
    });

    const sentAt = result.ok ? new Date().toISOString() : null;

    await adminClient
      .from('contact_messages')
      .update({
        sms_status: result.ok ? 'sent' : 'failed',
        sms_sent_at: sentAt,
        sms_error: result.errorReason,
        sms_provider_id: result.providerId,
        normalized_phone: normalizedPhone,
      })
      .eq('id', rawContactId)
      .eq('sms_status', 'processing');

    await recordSmsLogSafely(adminClient, {
      enquiry_id: rawContactId,
      notification_type: 'retry',
      idempotency_key: `retry:ack:${rawContactId}:${contactRow.sms_attempts}`,
      recipient_phone: normalizedPhone,
      message_body: smsMessage,
      status: result.ok ? 'sent' : 'failed',
      provider_id: result.providerId,
      error_message: result.errorReason,
      triggered_by: authCheck.adminId || null,
      attempts: contactRow.sms_attempts || 1,
      sent_at: sentAt,
    });

    return jsonResponse(
      200,
      {
        ok: result.ok,
        smsStatus: result.ok ? 'sent' : 'failed',
        sentAt,
        trackingId,
        message: result.ok
          ? 'Acknowledgement SMS retry sent successfully.'
          : 'Acknowledgement SMS retry failed.',
      },
      corsHeaders
    );
  }

  // =========================================================================
  // MODE C: PUBLIC INITIAL ACKNOWLEDGEMENT SMS (ON NEW ENQUIRY SUBMISSION)
  // =========================================================================
  if (!UUID_REGEX.test(rawContactId)) {
    return jsonResponse(400, { ok: false, error: 'Invalid contact record ID.' }, corsHeaders);
  }

  const { data: contactRow, error: fetchError } = await adminClient
    .from('contact_messages')
    .select('id, ticket_reference, tracking_id, full_name, phone_number, sms_status, sms_sent_at, created_at')
    .eq('id', rawContactId)
    .maybeSingle();

  if (fetchError) {
    console.error('[send-contact-sms] Database read failed:', { contactId: rawContactId });
    return jsonResponse(
      500,
      { ok: false, smsStatus: 'failed', error: 'Unable to retrieve enquiry record.' },
      corsHeaders
    );
  }

  if (!contactRow) {
    return jsonResponse(404, { ok: false, error: 'Contact enquiry record not found.' }, corsHeaders);
  }

  const trackingId = contactRow.tracking_id || contactRow.ticket_reference;

  if (contactRow.sms_status === 'sent') {
    return jsonResponse(
      200,
      {
        ok: true,
        alreadySent: true,
        smsStatus: 'sent',
        trackingId,
        sentAt: contactRow.sms_sent_at,
        message: 'Confirmation SMS was already sent for this enquiry.',
      },
      corsHeaders
    );
  }

  if (contactRow.sms_status === 'processing') {
    return jsonResponse(
      409,
      {
        ok: false,
        smsStatus: 'processing',
        trackingId,
        error: 'Confirmation SMS is currently being processed.',
      },
      corsHeaders
    );
  }

  if (contactRow.sms_status === 'failed') {
    return jsonResponse(
      200,
      {
        ok: false,
        smsStatus: 'failed',
        trackingId,
        error: 'Confirmation SMS could not be delivered.',
      },
      corsHeaders
    );
  }

  const createdMs = new Date(contactRow.created_at).getTime();
  if (!Number.isNaN(createdMs) && Date.now() - createdMs > MAX_RECORD_AGE_MS) {
    await adminClient
      .from('contact_messages')
      .update({
        sms_status: 'failed',
        sms_error: 'Enquiry window expired before SMS dispatch.',
      })
      .eq('id', rawContactId)
      .eq('sms_status', 'pending');

    return jsonResponse(
      400,
      { ok: false, smsStatus: 'failed', trackingId, error: 'Enquiry SMS window expired.' },
      corsHeaders
    );
  }

  const phoneCheck = normalizeGhanaPhoneForMnotify(contactRow.phone_number || '');
  const cleanName = sanitizeSmsSnippet(contactRow.full_name || '', 60);

  if (cleanName.length < 2 || !phoneCheck.valid || !phoneCheck.normalized) {
    const validationErr =
      cleanName.length < 2
        ? 'Invalid visitor name on enquiry record.'
        : phoneCheck.error || 'Invalid Ghanaian mobile number.';

    await adminClient
      .from('contact_messages')
      .update({
        sms_status: 'failed',
        sms_error: validationErr,
      })
      .eq('id', rawContactId)
      .eq('sms_status', 'pending');

    return jsonResponse(
      200,
      { ok: false, smsStatus: 'failed', trackingId, error: validationErr },
      corsHeaders
    );
  }

  const normalizedPhone = phoneCheck.normalized;

  const ipHash = await sha256Hex(getClientIp(req));
  const phoneHash = await sha256Hex(normalizedPhone);

  const { data: rateData, error: rateErr } = await adminClient.rpc(
    'check_and_increment_sms_rate_limit',
    {
      p_ip_hash: ipHash,
      p_phone_hash: phoneHash,
      p_max_per_ip: 5,
      p_max_per_phone: 3,
      p_window_minutes: 15,
    }
  );

  if (!rateErr && rateData && rateData.allowed === false) {
    const rateMsg = 'SMS rate limit reached. Please try again later.';
    await adminClient
      .from('contact_messages')
      .update({
        sms_status: 'failed',
        sms_error: rateMsg,
        normalized_phone: normalizedPhone,
      })
      .eq('id', rawContactId)
      .eq('sms_status', 'pending');

    return jsonResponse(
      429,
      { ok: false, smsStatus: 'failed', trackingId, error: rateMsg },
      corsHeaders
    );
  }

  const { data: claimedRows, error: claimError } = await adminClient.rpc(
    'claim_contact_sms',
    { p_contact_id: rawContactId }
  );

  if (claimError) {
    console.error('[send-contact-sms] Atomic claim error:', { contactId: rawContactId });
    return jsonResponse(
      500,
      { ok: false, smsStatus: 'failed', trackingId, error: 'Unable to lock SMS delivery job.' },
      corsHeaders
    );
  }

  if (!Array.isArray(claimedRows) || claimedRows.length === 0) {
    const { data: latest } = await adminClient
      .from('contact_messages')
      .select('sms_status, sms_sent_at')
      .eq('id', rawContactId)
      .maybeSingle();

    if (latest?.sms_status === 'sent') {
      return jsonResponse(
        200,
        { ok: true, alreadySent: true, smsStatus: 'sent', trackingId, sentAt: latest.sms_sent_at },
        corsHeaders
      );
    }

    return jsonResponse(
      409,
      {
        ok: false,
        smsStatus: latest?.sms_status || 'processing',
        trackingId,
        error: 'Duplicate SMS request ignored.',
      },
      corsHeaders
    );
  }

  const claimedTrackingId = claimedRows[0]?.tracking_id || trackingId;
  const smsMessage = buildAcknowledgementSms(claimedTrackingId, trackUrl);
  const ackKey = `ack:${rawContactId}`;

  if (!mnotifyApiKey) {
    const missingKeyErr = 'MNOTIFY_API_KEY secret is not configured on the server.';
    await adminClient
      .from('contact_messages')
      .update({
        sms_status: 'failed',
        sms_error: missingKeyErr,
        normalized_phone: normalizedPhone,
      })
      .eq('id', rawContactId)
      .eq('sms_status', 'processing');

    await recordSmsLogSafely(adminClient, {
      enquiry_id: rawContactId,
      notification_type: 'acknowledgement',
      idempotency_key: ackKey,
      recipient_phone: normalizedPhone,
      message_body: smsMessage,
      status: 'failed',
      error_message: missingKeyErr,
      attempts: 1,
    });

    return jsonResponse(
      200,
      {
        ok: false,
        smsStatus: 'failed',
        trackingId: claimedTrackingId,
        error: 'SMS gateway is not configured.',
      },
      corsHeaders
    );
  }

  await recordSmsLogSafely(adminClient, {
    enquiry_id: rawContactId,
    notification_type: 'acknowledgement',
    idempotency_key: ackKey,
    recipient_phone: normalizedPhone,
    message_body: smsMessage,
    status: 'processing',
    attempts: 1,
  });

  const result = await dispatchMnotifySms({
    apiKey: mnotifyApiKey,
    recipientPhone: normalizedPhone,
    message: smsMessage,
  });

  const sentAt = result.ok ? new Date().toISOString() : null;

  await adminClient
    .from('contact_messages')
    .update({
      sms_status: result.ok ? 'sent' : 'failed',
      sms_sent_at: sentAt,
      sms_error: result.errorReason,
      normalized_phone: normalizedPhone,
      sms_provider_id: result.providerId,
    })
    .eq('id', rawContactId)
    .eq('sms_status', 'processing');

  await recordSmsLogSafely(adminClient, {
    enquiry_id: rawContactId,
    notification_type: 'acknowledgement',
    idempotency_key: ackKey,
    recipient_phone: normalizedPhone,
    message_body: smsMessage,
    status: result.ok ? 'sent' : 'failed',
    provider_id: result.providerId,
    error_message: result.errorReason,
    attempts: 1,
    sent_at: sentAt,
  });

  if (!result.ok) {
    console.error('[send-contact-sms] Acknowledgement SMS failed:', {
      contactId: rawContactId,
      trackingId: claimedTrackingId,
      maskedPhone: maskPhone(normalizedPhone),
      httpStatus: result.httpStatus,
      code: result.mnotifyCode,
      reason: result.errorReason,
    });

    return jsonResponse(
      200,
      {
        ok: false,
        smsStatus: 'failed',
        trackingId: claimedTrackingId,
        error: 'SMS confirmation could not be delivered.',
      },
      corsHeaders
    );
  }

  console.info('[send-contact-sms] Acknowledgement SMS accepted:', {
    contactId: rawContactId,
    trackingId: claimedTrackingId,
    maskedPhone: maskPhone(normalizedPhone),
    providerId: result.providerId || undefined,
  });

  return jsonResponse(
    200,
    {
      ok: true,
      smsStatus: 'sent',
      trackingId: claimedTrackingId,
      sentAt,
      message: 'Confirmation SMS sent successfully.',
    },
    corsHeaders
  );
});
