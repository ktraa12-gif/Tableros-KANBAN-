/* ============================================================================
   CLIENTE SUPABASE Y HELPERS — FASE 2
   Archivo: supabase.js

   Responsabilidades:
   - Detectar si config.js contiene URL y anon key válidas (y bloquear claves
     secretas/service_role por seguridad).
   - Cargar dinámicamente @supabase/supabase-js@2 SOLO cuando hay credenciales
     (en modo demo localStorage no realiza peticiones externas).
   - Autenticación con Supabase Auth (mapeo usuario → <usuario>@miapp.local),
     verificación de profiles.activo y cierre de sesión limpio.
   - Consultas CRUD de profiles, tasks, reviews y RPC atómica review_task.
   - Invocación segura de la Edge Function create-user.
   - Suscripción Realtime a tasks, reviews y profiles (respetando RLS).
   - Traducción de errores técnicos a mensajes claros en español.
   ============================================================================ */

(() => {
  "use strict";

  const INTERNAL_EMAIL_DOMAIN = "miapp.local";
  const SUPABASE_CDN_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";

  let client = null;
  let realtimeChannel = null;
  let initialized = false;
  let initError = null;
  let configured = false;

  /**
   * Comprueba de forma defensiva que no se haya pegado por error una clave
   * privilegiada (sb_secret_* o JWT con role === "service_role").
   */
  function looksLikeServiceRoleKey(key) {
    const trimmed = String(key || "").trim();
    if (trimmed.startsWith("sb_secret_")) return true;
    const parts = trimmed.split(".");
    if (parts.length === 3) {
      try {
        const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const payload = JSON.parse(atob(padded));
        if (payload && payload.role === "service_role") return true;
      } catch {
        // Ignorar si no es JWT estándar
      }
    }
    return false;
  }

  function hasValidConfigShape() {
    const url = String(window.SUPABASE_URL || "").trim();
    const key = String(window.SUPABASE_ANON_KEY || "").trim();
    if (!url || !key) return { valid: false, reason: "empty" };

    if (/TU_|YOUR_|PLACEHOLDER|EXAMPLE/i.test(url) || /TU_|YOUR_|PLACEHOLDER|EXAMPLE/i.test(key)) {
      return { valid: false, reason: "placeholder" };
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { valid: false, reason: "invalid_url" };
    }

    const isAllowedProtocol =
      parsed.protocol === "https:" ||
      ((parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") && parsed.protocol === "http:");
    if (!isAllowedProtocol) {
      return { valid: false, reason: "invalid_protocol" };
    }

    if (looksLikeServiceRoleKey(key)) {
      return { valid: false, reason: "service_role_forbidden" };
    }

    return { valid: true, url: url.replace(/\/+$/, ""), key };
  }

  function loadSupabaseSdk() {
    if (window.supabase && typeof window.supabase.createClient === "function") {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-supabase-sdk="true"]`);
      if (existing) {
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener("error", () => reject(new Error("No se pudo cargar @supabase/supabase-js.")), { once: true });
        return;
      }

      const script = document.createElement("script");
      script.src = SUPABASE_CDN_URL;
      script.async = true;
      script.dataset.supabaseSdk = "true";
      script.onload = () => {
        if (window.supabase && typeof window.supabase.createClient === "function") {
          resolve();
        } else {
          reject(new Error("La librería de Supabase se cargó de forma incompleta."));
        }
      };
      script.onerror = () => reject(new Error("Sin conexión para cargar el SDK de Supabase."));
      document.head.appendChild(script);
    });
  }

  function toInternalEmail(usuario) {
    const clean = String(usuario || "").trim().toLowerCase();
    if (!clean) return "";
    return clean.includes("@") ? clean : `${clean}@${INTERNAL_EMAIL_DOMAIN}`;
  }

  function translateError(error) {
    if (!error) return "Ocurrió un error inesperado.";
    const raw = String(error.message || error.error || error.details || error || "");
    const lower = raw.toLowerCase();

    if (lower.includes("invalid login credentials")) {
      return "Usuario o contraseña incorrectos. Verifica tus credenciales.";
    }
    if (lower.includes("email not confirmed")) {
      return "La cuenta aún no está confirmada en Supabase Auth.";
    }
    if (lower.includes("password should be at least 6 characters")) {
      return "La contraseña debe tener al menos 6 caracteres.";
    }
    if (lower.includes("user already registered") || lower.includes("already exists")) {
      return "Ya existe un usuario con ese identificador.";
    }
    if (lower.includes("failed to fetch") || lower.includes("networkerror")) {
      return "No se pudo conectar con Supabase. Revisa tu conexión y config.js.";
    }
    if (lower.includes("row-level security")) {
      return "Acción bloqueada por seguridad (RLS): no tienes permisos para realizar esta operación.";
    }
    if (lower.includes("jwt expired") || lower.includes("invalid jwt")) {
      return "Tu sesión expiró. Vuelve a iniciar sesión.";
    }
    if (error.code === "23505" || lower.includes("duplicate key")) {
      return "Ya existe un registro duplicado con ese valor.";
    }
    if (error.code === "PGRST116") {
      return "No se encontró el registro solicitado o no tienes permiso para verlo.";
    }
    if (lower.includes("edge function") || lower.includes("non-2xx")) {
      return "La función create-user devolvió un error. Verifica que esté desplegada y que tu sesión sea de Jefa activa.";
    }
    return raw;
  }

  function mapProfile(row) {
    return {
      id: row.id,
      nombre: row.nombre,
      usuario: row.usuario,
      puesto: row.puesto || (row.rol === "jefa" ? "Jefa" : "Trabajador"),
      rol: row.rol,
      activo: row.activo !== false,
      creadoEn: row.creado_en ? Date.parse(row.creado_en) : Date.now()
    };
  }

  function mapTask(taskRow, reviewRowsByTaskId, profilesById) {
    const baseTimes = { pendiente: 0, en_proceso: 0, revision: 0, aprobado: 0 };
    const serverTimes = taskRow.tiempos_acumulados || {};
    const taskReviews = (reviewRowsByTaskId.get(taskRow.id) || [])
      .slice()
      .sort((a, b) => Date.parse(a.creada_en) - Date.parse(b.creada_en))
      .map((r) => ({
        id: r.id,
        autorId: r.autor_id,
        autorNombre: profilesById.get(r.autor_id)?.nombre || "Jefa",
        tipo: r.tipo,
        comentario: r.comentario,
        creadaEn: r.creada_en ? Date.parse(r.creada_en) : Date.now()
      }));

    return {
      id: taskRow.id,
      titulo: taskRow.titulo,
      descripcion: taskRow.descripcion || "",
      asignadoA: taskRow.asignado_a,
      creadaPor: taskRow.creada_por,
      estado: taskRow.estado,
      estadoDesde: taskRow.estado_desde ? Date.parse(taskRow.estado_desde) : Date.now(),
      creadaEn: taskRow.creada_en ? Date.parse(taskRow.creada_en) : Date.now(),
      actualizadaEn: taskRow.actualizada_en ? Date.parse(taskRow.actualizada_en) : Date.now(),
      revisadaPendiente: Boolean(taskRow.devuelta),
      tiemposAcumulados: Object.assign(baseTimes, {
        pendiente: Number(serverTimes.pendiente || 0),
        en_proceso: Number(serverTimes.en_proceso || 0),
        revision: Number(serverTimes.revision || 0),
        aprobado: Number(serverTimes.aprobado || 0)
      }),
      reviews: taskReviews
    };
  }

  const KanbanSupabase = {
    async init() {
      if (initialized) {
        return { mode: configured ? "supabase" : "demo", reason: initError };
      }

      const check = hasValidConfigShape();
      if (!check.valid) {
        initialized = true;
        configured = false;
        initError = check.reason;
        if (check.reason === "service_role_forbidden") {
          console.error(
            "[Seguridad] Se detectó una clave service_role/secret en config.js. Por seguridad se bloqueó la conexión y se activó el modo demo."
          );
        }
        return { mode: "demo", reason: check.reason };
      }

      try {
        await loadSupabaseSdk();
        client = window.supabase.createClient(check.url, check.key, {
          auth: {
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: false
          }
        });
        configured = true;
        initialized = true;
        initError = null;
        return { mode: "supabase", reason: null };
      } catch (err) {
        console.warn("No se pudo inicializar Supabase; cayendo a modo demo:", err);
        configured = false;
        initialized = true;
        initError = err.message || "sdk_error";
        return { mode: "demo", reason: initError };
      }
    },

    isConfigured() {
      return configured && client !== null;
    },

    getClient() {
      return client;
    },

    toInternalEmail,
    translateError,

    async fetchProfileById(userId) {
      const { data, error } = await client
        .from("profiles")
        .select("id, nombre, usuario, puesto, rol, activo, creado_en")
        .eq("id", userId)
        .single();

      if (error) throw new Error(translateError(error));
      return mapProfile(data);
    },

    async restoreSession() {
      if (!this.isConfigured()) return null;
      const { data, error } = await client.auth.getSession();
      if (error || !data?.session?.user) return null;

      const profile = await this.fetchProfileById(data.session.user.id);
      if (!profile.activo) {
        await client.auth.signOut();
        throw new Error("Tu cuenta está desactivada. Contacta a la Jefa.");
      }
      return profile;
    },

    async login(usuario, password) {
      const email = toInternalEmail(usuario);
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error || !data?.user) {
        throw new Error(translateError(error || { message: "Invalid login credentials" }));
      }

      let profile;
      try {
        profile = await this.fetchProfileById(data.user.id);
      } catch (profileErr) {
        await client.auth.signOut();
        throw new Error(
          "Tu cuenta existe en Auth, pero no tiene perfil en la tabla profiles. Revisa schema.sql."
        );
      }

      if (!profile.activo) {
        await client.auth.signOut();
        throw new Error("Tu cuenta está desactivada. Contacta a la Jefa para reactivarla.");
      }

      return profile;
    },

    async logout() {
      this.unsubscribeRealtime();
      if (client) {
        await client.auth.signOut();
      }
    },

    onAuthStateChange(callback) {
      if (!client) return null;
      const { data } = client.auth.onAuthStateChange((event, session) => {
        callback(event, session);
      });
      return data?.subscription || null;
    },

    async loadAllData() {
      const [profilesRes, tasksRes, reviewsRes] = await Promise.all([
        client
          .from("profiles")
          .select("id, nombre, usuario, puesto, rol, activo, creado_en")
          .order("creado_en", { ascending: true }),
        client
          .from("tasks")
          .select("id, titulo, descripcion, asignado_a, creada_por, estado, estado_desde, devuelta, tiempos_acumulados, creada_en, actualizada_en")
          .order("creada_en", { ascending: false }),
        client
          .from("reviews")
          .select("id, task_id, autor_id, tipo, comentario, creada_en")
          .order("creada_en", { ascending: true })
      ]);

      if (profilesRes.error) throw new Error(translateError(profilesRes.error));
      if (tasksRes.error) throw new Error(translateError(tasksRes.error));
      if (reviewsRes.error) throw new Error(translateError(reviewsRes.error));

      const users = (profilesRes.data || []).map(mapProfile);
      const profilesById = new Map(users.map((u) => [u.id, u]));

      const reviewsByTaskId = new Map();
      (reviewsRes.data || []).forEach((rev) => {
        if (!reviewsByTaskId.has(rev.task_id)) {
          reviewsByTaskId.set(rev.task_id, []);
        }
        reviewsByTaskId.get(rev.task_id).push(rev);
      });

      const tasks = (tasksRes.data || []).map((row) => mapTask(row, reviewsByTaskId, profilesById));
      return { users, tasks };
    },

    async createTask({ titulo, descripcion, asignadoA, creadaPor }) {
      const { data, error } = await client
        .from("tasks")
        .insert({
          titulo,
          descripcion,
          asignado_a: asignadoA,
          creada_por: creadaPor,
          estado: "pendiente"
        })
        .select()
        .single();

      if (error) throw new Error(translateError(error));
      return data;
    },

    async moveTask(taskId, targetState) {
      const { data, error } = await client
        .from("tasks")
        .update({ estado: targetState })
        .eq("id", taskId)
        .select()
        .single();

      if (error) throw new Error(translateError(error));
      return data;
    },

    async reviewTask(taskId, decision, comentario) {
      const { data, error } = await client.rpc("review_task", {
        p_task_id: taskId,
        p_decision: decision,
        p_comentario: comentario
      });

      if (error) throw new Error(translateError(error));
      return data;
    },

    async createUser({ nombre, usuario, puesto, password, rol }) {
      const { data, error } = await client.functions.invoke("create-user", {
        body: { nombre, usuario, puesto, password, rol }
      });

      if (error) {
        // Extraer mensaje JSON devuelto por la Edge Function cuando status != 2xx
        if (error.context && typeof error.context.json === "function") {
          try {
            const errBody = await error.context.json();
            if (errBody && errBody.error) {
              throw new Error(String(errBody.error));
            }
          } catch (inner) {
            if (inner instanceof Error && inner.message && !inner.message.includes("JSON")) {
              throw inner;
            }
          }
        }
        throw new Error(translateError(error));
      }

      if (data?.error) {
        throw new Error(String(data.error));
      }

      return data?.profile ? mapProfile(data.profile) : null;
    },

    async setUserActive(userId, activo) {
      const { data, error } = await client
        .from("profiles")
        .update({ activo: Boolean(activo) })
        .eq("id", userId)
        .select("id, nombre, usuario, puesto, rol, activo, creado_en")
        .single();

      if (error) throw new Error(translateError(error));
      return mapProfile(data);
    },

    subscribeRealtime({ userId, rol, onChange }) {
      this.unsubscribeRealtime();
      if (!client) return;

      const channel = client.channel(`kanban-realtime-${userId}`);

      // Para trabajador filtramos tasks por asignado_a; RLS además protege todas las suscripciones
      const tasksConfig = {
        event: "*",
        schema: "public",
        table: "tasks"
      };
      if (rol === "trabajador") {
        tasksConfig.filter = `asignado_a=eq.${userId}`;
      }

      channel.on("postgres_changes", tasksConfig, (payload) => {
        onChange({ table: "tasks", eventType: payload.eventType, payload });
      });

      channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "reviews" },
        (payload) => {
          onChange({ table: "reviews", eventType: payload.eventType, payload });
        }
      );

      if (rol === "jefa") {
        channel.on(
          "postgres_changes",
          { event: "*", schema: "public", table: "profiles" },
          (payload) => {
            onChange({ table: "profiles", eventType: payload.eventType, payload });
          }
        );
      } else {
        // Detectar en vivo si la Jefa desactiva la cuenta del trabajador
        channel.on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "profiles", filter: `id=eq.${userId}` },
          (payload) => {
            onChange({ table: "profiles", eventType: payload.eventType, payload });
          }
        );
      }

      channel.subscribe();
      realtimeChannel = channel;
    },

    unsubscribeRealtime() {
      if (client && realtimeChannel) {
        client.removeChannel(realtimeChannel);
      }
      realtimeChannel = null;
    }
  };

  window.KanbanSupabase = KanbanSupabase;
})();
