-- ============================================================================
-- SISTEMA KANBAN POR ROLES — FASE 2 (SUPABASE / POSTGRESQL)
-- Archivo: schema.sql
--
-- Incluye:
--   1. Extensiones necesarias (pgcrypto)
--   2. Tablas: profiles, tasks (con tiempos_acumulados jsonb), reviews
--   3. Índices y restricciones de unicidad case-insensitive
--   4. Funciones auxiliares SECURITY DEFINER (get_my_role, is_active_user, is_jefa)
--   5. Triggers de integridad y defensa en profundidad:
--      - profiles: impide que la Jefa se desactive o degrade a sí misma
--      - tasks (BEFORE UPDATE): valida rol activo, columnas inmutables,
--        transiciones estrictas, revisión obligatoria al aprobar/devolver,
--        tiempos_acumulados, estado_desde, devuelta y actualizada_en
--   6. RPC atómica review_task() para aprobar o devolver con comentario en 1 transacción
--   7. Habilitación de RLS y políticas completas en profiles, tasks y reviews
--   8. Publicación Realtime (idempotente) para tasks, reviews y profiles
--   9. Datos seed de demostración (usuarios, perfiles y tareas de ejemplo)
--
-- NOTA SOBRE CONTRASEÑAS SEED:
--   Supabase Auth exige por defecto mínimo 6 caracteres.
--   Las cuentas seed usan "123456" (cámbialas al pasar a producción real).
--   En modo demo (localStorage sin config.js) se conservan "1234".
--
-- NOTA SOBRE updated_at / actualizada_en:
--   En PostgreSQL no es posible modificar NEW.actualizada_en desde un trigger
--   AFTER UPDATE; hacerlo mediante un UPDATE recursivo es innecesario y riesgoso.
--   Por buena práctica se actualiza NEW.actualizada_en := now() en BEFORE UPDATE.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. TABLAS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.profiles (
  id         uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  nombre     text NOT NULL CHECK (length(btrim(nombre)) > 0),
  usuario    text NOT NULL CHECK (length(btrim(usuario)) > 0 AND usuario !~ '\s'),
  puesto     text NOT NULL DEFAULT 'Trabajador',
  rol        text NOT NULL CHECK (rol IN ('jefa', 'trabajador')),
  activo     boolean NOT NULL DEFAULT true,
  creado_en  timestamptz NOT NULL DEFAULT now()
);

-- Unicidad sin distinción de mayúsculas/minúsculas (ej. patty2026T vs patty2026t)
CREATE UNIQUE INDEX IF NOT EXISTS profiles_usuario_lower_key
  ON public.profiles (lower(usuario));

CREATE TABLE IF NOT EXISTS public.tasks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  titulo             text NOT NULL CHECK (length(btrim(titulo)) > 0),
  descripcion        text NOT NULL DEFAULT '',
  asignado_a         uuid NOT NULL REFERENCES public.profiles(id),
  creada_por         uuid NOT NULL REFERENCES public.profiles(id),
  estado             text NOT NULL DEFAULT 'pendiente'
                     CHECK (estado IN ('pendiente', 'en_proceso', 'revision', 'aprobado')),
  estado_desde       timestamptz NOT NULL DEFAULT now(),
  devuelta           boolean NOT NULL DEFAULT false,
  -- Conserva el desglose "Tiempos por etapa (cuello de botella)" de Fase 1 sin añadir 4ª tabla
  tiempos_acumulados jsonb NOT NULL DEFAULT '{"pendiente":0,"en_proceso":0,"revision":0,"aprobado":0}'::jsonb,
  creada_en          timestamptz NOT NULL DEFAULT now(),
  actualizada_en     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tasks_asignado_a_idx ON public.tasks (asignado_a);
CREATE INDEX IF NOT EXISTS tasks_estado_idx ON public.tasks (estado);

CREATE TABLE IF NOT EXISTS public.reviews (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id    uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  autor_id   uuid NOT NULL REFERENCES public.profiles(id),
  tipo       text NOT NULL CHECK (tipo IN ('aprobada', 'devuelta')),
  comentario text NOT NULL CHECK (length(btrim(comentario)) > 0),
  creada_en  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS reviews_task_id_creada_en_idx
  ON public.reviews (task_id, creada_en DESC);

-- ============================================================================
-- 2. FUNCIONES AUXILIARES (SECURITY DEFINER)
--    Consultan profiles ignorando RLS para evitar recursión infinita dentro
--    de políticas RLS y triggers. Fijan search_path por seguridad.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_my_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p.rol
  FROM public.profiles p
  WHERE p.id = auth.uid()
    AND p.activo = true
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.activo = true
  );
