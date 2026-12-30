# Tablero Kanban — Gestión de Tareas, Tiempos y Revisiones (Fase 2 · Supabase)

Sistema web de gestión y seguimiento de tareas tipo **Kanban** con autenticación por roles, control de tiempos por etapa, trazabilidad completa de revisiones, **Row Level Security (RLS)**, trigger de validación en PostgreSQL y sincronización en tiempo real con **Supabase**, conservando **Fase 1 (`localStorage`)** como fallback automático (**Modo demo**).

---

## Estructura del proyecto (Fase 2)

```text
/
├── index.html                  ← Interfaz (login + tablero Kanban + panel jefa + modales)
├── app.js                      ← Lógica de negocio, tiempos, UI y fallback localStorage
├── supabase.js                 ← Cliente Supabase, Auth, consultas, RPC y Realtime
├── config.js                   ← Placeholders públicos (SUPABASE_URL y SUPABASE_ANON_KEY)
├── schema.sql                  ← Tablas, índices, helpers, RLS, triggers, RPC, Realtime y seed
├── functions/
│   └── create-user/
│       └── index.ts            ← Edge Function segura para alta de usuarios (solo Jefa activa)
└── README.md                   ← Esta guía de configuración y despliegue
```

---

## Credenciales iniciales (seed)

| Rol | Usuario | Email interno (Supabase) | Contraseña Supabase | Contraseña Modo demo |
|---|---|---|---|---|
| **Jefa** | `patty2026` | `patty2026@miapp.local` | `123456` | `1234` |
| **Trabajador** | `patty2026T` | `patty2026t@miapp.local` | `123456` | `1234` |

> **¿Por qué `123456` en Supabase y `1234` en Modo demo?**  
> Supabase Auth exige por defecto **mínimo 6 caracteres** para contraseñas. En producción, cámbialas por contraseñas seguras. Si `config.js` está vacío, la app entra automáticamente en **Modo demo (`localStorage`)** con `1234`.

---

## Paso 1: Crear el proyecto en Supabase

