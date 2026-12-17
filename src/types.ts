export interface WorkerEnv extends Env {
  SESSION_SECRET?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  RESEND_API_KEY?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM_NUMBER?: string;
}

export type ResidentRole = 'resident' | 'board' | 'admin';
export type LifecycleStatus = 'active' | 'archived';
export type NotificationPreset = 'essentials' | 'balanced' | 'everything';
export type UpdateCategory = 'urgent' | 'seasonal' | 'community';

export interface ResidentRecord {
  id: string;
  household_id: string;
  full_name: string;
  email: string;
  phone: string;
  role: ResidentRole;
  status: LifecycleStatus;
  show_email: number;
  show_phone: number;
  invited_by_resident_id?: string | null;
  verified_at: string | null;
  archived_at?: string | null;
  archived_by_resident_id?: string | null;
  archived_reason?: string;
  source?: string;
  last_synced_at?: string | null;
  role_updated_at?: string | null;
  role_updated_by_resident_id?: string | null;
}

export interface HouseholdRecord {
  id: string;
  lot_number: string | null;
  street_number: string | null;
  street_name: string;
  address_line: string;
  lat: number | null;
  lng: number | null;
  display_name: string;
  committee_role: string;
  bio_note: string;
  tags_json: string;
  show_in_directory: number;
  show_on_map: number;
  show_phone: number;
  show_email: number;
  status: LifecycleStatus;
  archived_at?: string | null;
  archived_reason?: string;
  privacy_locked: number;
  privacy_override_note?: string;
  privacy_consented_at: string | null;
  source?: string;
  last_synced_at?: string | null;
  updated_at: string;
}

export interface AuditLogRecord {
  id: string;
  created_at: string;
  actor_resident_id: string | null;
  actor_email: string;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string | null;
  target_label: string;
  reason: string;
  metadata_json: string;
  ip_hash: string;
}

export interface NotificationPrefsRecord {
  resident_id: string;
  preset: NotificationPreset;
  email_enabled: number;
  push_enabled: number;
  sms_enabled: number;
  sms_phone: string;
  sms_opted_in_at: string | null;
  quiet_start_hour: number;
  quiet_end_hour: number;
  unsubscribe_token: string;
  updated_at: string;
}

export interface UpdateRecord {
  id: string;
  slug: string;
  title: string;
  category: UpdateCategory;
  author_label: string;
  is_official: number;
  ai_assisted: number;
  audio_url: string | null;
  audio_duration: string | null;
  audio_bytes?: number | null;
  summary: string;
  body_paragraphs_json: string;
  published_at: string;
  published_by_resident_id: string | null;
  notified_email_count: number;
  notified_push_count: number;
  notified_sms_count: number;
}