$$;

CREATE OR REPLACE FUNCTION public.is_jefa()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(public.get_my_role() = 'jefa', false);
$$;

-- Permitir ejecución solo a usuarios autenticados (no a anon)
REVOKE ALL ON FUNCTION public.get_my_role() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_active_user() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_jefa() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_my_role() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_jefa() TO authenticated, service_role;

-- ============================================================================
-- 3. TRIGGER EN PROFILES (PROTEGER CUENTA PROPIA DE LA JEFA)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.trg_validate_profile_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_es_admin boolean := (
    COALESCE(auth.role(), '') = 'service_role'
    OR (auth.uid() IS NULL AND current_setting('role', true) = 'postgres')
  );
BEGIN
  IF NOT v_es_admin THEN
    IF NEW.id <> OLD.id OR NEW.creado_en <> OLD.creado_en THEN
      RAISE EXCEPTION 'No está permitido modificar el identificador ni la fecha de alta del perfil.';
    END IF;

    IF OLD.id = auth.uid() AND NEW.activo = false THEN
      RAISE EXCEPTION 'No puedes desactivar tu propia cuenta de Jefa.';
    END IF;

    IF OLD.id = auth.uid() AND NEW.rol <> 'jefa' THEN
      RAISE EXCEPTION 'No puedes quitarte a ti misma el rol de Jefa.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_validate_update ON public.profiles;
CREATE TRIGGER profiles_validate_update
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_validate_profile_update();

-- ============================================================================
-- 4. TRIGGER BEFORE UPDATE EN TASKS (DEFENSA EN PROFUNDIDAD)
--    Valida transiciones estrictas por rol incluso si alguien manipula la API
--    desde la consola del navegador con la anon key.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.trg_validate_task_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rol            text;
  v_es_admin       boolean;
  v_tipo_esperado  text;
  v_elapsed_ms     bigint;
  v_prev_ms        bigint;
  v_base_tiempos   jsonb;
