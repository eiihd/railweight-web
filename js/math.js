// ==========================================================================
// RAILWEIGHT - CÁLCULOS GEOMÉTRICOS, VALIDACIONES Y SEGURIDAD DE DATOS
// ==========================================================================

export const ZONA_CIEGA_CM = 3.0; // Límite oficial del protocolo experimental (HC-SR04)

/**
 * Sanitiza cualquier texto antes de insertarlo en HTML (prevención XSS).
 */
export function sanitizarTexto(texto) {
    return String(texto ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * Escapa un valor para CSV y neutraliza inyección de fórmulas en Excel (CWE-1236).
 */
export function escaparCeldaCSV(valor) {
    let texto = String(valor ?? "").replace(/\r?\n/g, " ");
    if (/^[=+\-@\t\r]/.test(texto)) {
        texto = `'${texto}`;
    }
    return `"${texto.replace(/"/g, '""')}"`;
}

export function crearClaveMaterial(nombre) {
    const slug = nombre
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 32);
    return slug.length >= 2 ? `${slug}_${String(Date.now()).slice(-4)}` : `mat_${Date.now()}`;
}

/**
 * Valida fortaleza mínima de contraseña: >= 8 caracteres, mayúscula, minúscula y número.
 */
export function validarContrasenaSegura(password) {
    if (password.length < 8) {
        return "La contraseña debe tener al menos 8 caracteres.";
    }
    if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
        return "La contraseña debe incluir al menos una mayúscula, una minúscula y un número.";
    }
    return null;
}

/**
 * Volumen de tronco de pirámide rectangular (paredes inclinadas) con factor de calibración.
 */
export function calcularVolumenTronco(l0, w0, l1, w1, altoUtil, h, factorCal) {
    if (h <= 0 || altoUtil <= 0) return 0;
    const ratio = Math.min(h, altoUtil) / altoUtil;
    const lh = l0 + (l1 - l0) * ratio;
    const wh = w0 + (w1 - w0) * ratio;
    return (h / 6) * ((l0 * w0) + (lh * wh) + ((l0 + lh) * (w0 + wh))) * factorCal;
}

/**
 * Regla del Trapecio Compuesta para 5 sensores equidistantes en fila india.
 */
export function calcularAlturaTrapecio(alturas) {
    if (!Array.isArray(alturas) || alturas.length !== 5) return 0;
    return (alturas[0] + 2 * alturas[1] + 2 * alturas[2] + 2 * alturas[3] + alturas[4]) / 8;
}