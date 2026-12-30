# Tablero Kanban — Gestión de Tareas, Tiempos y Revisiones (Fase 1)

Sistema web tipo **Kanban** autocontenido en un solo archivo (`index.html`), construido con **HTML, CSS y JavaScript puro** (sin frameworks ni dependencias externas obligatorias), con persistencia en `localStorage`.

> **Estado del proyecto:** **Fase 1 (Demo funcional en `localStorage`)** lista para validación.  
> La **Fase 2 (Supabase Auth + base de datos compartida + RLS + Realtime)** se iniciará únicamente después de validar esta versión.

---

## Estructura del proyecto (Fase 1)

```text
/
├── index.html   ← Aplicación completa (login + tablero Kanban + panel jefa)
└── README.md    ← Esta guía de uso y despliegue en GitHub Pages
```

---

## Usuarios precargados (demostración)

| Rol | Usuario | Contraseña | Nombre | Puesto |
|---|---|---|---|---|
| **Jefa** | `patty2026` | `1234` | Patty | Jefa |
| **Trabajador** | `patty2026T` | `1234` | Trabajador demo | Trabajador |

> **Tip para probar ambos roles a la vez:** abre una ventana normal con `patty2026` y otra ventana en modo incógnito (o un navegador distinto) con `patty2026T`. Ten en cuenta que en Fase 1 (`localStorage`) los datos viven localmente por navegador/perfil y **no** se sincronizan entre computadoras distintas; esa sincronización llegará en Fase 2 con Supabase.

---

## Funcionalidades principales (Fase 1)

- **Autenticación por roles:** pantalla de login obligatoria, sesión persistente en `localStorage` y cierre de sesión manual.
- **4 columnas fijas:**
  1. **Pendiente** (gris/azul)
  2. **En proceso** (azul)
  3. **Revisión** (amarillo)
  4. **Aprobado** (verde)
- **Reglas estrictas de transición (validadas tanto en botones como al arrastrar y soltar):**

| Acción | Quién puede | Condición |
|---|---|---|
| Crear tarea en *Pendiente* | Solo **Jefa** | Asignar trabajador obligatoriamente |
| *Pendiente* → *En proceso* | Solo **Trabajador asignado** | La Jefa **no** puede iniciarla en modo jefa |
| *En proceso* → *Revisión* | Solo **Trabajador asignado** | — |
| *Revisión* → *Aprobado* | Solo **Jefa** | Comentario de aprobación obligatorio |
| *Revisión* → *Pendiente* (devolver) | Solo **Jefa** | Comentario obligatorio; marca tarjeta como **`Revisada – pendiente`** |

- **Control de tiempos por etapa:**
  - Formato legible (`< 1 min`, `5 min`, `2 h 15 min`, `3 días 4 h`, etc.).
  - Actualización en vivo cada **30 segundos**.
  - Reinicio automático del reloj (`estadoDesde = Date.now()`) al cambiar de estado.
  - Colores por antigüedad en el estado actual en **todas las columnas**:
    - `0–2 días`: normal
    - `>= 3 días`: **NARANJA**
    - `>= 5 días`: **ROJO**
  - Desglose **Tiempos por etapa** visible para la Jefa dentro de cada tarjeta para identificar cuellos de botella (trabajador vs. revisión).
- **Trazabilidad completa de revisiones:**
  - Todas las aprobaciones y devoluciones se guardan con fecha, autor, tipo y comentario.
  - El último comentario de la Jefa se muestra directamente en la tarjeta (sin ocultarlo) y el acordeón **Historial de revisiones** conserva el histórico completo.
  - Badge visible **`Revisada – pendiente`** cuando una tarea fue devuelta desde *Revisión*.
- **Panel de la Jefa:**
  - Creación de tareas con trabajador obligatorio.
  - Gestión de usuarios (añadir trabajadores y jefes en `localStorage`).
  - KPIs por estado y alertas de antigüedad (`3+ días` y `5+ días`).
  - Filtros por búsqueda, trabajador y antigüedad.
  - Botón **Restablecer demo** para volver al conjunto inicial de pruebas.

---

## Cómo probar los colores de antigüedad (3 días y 5 días)

Al iniciar por primera vez ya se incluyen tareas de demostración en **naranja** (3+ días) y **rojo** (5+ días).  
Si deseas probarlo manualmente en cualquier tarjeta:

1. Abre las herramientas de desarrollador del navegador (**F12**) → pestaña **Console**.
2. Ejecuta este fragmento para envejecer la primera tarea `4` días (**NARANJA**) o `6` días (**ROJO**) y recarga la página:

```js
const data = JSON.parse(localStorage.getItem("kanban_patty_v1"));
// Cambia 4 por 6 para probar color ROJO (>= 5 días)
data.tasks[0].estadoDesde = Date.now() - 4 * 24 * 60 * 60 * 1000;
localStorage.setItem("kanban_patty_v1", JSON.stringify(data));
location.reload();
```

---

## Despliegue en GitHub Pages (paso a paso)

### Opción A — Subiendo archivos desde el navegador (sin instalar Git)

1. Inicia sesión en [GitHub](https://github.com) y haz clic en **New repository**.
2. Elige un nombre para el repositorio (por ejemplo, `kanban-tareas`), déjalo en **Public** y pulsa **Create repository**.
3. Haz clic en **uploading an existing file**.
4. Arrastra los archivos `index.html` y `README.md` desde esta carpeta y pulsa **Commit changes**.
5. Ve a la pestaña **Settings** del repositorio → menú izquierdo **Pages**.
6. En **Build and deployment**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` y carpeta `/ (root)`
7. Pulsa **Save**.
8. Espera entre 1 y 2 minutos y recarga la sección **Pages**: verás tu enlace público con formato:
   `https://<tu-usuario>.github.io/<nombre-del-repositorio>/`

### Opción B — Desde la terminal con Git

```bash
git init
git add index.html README.md
git commit -m "Fase 1: tablero Kanban demo en localStorage"
git branch -M main
git remote add origin https://github.com/<tu-usuario>/<nombre-del-repositorio>.git
git push -u origin main
```

Después activa **Settings → Pages → Deploy from a branch (`main` / `/ (root)`)** igual que en el paso 5–8 de la Opción A.

---

## Decisiones técnicas y preparación para Fase 2 (Supabase)

- **Por qué `localStorage` en Fase 1:** permite validar el diseño, la lógica de roles, el control de tiempos y el historial de revisiones sin configurar backend ni costos, listo para desplegar en GitHub Pages desde un único archivo.
- **Advertencia de seguridad (solo demo):** las contraseñas en `localStorage` existen únicamente para probar el flujo en Fase 1 y **no deben usarse con datos sensibles en producción**.
- **Cómo se protegerá en Fase 2 (Supabase):**
  - Autenticación real con **Supabase Auth** (email + contraseña, o mapeo interno de `usuario` a email).
  - Tablas separadas: `profiles`, `tasks` y `reviews` (las estructuras de Fase 1 ya reflejan esa relación).
  - **Row Level Security (RLS)** y un **trigger `BEFORE UPDATE`** en PostgreSQL para impedir transiciones no permitidas o ediciones de tareas ajenas incluso desde la consola del navegador.
  - Creación segura de usuarios por la Jefa mediante Edge Function (sin exponer `service_role` en el frontend público).
  - **Realtime** para que cambios de Patty y trabajadores se reflejen al instante en computadoras distintas.
  - Archivo `config.js` separado para las claves públicas (`URL` y `anon key`), conservando la Fase 1 como fallback si no hay configuración.
