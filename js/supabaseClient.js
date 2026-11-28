// ==========================================================================
// RAILWEIGHT - CLIENTE SUPABASE Y TRADUCTOR SEGURO DE ERRORES
// ==========================================================================

export const SUPABASE_URL = "https://yuktbfecmkzvfarfhgwr.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_dmZ1jidOjrJo5J8lnnAyJw_97sLq2yA";
export const ESP32_RPC_ENDPOINT = `${SUPABASE_URL}/rest/v1/rpc/enviar_lectura_esp32`;

export const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

/**
 * Traduce errores internos de PostgreSQL/Supabase a mensajes claros
 * sin exponer nombres de tablas, restricciones ni políticas RLS.
 */
export function traducirErrorBD(error, mensajeGenerico = "No se pudo completar la operación.") {
    if (!error) return mensajeGenerico;

    const code = String(error.code || "");
    const msg = String(error.message || "").toLowerCase();

    if (code === "23505" || msg.includes("duplicate key")) {
        return "Ya existe un registro con ese identificador o nombre.";
    }
    if (code === "42501" || msg.includes("row-level security") || msg.includes("permission denied")) {
        return "No cuentas con permisos suficientes para realizar esta acción.";
    }
    if (code === "23514" || msg.includes("check constraint")) {
        return "Alguno de los valores ingresados está fuera del rango permitido.";
    }
    if (msg.includes("invalid login credentials")) {
        return "Correo o contraseña incorrectos. Verifica tus credenciales.";
    }
    if (msg.includes("rate limit") || msg.includes("too many requests")) {
        return "Demasiadas solicitudes seguidas. Espera un momento e intenta de nuevo.";
    }
    if (msg.includes("failed to fetch") || msg.includes("network")) {
        return "Sin conexión con el servidor. Verifica tu acceso a internet.";
    }

    return mensajeGenerico;
}