BEGIN
  v_es_admin := (
    COALESCE(auth.role(), '') = 'service_role'
    OR (auth.uid() IS NULL AND current_setting('role', true) = 'postgres')
  );

  IF NOT v_es_admin THEN
    v_rol := public.get_my_role();

    IF v_rol IS NULL THEN
      RAISE EXCEPTION 'Acceso denegado: tu usuario está inactivo o no tiene un perfil válido.';
    END IF;

    -- Campos inmutables para cualquier rol de cliente
    IF NEW.id <> OLD.id
       OR NEW.creada_por <> OLD.creada_por
       OR NEW.creada_en <> OLD.creada_en THEN
      RAISE EXCEPTION 'No está permitido modificar el identificador, creador ni fecha de creación de la tarea.';
    END IF;

    -- ----------------------------------------------------------------------
    -- REGLAS PARA ROL: TRABAJADOR
    -- ----------------------------------------------------------------------
    IF v_rol = 'trabajador' THEN
      IF OLD.asignado_a <> auth.uid() THEN
        RAISE EXCEPTION 'Acción no permitida: solo el trabajador asignado puede modificar esta tarea.';
      END IF;

      -- RLS no compara OLD vs NEW; este trigger impide alterar columnas protegidas
      IF NEW.titulo IS DISTINCT FROM OLD.titulo
         OR NEW.descripcion IS DISTINCT FROM OLD.descripcion
         OR NEW.asignado_a IS DISTINCT FROM OLD.asignado_a
         OR NEW.devuelta IS DISTINCT FROM OLD.devuelta
         OR NEW.tiempos_acumulados IS DISTINCT FROM OLD.tiempos_acumulados THEN
        RAISE EXCEPTION 'Acción no permitida: un trabajador no puede editar título, descripción, asignación, tiempos ni marcas de revisión.';
      END IF;

      IF NOT (
        (OLD.estado = 'pendiente' AND NEW.estado = 'en_proceso')
        OR (OLD.estado = 'en_proceso' AND NEW.estado = 'revision')
      ) THEN
        RAISE EXCEPTION 'Transición no permitida para el rol Trabajador (% → %). Solo puedes mover tus tareas de Pendiente a En proceso o de En proceso a Revisión.',
          OLD.estado, NEW.estado;
      END IF;

    -- ----------------------------------------------------------------------
    -- REGLAS PARA ROL: JEFA
    -- ----------------------------------------------------------------------
    ELSIF v_rol = 'jefa' THEN
      -- Si intenta cambiar de estado, solo puede aprobar o devolver desde Revisión
      IF NEW.estado IS DISTINCT FROM OLD.estado THEN
        IF OLD.estado = 'pendiente' AND NEW.estado = 'en_proceso' THEN
          RAISE EXCEPTION 'Acción no permitida: la Jefa no puede mover tareas de Pendiente a En proceso. Solo el trabajador asignado puede iniciar la tarea.';
        END IF;

        IF NOT (
          (OLD.estado = 'revision' AND NEW.estado = 'aprobado')
          OR (OLD.estado = 'revision' AND NEW.estado = 'pendiente')
        ) THEN
          RAISE EXCEPTION 'Transición no permitida para el rol Jefa (% → %). Desde el rol Jefa solo puedes aprobar o devolver tareas en Revisión.',
            OLD.estado, NEW.estado;
        END IF;

        -- Impide aprobar o devolver desde la consola sin haber registrado comentario en reviews
        v_tipo_esperado := CASE WHEN NEW.estado = 'aprobado' THEN 'aprobada' ELSE 'devuelta' END;
        IF NOT EXISTS (
          SELECT 1
          FROM public.reviews r
          WHERE r.task_id = OLD.id
            AND r.autor_id = auth.uid()
            AND r.tipo = v_tipo_esperado
            AND r.creada_en >= now() - interval '15 seconds'
        ) THEN
          RAISE EXCEPTION 'Comentario obligatorio: debes registrar una revisión con comentario antes de % la tarea.',
            CASE WHEN NEW.estado = 'aprobado' THEN 'aprobar' ELSE 'devolver' END;
        END IF;
      END IF;

      -- Si la Jefa reasigna la tarea, el nuevo responsable debe ser un trabajador activo
      IF NEW.asignado_a IS DISTINCT FROM OLD.asignado_a THEN
        IF NOT EXISTS (
          SELECT 1
          FROM public.profiles p
          WHERE p.id = NEW.asignado_a
            AND p.rol = 'trabajador'
            AND p.activo = true
        ) THEN
          RAISE EXCEPTION 'Solo puedes asignar la tarea a un trabajador activo.';
        END IF;
      END IF;
    END IF;
  END IF;

  -- ------------------------------------------------------------------------
  -- EFECTOS AUTOMÁTICOS DEL SERVIDOR (reloj, tiempos acumulados y devuelta)
  -- ------------------------------------------------------------------------
  IF NEW.estado IS DISTINCT FROM OLD.estado THEN
    v_elapsed_ms := GREATEST(0, floor(extract(epoch FROM (now() - OLD.estado_desde)) * 1000)::bigint);
    v_base_tiempos := COALESCE(
      OLD.tiempos_acumulados,
      '{"pendiente":0,"en_proceso":0,"revision":0,"aprobado":0}'::jsonb
    );
    v_prev_ms := COALESCE((v_base_tiempos ->> OLD.estado)::bigint, 0);

    NEW.tiempos_acumulados := jsonb_set(
      v_base_tiempos,
      ARRAY[OLD.estado],
      to_jsonb(v_prev_ms + v_elapsed_ms),
      true
    );

    NEW.estado_desde := now();

    IF OLD.estado = 'revision' AND NEW.estado = 'pendiente' THEN
      NEW.devuelta := true;   -- Marca "Revisada – pendiente"
    ELSIF OLD.estado = 'revision' AND NEW.estado = 'aprobado' THEN
      NEW.devuelta := false;
    ELSIF OLD.estado = 'en_proceso' AND NEW.estado = 'revision' THEN
      NEW.devuelta := false;  -- Reenviada a revisión (el historial en reviews queda intacto)
    ELSIF OLD.estado = 'pendiente' AND NEW.estado = 'en_proceso' THEN
      NEW.devuelta := OLD.devuelta; -- Mantiene la marca visible mientras corrige
    END IF;
  ELSE
    -- Impide manipular estado_desde o tiempos_acumulados manualmente sin cambiar de estado
    NEW.estado_desde := OLD.estado_desde;
    NEW.tiempos_acumulados := OLD.tiempos_acumulados;
  END IF;

  NEW.actualizada_en := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tasks_validate_update ON public.tasks;
