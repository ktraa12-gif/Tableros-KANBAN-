/* ============================================================================
   LÓGICA PRINCIPAL DEL TABLERO KANBAN — FASE 2 (con fallback a Fase 1)
   Archivo: app.js

   Arquitectura:
   - DemoStore (localStorage): mantiene la Fase 1 100% operativa si config.js
     está vacío, inválido o sin conexión.
   - SupabaseStore (window.KanbanSupabase): conecta con Supabase Auth, RLS,
     trigger BEFORE UPDATE, RPC review_task, Edge Function create-user y Realtime.
   - Toda la lógica de UI, tiempos (0–2 normal, >=3 naranja, >=5 rojo),
     trazabilidad de revisiones y validación de reglas en cliente se comparte
     entre ambos modos.
   ============================================================================ */

(() => {
  "use strict";

  /* ======================================================================
     1. CONFIGURACIÓN Y CONSTANTES
     ====================================================================== */
  const STORAGE_KEY = "kanban_patty_v1";
  const SESSION_KEY = "kanban_patty_session_v1";

  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;
  const DAY_MS = 24 * HOUR_MS;
  const TIMER_INTERVAL_MS = 30 * 1000;

  const AGE_ORANGE_MS = 3 * DAY_MS; // >= 3 días → NARANJA
  const AGE_RED_MS = 5 * DAY_MS;    // >= 5 días → ROJO

  const STATES = [
    { id: "pendiente", label: "Pendiente" },
    { id: "en_proceso", label: "En proceso" },
    { id: "revision", label: "Revisión" },
    { id: "aprobado", label: "Aprobado" }
  ];
  const STATE_LABELS = Object.fromEntries(STATES.map((s) => [s.id, s.label]));

  /* ======================================================================
     2. UTILIDADES (XSS, IDs, FECHAS)
     ====================================================================== */
  function generateId(prefix) {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
    }
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getInitials(name) {
    const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function formatShortDate(timestamp) {
    if (!timestamp) return "—";
    try {
      return new Date(timestamp).toLocaleDateString("es-MX", {
        day: "2-digit",
        month: "short",
        year: "numeric"
      });
    } catch {
      return new Date(timestamp).toLocaleDateString();
    }
  }

  function formatDateTime(timestamp) {
    if (!timestamp) return "—";
    try {
      return new Date(timestamp).toLocaleString("es-MX", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return new Date(timestamp).toLocaleString();
    }
  }

  /* ======================================================================
     3. DATOS SEMILLA Y ALMACÉN LOCAL (FALLBACK FASE 1)
     ====================================================================== */
  function buildSeedData() {
    const now = Date.now();

    const users = [
      {
        id: "u_jefa_demo",
        usuario: "patty2026",
        password: "1234", // Solo demo localStorage (en Supabase Auth se exige >= 6 chars)
        nombre: "Patty",
        puesto: "Jefa",
        rol: "jefa",
        activo: true,
        creadoEn: now - 14 * DAY_MS
      },
      {
        id: "u_trab_demo",
        usuario: "patty2026T",
        password: "1234",
        nombre: "Trabajador demo",
        puesto: "Trabajador",
        rol: "trabajador",
        activo: true,
        creadoEn: now - 14 * DAY_MS
      }
    ];

    const tasks = [
      {
        id: "t_demo_1",
        titulo: "Actualizar guía de incorporación",
        descripcion: "Revisar los pasos de bienvenida para nuevos ingresos e incorporar los enlaces actualizados.",
        asignadoA: "u_trab_demo",
        creadaPor: "u_jefa_demo",
        estado: "pendiente",
        estadoDesde: now - (6 * HOUR_MS + 25 * MINUTE_MS),
        creadaEn: now - (6 * HOUR_MS + 25 * MINUTE_MS),
        revisadaPendiente: false,
        tiemposAcumulados: { pendiente: 0, en_proceso: 0, revision: 0, aprobado: 0 },
        reviews: []
      },
      {
        id: "t_demo_2",
        titulo: "Plantilla mensual de reportes",
        descripcion: "Elaborar plantilla ejecutiva con indicadores clave del mes y comparativa contra el periodo anterior.",
        asignadoA: "u_trab_demo",
        creadaPor: "u_jefa_demo",
        estado: "pendiente",
        estadoDesde: now - (1 * DAY_MS + 2 * HOUR_MS),
        creadaEn: now - 6 * DAY_MS,
        revisadaPendiente: true,
        tiemposAcumulados: {
          pendiente: 12 * HOUR_MS,
          en_proceso: 3 * DAY_MS + 2 * HOUR_MS,
          revision: 1 * DAY_MS + 8 * HOUR_MS,
          aprobado: 0
        },
        reviews: [
          {
            id: "r_demo_1",
            autorId: "u_jefa_demo",
            autorNombre: "Patty",
            tipo: "devuelta",
            comentario: "Falta incluir el resumen ejecutivo al inicio y la columna de variación porcentual.",
            creadaEn: now - 3 * DAY_MS
          },
          {
            id: "r_demo_2",
            autorId: "u_jefa_demo",
            autorNombre: "Patty",
            tipo: "devuelta",
            comentario: "Excelente avance en la tabla, pero falta ajustar los totales del trimestre y agregar fuente de datos.",
            creadaEn: now - (1 * DAY_MS + 2 * HOUR_MS)
          }
        ]
      },
      {
        id: "t_demo_3",
        titulo: "Consolidar inventario de materiales Q4",
        descripcion: "Validar conteo físico contra registros del sistema y documentar cualquier diferencia encontrada.",
        asignadoA: "u_trab_demo",
        creadaPor: "u_jefa_demo",
        estado: "en_proceso",
        estadoDesde: now - (3 * DAY_MS + 5 * HOUR_MS), // >= 3 días → NARANJA
        creadaEn: now - 4 * DAY_MS,
        revisadaPendiente: false,
        tiemposAcumulados: { pendiente: 19 * HOUR_MS, en_proceso: 0, revision: 0, aprobado: 0 },
        reviews: []
      },
      {
        id: "t_demo_4",
        titulo: "Propuesta de presupuesto anual 2027",
        descripcion: "Integrar cotizaciones de proveedores clave y proyección trimestral lista para aprobación.",
        asignadoA: "u_trab_demo",
        creadaPor: "u_jefa_demo",
        estado: "revision",
        estadoDesde: now - (5 * DAY_MS + 3 * HOUR_MS), // >= 5 días → ROJO
        creadaEn: now - 8 * DAY_MS,
        revisadaPendiente: false,
        tiemposAcumulados: { pendiente: 10 * HOUR_MS, en_proceso: 2 * DAY_MS + 11 * HOUR_MS, revision: 0, aprobado: 0 },
        reviews: []
      },
      {
        id: "t_demo_5",
        titulo: "Minuta de reunión de cierre de mes",
        descripcion: "Documentar acuerdos, responsables y fechas compromiso acordadas en la sesión operativa.",
        asignadoA: "u_trab_demo",
        creadaPor: "u_jefa_demo",
        estado: "aprobado",
        estadoDesde: now - (14 * HOUR_MS + 18 * MINUTE_MS),
        creadaEn: now - 3 * DAY_MS,
        revisadaPendiente: false,
        tiemposAcumulados: {
          pendiente: 8 * HOUR_MS,
          en_proceso: 1 * DAY_MS + 10 * HOUR_MS,
          revision: 15 * HOUR_MS + 42 * MINUTE_MS,
          aprobado: 0
        },
        reviews: [
          {
            id: "r_demo_3",
            autorId: "u_jefa_demo",
            autorNombre: "Patty",
            tipo: "aprobada",
            comentario: "Documento claro y completo. Acuerdos y responsables bien definidos, aprobado.",
            creadaEn: now - (14 * HOUR_MS + 18 * MINUTE_MS)
          }
        ]
      }
    ];

    return { version: 2, users, tasks };
  }

  const DemoStore = {
    load() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) {
          const seed = buildSeedData();
          this.save(seed);
          return seed;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.users) || !Array.isArray(parsed.tasks)) {
          throw new Error("Estructura inválida");
        }
        // Compatibilidad directa con datos guardados en Fase 1 (agrega activo: true por defecto)
        parsed.users = parsed.users.map((u) => ({
          ...u,
          activo: u.activo !== false
        }));
        parsed.tasks = parsed.tasks.map((t) => ({
          id: t.id || generateId("t"),
          titulo: String(t.titulo || "Sin título"),
          descripcion: String(t.descripcion || ""),
          asignadoA: t.asignadoA || "",
          creadaPor: t.creadaPor || "",
          estado: STATE_LABELS[t.estado] ? t.estado : "pendiente",
          estadoDesde: Number(t.estadoDesde) || Date.now(),
          creadaEn: Number(t.creadaEn) || Date.now(),
          revisadaPendiente: Boolean(t.revisadaPendiente),
          tiemposAcumulados: Object.assign(
            { pendiente: 0, en_proceso: 0, revision: 0, aprobado: 0 },
            t.tiemposAcumulados || {}
          ),
          reviews: Array.isArray(t.reviews) ? t.reviews : []
        }));
        return parsed;
      } catch (err) {
        console.warn("No se pudo leer localStorage; cargando seed:", err);
        const seed = buildSeedData();
        this.save(seed);
        return seed;
      }
    },

    save(data) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        return true;
      } catch (err) {
        showToast("No se pudo guardar en localStorage.", "error");
        return false;
      }
    },

    resetToSeed() {
      const seed = buildSeedData();
      this.save(seed);
      return seed;
    },

    loadSession() {
      try {
        const raw = localStorage.getItem(SESSION_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    },

    saveSession(userId) {
      try {
        localStorage.setItem(SESSION_KEY, JSON.stringify({ userId, loginAt: Date.now() }));
      } catch {
        // Ignorar si almacenamiento está bloqueado
      }
    },

    clearSession() {
      try {
        localStorage.removeItem(SESSION_KEY);
      } catch {
        // Ignorar
      }
    }
  };

  /* ======================================================================
     4. CONTROL DE TIEMPOS POR ETAPA
     ====================================================================== */
  const TimeTracker = {
    formatDuration(ms) {
      const safeMs = Math.max(0, Number(ms) || 0);
      const totalMinutes = Math.floor(safeMs / MINUTE_MS);
      if (totalMinutes < 1) return "< 1 min";
      if (totalMinutes < 60) return `${totalMinutes} min`;

      const totalHours = Math.floor(totalMinutes / 60);
      const remainingMinutes = totalMinutes % 60;
      if (totalHours < 24) {
        return remainingMinutes > 0
          ? `${totalHours} h ${remainingMinutes} min`
          : `${totalHours} h`;
      }

      const days = Math.floor(totalHours / 24);
      const remainingHours = totalHours % 24;
      const dayLabel = days === 1 ? "día" : "días";
      return remainingHours > 0 ? `${days} ${dayLabel} ${remainingHours} h` : `${days} ${dayLabel}`;
    },

    getElapsedInCurrentState(task, now = Date.now()) {
      return Math.max(0, now - Number(task.estadoDesde || now));
    },

    getAgingLevel(elapsedMs) {
      if (elapsedMs >= AGE_RED_MS) return "red";
      if (elapsedMs >= AGE_ORANGE_MS) return "orange";
      return "normal";
    },

    getAgingLabel(level) {
      if (level === "red") return "Crítico (5+ días)";
      if (level === "orange") return "Atención (3+ días)";
      return "En tiempo (0–2 días)";
    },

    getTotalTimeInStage(task, stageId, now = Date.now()) {
      const accumulated = Number(task.tiemposAcumulados?.[stageId] || 0);
      if (task.estado === stageId) {
        return accumulated + this.getElapsedInCurrentState(task, now);
      }
      return accumulated;
    }
  };

  /* ======================================================================
     5. REGLAS DE TRANSICIÓN (VALIDACIÓN EN CLIENTE; EN SUPABASE REFORZADA
        POR RLS + TRIGGER BEFORE UPDATE EN POSTGRESQL)
     ====================================================================== */
  const WorkflowRules = {
    canCreateTask(user) {
      return Boolean(user && user.rol === "jefa" && user.activo !== false);
    },

    validateTransition(user, task, targetState, options = {}) {
      if (!user || user.activo === false) {
        return { allowed: false, message: "Debes iniciar sesión con una cuenta activa." };
      }
      if (!task) {
        return { allowed: false, message: "No se encontró la tarea seleccionada." };
      }
      if (!STATE_LABELS[targetState]) {
        return { allowed: false, message: "Estado destino inválido." };
      }

      const fromState = task.estado;
      if (fromState === targetState) {
        return { allowed: false, message: "La tarea ya se encuentra en esa columna." };
      }

      if (fromState === "pendiente" && targetState === "en_proceso") {
        if (user.rol === "jefa") {
          return {
            allowed: false,
            message: "Acción no permitida: la Jefa no puede mover tareas de Pendiente a En proceso. Solo el trabajador asignado puede iniciar la tarea."
          };
        }
        if (task.asignadoA !== user.id) {
          return {
            allowed: false,
            message: "Acción no permitida: solo el trabajador asignado puede iniciar esta tarea."
          };
        }
        return { allowed: true };
      }

      if (fromState === "en_proceso" && targetState === "revision") {
        if (user.rol === "jefa") {
          return {
            allowed: false,
            message: "Acción no permitida: solo el trabajador asignado puede enviar la tarea a Revisión."
          };
        }
        if (task.asignadoA !== user.id) {
          return {
            allowed: false,
            message: "Acción no permitida: solo el trabajador asignado puede mover esta tarea."
          };
        }
        return { allowed: true };
      }

      if (fromState === "revision" && targetState === "aprobado") {
        if (user.rol !== "jefa") {
          return {
            allowed: false,
            message: "Acción no permitida: solo la Jefa puede aprobar tareas en Revisión."
          };
        }
        if (!options.skipCommentCheck && !String(options.comment || "").trim()) {
          return {
            allowed: false,
            message: "Debes escribir un comentario de aprobación obligatorio."
          };
        }
        return { allowed: true, requiresComment: true, reviewType: "aprobada" };
      }

      if (fromState === "revision" && targetState === "pendiente") {
        if (user.rol !== "jefa") {
          return {
            allowed: false,
            message: "Acción no permitida: solo la Jefa puede devolver tareas desde Revisión."
          };
        }
        if (!options.skipCommentCheck && !String(options.comment || "").trim()) {
          return {
            allowed: false,
            message: "Debes escribir un comentario explicando qué corregir antes de devolver la tarea."
          };
        }
        return { allowed: true, requiresComment: true, reviewType: "devuelta" };
      }

      return {
        allowed: false,
        message: `Transición no permitida de "${STATE_LABELS[fromState]}" a "${STATE_LABELS[targetState]}" para tu rol activo (${user.rol === "jefa" ? "Jefa" : "Trabajador"}).`
      };
    },

    executeDemoTransition(user, task, targetState, comment = "") {
      const check = this.validateTransition(user, task, targetState, { comment });
      if (!check.allowed) {
        return { ok: false, message: check.message };
      }

      const now = Date.now();
      const prevState = task.estado;
      const elapsedInPrev = Math.max(0, now - Number(task.estadoDesde || now));

      if (!task.tiemposAcumulados) {
        task.tiemposAcumulados = { pendiente: 0, en_proceso: 0, revision: 0, aprobado: 0 };
      }
      task.tiemposAcumulados[prevState] = Number(task.tiemposAcumulados[prevState] || 0) + elapsedInPrev;

      task.estado = targetState;
      task.estadoDesde = now;

      const trimmedComment = String(comment || "").trim();
      if (prevState === "revision" && targetState === "aprobado") {
        task.revisadaPendiente = false;
        task.reviews.push({
          id: generateId("r"),
          autorId: user.id,
          autorNombre: user.nombre,
          tipo: "aprobada",
          comentario: trimmedComment,
          creadaEn: now
        });
      } else if (prevState === "revision" && targetState === "pendiente") {
        task.revisadaPendiente = true;
        task.reviews.push({
          id: generateId("r"),
          autorId: user.id,
          autorNombre: user.nombre,
          tipo: "devuelta",
          comentario: trimmedComment,
          creadaEn: now
        });
      } else if (prevState === "en_proceso" && targetState === "revision") {
        task.revisadaPendiente = false;
      }

      return { ok: true, prevState, targetState };
    }
  };

  /* ======================================================================
     6. ESTADO EN MEMORIA Y REFERENCIAS DEL DOM
     ====================================================================== */
  let backendMode = "demo"; // "supabase" | "demo"
  let appData = { users: [], tasks: [] };
  let currentUser = null;
  let timerHandle = null;
  let lastMovedTaskId = null;
  let draggedTaskId = null;
  let suppressRealtimeToastUntil = 0;
  let realtimeReloadTimer = null;
  let authSubscription = null;
  let isSyncing = false;
  let pendingReview = null;

  const expandedReviews = new Set();
  const expandedTimes = new Set();

  const els = {
    loginView: document.getElementById("loginView"),
    appView: document.getElementById("appView"),
    loginModeBadge: document.getElementById("loginModeBadge"),
    loginModeText: document.getElementById("loginModeText"),
    loginForm: document.getElementById("loginForm"),
    loginUsername: document.getElementById("loginUsername"),
    loginPassword: document.getElementById("loginPassword"),
    loginError: document.getElementById("loginError"),
    loginSubmitBtn: document.getElementById("loginSubmitBtn"),
    togglePasswordBtn: document.getElementById("togglePasswordBtn"),
    fillJefaBtn: document.getElementById("fillJefaBtn"),
    fillWorkerBtn: document.getElementById("fillWorkerBtn"),
    fillJefaHint: document.getElementById("fillJefaHint"),
    fillWorkerHint: document.getElementById("fillWorkerHint"),
    demoAccountsTitle: document.getElementById("demoAccountsTitle"),
    loginFootnote: document.getElementById("loginFootnote"),

    connectionBadge: document.getElementById("connectionBadge"),
    connectionBadgeText: document.getElementById("connectionBadgeText"),
    demoModeBanner: document.getElementById("demoModeBanner"),
    loadingBar: document.getElementById("loadingBar"),
    loadingBarText: document.getElementById("loadingBarText"),
    syncHintText: document.getElementById("syncHintText"),

    headerAvatar: document.getElementById("headerAvatar"),
    headerUserName: document.getElementById("headerUserName"),
    headerUserPuesto: document.getElementById("headerUserPuesto"),
    headerRoleBadge: document.getElementById("headerRoleBadge"),
    topbarSubtitle: document.getElementById("topbarSubtitle"),
    logoutBtn: document.getElementById("logoutBtn"),

    kpiRow: document.getElementById("kpiRow"),
    searchInput: document.getElementById("searchInput"),
    workerFilterGroup: document.getElementById("workerFilterGroup"),
    workerFilter: document.getElementById("workerFilter"),
    ageFilter: document.getElementById("ageFilter"),
    jefaActions: document.getElementById("jefaActions"),
    workerBanner: document.getElementById("workerBanner"),
    openNewTaskBtn: document.getElementById("openNewTaskBtn"),
    openUsersBtn: document.getElementById("openUsersBtn"),
    resetDemoBtn: document.getElementById("resetDemoBtn"),

    kanbanBoard: document.getElementById("kanbanBoard"),

    newTaskModal: document.getElementById("newTaskModal"),
    newTaskForm: document.getElementById("newTaskForm"),
    taskTitleInput: document.getElementById("taskTitleInput"),
    taskDescInput: document.getElementById("taskDescInput"),
    taskAssigneeSelect: document.getElementById("taskAssigneeSelect"),
    newTaskSubmitBtn: document.getElementById("newTaskSubmitBtn"),
    newTaskError: document.getElementById("newTaskError"),

    reviewModal: document.getElementById("reviewModal"),
    reviewForm: document.getElementById("reviewForm"),
    reviewModalTitle: document.getElementById("reviewModalTitle"),
    reviewActionBanner: document.getElementById("reviewActionBanner"),
    reviewContextBox: document.getElementById("reviewContextBox"),
    reviewCommentLabel: document.getElementById("reviewCommentLabel"),
    reviewCommentInput: document.getElementById("reviewCommentInput"),
    reviewSubmitBtn: document.getElementById("reviewSubmitBtn"),
    reviewError: document.getElementById("reviewError"),

    usersModal: document.getElementById("usersModal"),
    newUserForm: document.getElementById("newUserForm"),
    newUserName: document.getElementById("newUserName"),
    newUserPuesto: document.getElementById("newUserPuesto"),
    newUserUsername: document.getElementById("newUserUsername"),
    newUserPassword: document.getElementById("newUserPassword"),
    newUserPasswordHint: document.getElementById("newUserPasswordHint"),
    newUserEmailHint: document.getElementById("newUserEmailHint"),
    newUserRole: document.getElementById("newUserRole"),
    newUserSubmitBtn: document.getElementById("newUserSubmitBtn"),
    newUserError: document.getElementById("newUserError"),
    usersTotalCount: document.getElementById("usersTotalCount"),
    usersTableBody: document.getElementById("usersTableBody"),
    usersStorageNote: document.getElementById("usersStorageNote"),

    toastContainer: document.getElementById("toastContainer")
  };

  /* ======================================================================
     7. UTILIDADES DE UI (TOASTS, MODALES, LOADING, MODO)
     ====================================================================== */
  function showToast(message, type = "info", durationMs = 4200) {
    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    toast.setAttribute("role", "status");

    const msgSpan = document.createElement("span");
    msgSpan.className = "toast-msg";
    msgSpan.textContent = message;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "toast-close";
    closeBtn.setAttribute("aria-label", "Cerrar notificación");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => toast.remove());

    toast.appendChild(msgSpan);
    toast.appendChild(closeBtn);
    els.toastContainer.appendChild(toast);

    if (durationMs > 0) {
      setTimeout(() => {
        if (toast.isConnected) toast.remove();
      }, durationMs);
    }
  }

  function setLoading(loading, text = "Sincronizando datos con Supabase...") {
    isSyncing = Boolean(loading);
    els.loadingBarText.textContent = text;
    els.loadingBar.classList.toggle("hidden", !loading);
  }

  function openModal(modalEl, focusEl = null) {
    modalEl.classList.remove("hidden");
    if (focusEl) setTimeout(() => focusEl.focus(), 40);
  }

  function closeModal(modalEl) {
    modalEl.classList.add("hidden");
    if (modalEl === els.reviewModal) pendingReview = null;
  }

  function closeAllModals() {
    closeModal(els.newTaskModal);
    closeModal(els.reviewModal);
    closeModal(els.usersModal);
  }

  function updateModeIndicators(reason = null) {
    const isSupa = backendMode === "supabase";

    els.loginModeBadge.className = `mode-pill ${isSupa ? "supabase" : "demo"}`;
    els.loginModeText.textContent = isSupa
      ? "Conectado a Supabase · Tiempo real"
      : "Modo demo: sin conexión a Supabase";

    els.connectionBadge.className = `mode-pill ${isSupa ? "supabase" : "demo"}`;
    els.connectionBadgeText.textContent = isSupa
      ? "Supabase en vivo"
      : "Modo demo (localStorage)";

    els.demoModeBanner.classList.toggle("hidden", isSupa);
    els.resetDemoBtn.classList.toggle("hidden", isSupa);

    els.syncHintText.textContent = isSupa
      ? "Realtime activo · Tiempos cada 30 s"
      : "Tiempos en vivo (actualización cada 30 s)";

    // Ajustar credenciales de ejemplo y pistas según el backend activo
    if (isSupa) {
      els.demoAccountsTitle.textContent = "Cuentas seed de schema.sql (clic para rellenar)";
      els.fillJefaBtn.dataset.fillPass = "123456";
      els.fillWorkerBtn.dataset.fillPass = "123456";
      els.fillJefaHint.textContent = "patty2026 / 123456";
      els.fillWorkerHint.textContent = "patty2026T / 123456";
      els.loginFootnote.textContent = "Autenticación real con Supabase Auth (@miapp.local) y seguridad RLS en PostgreSQL.";
      els.newUserPasswordHint.textContent = "Mínimo 6 caracteres (Supabase Auth).";
      els.newUserEmailHint.classList.remove("hidden");
      els.usersStorageNote.textContent = "Los usuarios nuevos se crean de forma segura mediante la Edge Function create-user (sin exponer service_role en el navegador).";
    } else {
      els.demoAccountsTitle.textContent = "Cuentas precargadas demo (clic para rellenar)";
      els.fillJefaBtn.dataset.fillPass = "1234";
      els.fillWorkerBtn.dataset.fillPass = "1234";
      els.fillJefaHint.textContent = "patty2026 / 1234";
      els.fillWorkerHint.textContent = "patty2026T / 1234";
      els.loginFootnote.textContent =
        reason === "service_role_forbidden"
          ? "Por seguridad se bloqueó una clave secreta en config.js. Usando modo demo localStorage."
          : "Modo demo: sin conexión a Supabase. Los datos se guardan en este navegador (configura config.js para Fase 2).";
      els.newUserPasswordHint.textContent = "Modo demo local (en Fase 2 Supabase exige mínimo 6 caracteres).";
      els.newUserEmailHint.classList.add("hidden");
      els.usersStorageNote.textContent = "Modo demo: los usuarios se guardan en localStorage. Al conectar Supabase usarán la Edge Function create-user.";
    }
  }

  /* ======================================================================
     8. SINCRONIZACIÓN DE DATOS Y REALTIME
     ====================================================================== */
  function markLocalMutation() {
    // Evita mostrar toast de "actualizado por otro usuario" para nuestra propia escritura
    suppressRealtimeToastUntil = Date.now() + 2000;
  }

  async function refreshSupabaseData({ showLoader = false, notifyIfExternal = false } = {}) {
    if (backendMode !== "supabase" || !currentUser) return;
    if (showLoader) setLoading(true, "Cargando tablero desde Supabase...");
    try {
      const fresh = await window.KanbanSupabase.loadAllData();
      appData = fresh;

      // Sincronizar datos del usuario actual y expulsar si fue desactivado
      const freshMe = fresh.users.find((u) => u.id === currentUser.id);
      if (freshMe) {
        if (!freshMe.activo) {
          showToast("Tu cuenta fue desactivada por la Jefa. Cerrando sesión...", "error", 6000);
          await handleLogout({ silent: true });
          return;
        }
        currentUser = freshMe;
      }

      renderView();
      if (!els.usersModal.classList.contains("hidden")) {
        renderUsersTable();
      }
      if (notifyIfExternal) {
        showToast("Tablero actualizado en tiempo real.", "info", 2800);
      }
    } catch (err) {
      showToast(err.message || "Error sincronizando con Supabase.", "error", 5200);
    } finally {
      if (showLoader) setLoading(false);
    }
  }

  function startRealtimeIfNeeded() {
    if (backendMode !== "supabase" || !currentUser) return;
    window.KanbanSupabase.subscribeRealtime({
      userId: currentUser.id,
      rol: currentUser.rol,
      onChange: (evt) => {
        const isSelfWrite = Date.now() < suppressRealtimeToastUntil;
        // Agrupa ráfagas de eventos (ej. review INSERT + task UPDATE) en una sola recarga
        if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
        realtimeReloadTimer = setTimeout(() => {
          realtimeReloadTimer = null;
          if (!currentUser) return;
          if (evt.table === "profiles" && evt.payload?.new?.id === currentUser.id && evt.payload.new.activo === false) {
            showToast("Tu cuenta fue desactivada por la Jefa. Cerrando sesión...", "error", 6000);
            handleLogout({ silent: true });
            return;
          }
          refreshSupabaseData({ showLoader: false, notifyIfExternal: !isSelfWrite });
        }, 250);
      }
    });
  }

  /* ======================================================================
     9. AUTENTICACIÓN Y SESIÓN
     ====================================================================== */
  function getUserById(userId) {
    return appData.users.find((u) => u.id === userId) || null;
  }

  function getActiveWorkers() {
    return appData.users.filter((u) => u.rol === "trabajador" && u.activo !== false);
  }

  function getAllWorkers() {
    return appData.users.filter((u) => u.rol === "trabajador");
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    const username = els.loginUsername.value.trim();
    const password = els.loginPassword.value;

    els.loginError.classList.add("hidden");

    if (!username || !password) {
      els.loginError.textContent = "Por favor ingresa tu usuario y contraseña.";
      els.loginError.classList.remove("hidden");
      return;
    }

    if (backendMode === "supabase") {
      els.loginSubmitBtn.disabled = true;
      els.loginSubmitBtn.textContent = "Ingresando...";
      try {
        const profile = await window.KanbanSupabase.login(username, password);
        currentUser = profile;
        els.loginForm.reset();
        resetFilters();
        await refreshSupabaseData({ showLoader: true });
        startRealtimeIfNeeded();
        showToast(`Bienvenido(a), ${profile.nombre} (${profile.rol === "jefa" ? "Jefa" : "Trabajador"}).`, "success");
      } catch (err) {
        els.loginError.textContent = err.message || "No se pudo iniciar sesión.";
        els.loginError.classList.remove("hidden");
      } finally {
        els.loginSubmitBtn.disabled = false;
        els.loginSubmitBtn.textContent = "Iniciar sesión";
      }
      return;
    }

    // Modo demo (localStorage)
    const matchedUser = appData.users.find(
      (u) => u.usuario.toLowerCase() === username.toLowerCase() && u.password === password
    );

    if (!matchedUser) {
      els.loginError.textContent = "Usuario o contraseña incorrectos. Verifica tus credenciales.";
      els.loginError.classList.remove("hidden");
      return;
    }

    if (matchedUser.activo === false) {
      els.loginError.textContent = "Tu cuenta está desactivada. Contacta a la Jefa para reactivarla.";
      els.loginError.classList.remove("hidden");
      return;
    }

    currentUser = matchedUser;
    DemoStore.saveSession(matchedUser.id);
    els.loginForm.reset();
    resetFilters();
    renderView();
    showToast(`Bienvenido(a), ${matchedUser.nombre} (${matchedUser.rol === "jefa" ? "Jefa" : "Trabajador"}).`, "success");
  }

  async function handleLogout({ silent = false } = {}) {
    if (realtimeReloadTimer) {
      clearTimeout(realtimeReloadTimer);
      realtimeReloadTimer = null;
    }
    stopLiveTimer();
    closeAllModals();
    expandedReviews.clear();
    expandedTimes.clear();

    if (backendMode === "supabase") {
      try {
        await window.KanbanSupabase.logout();
      } catch (err) {
        console.warn("Error cerrando sesión en Supabase:", err);
      }
      appData = { users: [], tasks: [] };
    } else {
      DemoStore.clearSession();
    }

    currentUser = null;
    renderView();
    if (!silent) {
      showToast("Sesión cerrada correctamente.", "info");
    }
  }

  function resetFilters() {
    els.searchInput.value = "";
    els.ageFilter.value = "all";
    els.workerFilter.value = "all";
  }

  /* ======================================================================
     10. TIEMPOS EN VIVO (CADA 30 SEGUNDOS)
     ====================================================================== */
  function startLiveTimer() {
    stopLiveTimer();
    timerHandle = setInterval(refreshLiveTimers, TIMER_INTERVAL_MS);
  }

  function stopLiveTimer() {
    if (timerHandle !== null) {
      clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  function refreshLiveTimers() {
    if (!currentUser) return;
    const now = Date.now();
    let orangeCount = 0;
    let redCount = 0;

    const visibleTasks = getRoleScopedTasks();
    visibleTasks.forEach((task) => {
      const elapsed = TimeTracker.getElapsedInCurrentState(task, now);
      const level = TimeTracker.getAgingLevel(elapsed);
      if (level === "orange") orangeCount += 1;
      if (level === "red") redCount += 1;

      const card = document.querySelector(`.task-card[data-task-id="${CSS.escape(task.id)}"]`);
      if (!card) return;

      card.classList.remove("age-level-normal", "age-level-orange", "age-level-red");
      card.classList.add(`age-level-${level}`);

      const badge = card.querySelector("[data-timer-badge]");
      if (badge) {
        badge.classList.remove("age-normal", "age-orange", "age-red");
        badge.classList.add(`age-${level}`);
        badge.title = `En "${STATE_LABELS[task.estado]}" desde ${formatDateTime(task.estadoDesde)} — ${TimeTracker.getAgingLabel(level)}`;
        const textEl = badge.querySelector("[data-timer-text]");
        if (textEl) textEl.textContent = TimeTracker.formatDuration(elapsed);
      }

      STATES.forEach((st) => {
        const stageValEl = card.querySelector(`[data-stage-time="${st.id}"]`);
        if (stageValEl) {
          stageValEl.textContent = TimeTracker.formatDuration(TimeTracker.getTotalTimeInStage(task, st.id, now));
        }
      });
    });

    const orangeKpi = document.querySelector('[data-kpi="orange"]');
    const redKpi = document.querySelector('[data-kpi="red"]');
    if (orangeKpi) orangeKpi.textContent = String(orangeCount);
    if (redKpi) redKpi.textContent = String(redCount);
  }

  /* ======================================================================
     11. FILTRADO Y RENDERIZADO DEL TABLERO
     ====================================================================== */
  function getRoleScopedTasks() {
    if (!currentUser) return [];
    if (currentUser.rol === "jefa") return appData.tasks;
    return appData.tasks.filter((t) => t.asignadoA === currentUser.id);
  }

  function getFilteredTasks() {
    const scoped = getRoleScopedTasks();
    const searchTerm = els.searchInput.value.trim().toLowerCase();
    const workerId = currentUser?.rol === "jefa" ? els.workerFilter.value : "all";
    const ageFilter = els.ageFilter.value;
    const now = Date.now();

    return scoped.filter((task) => {
      if (workerId && workerId !== "all" && task.asignadoA !== workerId) return false;
      if (searchTerm) {
        const hay = `${task.titulo} ${task.descripcion}`.toLowerCase();
        if (!hay.includes(searchTerm)) return false;
      }
      if (ageFilter !== "all") {
        const level = TimeTracker.getAgingLevel(TimeTracker.getElapsedInCurrentState(task, now));
        if (ageFilter === "alert" && level === "normal") return false;
        if (ageFilter === "orange" && level !== "orange") return false;
        if (ageFilter === "red" && level !== "red") return false;
      }
      return true;
    });
  }

  function renderView() {
    if (!currentUser) {
      els.appView.classList.add("hidden");
      els.loginView.classList.remove("hidden");
      stopLiveTimer();
      return;
    }

    els.loginView.classList.add("hidden");
    els.appView.classList.remove("hidden");

    const isJefa = currentUser.rol === "jefa";
    els.headerAvatar.textContent = getInitials(currentUser.nombre);
    els.headerAvatar.className = `avatar role-${currentUser.rol}`;
    els.headerUserName.textContent = currentUser.nombre;
    els.headerUserPuesto.textContent = currentUser.puesto;
    els.headerRoleBadge.textContent = isJefa ? "Jefa" : "Trabajador";
    els.headerRoleBadge.className = `role-badge ${currentUser.rol}`;
    els.topbarSubtitle.textContent = isJefa
      ? "Panel de supervisión · Vista de todas las tareas"
      : "Mis tareas asignadas · Seguimiento y revisiones";

    els.jefaActions.classList.toggle("hidden", !isJefa);
    els.workerFilterGroup.classList.toggle("hidden", !isJefa);
    els.workerBanner.classList.toggle("hidden", isJefa);

    populateWorkerSelectors();
    renderBoard();
    startLiveTimer();
  }

  function populateWorkerSelectors() {
    const allWorkers = getAllWorkers();
    const activeWorkers = getActiveWorkers();

    // Filtro muestra también inactivos (etiquetados) para no perder historial de tareas
    const currentFilter = els.workerFilter.value || "all";
    els.workerFilter.innerHTML = [
      `<option value="all">Todos los trabajadores</option>`,
      ...allWorkers.map(
        (w) =>
          `<option value="${escapeHtml(w.id)}">${escapeHtml(w.nombre)} — ${escapeHtml(w.puesto)}${w.activo === false ? " (Inactivo)" : ""}</option>`
      )
    ].join("");
    els.workerFilter.value = allWorkers.some((w) => w.id === currentFilter) || currentFilter === "all"
      ? currentFilter
      : "all";

    // Selector de asignación: EXCLUSIVAMENTE trabajadores activos
    const assigneePrev = els.taskAssigneeSelect.value;
    if (activeWorkers.length === 0) {
      els.taskAssigneeSelect.innerHTML = `<option value="">No hay trabajadores activos disponibles</option>`;
    } else {
      els.taskAssigneeSelect.innerHTML = [
        `<option value="">Selecciona un trabajador activo...</option>`,
        ...activeWorkers.map(
          (w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.nombre)} (${escapeHtml(w.puesto)})</option>`
        )
      ].join("");
      if (activeWorkers.some((w) => w.id === assigneePrev)) {
        els.taskAssigneeSelect.value = assigneePrev;
      }
    }
  }

  function renderKpis(scopedTasks, now) {
    const counts = { pendiente: 0, en_proceso: 0, revision: 0, aprobado: 0, orange: 0, red: 0 };
    scopedTasks.forEach((task) => {
      counts[task.estado] = (counts[task.estado] || 0) + 1;
      const level = TimeTracker.getAgingLevel(TimeTracker.getElapsedInCurrentState(task, now));
      if (level === "orange") counts.orange += 1;
      if (level === "red") counts.red += 1;
    });

    const cards = [
      { cls: "k-pendiente", label: "Pendiente", value: counts.pendiente, sub: "Por iniciar", key: "pendiente" },
      { cls: "k-en_proceso", label: "En proceso", value: counts.en_proceso, sub: "En ejecución", key: "en_proceso" },
      { cls: "k-revision", label: "Revisión", value: counts.revision, sub: "Por revisar (Jefa)", key: "revision" },
      { cls: "k-aprobado", label: "Aprobado", value: counts.aprobado, sub: "Completadas", key: "aprobado" },
      { cls: "k-orange", label: "Alerta 3+ días", value: counts.orange, sub: "Naranja en etapa", key: "orange" },
      { cls: "k-red", label: "Crítico 5+ días", value: counts.red, sub: "Rojo en etapa", key: "red" }
    ];

    els.kpiRow.innerHTML = cards
      .map(
        (c) => `
          <div class="kpi-card ${c.cls}">
            <div>
              <div class="kpi-label">${escapeHtml(c.label)}</div>
              <div class="kpi-sub">${escapeHtml(c.sub)}</div>
            </div>
            <div class="kpi-value" data-kpi="${c.key}">${c.value}</div>
          </div>
        `
      )
      .join("");
  }

  function renderBoard() {
    if (!currentUser) return;
    const now = Date.now();
    const scopedTasks = getRoleScopedTasks();
    const filteredTasks = getFilteredTasks();

    renderKpis(scopedTasks, now);

    STATES.forEach((stateDef) => {
      const listEl = els.kanbanBoard.querySelector(`[data-list="${stateDef.id}"]`);
      const countEl = els.kanbanBoard.querySelector(`[data-count="${stateDef.id}"]`);
      const columnTasks = filteredTasks
        .filter((t) => t.estado === stateDef.id)
        .sort((a, b) => a.estadoDesde - b.estadoDesde);

      countEl.textContent = String(columnTasks.length);
      listEl.innerHTML = columnTasks.length === 0
        ? `<div class="column-empty">Sin tareas en ${escapeHtml(stateDef.label)}</div>`
        : columnTasks.map((task) => buildTaskCardHtml(task, now)).join("");
    });

    bindCardInteractions();

    if (lastMovedTaskId) {
      const movedCard = document.querySelector(`.task-card[data-task-id="${CSS.escape(lastMovedTaskId)}"]`);
      if (movedCard) {
        movedCard.classList.add("just-moved");
        setTimeout(() => movedCard.classList.remove("just-moved"), 600);
      }
      lastMovedTaskId = null;
    }
  }

  function buildTaskCardHtml(task, now) {
    const assignee = getUserById(task.asignadoA);
    const assigneeName = assignee ? assignee.nombre : "Trabajador";
    const assigneePuesto = assignee
      ? `${assignee.puesto}${assignee.activo === false ? " · Inactivo" : ""}`
      : "Asignado";

    const elapsedMs = TimeTracker.getElapsedInCurrentState(task, now);
    const agingLevel = TimeTracker.getAgingLevel(elapsedMs);
    const formattedElapsed = TimeTracker.formatDuration(elapsedMs);

    const reviews = Array.isArray(task.reviews) ? task.reviews : [];
    const returnCount = reviews.filter((r) => r.tipo === "devuelta").length;
    const latestReview = reviews.length > 0 ? reviews[reviews.length - 1] : null;
    const isJefa = currentUser.rol === "jefa";
    const isAssignedWorker = currentUser.rol === "trabajador" && task.asignadoA === currentUser.id;

    let latestReviewHtml = "";
    if (latestReview) {
      const typeLabel = latestReview.tipo === "devuelta" ? "Última devolución de Jefa" : "Comentario de aprobación";
      latestReviewHtml = `
        <div class="latest-review-box ${escapeHtml(latestReview.tipo)}">
          <div class="latest-review-head">
            <span>${typeLabel}${returnCount > 1 && latestReview.tipo === "devuelta" ? ` (${returnCount} devoluciones)` : ""}</span>
            <span>${escapeHtml(formatDateTime(latestReview.creadaEn))}</span>
          </div>
          <p class="latest-review-text">${escapeHtml(latestReview.comentario)}</p>
        </div>
      `;
    }

    let reviewsHistoryHtml = "";
    if (reviews.length > 0) {
      const isOpen = expandedReviews.has(task.id) ? " open" : "";
      const itemsHtml = [...reviews]
        .map((rev, idx) => ({ rev, number: idx + 1 }))
        .reverse()
        .map(
          ({ rev, number }) => `
            <div class="review-item ${escapeHtml(rev.tipo)}">
              <div class="review-item-head">
                <span class="review-type-pill ${escapeHtml(rev.tipo)}">
                  Rev. #${number} · ${rev.tipo === "devuelta" ? "Devuelta" : "Aprobada"}
                </span>
                <span class="review-date">${escapeHtml(formatDateTime(rev.creadaEn))}</span>
              </div>
              <div class="review-author">Autor: ${escapeHtml(rev.autorNombre || "Jefa")}</div>
              <p class="review-comment">${escapeHtml(rev.comentario)}</p>
            </div>
          `
        )
        .join("");

      reviewsHistoryHtml = `
        <details class="card-details" data-details-type="reviews" data-task-id="${escapeHtml(task.id)}"${isOpen}>
          <summary>
            <span>Historial de revisiones (${reviews.length})</span>
            <span class="summary-arrow" aria-hidden="true">&#9660;</span>
          </summary>
          <div class="details-body">${itemsHtml}</div>
        </details>
      `;
    }

    let stageTimesHtml = "";
    if (isJefa) {
      const isOpen = expandedTimes.has(task.id) ? " open" : "";
      const cellsHtml = STATES.map((st) => {
        const totalMs = TimeTracker.getTotalTimeInStage(task, st.id, now);
        const currentClass = task.estado === st.id ? " is-current" : "";
        return `
          <div class="stage-time-cell${currentClass}">
            <span class="stage-time-name">${escapeHtml(st.label)}${task.estado === st.id ? " · actual" : ""}</span>
            <span class="stage-time-val" data-stage-time="${st.id}">${escapeHtml(TimeTracker.formatDuration(totalMs))}</span>
          </div>
        `;
      }).join("");

      stageTimesHtml = `
        <details class="card-details" data-details-type="times" data-task-id="${escapeHtml(task.id)}"${isOpen}>
          <summary>
            <span>Tiempos por etapa (cuello de botella)</span>
            <span class="summary-arrow" aria-hidden="true">&#9660;</span>
          </summary>
          <div class="details-body">
            <div class="stage-times-grid">${cellsHtml}</div>
          </div>
        </details>
      `;
    }

    let actionsHtml = "";
    if (task.estado === "pendiente") {
      actionsHtml = isAssignedWorker
        ? `<div class="card-actions"><button type="button" class="btn btn-primary btn-sm" data-action="move" data-task-id="${escapeHtml(task.id)}" data-target="en_proceso">Iniciar tarea &rarr;</button></div>`
        : `<div class="card-status-note">Esperando a que el trabajador asignado inicie la tarea.</div>`;
    } else if (task.estado === "en_proceso") {
      actionsHtml = isAssignedWorker
        ? `<div class="card-actions"><button type="button" class="btn btn-primary btn-sm" data-action="move" data-task-id="${escapeHtml(task.id)}" data-target="revision">Enviar a revisión &rarr;</button></div>`
        : `<div class="card-status-note">En ejecución por el trabajador asignado.</div>`;
    } else if (task.estado === "revision") {
      actionsHtml = isJefa
        ? `<div class="card-actions">
             <button type="button" class="btn btn-warning btn-sm" data-action="review" data-task-id="${escapeHtml(task.id)}" data-target="pendiente">&larr; Devolver</button>
             <button type="button" class="btn btn-success btn-sm" data-action="review" data-task-id="${escapeHtml(task.id)}" data-target="aprobado">&#10003; Aprobar</button>
           </div>`
        : `<div class="card-status-note">Esperando revisión y comentario de la Jefa.</div>`;
    } else if (task.estado === "aprobado") {
      actionsHtml = `<div class="card-status-note" style="color: #166534;">&#10003; Tarea aprobada y finalizada.</div>`;
    }

    const returnedBadgeHtml = task.revisadaPendiente
      ? `<span class="returned-badge">Revisada – pendiente</span>`
      : "";

    return `
      <article
        class="task-card age-level-${agingLevel}"
        data-task-id="${escapeHtml(task.id)}"
        data-state="${escapeHtml(task.estado)}"
        draggable="true"
        title="Usa los botones de acción o arrastra la tarjeta (las reglas de rol se validan en ambos casos)"
      >
        <div class="card-badges">
          <span class="status-badge ${escapeHtml(task.estado)}">${escapeHtml(STATE_LABELS[task.estado])}</span>
          ${returnedBadgeHtml}
          <span
            class="age-badge age-${agingLevel}"
            data-timer-badge
            title="En &quot;${escapeHtml(STATE_LABELS[task.estado])}&quot; desde ${escapeHtml(formatDateTime(task.estadoDesde))} — ${escapeHtml(TimeTracker.getAgingLabel(agingLevel))}"
          >
            <span class="legend-dot" aria-hidden="true"></span>
            <span data-timer-text>${escapeHtml(formattedElapsed)}</span>
          </span>
        </div>

        <div>
          <h3 class="card-title">${escapeHtml(task.titulo)}</h3>
          ${task.descripcion ? `<p class="card-desc" style="margin-top: 4px;">${escapeHtml(task.descripcion)}</p>` : ""}
        </div>

        ${latestReviewHtml}
        ${stageTimesHtml}
        ${reviewsHistoryHtml}

        <div class="card-meta">
          <div class="assignee">
            <span class="avatar sm role-trabajador${assignee?.activo === false ? " inactive" : ""}" aria-hidden="true">${escapeHtml(getInitials(assigneeName))}</span>
            <div class="assignee-text">
              <span class="assignee-name" title="${escapeHtml(assigneeName)}">${escapeHtml(assigneeName)}</span>
              <span class="assignee-role">${escapeHtml(assigneePuesto)}</span>
            </div>
          </div>
          <span class="created-date" title="Fecha de creación: ${escapeHtml(formatDateTime(task.creadaEn))}">
            Creada: ${escapeHtml(formatShortDate(task.creadaEn))}
          </span>
        </div>

        ${actionsHtml}
      </article>
    `;
  }

  function bindCardInteractions() {
    els.kanbanBoard.querySelectorAll("details[data-details-type]").forEach((det) => {
      det.addEventListener("toggle", () => {
        const taskId = det.dataset.taskId;
        const set = det.dataset.detailsType === "reviews" ? expandedReviews : expandedTimes;
        if (det.open) set.add(taskId);
        else set.delete(taskId);
      });
    });

    els.kanbanBoard.querySelectorAll('button[data-action="move"]').forEach((btn) => {
      btn.addEventListener("click", () => attemptMoveTask(btn.dataset.taskId, btn.dataset.target));
    });

    els.kanbanBoard.querySelectorAll('button[data-action="review"]').forEach((btn) => {
      btn.addEventListener("click", () => openReviewModal(btn.dataset.taskId, btn.dataset.target));
    });

    els.kanbanBoard.querySelectorAll(".task-card").forEach((card) => {
      card.addEventListener("dragstart", (event) => {
        draggedTaskId = card.dataset.taskId;
        card.classList.add("dragging");
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", draggedTaskId);
        }
      });
      card.addEventListener("dragend", () => {
        draggedTaskId = null;
        card.classList.remove("dragging");
        clearColumnDragHighlights();
      });
    });
  }

  function clearColumnDragHighlights() {
    els.kanbanBoard.querySelectorAll(".column").forEach((col) => {
      col.classList.remove("drag-over", "drag-over-denied");
    });
  }

  function bindColumnDropZones() {
    els.kanbanBoard.querySelectorAll(".column").forEach((column) => {
      const targetState = column.dataset.state;

      column.addEventListener("dragover", (event) => {
        if (!draggedTaskId) return;
        event.preventDefault();
        const task = appData.tasks.find((t) => t.id === draggedTaskId);
        const check = WorkflowRules.validateTransition(currentUser, task, targetState, {
          skipCommentCheck: true
        });
        column.classList.toggle("drag-over", check.allowed);
        column.classList.toggle("drag-over-denied", !check.allowed && task?.estado !== targetState);
      });

      column.addEventListener("dragleave", (event) => {
        if (!column.contains(event.relatedTarget)) {
          column.classList.remove("drag-over", "drag-over-denied");
        }
      });

      column.addEventListener("drop", (event) => {
        event.preventDefault();
        clearColumnDragHighlights();
        const taskId = draggedTaskId || (event.dataTransfer ? event.dataTransfer.getData("text/plain") : "");
        if (!taskId) return;

        const task = appData.tasks.find((t) => t.id === taskId);
        if (!task || task.estado === targetState) return;

        const check = WorkflowRules.validateTransition(currentUser, task, targetState, {
          skipCommentCheck: true
        });
        if (!check.allowed) {
          showToast(check.message, "error", 5200);
          return;
        }
        if (check.requiresComment) {
          openReviewModal(taskId, targetState);
          return;
        }
        attemptMoveTask(taskId, targetState);
      });
    });
  }

  /* ======================================================================
     12. OPERACIONES DE NEGOCIO (SUPABASE + FALLBACK DEMO)
     ====================================================================== */
  async function attemptMoveTask(taskId, targetState, comment = "") {
    if (isSyncing) return false;
    const task = appData.tasks.find((t) => t.id === taskId);
    const check = WorkflowRules.validateTransition(currentUser, task, targetState, { comment });
    if (!check.allowed) {
      showToast(check.message, "error", 5200);
      return false;
    }

    const prevState = task.estado;

    if (backendMode === "supabase") {
      setLoading(true, "Guardando cambio en Supabase...");
      markLocalMutation();
      try {
        if (prevState === "revision" && (targetState === "aprobado" || targetState === "pendiente")) {
          await window.KanbanSupabase.reviewTask(task.id, targetState, comment.trim());
        } else {
          await window.KanbanSupabase.moveTask(task.id, targetState);
        }
        lastMovedTaskId = task.id;
        await refreshSupabaseData({ showLoader: false });
      } catch (err) {
        showToast(err.message || "La operación fue rechazada por el servidor.", "error", 5600);
        return false;
      } finally {
        setLoading(false);
      }
    } else {
      const result = WorkflowRules.executeDemoTransition(currentUser, task, targetState, comment);
      if (!result.ok) {
        showToast(result.message, "error", 5200);
        return false;
      }
      DemoStore.save(appData);
      lastMovedTaskId = task.id;
      renderBoard();
    }

    if (prevState === "revision" && targetState === "aprobado") {
      showToast(`Tarea "${task.titulo}" aprobada.`, "success");
    } else if (prevState === "revision" && targetState === "pendiente") {
      showToast(`Tarea "${task.titulo}" devuelta a Pendiente como "Revisada – pendiente".`, "warning");
    } else {
      showToast(`Tarea movida a "${STATE_LABELS[targetState]}". Contador de etapa reiniciado.`, "success");
    }
    return true;
  }

  function openNewTaskModal() {
    if (!WorkflowRules.canCreateTask(currentUser)) {
      showToast("Solo la Jefa puede crear nuevas tareas.", "error");
      return;
    }
    els.newTaskForm.reset();
    els.newTaskError.classList.add("hidden");
    populateWorkerSelectors();
    openModal(els.newTaskModal, els.taskTitleInput);
  }

  async function handleNewTaskSubmit(event) {
    event.preventDefault();
    els.newTaskError.classList.add("hidden");

    if (!WorkflowRules.canCreateTask(currentUser)) {
      els.newTaskError.textContent = "Solo la Jefa puede crear tareas en Pendiente.";
      els.newTaskError.classList.remove("hidden");
      return;
    }

    const titulo = els.taskTitleInput.value.trim();
    const descripcion = els.taskDescInput.value.trim();
    const asignadoA = els.taskAssigneeSelect.value;

    if (!titulo) {
      els.newTaskError.textContent = "El título de la tarea es obligatorio.";
      els.newTaskError.classList.remove("hidden");
      return;
    }

    const assignedWorker = appData.users.find(
      (u) => u.id === asignadoA && u.rol === "trabajador" && u.activo !== false
    );
    if (!assignedWorker) {
      els.newTaskError.textContent = "Debes asignar obligatoriamente un trabajador activo.";
      els.newTaskError.classList.remove("hidden");
      return;
    }

    if (backendMode === "supabase") {
      els.newTaskSubmitBtn.disabled = true;
      els.newTaskSubmitBtn.textContent = "Creando...";
      markLocalMutation();
      try {
        const created = await window.KanbanSupabase.createTask({
          titulo,
          descripcion,
          asignadoA: assignedWorker.id,
          creadaPor: currentUser.id
        });
        lastMovedTaskId = created.id;
        closeModal(els.newTaskModal);
        await refreshSupabaseData({ showLoader: true });
        showToast(`Tarea creada en Pendiente y asignada a ${assignedWorker.nombre}.`, "success");
      } catch (err) {
        els.newTaskError.textContent = err.message || "No se pudo crear la tarea.";
        els.newTaskError.classList.remove("hidden");
      } finally {
        els.newTaskSubmitBtn.disabled = false;
        els.newTaskSubmitBtn.textContent = "Crear tarea";
      }
      return;
    }

    const now = Date.now();
    const newTask = {
      id: generateId("t"),
      titulo,
      descripcion,
      asignadoA: assignedWorker.id,
      creadaPor: currentUser.id,
      estado: "pendiente",
      estadoDesde: now,
      creadaEn: now,
      revisadaPendiente: false,
      tiemposAcumulados: { pendiente: 0, en_proceso: 0, revision: 0, aprobado: 0 },
      reviews: []
    };

    appData.tasks.unshift(newTask);
    DemoStore.save(appData);
    lastMovedTaskId = newTask.id;
    closeModal(els.newTaskModal);
    renderBoard();
    showToast(`Tarea creada en Pendiente y asignada a ${assignedWorker.nombre}.`, "success");
  }

  function openReviewModal(taskId, targetState) {
    const task = appData.tasks.find((t) => t.id === taskId);
    const check = WorkflowRules.validateTransition(currentUser, task, targetState, {
      skipCommentCheck: true
    });
    if (!check.allowed) {
      showToast(check.message, "error", 5200);
      return;
    }

    const isApprove = targetState === "aprobado";
    pendingReview = { taskId, targetState };
    const assignee = getUserById(task.asignadoA);

    els.reviewModalTitle.textContent = isApprove ? "Aprobar tarea" : "Devolver tarea para corrección";
    els.reviewActionBanner.className = `review-action-banner ${isApprove ? "approve" : "return"}`;
    els.reviewActionBanner.textContent = isApprove
      ? "La tarea pasará a Aprobado (verde) y quedará registrado tu comentario."
      : 'La tarea regresará a Pendiente marcada como "Revisada – pendiente".';

    els.reviewContextBox.innerHTML = `
      <strong>${escapeHtml(task.titulo)}</strong>
      <span>Asignada a: ${escapeHtml(assignee ? assignee.nombre : "—")} · Tiempo en Revisión: ${escapeHtml(TimeTracker.formatDuration(TimeTracker.getElapsedInCurrentState(task)))}</span>
    `;

    els.reviewCommentLabel.textContent = isApprove
      ? "Comentario de aprobación (obligatorio) *"
      : "Explica qué debe corregir el trabajador (obligatorio) *";

    els.reviewCommentInput.value = "";
    els.reviewCommentInput.placeholder = isApprove
      ? "Ej. Todo cumple con lo solicitado, excelente trabajo."
      : "Ej. Por favor corregir los totales del apartado 2 y volver a enviar.";

    els.reviewSubmitBtn.textContent = isApprove ? "Aprobar tarea" : "Devolver a Pendiente";
    els.reviewSubmitBtn.className = `btn ${isApprove ? "btn-success" : "btn-warning"}`;
    els.reviewError.classList.add("hidden");
    openModal(els.reviewModal, els.reviewCommentInput);
  }

  async function handleReviewSubmit(event) {
    event.preventDefault();
    if (!pendingReview) return;

    els.reviewError.classList.add("hidden");
    const comment = els.reviewCommentInput.value.trim();

    if (!comment) {
      els.reviewError.textContent = pendingReview.targetState === "aprobado"
        ? "Debes escribir un comentario de aprobación obligatorio."
        : "Debes explicar qué corregir antes de devolver la tarea.";
      els.reviewError.classList.remove("hidden");
      els.reviewCommentInput.focus();
      return;
    }

    const { taskId, targetState } = pendingReview;
    els.reviewSubmitBtn.disabled = true;
    try {
      const ok = await attemptMoveTask(taskId, targetState, comment);
      if (ok) closeModal(els.reviewModal);
    } finally {
      els.reviewSubmitBtn.disabled = false;
    }
  }

  function openUsersModal() {
    if (!currentUser || currentUser.rol !== "jefa") {
      showToast("Solo la Jefa puede gestionar usuarios.", "error");
      return;
    }
    els.newUserForm.reset();
    els.newUserError.classList.add("hidden");
    renderUsersTable();
    openModal(els.usersModal, els.newUserName);
  }

  function renderUsersTable() {
    els.usersTotalCount.textContent = String(appData.users.length);
    els.usersTableBody.innerHTML = appData.users
      .map((u) => {
        const isActive = u.activo !== false;
        const isSelf = currentUser && u.id === currentUser.id;
        const assignedCount = appData.tasks.filter((t) => t.asignadoA === u.id).length;
        const toggleBtn = isSelf
          ? `<span style="font-size: 0.72rem; color: var(--text-muted);">Tu cuenta</span>`
          : `<button type="button" class="btn btn-xs ${isActive ? "btn-danger-outline" : "btn-secondary"}" data-action="toggle-user" data-user-id="${escapeHtml(u.id)}" data-next-active="${!isActive}">
               ${isActive ? "Desactivar" : "Activar"}
             </button>`;

        return `
          <tr class="${isActive ? "" : "is-inactive"}">
            <td>
              <div class="user-cell">
                <span class="avatar sm role-${escapeHtml(u.rol)}${isActive ? "" : " inactive"}" aria-hidden="true">${escapeHtml(getInitials(u.nombre))}</span>
                <strong>${escapeHtml(u.nombre)}</strong>
              </div>
            </td>
            <td class="mono">${escapeHtml(u.usuario)}</td>
            <td>${escapeHtml(u.puesto)}</td>
            <td><span class="role-badge ${escapeHtml(u.rol)}">${u.rol === "jefa" ? "Jefa" : "Trabajador"}</span></td>
            <td><span class="state-pill ${isActive ? "active" : "inactive"}">${isActive ? "Activo" : "Inactivo"}</span></td>
            <td>${assignedCount}</td>
            <td>${escapeHtml(formatShortDate(u.creadoEn))}</td>
            <td>${toggleBtn}</td>
          </tr>
        `;
      })
      .join("");

    els.usersTableBody.querySelectorAll('button[data-action="toggle-user"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const userId = btn.dataset.userId;
        const nextActive = btn.dataset.nextActive === "true";
        handleToggleUserActive(userId, nextActive);
      });
    });
  }

  async function handleToggleUserActive(userId, nextActive) {
    if (!currentUser || currentUser.rol !== "jefa") {
      showToast("Solo la Jefa puede cambiar el estado de los usuarios.", "error");
      return;
    }
    if (userId === currentUser.id && !nextActive) {
      showToast("No puedes desactivar tu propia cuenta.", "error");
      return;
    }

    const target = getUserById(userId);
    if (!target) return;

    if (backendMode === "supabase") {
      setLoading(true, "Actualizando estado del usuario...");
      markLocalMutation();
      try {
        await window.KanbanSupabase.setUserActive(userId, nextActive);
        await refreshSupabaseData({ showLoader: false });
        showToast(
          `Usuario "${target.usuario}" ${nextActive ? "activado" : "desactivado"}.`,
          nextActive ? "success" : "warning"
        );
      } catch (err) {
        showToast(err.message || "No se pudo actualizar el usuario.", "error", 5200);
      } finally {
        setLoading(false);
      }
      return;
    }

    target.activo = nextActive;
    DemoStore.save(appData);
    renderUsersTable();
    populateWorkerSelectors();
    renderBoard();
    showToast(
      `Usuario "${target.usuario}" ${nextActive ? "activado" : "desactivado"}.`,
      nextActive ? "success" : "warning"
    );
  }

  async function handleNewUserSubmit(event) {
    event.preventDefault();
    els.newUserError.classList.add("hidden");

    if (!currentUser || currentUser.rol !== "jefa") {
      els.newUserError.textContent = "Solo la Jefa puede crear nuevos usuarios.";
      els.newUserError.classList.remove("hidden");
      return;
    }

    const nombre = els.newUserName.value.trim();
    const puesto = els.newUserPuesto.value.trim();
    const usuario = els.newUserUsername.value.trim();
    const password = els.newUserPassword.value;
    const rol = els.newUserRole.value === "jefa" ? "jefa" : "trabajador";

    if (!nombre || !puesto || !usuario || !password) {
      els.newUserError.textContent = "Todos los campos son obligatorios.";
      els.newUserError.classList.remove("hidden");
      return;
    }
    if (!usuario.includes("@") && !/^[a-zA-Z0-9._-]+$/.test(usuario)) {
      els.newUserError.textContent = "El usuario no debe tener espacios ni caracteres especiales.";
      els.newUserError.classList.remove("hidden");
      return;
    }
    if (backendMode === "supabase" && password.length < 6) {
      els.newUserError.textContent = "En Supabase Auth la contraseña debe tener al menos 6 caracteres.";
      els.newUserError.classList.remove("hidden");
      return;
    }

    if (backendMode === "supabase") {
      els.newUserSubmitBtn.disabled = true;
      els.newUserSubmitBtn.textContent = "Creando usuario...";
      markLocalMutation();
      try {
        const created = await window.KanbanSupabase.createUser({
          nombre,
          usuario,
          puesto,
          password,
          rol
        });
        els.newUserForm.reset();
        await refreshSupabaseData({ showLoader: false });
        showToast(
          `Usuario "${created?.usuario || usuario}" (${rol === "jefa" ? "Jefa" : "Trabajador"}) creado en Supabase Auth.`,
          "success"
        );
      } catch (err) {
        els.newUserError.textContent = err.message || "No se pudo crear el usuario.";
        els.newUserError.classList.remove("hidden");
      } finally {
        els.newUserSubmitBtn.disabled = false;
        els.newUserSubmitBtn.textContent = "Guardar usuario";
      }
      return;
    }

    const duplicate = appData.users.some((u) => u.usuario.toLowerCase() === usuario.toLowerCase());
    if (duplicate) {
      els.newUserError.textContent = `El usuario "${usuario}" ya existe. Elige otro nombre de usuario.`;
      els.newUserError.classList.remove("hidden");
      return;
    }

    const newUser = {
      id: generateId("u"),
      nombre,
      puesto,
      usuario,
      password,
      rol,
      activo: true,
      creadoEn: Date.now()
    };

    appData.users.push(newUser);
    DemoStore.save(appData);
    els.newUserForm.reset();
    renderUsersTable();
    populateWorkerSelectors();
    showToast(`Usuario "${newUser.usuario}" (${newUser.rol === "jefa" ? "Jefa" : "Trabajador"}) creado correctamente.`, "success");
  }

  function handleResetDemo() {
    if (backendMode !== "demo") return;
    if (!currentUser || currentUser.rol !== "jefa") {
      showToast("Solo la Jefa puede restablecer los datos de demostración.", "error");
      return;
    }
    const confirmed = window.confirm(
      "¿Restablecer los usuarios y tareas de demostración? Se perderán los cambios locales actuales."
    );
    if (!confirmed) return;

    appData = DemoStore.resetToSeed();
    currentUser = getUserById(currentUser.id) || appData.users[0];
    DemoStore.saveSession(currentUser.id);
    expandedReviews.clear();
    expandedTimes.clear();
    renderView();
    showToast("Datos de demostración restablecidos.", "info");
  }

  /* ======================================================================
     13. INICIALIZACIÓN Y EVENTOS
     ====================================================================== */
  function bindStaticEvents() {
    els.loginForm.addEventListener("submit", handleLoginSubmit);

    els.togglePasswordBtn.addEventListener("click", () => {
      els.loginPassword.type = els.loginPassword.type === "password" ? "text" : "password";
    });

    document.querySelectorAll("[data-fill-user]").forEach((btn) => {
      btn.addEventListener("click", () => {
        els.loginUsername.value = btn.dataset.fillUser;
        els.loginPassword.value = btn.dataset.fillPass;
        els.loginError.classList.add("hidden");
        els.loginPassword.focus();
      });
    });

    els.logoutBtn.addEventListener("click", () => handleLogout());
    els.openNewTaskBtn.addEventListener("click", openNewTaskModal);
    els.openUsersBtn.addEventListener("click", openUsersModal);
    els.resetDemoBtn.addEventListener("click", handleResetDemo);

    els.searchInput.addEventListener("input", renderBoard);
    els.workerFilter.addEventListener("change", renderBoard);
    els.ageFilter.addEventListener("change", renderBoard);

    els.newTaskForm.addEventListener("submit", handleNewTaskSubmit);
    els.reviewForm.addEventListener("submit", handleReviewSubmit);
    els.newUserForm.addEventListener("submit", handleNewUserSubmit);

    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetModal = document.getElementById(btn.dataset.closeModal);
        if (targetModal) closeModal(targetModal);
      });
    });

    [els.newTaskModal, els.reviewModal, els.usersModal].forEach((modal) => {
      modal.addEventListener("click", (event) => {
        if (event.target === modal) closeModal(modal);
      });
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeAllModals();
    });

    bindColumnDropZones();

    // Sincronización entre pestañas solo en modo demo (Supabase usa Realtime)
    window.addEventListener("storage", (event) => {
      if (backendMode !== "demo") return;
      if (event.key === STORAGE_KEY) {
        appData = DemoStore.load();
        if (currentUser) {
          currentUser = getUserById(currentUser.id);
          if (!currentUser || currentUser.activo === false) {
            handleLogout({ silent: true });
            return;
          }
          renderView();
          if (!els.usersModal.classList.contains("hidden")) renderUsersTable();
        }
      } else if (event.key === SESSION_KEY) {
        restoreDemoSession();
      }
    });
  }

  function restoreDemoSession() {
    const session = DemoStore.loadSession();
    if (!session || !session.userId) {
      currentUser = null;
      renderView();
      return;
    }
    const user = getUserById(session.userId);
    if (!user || user.activo === false) {
      DemoStore.clearSession();
      currentUser = null;
      renderView();
      return;
    }
    currentUser = user;
    renderView();
  }

  async function bootstrap() {
    bindStaticEvents();

    const initResult = await window.KanbanSupabase.init();
    backendMode = initResult.mode;
    updateModeIndicators(initResult.reason);

    if (backendMode === "supabase") {
      try {
        const restoredProfile = await window.KanbanSupabase.restoreSession();
        if (restoredProfile) {
          currentUser = restoredProfile;
          await refreshSupabaseData({ showLoader: true });
          startRealtimeIfNeeded();
        } else {
          renderView();
        }
      } catch (err) {
        currentUser = null;
        renderView();
        els.loginError.textContent = err.message || "Tu sesión no pudo restaurarse.";
        els.loginError.classList.remove("hidden");
      }

      // Escuchar cambios de sesión externos (cierre/expiración en otra pestaña)
      authSubscription = window.KanbanSupabase.onAuthStateChange((event) => {
        if (event === "SIGNED_OUT" && currentUser) {
          window.KanbanSupabase.unsubscribeRealtime();
          currentUser = null;
          appData = { users: [], tasks: [] };
          renderView();
        }
      });
    } else {
      appData = DemoStore.load();
      restoreDemoSession();
    }
  }

  // Exposición mínima de referencia segura para diagnóstico en consola
  window.KanbanApp = {
    getMode: () => backendMode,
    getCurrentUser: () => (currentUser ? { id: currentUser.id, usuario: currentUser.usuario, rol: currentUser.rol } : null),
    refresh: () => (backendMode === "supabase" ? refreshSupabaseData({ showLoader: true }) : renderBoard())
  };

  bootstrap();
})();
