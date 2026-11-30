-- VyapaarVoice Part 13 Migration:
-- Adds digital card cover banner, social links (Instagram/Facebook), and product image source attribution.

ALTER TABLE public.business_cards
  ADD COLUMN IF NOT EXISTS cover_image_url TEXT NOT NULL DEFAULT '';

ALTER TABLE public.business_cards
  ADD COLUMN IF NOT EXISTS instagram_url TEXT NOT NULL DEFAULT '';

ALTER TABLE public.business_cards
  ADD COLUMN IF NOT EXISTS facebook_url TEXT NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS image_source TEXT NOT NULL DEFAULT 'placeholder';