1. Entra a [supabase.com](https://supabase.com) e inicia sesión.
2. Pulsa **New project**, elige nombre (ej. `kanban-patty`), define la contraseña de base de datos y selecciona la región más cercana.
3. Espera a que termine de aprovisionarse (~1 minuto).
4. Ve a **Project Settings → API** y ubica dos valores públicos:
   - **Project URL** (`https://<tu-ref>.supabase.co`)
   - **anon / public key** (¡**NUNCA** copies `service_role` al frontend!)

---

## Paso 2: Ejecutar `schema.sql`

### Opción A — Desde el SQL Editor (más sencillo)
1. En Supabase Dashboard abre **SQL Editor → New query**.
2. Copia y pega todo el contenido de `schema.sql`.
3. Pulsa **Run**.
4. Verifica en **Table Editor** que existan `profiles`, `tasks` y `reviews`, y en **Authentication → Users** que aparezcan `patty2026@miapp.local` y `patty2026t@miapp.local`.

*(Alternativa manual si alguna versión futura de Supabase cambia columnas internas de `auth.users`: crea ambos usuarios en **Authentication → Users → Add user** marcando **Auto Confirm User**, y luego inserta sus filas en `public.profiles` con los UUID generados).*

### Opción B — Con Supabase CLI
```bash
supabase login
supabase link --project-ref <tu-ref>
supabase db execute --file schema.sql
```

---

## Paso 3: Desplegar la Edge Function `create-user`

La CLI de Supabase busca funciones en la carpeta `supabase/functions/<nombre>/index.ts`. Desde la raíz del proyecto:

```bash
# 1. Copiar la función a la ruta esperada por la CLI de Supabase
mkdir -p supabase/functions/create-user
cp functions/create-user/index.ts supabase/functions/create-user/index.ts

# 2. Enlazar tu proyecto (si no lo hiciste antes)
supabase link --project-ref <tu-ref>

# 3. Desplegar la función
supabase functions deploy create-user
```

> **Windows PowerShell:** en lugar de `mkdir -p` / `cp`, usa:
> ```powershell
> New-Item -ItemType Directory -Force -Path "supabase\functions\create-user" | Out-Null
> Copy-Item "functions\create-user\index.ts" "supabase\functions\create-user\index.ts" -Force
> supabase functions deploy create-user
> ```

Las variables `SUPABASE_URL`, `SUPABASE_ANON_KEY` y `SUPABASE_SERVICE_ROLE_KEY` las inyecta automáticamente el entorno de Supabase Edge Functions en el servidor; **no necesitas configurarlas en el frontend**.

---

## Paso 4: Configurar `config.js`

Edita `config.js` y pega únicamente tus claves públicas:

```js
window.SUPABASE_URL = "https://<tu-ref>.supabase.co";
window.SUPABASE_ANON_KEY = "<tu-anon-public-key>";
```

> **Seguridad:** el archivo `supabase.js` incluye una verificación defensiva que **bloquea** la conexión si por error se pega una clave `service_role` o `sb_secret_`, cayendo a Modo demo.

Si dejas `config.js` vacío, la app funciona automáticamente en **Modo demo (`localStorage`)** mostrando el aviso *"Modo demo: sin conexión a Supabase"*.

---

## Paso 5: Publicar en GitHub Pages

1. Sube **todos** los archivos del proyecto (`index.html`, `app.js`, `supabase.js`, `config.js`, `schema.sql`, `functions/create-user/index.ts` y `README.md`) a tu repositorio público en GitHub (solo `config.js` con la `anon` key pública, **nunca** `service_role`).
   - *(Opcional)* Si no quieres subir `supabase/` temporal de la CLI, agrégalo a `.gitignore`.
2. Ve a **Settings → Pages**.
3. En **Build and deployment**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` y carpeta `/ (root)`
4. Pulsa **Save**. Tu app quedará publicada en `https://<tu-usuario>.github.io/<repositorio>/`.

---

## Cómo probar los criterios de aceptación (Fase 2)

1. **Tiempo real entre dos navegadores:** abre tu URL en Chrome (inicia sesión como `patty2026` / `123456`) y en otro navegador o ventana incógnito (`patty2026T` / `123456`). Crea una tarea, muévela a *En proceso* → *Revisión*, devuélvela y apruébala: el otro navegador se actualizará solo con toast informativo.
2. **RLS bloqueando al trabajador:** inicia sesión como trabajador, abre DevTools (`F12` → Console) y prueba:
   ```js
   const sb = window.KanbanSupabase.getClient();
   // 1) Intentar crear una tarea (debe fallar por RLS)
   await sb.from("tasks").insert({ titulo: "Hack", asignado_a: "22222222-2222-4222-8222-222222222222", creada_por: "22222222-2222-4222-8222-222222222222", estado: "pendiente" });
   // 2) Intentar aprobar una tarea propia (debe fallar por RLS / trigger)
   await sb.from("tasks").update({ estado: "aprobado" }).eq("estado", "revision");
   ```
   Ambas operaciones serán rechazadas por PostgreSQL.
3. **Trigger `BEFORE UPDATE` bloqueando transiciones ilegales:** como Jefa (`patty2026`), intenta mover desde consola una tarea de `pendiente` → `en_proceso` o aprobar sin insertar comentario en `reviews`:
   ```js
   const sb = window.KanbanSupabase.getClient();
   await sb.from("tasks").update({ estado: "en_proceso" }).eq("estado", "pendiente");
   // Error: "Acción no permitida: la Jefa no puede mover tareas de Pendiente a En proceso..."
   await sb.from("tasks").update({ estado: "aprobado" }).eq("estado", "revision");
   // Error: "Comentario obligatorio: debes registrar una revisión con comentario..."
   ```
4. **Alta y desactivación de usuarios:** como Jefa abre **Gestionar usuarios**, crea un trabajador nuevo (contraseña mínimo 6 caracteres) e inicia sesión con él en otro navegador (verá 0 tareas). Luego desactívalo con **Desactivar** y confirma que ya no aparece en el selector de asignación ni puede iniciar sesión.
5. **Tiempos y colores:** las tareas seed ya incluyen una en **naranja** (`3 días 5 h`) y otra en **rojo** (`5 días 3 h`), actualizadas cada 30 s. En Modo demo también puedes envejecer cualquier tarjeta vía consola:
   ```js
   const data = JSON.parse(localStorage.getItem("kanban_patty_v1"));
   data.tasks[0].estadoDesde = Date.now() - 4 * 24 * 60 * 60 * 1000; // 4 días naranja (6 para rojo)
   localStorage.setItem("kanban_patty_v1", JSON.stringify(data));
   location.reload();
   ```
6. **Fallback sin Supabase:** deja `config.js` con cadenas vacías, recarga la página y confirma que aparece el banner **"Modo demo: sin conexión a Supabase"** y toda la Fase 1 sigue funcionando.
7. **Seguridad del frontend:** verifica que no exista ninguna referencia a una clave `service_role` real en `index.html`, `app.js`, `supabase.js` ni `config.js`.

---

## Decisiones técnicas documentadas

- **¿Por qué RLS + trigger `BEFORE UPDATE` juntos?**  
  RLS filtra qué filas puede leer o intentar modificar cada usuario, pero **no puede comparar `OLD` vs `NEW`** (por ejemplo, impedir que un trabajador edite `titulo` o haga un salto `pendiente → aprobado`). El trigger `BEFORE UPDATE` complementa a RLS bloqueando columnas inmutables, transiciones prohibidas y aprobaciones/devoluciones sin comentario incluso vía consola.
- **¿Por qué `actualizada_en` en `BEFORE UPDATE` y no `AFTER UPDATE`?**  
  En PostgreSQL no es posible modificar `NEW.actualizada_en` dentro de un trigger `AFTER UPDATE`, y lanzar un `UPDATE` adicional provocaría recursión innecesaria.
- **¿Por qué RPC `review_task()`?**  
  Garantiza atomicidad: inserta la revisión en `reviews` y cambia el estado en `tasks` en una sola transacción (usando `SECURITY INVOKER` para que RLS y triggers sigan evaluando al usuario real).
- **¿Por qué Edge Function `create-user`?**  
  Crear usuarios en `auth.users` requiere `service_role`, una clave privilegiada que **jamás** puede publicarse en GitHub Pages. Además, evita que el cliente pierda la sesión activa de la Jefa al usar `signUp()`.
- **¿Cómo se mapea `usuario` → `email`?**  
  Para conservar el login amigable por nombre de usuario, `supabase.js` y `create-user` mapean automáticamente a `<usuario en minúsculas>@miapp.local` (y aceptan también un correo real si contiene `@`).
- **¿Cómo se maneja `activo = false`?**  
  Si la Jefa desactiva a un usuario: `get_my_role()` devuelve `NULL` y `is_active_user()` devuelve `false` (bloqueando lectura/escritura en RLS incluso con un JWT antiguo), el login cierra sesión inmediatamente mostrando aviso, Realtime expulsa sesiones activas y el usuario deja de aparecer en el selector de asignación.
- **Desglose *Tiempos por etapa*:** se añadió `tiempos_acumulados jsonb` en `tasks` (manteniendo exactamente 3 tablas) y se actualiza automáticamente dentro del trigger `BEFORE UPDATE` en cada transición.
