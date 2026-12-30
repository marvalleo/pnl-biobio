-- Actas de asambleas: tabla y almacenamiento privado para militantes activos.
-- Estado: APLICADA a producción (pnl-BD) el 2026-12-30.
--
-- Lectura (fila y archivo): militantes con membership_status = 'activo', solo actas publicadas.
-- Lectura total y escritura: solo super_admin.
-- El bucket es privado: los PDF se abren con enlaces firmados de corta duración.

CREATE TABLE IF NOT EXISTS public.assembly_minutes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  meeting_date date NOT NULL,
  description text NULL CHECK (char_length(description) <= 1000),
  file_path text NOT NULL UNIQUE,
  is_published boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.assembly_minutes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.assembly_minutes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.assembly_minutes TO authenticated;

-- SECURITY DEFINER: lee el estado del llamador sin depender de los permisos de columna de profiles.
CREATE OR REPLACE FUNCTION public.is_active_member()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE auth_id = auth.uid() AND membership_status = 'activo'
  );
$$;

REVOKE ALL ON FUNCTION public.is_active_member() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_member() TO authenticated;

DROP POLICY IF EXISTS "Militantes activos leen actas publicadas" ON public.assembly_minutes;
CREATE POLICY "Militantes activos leen actas publicadas"
  ON public.assembly_minutes FOR SELECT TO authenticated
  USING (
    (SELECT public.is_super_admin())
    OR (is_published AND (SELECT public.is_active_member()))
  );

DROP POLICY IF EXISTS "Super admin crea actas" ON public.assembly_minutes;
CREATE POLICY "Super admin crea actas"
  ON public.assembly_minutes FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_super_admin()));

DROP POLICY IF EXISTS "Super admin edita actas" ON public.assembly_minutes;
CREATE POLICY "Super admin edita actas"
  ON public.assembly_minutes FOR UPDATE TO authenticated
  USING ((SELECT public.is_super_admin()))
  WITH CHECK ((SELECT public.is_super_admin()));

DROP POLICY IF EXISTS "Super admin elimina actas" ON public.assembly_minutes;
CREATE POLICY "Super admin elimina actas"
  ON public.assembly_minutes FOR DELETE TO authenticated
  USING ((SELECT public.is_super_admin()));

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('actas', 'actas', false, 20971520, ARRAY['application/pdf'])
ON CONFLICT (id) DO UPDATE
  SET public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

-- El EXISTS pasa por la RLS de assembly_minutes: un borrador no expone su archivo
-- aunque el militante conozca la ruta.
DROP POLICY IF EXISTS "Lectura de archivos de actas" ON storage.objects;
CREATE POLICY "Lectura de archivos de actas"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'actas'
    AND (
      (SELECT public.is_super_admin())
      OR EXISTS (SELECT 1 FROM public.assembly_minutes m WHERE m.file_path = objects.name)
    )
  );

DROP POLICY IF EXISTS "Super admin sube actas" ON storage.objects;
CREATE POLICY "Super admin sube actas"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'actas' AND (SELECT public.is_super_admin()));

DROP POLICY IF EXISTS "Super admin borra archivos de actas" ON storage.objects;
CREATE POLICY "Super admin borra archivos de actas"
  ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'actas' AND (SELECT public.is_super_admin()));

-- ROLLBACK (borra las actas; vaciar y eliminar antes el bucket `actas` desde el panel de Storage):
-- DROP POLICY IF EXISTS "Super admin borra archivos de actas" ON storage.objects;
-- DROP POLICY IF EXISTS "Super admin sube actas" ON storage.objects;
-- DROP POLICY IF EXISTS "Lectura de archivos de actas" ON storage.objects;
-- DROP TABLE IF EXISTS public.assembly_minutes;
-- DROP FUNCTION IF EXISTS public.is_active_member();