CREATE TRIGGER tasks_validate_update
  BEFORE UPDATE ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_validate_task_update();

-- ============================================================================
-- 5. RPC ATÓMICA: review_task(p_task_id, p_decision, p_comentario)
--    Inserta el comentario en reviews y mueve la tarea en una sola transacción.
--    Se ejecuta como SECURITY INVOKER para respetar RLS y el trigger BEFORE UPDATE.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.review_task(
  p_task_id    uuid,
  p_decision   text,
  p_comentario text
)
RETURNS public.tasks
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_task       public.tasks;
  v_comentario text;
  v_tipo       text;
BEGIN
  IF NOT public.is_jefa() THEN
    RAISE EXCEPTION 'Acción no permitida: solo una Jefa activa puede aprobar o devolver tareas.';
  END IF;

  IF p_decision NOT IN ('aprobado', 'pendiente') THEN
    RAISE EXCEPTION 'Decisión inválida: usa "aprobado" o "pendiente".';
  END IF;

  v_comentario := btrim(COALESCE(p_comentario, ''));
  IF length(v_comentario) = 0 THEN
    RAISE EXCEPTION 'El comentario de revisión es obligatorio.';
  END IF;

  SELECT *
  INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontró la tarea seleccionada.';
  END IF;

  IF v_task.estado <> 'revision' THEN
    RAISE EXCEPTION 'Solo pueden revisarse tareas que se encuentren en estado Revisión.';
  END IF;

  v_tipo := CASE WHEN p_decision = 'aprobado' THEN 'aprobada' ELSE 'devuelta' END;

  INSERT INTO public.reviews (task_id, autor_id, tipo, comentario)
  VALUES (p_task_id, auth.uid(), v_tipo, v_comentario);

  UPDATE public.tasks
  SET estado = p_decision
  WHERE id = p_task_id
  RETURNING * INTO v_task;

  RETURN v_task;
END;
$$;

REVOKE ALL ON FUNCTION public.review_task(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.review_task(uuid, text, text) TO authenticated;

-- ============================================================================
-- 6. ROW LEVEL SECURITY (RLS) EN TODAS LAS TABLAS
-- ============================================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reviews  ENABLE ROW LEVEL SECURITY;

-- --- Políticas de profiles ---
DROP POLICY IF EXISTS profiles_select_self_or_jefa ON public.profiles;
CREATE POLICY profiles_select_self_or_jefa
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (
    -- Permite leer el propio perfil (aunque esté inactivo, para que la app muestre
    -- el aviso "cuenta desactivada" al intentar iniciar sesión) o todos si es Jefa activa.
    id = auth.uid() OR public.is_jefa()
  );

DROP POLICY IF EXISTS profiles_insert_jefa_only ON public.profiles;
CREATE POLICY profiles_insert_jefa_only
  ON public.profiles
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_jefa());

DROP POLICY IF EXISTS profiles_update_jefa_only ON public.profiles;
CREATE POLICY profiles_update_jefa_only
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (public.is_jefa())
  WITH CHECK (public.is_jefa());

DROP POLICY IF EXISTS profiles_delete_jefa_only ON public.profiles;
CREATE POLICY profiles_delete_jefa_only
  ON public.profiles
  FOR DELETE
  TO authenticated
  USING (public.is_jefa() AND id <> auth.uid());

-- --- Políticas de tasks ---
DROP POLICY IF EXISTS tasks_select_role_scoped ON public.tasks;
CREATE POLICY tasks_select_role_scoped
  ON public.tasks
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_user()
    AND (public.is_jefa() OR asignado_a = auth.uid())
  );

DROP POLICY IF EXISTS tasks_insert_jefa_only ON public.tasks;
CREATE POLICY tasks_insert_jefa_only
  ON public.tasks
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_jefa()
    AND creada_por = auth.uid()
    AND estado = 'pendiente'
    AND EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = asignado_a
        AND p.rol = 'trabajador'
        AND p.activo = true
    )
  );

DROP POLICY IF EXISTS tasks_update_jefa_or_assigned ON public.tasks;
CREATE POLICY tasks_update_jefa_or_assigned
  ON public.tasks
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_user()
    AND (public.is_jefa() OR asignado_a = auth.uid())
  )
  WITH CHECK (
    public.is_jefa()
    OR (asignado_a = auth.uid() AND estado IN ('en_proceso', 'revision'))
  );

