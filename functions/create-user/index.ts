// ============================================================================
// SUPABASE EDGE FUNCTION: create-user
// Endpoint: POST /functions/v1/create-user
// Body: { nombre, usuario, password, puesto, rol }
//
// Seguridad:
//   - Verifica el JWT del llamador (header Authorization: Bearer <token>).
//   - Confirma en public.profiles que el llamador tenga rol = 'jefa' y activo = true.
//   - Usa SUPABASE_SERVICE_ROLE_KEY únicamente en el entorno del servidor (Deno);
//     NUNCA se expone en el frontend.
//   - Si falla la inserción en profiles, revierte (elimina) el usuario en auth.users.
// ============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const INTERNAL_EMAIL_DOMAIN = "miapp.local";

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function translateAuthError(message: string): string {
  const lower = (message || "").toLowerCase();
  if (lower.includes("already been registered") || lower.includes("already exists")) {
    return "Ya existe un usuario registrado con ese nombre de usuario o correo.";
  }
  if (lower.includes("password") && lower.includes("6")) {
    return "La contraseña debe tener al menos 6 caracteres.";
  }
  if (lower.includes("invalid email")) {
    return "El formato de usuario o correo no es válido.";
  }
  return message || "No se pudo crear el usuario en Supabase Auth.";
}

Deno.serve(async (req: Request) => {
  // Preflight CORS para llamadas desde GitHub Pages o localhost
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Método HTTP no permitido. Usa POST." }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
    return jsonResponse(
      { error: "Configuración del servidor incompleta (faltan variables de entorno de Supabase)." },
      500
    );
  }

  // 1. Verificar token JWT del llamador
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return jsonResponse({ error: "No autenticado. Falta el encabezado Authorization." }, 401);
  }

  const userClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const {
    data: { user: caller },
    error: callerAuthError,
  } = await userClient.auth.getUser();

  if (callerAuthError || !caller) {
    return jsonResponse({ error: "Sesión inválida o expirada. Vuelve a iniciar sesión." }, 401);
  }

  // 2. Confirmar que el llamador es una Jefa activa
  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: callerProfile, error: callerProfileError } = await adminClient
    .from("profiles")
    .select("rol, activo")
    .eq("id", caller.id)
    .single();

  if (callerProfileError || !callerProfile) {
    return jsonResponse({ error: "No se encontró el perfil del usuario que realiza la solicitud." }, 403);
  }

  if (!callerProfile.activo || callerProfile.rol !== "jefa") {
    return jsonResponse({ error: "Acceso denegado: solo una Jefa activa puede crear usuarios." }, 403);
  }

  // 3. Parsear y validar payload
  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return jsonResponse({ error: "El cuerpo de la solicitud no es JSON válido." }, 400);
  }

  const nombre = String(payload.nombre ?? "").trim();
  const usuario = String(payload.usuario ?? "").trim();
  const puesto = String(payload.puesto ?? "").trim();
  const password = String(payload.password ?? "");
  const rol = String(payload.rol ?? "").trim();

  if (!nombre || !usuario || !puesto || !password) {
    return jsonResponse({ error: "Todos los campos son obligatorios: nombre, usuario, puesto y contraseña." }, 400);
  }

  if (rol !== "jefa" && rol !== "trabajador") {
    return jsonResponse({ error: 'Rol inválido. Debe ser "jefa" o "trabajador".' }, 400);
  }

  if (password.length < 6) {
    return jsonResponse({ error: "La contraseña debe tener al menos 6 caracteres (requisito de Supabase Auth)." }, 400);
  }

  // Acepta usuario simple (ej. ana2026T) mapeado a @miapp.local o correo real
  const isRawEmail = usuario.includes("@");
  if (!isRawEmail && !/^[a-zA-Z0-9._-]+$/.test(usuario)) {
    return jsonResponse(
      { error: "El nombre de usuario no debe tener espacios ni caracteres especiales (usa letras, números, punto, guion o guion bajo)." },
      400
    );
  }

  const emailInterno = isRawEmail
    ? usuario.toLowerCase()
    : `${usuario.toLowerCase()}@${INTERNAL_EMAIL_DOMAIN}`;

  // Comprobar unicidad de usuario sin distinguir mayúsculas/minúsculas
  const { data: existingProfile, error: existingErr } = await adminClient
    .from("profiles")
    .select("id")
    .ilike("usuario", usuario)
    .maybeSingle();

  if (existingErr) {
    return jsonResponse({ error: "No se pudo validar la disponibilidad del usuario." }, 500);
  }

  if (existingProfile) {
    return jsonResponse({ error: `El usuario "${usuario}" ya existe. Elige otro.` }, 409);
  }

  // 4. Crear cuenta en auth.users
  const { data: createdAuth, error: createAuthError } = await adminClient.auth.admin.createUser({
    email: emailInterno,
    password,
    email_confirm: true,
    user_metadata: { nombre, usuario, puesto, rol },
  });

  if (createAuthError || !createdAuth?.user) {
    return jsonResponse(
      { error: translateAuthError(createAuthError?.message ?? "Error al crear cuenta de autenticación.") },
      400
    );
  }

  // 5. Insertar perfil en public.profiles (con rollback si falla)
  const { data: profile, error: insertProfileError } = await adminClient
    .from("profiles")
    .insert({
      id: createdAuth.user.id,
      nombre,
      usuario,
      puesto,
      rol,
      activo: true,
    })
    .select("id, nombre, usuario, puesto, rol, activo, creado_en")
    .single();

  if (insertProfileError) {
    // Rollback para evitar cuentas huérfanas en auth.users
    await adminClient.auth.admin.deleteUser(createdAuth.user.id);
    const msg =
      insertProfileError.code === "23505"
        ? `El usuario "${usuario}" ya está registrado.`
        : "No se pudo guardar el perfil del usuario en la base de datos.";
    return jsonResponse({ error: msg }, insertProfileError.code === "23505" ? 409 : 500);
  }

  return jsonResponse({ profile }, 201);
});
