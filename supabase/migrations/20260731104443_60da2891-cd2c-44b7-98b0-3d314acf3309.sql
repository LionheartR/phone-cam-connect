CREATE TABLE public.camera_sessions (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'waiting',
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now() + interval '15 minutes'
);

CREATE INDEX camera_sessions_code_idx ON public.camera_sessions (code);

GRANT SELECT, INSERT, UPDATE ON public.camera_sessions TO anon;
GRANT SELECT, INSERT, UPDATE ON public.camera_sessions TO authenticated;
GRANT ALL ON public.camera_sessions TO service_role;

ALTER TABLE public.camera_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can create a pairing session"
  ON public.camera_sessions FOR INSERT TO anon, authenticated
  WITH CHECK (expires_at > now() AND expires_at < now() + interval '1 hour');

CREATE POLICY "Anyone can read a live pairing session"
  ON public.camera_sessions FOR SELECT TO anon, authenticated
  USING (expires_at > now());

CREATE POLICY "Anyone can update a live pairing session"
  ON public.camera_sessions FOR UPDATE TO anon, authenticated
  USING (expires_at > now())
  WITH CHECK (expires_at > now());