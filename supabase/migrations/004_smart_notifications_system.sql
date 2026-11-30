-- VyapaarVoice Part 14 Migration:
-- Smart Notification & Alert System: persistent notifications, user preferences, and multi-device push metadata.

CREATE TABLE IF NOT EXISTS public.app_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_key TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'system',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  related_record_id TEXT,
  related_record_type TEXT,
  target_module TEXT NOT NULL DEFAULT 'overview',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal', 'low')),
  is_read BOOLEAN NOT NULL DEFAULT false,
  read_at TIMESTAMPTZ,
  delivery_status TEXT NOT NULL DEFAULT 'in_app' CHECK (delivery_status IN ('in_app', 'push_sent', 'push_failed')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, user_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_app_notifications_inbox
  ON public.app_notifications(business_id, user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_notifications_created
  ON public.app_notifications(business_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.notification_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  onboarding_status TEXT NOT NULL DEFAULT 'pending' CHECK (onboarding_status IN ('pending', 'enabled', 'later')),
  sound_enabled BOOLEAN NOT NULL DEFAULT true,
  volume INTEGER NOT NULL DEFAULT 80 CHECK (volume >= 0 AND volume <= 100),
  sound_categories JSONB NOT NULL DEFAULT '{"orders":true,"payments":true,"reminders":true,"inventory":true}'::jsonb,
  category_toggles JSONB NOT NULL DEFAULT '{"orders":true,"payments":true,"reminders":true,"inventory":true,"sales":true,"expenses":true,"credit":true,"accounting":true,"feedback":true,"ai_insights":true,"system":true}'::jsonb,
  low_stock_threshold_override NUMERIC(12,3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, user_id)
);

ALTER TABLE public.push_subscriptions
  ADD COLUMN IF NOT EXISTS device_label TEXT NOT NULL DEFAULT '';

ALTER TABLE public.push_subscriptions
  ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;

ALTER TABLE public.push_subscriptions
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;

DROP TRIGGER IF EXISTS trg_notification_preferences_updated ON public.notification_preferences;
CREATE TRIGGER trg_notification_preferences_updated
  BEFORE UPDATE ON public.notification_preferences
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.app_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_notifications_user_isolation" ON public.app_notifications;
CREATE POLICY "app_notifications_user_isolation"
  ON public.app_notifications
  FOR ALL
  USING (public.is_business_member(business_id) AND user_id = auth.uid())
  WITH CHECK (public.is_business_member(business_id) AND user_id = auth.uid());

DROP POLICY IF EXISTS "notification_preferences_user_isolation" ON public.notification_preferences;
CREATE POLICY "notification_preferences_user_isolation"
  ON public.notification_preferences
  FOR ALL
  USING (public.is_business_member(business_id) AND user_id = auth.uid())
  WITH CHECK (public.is_business_member(business_id) AND user_id = auth.uid());

GRANT ALL ON public.app_notifications TO service_role;
GRANT ALL ON public.notification_preferences TO service_role;
NOTIFY pgrst, 'reload schema';