DROP POLICY IF EXISTS tasks_delete_jefa_only ON public.tasks;
CREATE POLICY tasks_delete_jefa_only
  ON public.tasks
  FOR DELETE
  TO authenticated
  USING (public.is_jefa());

-- --- Políticas de reviews (inmutables: sin UPDATE ni DELETE) ---
DROP POLICY IF EXISTS reviews_select_role_scoped ON public.reviews;
CREATE POLICY reviews_select_role_scoped
  ON public.reviews
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_user()
    AND (
      public.is_jefa()
      OR EXISTS (
        SELECT 1
        FROM public.tasks t
        WHERE t.id = reviews.task_id
          AND t.asignado_a = auth.uid()
      )
    )
  );

DROP POLICY IF EXISTS reviews_insert_jefa_only ON public.reviews;
CREATE POLICY reviews_insert_jefa_only
  ON public.reviews
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_jefa()
    AND autor_id = auth.uid()
    AND length(btrim(comentario)) > 0
    AND EXISTS (
      SELECT 1
      FROM public.tasks t
      WHERE t.id = reviews.task_id
        AND t.estado = 'revision'
    )
  );

-- ============================================================================
-- 7. PUBLICACIÓN REALTIME (IDEMPOTENTE)
--    Supabase Realtime respeta automáticamente las políticas RLS.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'tasks'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.tasks;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'reviews'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.reviews;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'profiles'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.profiles;
  END IF;
END;
$$;

-- ============================================================================
-- 8. DATOS SEED DE DEMOSTRACIÓN
--    Crea:
--      - Jefa:       patty2026  (patty2026@miapp.local  / contraseña: 123456)
--      - Trabajador: patty2026T (patty2026t@miapp.local / contraseña: 123456)
--      - 4 tareas de ejemplo cubriendo los 4 estados, naranja (3+ d), rojo (5+ d)
--        y un historial con devoluciones previas.
--
--    Si tu proyecto Supabase tiene un esquema auth distinto, también puedes
--    crear los usuarios desde Dashboard → Authentication → Users y luego
--    insertar sus filas en public.profiles (instrucciones en README.md).
-- ============================================================================

DO $$
DECLARE
  v_jefa_id uuid := '11111111-1111-4111-8111-111111111111';
  v_trab_id uuid := '22222222-2222-4222-8222-222222222222';
  v_task_2  uuid := 'aaaa2222-2222-4222-8222-222222222222';
  v_task_3  uuid := 'aaaa3333-3333-4333-8333-333333333333';
  v_task_4  uuid := 'aaaa4444-4444-4444-8444-444444444444';
  v_task_5  uuid := 'aaaa5555-5555-4555-8555-555555555555';
