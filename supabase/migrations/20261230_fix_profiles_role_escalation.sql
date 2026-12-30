-- Cierra una escalada de privilegios en public.profiles.
-- Estado: APLICADA a producción (pnl-BD) el 2026-12-30.
--
-- Problema: "Modificación propia o admin" permite a cada usuario actualizar su propia fila
-- sin WITH CHECK, y `authenticated` tiene UPDATE sobre la columna `role`. Como las políticas
-- permisivas se suman, anula el control de rol de "Profiles: Usuario edita sus datos":
-- cualquier cuenta podía asignarse role = 'super_admin'.
--
-- Lo que sigue funcionando sin ella:
--   - edición propia sin cambiar el rol: "Profiles: Usuario edita sus datos"
--   - gestión por administradores: "Profiles: admin manage all"
--
-- ROLLBACK (reabre la vulnerabilidad):
-- CREATE POLICY "Modificación propia o admin" ON public.profiles FOR UPDATE TO authenticated
--   USING ((auth.uid() = auth_id) OR (get_my_role() = ANY (ARRAY['super_admin', 'admin_usuarios'])));

DROP POLICY IF EXISTS "Modificación propia o admin" ON public.profiles;