BEGIN
  -- 8.1 Jefa en auth.users
  SELECT id INTO v_jefa_id
  FROM auth.users
  WHERE lower(email) = 'patty2026@miapp.local'
  LIMIT 1;

  IF v_jefa_id IS NULL THEN
    v_jefa_id := '11111111-1111-4111-8111-111111111111';
    INSERT INTO auth.users (
      id, instance_id, aud, role, email, encrypted_password,
      email_confirmed_at, confirmation_token, recovery_token,
      email_change_token_new, email_change,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    ) VALUES (
      v_jefa_id,
      '00000000-0000-0000-0000-000000000000',
      'authenticated',
      'authenticated',
      'patty2026@miapp.local',
      crypt('123456', gen_salt('bf')),
      now(), '', '', '', '',
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"nombre":"Patty","usuario":"patty2026","puesto":"Jefa","rol":"jefa"}'::jsonb,
      now(), now()
    );

    INSERT INTO auth.identities (
      id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at
    ) VALUES (
      gen_random_uuid(),
      v_jefa_id,
      v_jefa_id::text,
      jsonb_build_object('sub', v_jefa_id::text, 'email', 'patty2026@miapp.local'),
      'email',
      now(), now(), now()
    ) ON CONFLICT DO NOTHING;
  END IF;

  -- 8.2 Trabajador demo en auth.users
  SELECT id INTO v_trab_id
  FROM auth.users
  WHERE lower(email) = 'patty2026t@miapp.local'
  LIMIT 1;

  IF v_trab_id IS NULL THEN
    v_trab_id := '22222222-2222-4222-8222-222222222222';
    INSERT INTO auth.users (
      id, instance_id, aud, role, email, encrypted_password,
      email_confirmed_at, confirmation_token, recovery_token,
      email_change_token_new, email_change,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    ) VALUES (
      v_trab_id,
      '00000000-0000-0000-0000-000000000000',
      'authenticated',
      'authenticated',
      'patty2026t@miapp.local',
      crypt('123456', gen_salt('bf')),
      now(), '', '', '', '',
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"nombre":"Trabajador demo","usuario":"patty2026T","puesto":"Trabajador","rol":"trabajador"}'::jsonb,
      now(), now()
    );

    INSERT INTO auth.identities (
      id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at
    ) VALUES (
      gen_random_uuid(),
      v_trab_id,
      v_trab_id::text,
      jsonb_build_object('sub', v_trab_id::text, 'email', 'patty2026t@miapp.local'),
      'email',
      now(), now(), now()
    ) ON CONFLICT DO NOTHING;
  END IF;

  -- 8.3 Perfiles correspondientes
  INSERT INTO public.profiles (id, nombre, usuario, puesto, rol, activo)
  VALUES
    (v_jefa_id, 'Patty', 'patty2026', 'Jefa', 'jefa', true),
    (v_trab_id, 'Trabajador demo', 'patty2026T', 'Trabajador', 'trabajador', true)
  ON CONFLICT (id) DO NOTHING;

  -- 8.4 Tareas de ejemplo (solo si la tabla tasks está vacía)
  IF NOT EXISTS (SELECT 1 FROM public.tasks) THEN
    INSERT INTO public.tasks (
      id, titulo, descripcion, asignado_a, creada_por,
      estado, estado_desde, devuelta, tiempos_acumulados, creada_en, actualizada_en
    ) VALUES
      (
        v_task_2,
        'Plantilla mensual de reportes',
        'Elaborar plantilla ejecutiva con indicadores clave del mes y comparativa contra el periodo anterior.',
        v_trab_id, v_jefa_id,
        'pendiente', now() - interval '1 day 2 hours', true,
        jsonb_build_object(
          'pendiente', 43200000,
          'en_proceso', 266400000,
          'revision', 115200000,
          'aprobado', 0
        ),
        now() - interval '6 days', now() - interval '1 day 2 hours'
      ),
      (
        v_task_3,
        'Consolidar inventario de materiales Q4',
        'Validar conteo físico contra registros del sistema y documentar diferencias.',
        v_trab_id, v_jefa_id,
        'en_proceso', now() - interval '3 days 5 hours', false,
        jsonb_build_object(
          'pendiente', 68400000,
          'en_proceso', 0,
          'revision', 0,
          'aprobado', 0
        ),
        now() - interval '4 days', now() - interval '3 days 5 hours'
      ),
      (
        v_task_4,
        'Propuesta de presupuesto anual 2027',
        'Integrar cotizaciones de proveedores clave y proyección trimestral lista para aprobación.',
        v_trab_id, v_jefa_id,
        'revision', now() - interval '5 days 3 hours', false,
        jsonb_build_object(
          'pendiente', 36000000,
          'en_proceso', 212400000,
          'revision', 0,
          'aprobado', 0
        ),
        now() - interval '8 days', now() - interval '5 days 3 hours'
      ),
      (
        v_task_5,
        'Minuta de reunión de cierre de mes',
        'Documentar acuerdos, responsables y fechas compromiso acordadas en la sesión operativa.',
        v_trab_id, v_jefa_id,
        'aprobado', now() - interval '14 hours 18 minutes', false,
        jsonb_build_object(
          'pendiente', 28800000,
          'en_proceso', 122400000,
          'revision', 56520000,
          'aprobado', 0
        ),
        now() - interval '3 days', now() - interval '14 hours 18 minutes'
      );

    INSERT INTO public.reviews (task_id, autor_id, tipo, comentario, creada_en) VALUES
      (
        v_task_2, v_jefa_id, 'devuelta',
        'Falta incluir el resumen ejecutivo al inicio y la columna de variación porcentual.',
        now() - interval '3 days'
      ),
      (
        v_task_2, v_jefa_id, 'devuelta',
        'Excelente avance en la tabla, pero falta ajustar los totales del trimestre y agregar fuente de datos.',
        now() - interval '1 day 2 hours'
      ),
      (
        v_task_5, v_jefa_id, 'aprobada',
        'Documento claro y completo. Acuerdos y responsables bien definidos, aprobado.',
        now() - interval '14 hours 18 minutes'
      );
  END IF;
END;
$$;
