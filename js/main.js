// ==========================================================================
// RAILWEIGHT - CONTROLADOR PRINCIPAL (AUTH, TELEMETRÍA REALTIME Y OPERACIÓN)
// ==========================================================================

import { sb, SUPABASE_ANON_KEY, ESP32_RPC_ENDPOINT, traducirErrorBD } from "./supabaseClient.js";
import {
    ZONA_CIEGA_CM,
    sanitizarTexto,
    escaparCeldaCSV,
    crearClaveMaterial,
    validarContrasenaSegura,
    calcularVolumenTronco,
    calcularAlturaTrapecio
} from "./math.js";
import {
    formatearFechaHora,
    mostrarToast,
    confirmarAccion,
    setBotonCargando,
    inicializarBotonesOjoPassword
} from "./ui.js";

// ================= ESTADO GLOBAL =================
let perfilActual = null;
let correoActual = "";
let listaEstaciones = [];
let listaContenedores = [];
let listaMateriales = [];
let registrosMediciones = [];
let contenedorActivo = null;

let modoOperacion = "vivo"; // "vivo" | "simulacion"
let tieneLecturaEspValida = false;
let ultimaLecturaIso = null;
let tipoSuperficieActual = "En espera de lectura";

let chartSensores = null;
let canalRealtime = null;
let timerDebounceLive = null;
let timerEstadoEsp = null;
let intentosFallidos = 0;
let bloqueoHasta = 0;

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("inputEspEndpoint").value = ESP32_RPC_ENDPOINT;

    inicializarBotonesOjoPassword();
    inicializarMenuLateral();
    inicializarGraficaLongitudinal();
    inicializarEventosAuth();
    inicializarEventosCalculo();
    inicializarEventosCatalogoYContenedores();
    inicializarMonitorEstadoRed();
    verificarSesionInicial();
});

// ================= 1. AUTENTICACIÓN, SESIÓN Y CONTROL DE ACCESO =================
function mostrarMensajeLogin(mensaje, tipo = "error") {
    const errBox = document.getElementById("loginAlert");
    const okBox = document.getElementById("loginSuccess");
    errBox.classList.add("d-none");
    okBox.classList.add("d-none");

    if (!mensaje) return;
    if (tipo === "ok") {
        okBox.textContent = mensaje;
        okBox.classList.remove("d-none");
    } else {
        errBox.textContent = mensaje;
        errBox.classList.remove("d-none");
    }
}

function mostrarVistaAuth(vista) {
    document.getElementById("loginCheckingState").classList.add("d-none");
    document.getElementById("loginAuthContent").classList.remove("d-none");
    document.getElementById("panelLogin").classList.toggle("d-none", vista !== "login");
    document.getElementById("panelRecuperar").classList.toggle("d-none", vista !== "recuperar");
    document.getElementById("panelNuevaPass").classList.toggle("d-none", vista !== "nuevaPass");
    mostrarMensajeLogin("");
}

function bloquearAplicacion(bloquear) {
    const overlay = document.getElementById("loginOverlay");
    const layout = document.getElementById("appLayout");

    if (bloquear) {
        overlay.classList.remove("hidden");
        layout.setAttribute("inert", "");
        layout.setAttribute("aria-hidden", "true");
    } else {
        overlay.classList.add("hidden");
        layout.removeAttribute("inert");
        layout.removeAttribute("aria-hidden");
    }
}

async function limpiarEstadoAlCerrarSesion() {
    if (canalRealtime) {
        await sb.removeChannel(canalRealtime);
        canalRealtime = null;
    }
    clearInterval(timerEstadoEsp);
    timerEstadoEsp = null;

    perfilActual = null;
    correoActual = "";
    contenedorActivo = null;
    tieneLecturaEspValida = false;
    ultimaLecturaIso = null;
    registrosMediciones = [];

    mostrarVistaAuth("login");
    bloquearAplicacion(true);
}

function inicializarEventosAuth() {
    document.getElementById("btnMostrarRecuperar").addEventListener("click", () => mostrarVistaAuth("recuperar"));
    document.getElementById("btnVolverLogin").addEventListener("click", () => mostrarVistaAuth("login"));

    // Inicio de sesión real con Supabase Auth
    document.getElementById("formLogin").addEventListener("submit", async (e) => {
        e.preventDefault();
        const ahora = Date.now();
        if (ahora < bloqueoHasta) {
            const segs = Math.ceil((bloqueoHasta - ahora) / 1000);
            mostrarMensajeLogin(`Demasiados intentos en este equipo. Espera ${segs} segundos.`);
            return;
        }

        const email = document.getElementById("loginEmail").value.trim().toLowerCase();
        const password = document.getElementById("loginPassword").value;
        const btn = document.getElementById("btnSubmitLogin");
        setBotonCargando(btn, true, "Verificando...");

        try {
            const { data, error } = await sb.auth.signInWithPassword({ email, password });
            if (error) {
                intentosFallidos++;
                if (intentosFallidos >= 3) {
                    bloqueoHasta = Date.now() + 15000;
                    mostrarMensajeLogin("Demasiados intentos fallidos. Espera 15 segundos antes de reintentar.");
                } else {
                    mostrarMensajeLogin(traducirErrorBD(error, "Correo o contraseña incorrectos."));
                }
                return;
            }

            intentosFallidos = 0;
            document.getElementById("loginPassword").value = "";
            await iniciarAplicacionConSesion(data.session);
        } catch {
            mostrarMensajeLogin("Error de conexión con el servidor. Verifica tu acceso a internet.");
        } finally {
            setBotonCargando(btn, false);
        }
    });

    // Solicitud de recuperación por correo
    document.getElementById("formRecuperar").addEventListener("submit", async (e) => {
        e.preventDefault();
        const email = document.getElementById("recuperarEmail").value.trim().toLowerCase();
        const redirectTo = window.location.origin + window.location.pathname;
        const btn = document.getElementById("btnSubmitRecuperar");
        setBotonCargando(btn, true, "Enviando...");

        try {
            const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo });
            if (error) {
                mostrarMensajeLogin(traducirErrorBD(error, "No se pudo enviar el correo de recuperación."));
                return;
            }
            mostrarMensajeLogin("Si el correo está registrado, recibirás un enlace para restablecer tu contraseña.", "ok");
        } finally {
            setBotonCargando(btn, false);
        }
    });

    // Definir nueva contraseña tras enlace de recuperación
    document.getElementById("formNuevaPass").addEventListener("submit", async (e) => {
        e.preventDefault();
        const p1 = document.getElementById("resetNewPass").value;
        const p2 = document.getElementById("resetConfirmPass").value;
        const errPass = validarContrasenaSegura(p1);

        if (errPass) {
            mostrarMensajeLogin(errPass);
            return;
        }
        if (p1 !== p2) {
            mostrarMensajeLogin("Las contraseñas no coinciden.");
            return;
        }

        const btn = document.getElementById("btnSubmitNuevaPass");
        setBotonCargando(btn, true, "Guardando...");

        try {
            const { error } = await sb.auth.updateUser({ password: p1 });
            if (error) {
                mostrarMensajeLogin(traducirErrorBD(error, "No se pudo actualizar la contraseña."));
                return;
            }
            e.target.reset();
            mostrarVistaAuth("login");
            mostrarMensajeLogin("Contraseña actualizada correctamente. Ya puedes iniciar sesión.", "ok");
        } finally {
            setBotonCargando(btn, false);
        }
    });

    // Cambio de contraseña desde el Perfil
    document.getElementById("formCambiarPassword").addEventListener("submit", async (e) => {
        e.preventDefault();
        const p1 = document.getElementById("perfilNewPass").value;
        const p2 = document.getElementById("perfilConfirmPass").value;
        const alertBox = document.getElementById("perfilPassAlert");
        alertBox.className = "alert py-2 small";

        const errPass = validarContrasenaSegura(p1);
        if (errPass) {
            alertBox.classList.add("alert-danger");
            alertBox.textContent = errPass;
            return;
        }
        if (p1 !== p2) {
            alertBox.classList.add("alert-danger");
            alertBox.textContent = "Las contraseñas no coinciden.";
            return;
        }

        const btn = document.getElementById("btnSubmitPerfilPass");
        setBotonCargando(btn, true, "Actualizando...");

        try {
            const { error } = await sb.auth.updateUser({ password: p1 });
            if (error) {
                alertBox.classList.add("alert-danger");
                alertBox.textContent = traducirErrorBD(error, "No se pudo cambiar la contraseña.");
                return;
            }
            e.target.reset();
            alertBox.classList.add("alert-success");
            alertBox.textContent = "Contraseña actualizada correctamente.";
            mostrarToast("Tu contraseña se actualizó de forma segura.", "success");
        } finally {
            setBotonCargando(btn, false);
        }
    });

    // Cerrar sesión con confirmación
    document.getElementById("btnCerrarSesion").addEventListener("click", async () => {
        const ok = await confirmarAccion(
            "Cerrar sesión",
            "¿Deseas cerrar tu sesión operativa actual en este dispositivo?",
            "Cerrar sesión"
        );
        if (!ok) return;

        await sb.auth.signOut();
        await limpiarEstadoAlCerrarSesion();
        mostrarToast("Sesión cerrada correctamente.", "info");
    });

    // Escuchar eventos globales de sesión (expiración, cierre en otra pestaña, recuperación)
    sb.auth.onAuthStateChange((event) => {
        if (event === "PASSWORD_RECOVERY") {
            bloquearAplicacion(true);
            mostrarVistaAuth("nuevaPass");
        } else if (event === "SIGNED_OUT" && perfilActual !== null) {
            limpiarEstadoAlCerrarSesion();
            mostrarMensajeLogin("Tu sesión finalizó por seguridad. Inicia sesión nuevamente.");
        }
    });
}

async function verificarSesionInicial() {
    if (SUPABASE_ANON_KEY.includes("PEGA_AQUI")) {
        mostrarVistaAuth("login");
        mostrarMensajeLogin("Falta configurar la llave pública de Supabase en js/supabaseClient.js.");
        return;
    }

    try {
        const { data: { session } } = await sb.auth.getSession();
        if (session) {
            await iniciarAplicacionConSesion(session);
        } else {
            mostrarVistaAuth("login");
            bloquearAplicacion(true);
        }
    } catch {
        mostrarVistaAuth("login");
        bloquearAplicacion(true);
        mostrarMensajeLogin("No se pudo verificar la sesión. Revisa tu conexión a internet.");
    }
}

async function iniciarAplicacionConSesion(session) {
    correoActual = session.user.email || "";

    const { data: perfil, error } = await sb
        .from("vista_usuarios_perfil")
        .select("*")
        .eq("id_usuario", session.user.id)
        .single();

    if (error || !perfil) {
        await sb.auth.signOut();
        mostrarVistaAuth("login");
        bloquearAplicacion(true);
        mostrarMensajeLogin("Tu cuenta existe, pero no tiene un perfil operativo asignado.");
        return;
    }

    perfilActual = perfil;
    aplicarDatosOperador(perfil);
    aplicarPermisosPorRol(perfil.clave_rol);
    bloquearAplicacion(false);

    await cargarTodosLosDatos();
    suscribirLecturasTiempoReal();

    clearInterval(timerEstadoEsp);
    timerEstadoEsp = setInterval(actualizarIndicadorEstadoEsp, 5000);
}

function aplicarDatosOperador(perfil) {
    document.getElementById("sidebarAvatar").textContent = perfil.iniciales;
    document.getElementById("sidebarUserName").textContent = perfil.nombre_corto;
    document.getElementById("sidebarUserStation").textContent = perfil.nombre_estacion;
    document.getElementById("headerStationText").textContent = perfil.nombre_estacion;

    document.getElementById("profileBigAvatar").textContent = perfil.iniciales;
    document.getElementById("profileName").textContent = perfil.nombre_completo;
    document.getElementById("profileRole").textContent = perfil.rol_operativo;
    document.getElementById("profileUsername").textContent = perfil.username;
    document.getElementById("profileEmail").textContent = correoActual;
    document.getElementById("profileStation").textContent = perfil.nombre_estacion;
    document.getElementById("profileMunicipio").textContent = `${perfil.municipio} • ${perfil.linea_ferroviaria}`;
    document.getElementById("profileLoginTime").textContent = formatearFechaHora(new Date().toISOString());
}

function aplicarPermisosPorRol(claveRol) {
    const esAdmin = claveRol === "admin";
    const esGestor = claveRol === "admin" || claveRol === "supervisor";

    // Contenedores y pestaña técnica ESP32: exclusivo Admin
    document.getElementById("cardNuevoContenedor").classList.toggle("d-none", !esAdmin);
    document.getElementById("avisoPermisoContenedor").classList.toggle("d-none", esAdmin);
    document.getElementById("navItemConexion").classList.toggle("d-none", !esAdmin);

    // Materiales: Admin y Supervisor
    document.getElementById("cardNuevoMaterial").classList.toggle("d-none", !esGestor);
    document.getElementById("avisoPermisoMaterial").classList.toggle("d-none", esGestor);

    // Estación de registro y filtro de Tabasco: Admin y Supervisor
    document.getElementById("bloqueEstacionMedicion").classList.toggle("d-none", !esGestor);
    document.getElementById("bloqueFiltroEstacion").classList.toggle("d-none", !esGestor);
}

// ================= 2. CARGA DE DATOS DESDE SUPABASE =================
function actualizarEstadoBD(conectado) {
    const badge = document.getElementById("badgeEstadoBD");
    if (!badge) return;
    if (conectado) {
        badge.textContent = "Conectado (PostgreSQL)";
        badge.className = "badge bg-success-subtle text-success border border-success-subtle";
    } else {
        badge.textContent = "Sin conexión";
        badge.className = "badge bg-danger-subtle text-danger border border-danger-subtle";
    }
}

function inicializarMonitorEstadoRed() {
    window.addEventListener("online", () => {
        actualizarEstadoBD(true);
        mostrarToast("Conexión a internet restablecida.", "info");
    });
    window.addEventListener("offline", () => {
        actualizarEstadoBD(false);
        mostrarToast("Se perdió la conexión a internet.", "warning");
    });
}

async function cargarTodosLosDatos() {
    const resultados = await Promise.all([
        cargarEstaciones(),
        cargarContenedores(),
        cargarMateriales()
    ]);

    actualizarEstadoBD(resultados.every(Boolean));
    await cargarLecturaEnVivo();
    await cargarHistorialMediciones();
    recalcularSistema();
}

async function cargarEstaciones() {
    const { data, error } = await sb
        .from("estaciones")
        .select("*")
        .eq("activa", true)
        .order("id_estacion", { ascending: true });

    if (error || !data) return false;
    listaEstaciones = data;

    const selMedicion = document.getElementById("selectEstacionMedicion");
    selMedicion.innerHTML = listaEstaciones.map((e) =>
        `<option value="${e.id_estacion}">${sanitizarTexto(e.nombre_estacion)} (${sanitizarTexto(e.municipio)})</option>`
    ).join("");
    if (perfilActual) selMedicion.value = String(perfilActual.id_estacion);

    const selFiltro = document.getElementById("filtroEstacionHistorial");
    selFiltro.innerHTML = `<option value="todas">Todas las estaciones de Tabasco</option>` +
        listaEstaciones.map((e) =>
            `<option value="${e.id_estacion}">${sanitizarTexto(e.nombre_estacion)}</option>`
        ).join("");
    return true;
}

async function cargarContenedores() {
    const { data, error } = await sb
        .from("vista_contenedores_capacidad")
        .select("*")
        .order("id_contenedor", { ascending: true });

    if (error || !data) return false;
    listaContenedores = data;

    const activos = listaContenedores.filter((c) => c.activo);
    const selectCont = document.getElementById("selectContenedor");
    const prevId = selectCont.value;

    selectCont.innerHTML = activos.map((c) =>
        `<option value="${c.id_contenedor}">${sanitizarTexto(c.codigo_vagon)} (${Number(c.largo_base_cm)}×${Number(c.ancho_base_cm)} cm • Útil ${Number(c.alto_util_cm)} cm)</option>`
    ).join("");

    if (prevId && activos.some((c) => String(c.id_contenedor) === prevId)) {
        selectCont.value = prevId;
    }

    contenedorActivo = activos.find((c) => String(c.id_contenedor) === selectCont.value) || activos[0] || null;
    renderizarTablaContenedores();
    return true;
}

async function cargarMateriales() {
    const { data, error } = await sb
        .from("materiales")
        .select("*")
        .eq("activo", true)
        .order("id_material", { ascending: true });

    if (error || !data) return false;
    listaMateriales = data;

    const selectMat = document.getElementById("selectMaterial");
    const prevId = selectMat.value;

    selectMat.innerHTML = listaMateriales.map((m) =>
        `<option value="${m.id_material}">${sanitizarTexto(m.nombre_material)}</option>`
    ).join("");

    if (prevId && listaMateriales.some((m) => String(m.id_material) === prevId)) {
        selectMat.value = prevId;
    }

    const tbodyCat = document.getElementById("tablaCatalogoBody");
    tbodyCat.innerHTML = listaMateriales.map((m) => `
        <tr>
            <td><strong>${sanitizarTexto(m.nombre_material)}</strong></td>
            <td>${Number(m.densidad_suelta_gcm3).toFixed(2)} g/cm³ <small class="text-muted">(${Math.round(Number(m.densidad_suelta_gcm3) * 1000).toLocaleString("es-MX")} kg/m³)</small></td>
            <td>${Number(m.densidad_compactada_gcm3).toFixed(2)} g/cm³ <small class="text-muted">(${Math.round(Number(m.densidad_compactada_gcm3) * 1000).toLocaleString("es-MX")} kg/m³)</small></td>
            <td>${sanitizarTexto(m.descripcion_uso)}</td>
        </tr>
    `).join("");
    return true;
}

function limpiarDistanciasEnPantalla() {
    ["d1", "d2", "d3", "d4", "d5"].forEach((id, i) => {
        document.getElementById(id).value = "";
        document.getElementById(`h${i + 1}`).textContent = "--";
    });
    tipoSuperficieActual = "En espera de lectura";
    recalcularSistema();
}

function actualizarIndicadorEstadoEsp() {
    const dot = document.getElementById("espStatusDot");
    const text = document.getElementById("espStatusText");
    if (!dot || !text) return;

    if (!ultimaLecturaIso) {
        dot.className = "rw-dot-status status-waiting";
        text.textContent = "Sin señal del ESP32";
        return;
    }

    const diffSeg = (Date.now() - new Date(ultimaLecturaIso).getTime()) / 1000;
    if (diffSeg <= 30) {
        dot.className = "rw-dot-status status-online";
        text.textContent = `ESP32 en línea (${Math.max(1, Math.round(diffSeg))} s)`;
    } else if (diffSeg <= 300) {
        dot.className = "rw-dot-status status-waiting";
        text.textContent = `Última señal hace ${Math.round(diffSeg / 60)} min`;
    } else {
        dot.className = "rw-dot-status status-offline";
        text.textContent = "ESP32 sin transmisión reciente";
    }
}

async function cargarLecturaEnVivo(mostrarAviso = false) {
    if (!contenedorActivo) return;

    const { data, error } = await sb
        .from("vista_lecturas_live")
        .select("*")
        .eq("id_contenedor", contenedorActivo.id_contenedor)
        .maybeSingle();

    if (error) {
        actualizarEstadoBD(false);
        if (mostrarAviso) mostrarToast(traducirErrorBD(error, "No se pudo consultar la lectura del ESP32."), "danger");
        return;
    }

    actualizarEstadoBD(true);

    if (!data) {
        tieneLecturaEspValida = false;
        ultimaLecturaIso = null;
        document.getElementById("lblUltimaLecturaLive").textContent = "Sin lectura del ESP32";
        document.getElementById("lblUltimaConexionEsp").textContent = "Sin registros";
        actualizarIndicadorEstadoEsp();

        if (modoOperacion === "vivo") {
            limpiarDistanciasEnPantalla();
        }
        if (mostrarAviso) mostrarToast("Este contenedor aún no tiene lecturas enviadas por el ESP32.", "info");
        return;
    }

    tieneLecturaEspValida = true;
    ultimaLecturaIso = data.actualizado_en;
    const fecha = formatearFechaHora(data.actualizado_en);
    document.getElementById("lblUltimaLecturaLive").textContent = `ESP32: ${fecha}`;
    document.getElementById("lblUltimaConexionEsp").textContent = fecha;
    actualizarIndicadorEstadoEsp();

    if (modoOperacion === "vivo") {
        setDistancias(
            Number(data.d1_cm).toFixed(1),
            Number(data.d2_cm).toFixed(1),
            Number(data.d3_cm).toFixed(1),
            Number(data.d4_cm).toFixed(1),
            Number(data.d5_cm).toFixed(1),
            "Lectura de Sensores (ESP32)"
        );
    }

    if (mostrarAviso) mostrarToast("Lectura sincronizada con el ESP32.", "success");
}

function renderizarTablaHistorial() {
    const tbody = document.getElementById("tablaRegistrosBody");
    const termino = (document.getElementById("inputBuscarHistorial").value || "").trim().toLowerCase();

    const filtrados = !termino
        ? registrosMediciones
        : registrosMediciones.filter((r) => {
            const texto = `#${r.id_medicion} ${r.nombre_estacion} ${r.codigo_vagon} ${r.operador_nombre_corto} ${r.nombre_material}`.toLowerCase();
            return texto.includes(termino);
        });

    document.getElementById("lblConteoHistorial").textContent = `${filtrados.length} registro${filtrados.length === 1 ? "" : "s"} mostrado${filtrados.length === 1 ? "" : "s"}`;

    if (filtrados.length === 0) {
        const msg = registrosMediciones.length === 0
            ? 'Aún no hay mediciones registradas. Usa "Guardar en Historial" en Modo En Vivo para crear el primer folio.'
            : "No se encontraron registros que coincidan con tu búsqueda.";
        tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted py-4">${msg}</td></tr>`;
        return;
    }

    tbody.innerHTML = filtrados.map((r) => `
        <tr>
            <td><strong>#${r.id_medicion}</strong></td>
            <td>${sanitizarTexto(formatearFechaHora(r.fecha_hora_registro))}</td>
            <td>${sanitizarTexto(r.nombre_estacion)} • <strong>${sanitizarTexto(r.codigo_vagon)}</strong></td>
            <td>${sanitizarTexto(r.operador_nombre_corto)}</td>
            <td>${sanitizarTexto(r.nombre_material)} (${Number(r.densidad_aplicada_gcm3).toFixed(2)} g/cm³)</td>
            <td><span class="badge bg-success-subtle text-success border border-success-subtle">${Number(r.nivel_llenado_pct).toFixed(1)} %</span></td>
            <td>${Math.round(Number(r.volumen_ocupado_cm3)).toLocaleString("es-MX")} cm³</td>
            <td><strong class="text-dark">${Number(r.masa_estimada_kg).toFixed(2)} kg</strong></td>
        </tr>
    `).join("");
}

async function cargarHistorialMediciones() {
    const filtroEstacion = document.getElementById("filtroEstacionHistorial").value;
    let query = sb
        .from("vista_mediciones_calculadas")
        .select("*")
        .order("fecha_hora_registro", { ascending: false })
        .limit(200);

    if (filtroEstacion && filtroEstacion !== "todas") {
        query = query.eq("id_estacion", Number(filtroEstacion));
    }

    const { data, error } = await query;
    const tbody = document.getElementById("tablaRegistrosBody");

    if (error) {
        actualizarEstadoBD(false);
        tbody.innerHTML = `<tr><td colspan="8" class="text-center text-danger py-4">${sanitizarTexto(traducirErrorBD(error, "Error al cargar el historial."))}</td></tr>`;
        return;
    }

    actualizarEstadoBD(true);
    registrosMediciones = data || [];
    renderizarTablaHistorial();
}

function suscribirLecturasTiempoReal() {
    if (canalRealtime) sb.removeChannel(canalRealtime);

    canalRealtime = sb
        .channel("rw-lecturas-live")
        .on("postgres_changes", { event: "*", schema: "public", table: "lecturas_live" }, (payload) => {
            // Filtrar por contenedor activo para evitar recargas innecesarias
            const idActualizado = payload?.new?.id_contenedor;
            if (idActualizado && contenedorActivo && Number(idActualizado) !== Number(contenedorActivo.id_contenedor)) {
                return;
            }
            clearTimeout(timerDebounceLive);
            timerDebounceLive = setTimeout(() => {
                cargarLecturaEnVivo(false);
            }, 250);
        })
        .subscribe((status) => {
            const badge = document.getElementById("badgeRealtimeStatus");
            if (!badge) return;
            if (status === "SUBSCRIBED") {
                badge.textContent = "Suscrito en Tiempo Real";
                badge.className = "badge bg-success-subtle text-success border border-success-subtle";
            } else {
                badge.textContent = status;
                badge.className = "badge bg-warning-subtle text-warning-emphasis border";
            }
        });
}

// ================= 3. MENÚ LATERAL RESPONSIVO Y GRÁFICA =================
function inicializarMenuLateral() {
    const layout = document.getElementById("appLayout");
    const backdrop = document.getElementById("sidebarBackdrop");
    const btnToggle = document.getElementById("btnToggleSidebar");
    const links = document.querySelectorAll(".rw-nav-link");
    const panes = document.querySelectorAll(".rw-tab-pane");

    const titulosPestanas = {
        "tab-calculo": ["Cálculo de Masa y Monitoreo Longitudinal", "Estimación volumétrica mediante arreglo lineal de 5 sensores ultrasónicos"],
        "tab-registros": ["Historial de Registros de Pesaje", "Bitácora operativa inmutable almacenada en la base de datos"],
        "tab-catalogo": ["Catálogo de Materiales y Contenedores", "Consulta de densidades y administración de contenedores registrados"],
        "tab-conexion": ["Conexión ESP32 y Seguridad de Red", "Enlace HTTPS con el microcontrolador y estado de Supabase"],
        "tab-perfil": ["Perfil del Operador Autenticado", "Información de la sesión activa y seguridad de contraseña"]
    };

    const cerrarDrawerMovil = () => {
        layout.classList.remove("mobile-menu-open");
        backdrop.classList.remove("show");
        btnToggle.setAttribute("aria-expanded", "false");
    };

    btnToggle.addEventListener("click", () => {
        if (window.innerWidth < 992) {
            const abierto = layout.classList.toggle("mobile-menu-open");
            backdrop.classList.toggle("show", abierto);
            btnToggle.setAttribute("aria-expanded", String(abierto));
        } else {
            const colapsado = layout.classList.toggle("sidebar-collapsed");
            btnToggle.setAttribute("aria-expanded", String(!colapsado));
        }
    });

    backdrop.addEventListener("click", cerrarDrawerMovil);

    function activarPestana(tabId) {
        // Bloqueo adicional en JS por principio de mínimo privilegio
        if (tabId === "tab-conexion" && (!perfilActual || perfilActual.clave_rol !== "admin")) {
            mostrarToast("Sección reservada para el Administrador de Estación.", "warning");
            return;
        }

        links.forEach((l) => l.classList.toggle("active", l.dataset.tab === tabId));
        panes.forEach((p) => p.classList.toggle("active", p.id === tabId));
        if (titulosPestanas[tabId]) {
            document.getElementById("pageTitle").textContent = titulosPestanas[tabId][0];
            document.getElementById("pageSubtitle").textContent = titulosPestanas[tabId][1];
        }
        if (tabId === "tab-registros" && perfilActual) {
            cargarHistorialMediciones();
        }
        cerrarDrawerMovil();
    }

    links.forEach((link) => link.addEventListener("click", () => activarPestana(link.dataset.tab)));
    document.getElementById("sidebarUserCard").addEventListener("click", () => activarPestana("tab-perfil"));
}

function inicializarGraficaLongitudinal() {
    const ctx = document.getElementById("chartSensores").getContext("2d");
    chartSensores = new window.Chart(ctx, {
        type: "line",
        data: {
            labels: [
                "Sensor 1 (Frente)",
                "Sensor 2 (Intermedio F.)",
                "Sensor 3 (Centro)",
                "Sensor 4 (Intermedio P.)",
                "Sensor 5 (Posterior)"
            ],
            datasets: [{
                label: "Altura del Material (cm)",
                data: [0, 0, 0, 0, 0],
                borderColor: "#2E7D32",
                backgroundColor: "rgba(46, 125, 50, 0.18)",
                borderWidth: 3,
                pointBackgroundColor: "#E65100",
                pointRadius: 5,
                fill: true,
                tension: 0.25
            }]
        },
        options: {
            responsive: true,
            plugins: { legend: { display: false } },
            scales: {
                y: {
                    beginAtZero: true,
                    max: 11,
                    title: { display: true, text: "Altura de carga (cm)" }
                }
            }
        }
    });
}

// ================= 4. CÁLCULO EXACTO Y MODO EN VIVO VS SIMULACIÓN =================
function cambiarModoOperacion(nuevoModo) {
    modoOperacion = nuevoModo;
    const esSim = nuevoModo === "simulacion";

    document.getElementById("btnModoVivo").classList.toggle("active", !esSim);
    document.getElementById("btnModoSim").classList.toggle("active", esSim);
    document.getElementById("bloquePresetsSim").classList.toggle("d-none", !esSim);
    document.getElementById("alertaModoSimulacion").classList.toggle("d-none", !esSim);

    const badge = document.getElementById("badgeModoBanner");
    if (esSim) {
        badge.className = "badge bg-warning-subtle text-warning-emphasis border border-warning-subtle";
        badge.innerHTML = `<i class="bi bi-sliders me-1"></i>Modo Simulación`;
    } else {
        badge.className = "badge bg-success-subtle text-success border border-success-subtle";
        badge.innerHTML = `<i class="bi bi-broadcast me-1"></i>En Vivo (ESP32)`;
    }

    ["d1", "d2", "d3", "d4", "d5"].forEach((id) => {
        document.getElementById(id).readOnly = !esSim;
    });

    if (esSim) {
        // Si no hay datos cargados, precarga un montículo de demostración
        const tieneValores = ["d1", "d2", "d3", "d4", "d5"].every((id) => document.getElementById(id).value !== "");
        if (!tieneValores && contenedorActivo) {
            aplicarPresetSimulacion("monticulo");
        } else {
            recalcularSistema();
        }
    } else {
        document.querySelectorAll("[data-preset]").forEach((b) => b.classList.remove("active"));
        cargarLecturaEnVivo(false);
    }
}

function leerDistanciasCrudas() {
    const ids = ["d1", "d2", "d3", "d4", "d5"];
    return ids.map((id) => {
        const raw = document.getElementById(id).value.trim();
        if (raw === "") return null;
        const num = Number(raw);
        return Number.isFinite(num) ? num : null;
    });
}

function recalcularSistema() {
    if (!contenedorActivo || listaMateriales.length === 0) return;

    const matId = Number(document.getElementById("selectMaterial").value);
    const estadoKey = document.getElementById("selectEstadoMaterial").value;
    const materialObj = listaMateriales.find((m) => m.id_material === matId) || listaMateriales[0];

    const densidad = estadoKey === "suelta"
        ? Number(materialObj.densidad_suelta_gcm3)
        : Number(materialObj.densidad_compactada_gcm3);
    document.getElementById("inputDensidad").value = densidad.toFixed(2);

    const l0 = Number(contenedorActivo.largo_base_cm);
    const w0 = Number(contenedorActivo.ancho_base_cm);
    const l1 = Number(contenedorActivo.largo_sup_cm);
    const w1 = Number(contenedorActivo.ancho_sup_cm);
    const altoUtil = Number(contenedorActivo.alto_util_cm);
    const alturaSensor = Number(contenedorActivo.altura_sensor_cm);
    const factorCal = Number(contenedorActivo.factor_calibracion);
    const capacidadUtilCm3 = Number(contenedorActivo.capacidad_util_cm3);

    // Ficha geométrica en solo lectura
    document.getElementById("badgeCodigoVagon").textContent = contenedorActivo.codigo_vagon;
    document.getElementById("lblBaseActiva").textContent = `${l0.toFixed(1)} × ${w0.toFixed(1)} cm`;
    document.getElementById("lblSupActiva").textContent = `${l1.toFixed(1)} × ${w1.toFixed(1)} cm`;
    document.getElementById("lblAltoUtilActivo").textContent = `${altoUtil.toFixed(1)} cm`;
    document.getElementById("lblAltoSensorActivo").textContent = `${alturaSensor.toFixed(1)} cm`;
    document.getElementById("lblFactorCalActivo").textContent = factorCal.toFixed(3);
    document.getElementById("resCapMax").textContent = `${Math.round(capacidadUtilCm3).toLocaleString("es-MX")} cm³`;
    document.getElementById("resMaterialNombre").textContent = materialObj.nombre_material;
    document.getElementById("resDensidadVal").textContent = `${densidad.toFixed(2)} g/cm³`;

    const distancias = leerDistanciasCrudas();
    const lecturasCompletas = distancias.every((d) => d !== null && d >= 0);

    const alertaBox = document.getElementById("alertaSensores");
    const btnGuardar = document.getElementById("btnGuardarDirecto");

    if (!lecturasCompletas) {
        distancias.forEach((d, index) => {
            if (d === null || d < 0) {
                document.getElementById(`h${index + 1}`).textContent = "--";
            } else {
                const h = Math.max(0, alturaSensor - d);
                document.getElementById(`h${index + 1}`).textContent = `${h.toFixed(1)} cm`;
            }
        });

        document.getElementById("resMasaKg").textContent = "0.00";
        document.getElementById("resMasaGramos").textContent = "(0 g)";
        document.getElementById("resVolumenCm3").textContent = "0 cm³";
        document.getElementById("resNivelPct").textContent = "0.0 %";
        document.getElementById("resAlturaProm").textContent = "0.0 cm";
        document.getElementById("resTipoSuperficie").textContent = `Distribución: ${tipoSuperficieActual}`;

        alertaBox.classList.add("d-none");
        btnGuardar.disabled = true;

        if (chartSensores) {
            chartSensores.options.scales.y.max = altoUtil;
            chartSensores.data.datasets[0].data = [0, 0, 0, 0, 0];
            chartSensores.update();
        }
        return;
    }

    let alertaZonaCiega = false;
    let alertaFueraRango = false;
    let alertaSobrellenado = false;

    const alturas = distancias.map((d, index) => {
        if (d < ZONA_CIEGA_CM) alertaZonaCiega = true;
        if (d > alturaSensor + 0.5) alertaFueraRango = true;

        const h = Math.max(0, alturaSensor - d);
        if (h > altoUtil + 0.05) alertaSobrellenado = true;

        document.getElementById(`h${index + 1}`).textContent = `${h.toFixed(1)} cm`;
        return h;
    });

    if (alertaZonaCiega) {
        alertaBox.textContent = `Advertencia: Uno o más sensores marcan menos de ${ZONA_CIEGA_CM.toFixed(1)} cm (zona ciega del HC-SR04). Verifica la altura libre antes de registrar.`;
        alertaBox.classList.remove("d-none");
    } else if (alertaFueraRango) {
        alertaBox.textContent = `Advertencia: Al menos un sensor marca una distancia mayor a la altura configurada (${alturaSensor.toFixed(1)} cm). Revisa la alineación del sensor.`;
        alertaBox.classList.remove("d-none");
    } else if (alertaSobrellenado) {
        alertaBox.textContent = `Aviso: El material supera el límite útil permitido de ${altoUtil.toFixed(1)} cm en algún punto del contenedor.`;
        alertaBox.classList.remove("d-none");
    } else {
        alertaBox.classList.add("d-none");
    }

    const alturaProm = calcularAlturaTrapecio(alturas);
    const volumenOcupadoCm3 = calcularVolumenTronco(l0, w0, l1, w1, altoUtil, alturaProm, factorCal);
    const nivelPct = capacidadUtilCm3 > 0 ? (volumenOcupadoCm3 / capacidadUtilCm3) * 100 : 0;

    const masaGramos = volumenOcupadoCm3 * densidad;
    const masaKg = masaGramos / 1000;

    document.getElementById("resMasaKg").textContent = masaKg.toFixed(2);
    document.getElementById("resMasaGramos").textContent = `(${Math.round(masaGramos).toLocaleString("es-MX")} g)`;
    document.getElementById("resVolumenCm3").textContent = `${Math.round(volumenOcupadoCm3).toLocaleString("es-MX")} cm³`;
    document.getElementById("resNivelPct").textContent = `${nivelPct.toFixed(1)} %`;
    document.getElementById("resAlturaProm").textContent = `${alturaProm.toFixed(1)} cm`;
    document.getElementById("resTipoSuperficie").textContent = `Distribución: ${tipoSuperficieActual}`;

    // Solo permitir guardar en bitácora oficial cuando estamos en Modo En Vivo y sin errores críticos de sensor
    btnGuardar.disabled = (modoOperacion !== "vivo") || !tieneLecturaEspValida || alertaZonaCiega;

    if (chartSensores) {
        chartSensores.options.scales.y.max = Math.max(altoUtil, ...alturas);
        chartSensores.data.datasets[0].data = alturas;
        chartSensores.update();
    }
}

function setDistancias(d1, d2, d3, d4, d5, etiqueta) {
    document.getElementById("d1").value = d1;
    document.getElementById("d2").value = d2;
    document.getElementById("d3").value = d3;
    document.getElementById("d4").value = d4;
    document.getElementById("d5").value = d5;
    tipoSuperficieActual = etiqueta;
    recalcularSistema();
}

function aplicarPresetSimulacion(preset) {
    if (!contenedorActivo) return;
    document.querySelectorAll("[data-preset]").forEach((b) => b.classList.toggle("active", b.dataset.preset === preset));

    const hSensor = Number(contenedorActivo.altura_sensor_cm);
    const hUtil = Number(contenedorActivo.alto_util_cm);

    if (preset === "plana") {
        const d = (hSensor - hUtil * 0.55).toFixed(1);
        setDistancias(d, d, d, d, d, "Simulación: Carga Plana");
    } else if (preset === "monticulo") {
        setDistancias(
            (hSensor - hUtil * 0.36).toFixed(1),
            (hSensor - hUtil * 0.52).toFixed(1),
            (hSensor - hUtil * 0.68).toFixed(1),
            (hSensor - hUtil * 0.50).toFixed(1),
            (hSensor - hUtil * 0.34).toFixed(1),
            "Simulación: Montículo Central"
        );
    } else if (preset === "inclinada") {
        setDistancias(
            (hSensor - hUtil * 0.72).toFixed(1),
            (hSensor - hUtil * 0.60).toFixed(1),
            (hSensor - hUtil * 0.48).toFixed(1),
            (hSensor - hUtil * 0.36).toFixed(1),
            (hSensor - hUtil * 0.24).toFixed(1),
            "Simulación: Carga Inclinada"
        );
    }
}

// ================= 5. EVENTOS DE OPERACIÓN Y GUARDADO EN BD =================
function inicializarEventosCalculo() {
    document.getElementById("selectContenedor").addEventListener("change", async (e) => {
        const idSel = Number(e.target.value);
        contenedorActivo = listaContenedores.find((c) => c.id_contenedor === idSel) || null;
        await cargarLecturaEnVivo(false);
        recalcularSistema();
    });

    ["selectMaterial", "selectEstadoMaterial"].forEach((id) => {
        document.getElementById(id).addEventListener("input", recalcularSistema);
    });

    ["d1", "d2", "d3", "d4", "d5"].forEach((id) => {
        document.getElementById(id).addEventListener("input", () => {
            if (modoOperacion === "simulacion") {
                document.querySelectorAll("[data-preset]").forEach((b) => b.classList.remove("active"));
                tipoSuperficieActual = "Simulación Manual";
            }
            recalcularSistema();
        });
    });

    document.getElementById("btnModoVivo").addEventListener("click", () => cambiarModoOperacion("vivo"));
    document.getElementById("btnModoSim").addEventListener("click", () => cambiarModoOperacion("simulacion"));

    document.querySelectorAll("[data-preset]").forEach((btn) => {
        btn.addEventListener("click", () => aplicarPresetSimulacion(btn.dataset.preset));
    });

    // Sincronizar lectura en vivo desde cabecera
    document.getElementById("btnQuickSim").addEventListener("click", async () => {
        const btn = document.getElementById("btnQuickSim");
        setBotonCargando(btn, true, "Sincronizando...");
        try {
            if (modoOperacion !== "vivo") {
                cambiarModoOperacion("vivo");
            }
            await cargarLecturaEnVivo(true);
        } finally {
            setBotonCargando(btn, false);
        }
    });

    // Guardar medición transaccional en Supabase (solo en Modo En Vivo con 5 lecturas válidas)
    document.getElementById("btnGuardarDirecto").addEventListener("click", async () => {
        if (!perfilActual || !contenedorActivo) return;

        if (modoOperacion !== "vivo" || !tieneLecturaEspValida) {
            mostrarToast("Activa el Modo En Vivo con una lectura válida del ESP32 para guardar.", "warning");
            return;
        }

        const distancias = leerDistanciasCrudas();
        if (distancias.some((d) => d === null || d < ZONA_CIEGA_CM || d > 400)) {
            mostrarToast("No se puede guardar: hay lecturas vacías o dentro de la zona ciega (< 3.0 cm).", "danger");
            return;
        }

        const btn = document.getElementById("btnGuardarDirecto");
        setBotonCargando(btn, true, "Guardando...");

        try {
            const esGestor = perfilActual.clave_rol === "admin" || perfilActual.clave_rol === "supervisor";
            const idEstacion = esGestor
                ? Number(document.getElementById("selectEstacionMedicion").value)
                : Number(perfilActual.id_estacion);

            const idMaterial = Number(document.getElementById("selectMaterial").value);
            const estadoMaterial = document.getElementById("selectEstadoMaterial").value;

            const { data: nuevoFolio, error } = await sb.rpc("registrar_medicion_completa", {
                p_id_estacion: idEstacion,
                p_id_contenedor: Number(contenedorActivo.id_contenedor),
                p_id_material: idMaterial,
                p_estado_material: estadoMaterial,
                p_distribucion_carga: tipoSuperficieActual,
                p_d1: distancias[0],
                p_d2: distancias[1],
                p_d3: distancias[2],
                p_d4: distancias[3],
                p_d5: distancias[4]
            });

            if (error) {
                mostrarToast(traducirErrorBD(error, "No se pudo guardar la medición."), "danger");
                return;
            }

            await cargarHistorialMediciones();
            mostrarToast(`Estimación registrada en la base de datos con el Folio #${nuevoFolio}.`, "success");
        } finally {
            setBotonCargando(btn, false);
            recalcularSistema();
        }
    });

    // Historial: filtro, búsqueda, recarga y exportación CSV segura
    document.getElementById("filtroEstacionHistorial").addEventListener("change", cargarHistorialMediciones);
    document.getElementById("inputBuscarHistorial").addEventListener("input", renderizarTablaHistorial);

    document.getElementById("btnRecargarHistorial").addEventListener("click", async () => {
        const btn = document.getElementById("btnRecargarHistorial");
        setBotonCargando(btn, true, "Actualizando...");
        try {
            await cargarHistorialMediciones();
            mostrarToast("Historial actualizado.", "info");
        } finally {
            setBotonCargando(btn, false);
        }
    });

    document.getElementById("btnExportarCSV").addEventListener("click", () => {
        if (registrosMediciones.length === 0) {
            mostrarToast("No hay registros disponibles para exportar.", "warning");
            return;
        }

        const encabezados = [
            "Folio", "Fecha y Hora", "Estación", "Vagón", "Operador",
            "Material", "Densidad (g/cm3)", "Nivel (%)", "Volumen (cm3)", "Masa Estimada (kg)"
        ];

        const filas = registrosMediciones.map((r) => [
            `#${r.id_medicion}`,
            formatearFechaHora(r.fecha_hora_registro),
            r.nombre_estacion,
            r.codigo_vagon,
            r.operador_nombre_corto,
            r.nombre_material,
            Number(r.densidad_aplicada_gcm3).toFixed(2),
            Number(r.nivel_llenado_pct).toFixed(1),
            Number(r.volumen_ocupado_cm3).toFixed(2),
            Number(r.masa_estimada_kg).toFixed(2)
        ].map(escaparCeldaCSV).join(","));

        const csv = "\uFEFF" + encabezados.map(escaparCeldaCSV).join(",") + "\n" + filas.join("\n");
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `Bitacora_RailWeight_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        mostrarToast("Reporte CSV descargado correctamente.", "success");
    });

    // Copiar endpoint ESP32 (pestaña Admin)
    document.getElementById("btnCopiarEndpoint").addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(ESP32_RPC_ENDPOINT);
            mostrarToast("Endpoint HTTPS copiado al portapapeles.", "info");
        } catch {
            mostrarToast("No se pudo copiar automáticamente.", "warning");
        }
    });
}

// ================= 6. GESTIÓN DE CATÁLOGO, CONTENEDORES Y CALIBRACIÓN =================
function renderizarTablaContenedores() {
    const tbody = document.getElementById("tablaContenedoresBody");
    const esAdmin = perfilActual && perfilActual.clave_rol === "admin";

    tbody.innerHTML = listaContenedores.map((c) => {
        const esDeSuEstacion = esAdmin && Number(c.id_estacion_registro) === Number(perfilActual.id_estacion);
        const badgeEstado = c.activo
            ? `<span class="badge bg-success-subtle text-success border border-success-subtle">Activo</span>`
            : `<span class="badge bg-secondary-subtle text-secondary border">Inactivo</span>`;

        const acciones = esDeSuEstacion
            ? `<div class="mt-1 d-flex gap-2">
                 <button type="button" class="btn btn-link btn-sm p-0 text-decoration-none text-success" data-cal-cont="${c.id_contenedor}" data-codigo="${sanitizarTexto(c.codigo_vagon)}" data-factor="${Number(c.factor_calibracion).toFixed(3)}">
                   Calibrar
                 </button>
                 <button type="button" class="btn btn-link btn-sm p-0 text-decoration-none text-secondary" data-toggle-cont="${c.id_contenedor}" data-codigo="${sanitizarTexto(c.codigo_vagon)}" data-estado="${c.activo}">
                   ${c.activo ? "Desactivar" : "Activar"}
                 </button>
               </div>`
            : "";

        return `
            <tr>
                <td>
                    <strong>${sanitizarTexto(c.codigo_vagon)}</strong>
                    <small class="text-muted d-block">${sanitizarTexto(c.nombre_estacion_registro)}</small>
                </td>
                <td class="small">
                    Base: ${Number(c.largo_base_cm)}×${Number(c.ancho_base_cm)} | Útil: ${Number(c.alto_util_cm)} cm<br>
                    <span class="text-muted">Sensores: ${Number(c.altura_sensor_cm)} cm</span>
                </td>
                <td>
                    <strong>${Math.round(Number(c.capacidad_util_cm3)).toLocaleString("es-MX")} cm³</strong>
                    <small class="text-muted d-block">Factor: ${Number(c.factor_calibracion).toFixed(3)}</small>
                </td>
                <td>${badgeEstado}${acciones}</td>
            </tr>
        `;
    }).join("");

    // Botón Activar / Desactivar con modal de confirmación
    tbody.querySelectorAll("[data-toggle-cont]").forEach((btn) => {
        btn.addEventListener("click", async () => {
            const idCont = Number(btn.dataset.toggleCont);
            const activoActual = btn.dataset.estado === "true";
            const accionTexto = activoActual ? "desactivar" : "activar";

            const ok = await confirmarAccion(
                `${activoActual ? "Desactivar" : "Activar"} contenedor`,
                `¿Confirmas que deseas ${accionTexto} el contenedor ${btn.dataset.codigo}?`,
                activoActual ? "Desactivar" : "Activar"
            );
            if (!ok) return;

            const { error } = await sb
                .from("contenedores")
                .update({ activo: !activoActual })
                .eq("id_contenedor", idCont);

            if (error) {
                mostrarToast(traducirErrorBD(error, "No se pudo actualizar el estado del contenedor."), "danger");
                return;
            }
            await cargarContenedores();
            recalcularSistema();
            mostrarToast(`Contenedor ${activoActual ? "desactivado" : "activado"} correctamente.`, "success");
        });
    });

    // Botón Calibrar (abre modal de factor_calibracion)
    tbody.querySelectorAll("[data-cal-cont]").forEach((btn) => {
        btn.addEventListener("click", () => {
            document.getElementById("editCalId").value = btn.dataset.calCont;
            document.getElementById("editCalCodigo").textContent = btn.dataset.codigo;
            document.getElementById("editCalFactor").value = btn.dataset.factor;
            window.bootstrap.Modal.getOrCreateInstance(document.getElementById("modalCalibracion")).show();
        });
    });
}

function inicializarEventosCatalogoYContenedores() {
    // Guardar ajuste de calibración
    document.getElementById("formEditarCalibracion").addEventListener("submit", async (e) => {
        e.preventDefault();
        const idCont = Number(document.getElementById("editCalId").value);
        const factor = parseFloat(document.getElementById("editCalFactor").value);

        if (isNaN(factor) || factor < 0.5 || factor > 1.5) {
            mostrarToast("El factor de calibración debe estar entre 0.500 y 1.500.", "warning");
            return;
        }

        const btn = document.getElementById("btnGuardarCalibracion");
        setBotonCargando(btn, true, "Guardando...");

        try {
            const { error } = await sb
                .from("contenedores")
                .update({ factor_calibracion: factor })
                .eq("id_contenedor", idCont);

            if (error) {
                mostrarToast(traducirErrorBD(error, "No se pudo actualizar el factor de calibración."), "danger");
                return;
            }

            window.bootstrap.Modal.getOrCreateInstance(document.getElementById("modalCalibracion")).hide();
            await cargarContenedores();
            recalcularSistema();
            mostrarToast(`Factor de calibración actualizado a ${factor.toFixed(3)}.`, "success");
        } finally {
            setBotonCargando(btn, false);
        }
    });

    // Alta de material (Admin y Supervisor)
    document.getElementById("formNuevoMaterial").addEventListener("submit", async (e) => {
        e.preventDefault();
        const nombre = document.getElementById("nuevoMatNombre").value.trim();
        const suelta = parseFloat(document.getElementById("nuevoMatSuelta").value);
        const compactada = parseFloat(document.getElementById("nuevoMatComp").value);
        const uso = document.getElementById("nuevoMatUso").value.trim();

        if (!nombre || isNaN(suelta) || isNaN(compactada) || compactada < suelta) {
            mostrarToast("La densidad compactada debe ser mayor o igual a la densidad suelta.", "warning");
            return;
        }

        const btn = document.getElementById("btnSubmitMaterial");
        setBotonCargando(btn, true, "Guardando...");

        try {
            const { error } = await sb.from("materiales").insert({
                clave_material: crearClaveMaterial(nombre),
                nombre_material: nombre,
                densidad_suelta_gcm3: suelta,
                densidad_compactada_gcm3: compactada,
                descripcion_uso: uso
            });

            if (error) {
                mostrarToast(traducirErrorBD(error, "No se pudo registrar el material."), "danger");
                return;
            }

            e.target.reset();
            await cargarMateriales();
            recalcularSistema();
            mostrarToast(`Material "${nombre}" guardado en el catálogo.`, "success");
        } finally {
            setBotonCargando(btn, false);
        }
    });

    // Vista previa geométrica en nuevo contenedor
    const actualizarPreview = () => {
        const l0 = parseFloat(document.getElementById("inputLargoBase").value) || 0;
        const w0 = parseFloat(document.getElementById("inputAnchoBase").value) || 0;
        const l1 = parseFloat(document.getElementById("inputLargoSup").value) || 0;
        const w1 = parseFloat(document.getElementById("inputAnchoSup").value) || 0;
        const hUtil = parseFloat(document.getElementById("inputAltoUtil").value) || 0;
        const hSen = parseFloat(document.getElementById("inputAltoSensor").value) || 0;
        const fac = parseFloat(document.getElementById("inputFactorCal").value) || 1;

        const cap = calcularVolumenTronco(l0, w0, l1, w1, hUtil, hUtil, fac);
        const margen = hSen - hUtil;

        document.getElementById("specAreaBase").textContent = Math.round(l0 * w0).toLocaleString("es-MX");
        document.getElementById("specAreaSup").textContent = Math.round(l1 * w1).toLocaleString("es-MX");
        document.getElementById("specCapacidadTotal").textContent = `${Math.round(cap).toLocaleString("es-MX")} cm³`;
        document.getElementById("specMargenSensor").textContent = `${margen.toFixed(1)} cm`;
    };

    ["inputLargoBase", "inputAnchoBase", "inputLargoSup", "inputAnchoSup", "inputAltoUtil", "inputAltoSensor", "inputFactorCal"]
        .forEach((id) => document.getElementById(id).addEventListener("input", actualizarPreview));

    // Alta de contenedor (EXCLUSIVO Admin de estación)
    document.getElementById("formNuevoContenedor").addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!perfilActual || perfilActual.clave_rol !== "admin") return;

        const codigo = document.getElementById("inputCodigoVagon").value.trim();
        const l0 = parseFloat(document.getElementById("inputLargoBase").value);
        const w0 = parseFloat(document.getElementById("inputAnchoBase").value);
        const l1 = parseFloat(document.getElementById("inputLargoSup").value);
        const w1 = parseFloat(document.getElementById("inputAnchoSup").value);
        const hUtil = parseFloat(document.getElementById("inputAltoUtil").value);
        const hSen = parseFloat(document.getElementById("inputAltoSensor").value);
        const fac = parseFloat(document.getElementById("inputFactorCal").value);

        if (l1 < l0 || w1 < w0) {
            mostrarToast("El largo y ancho a nivel útil deben ser mayores o iguales que los de la base.", "warning");
            return;
        }
        if (hSen < hUtil + ZONA_CIEGA_CM) {
            mostrarToast(`La altura a los sensores debe ser al menos ${ZONA_CIEGA_CM.toFixed(1)} cm mayor que el llenado máximo (zona ciega del HC-SR04).`, "warning");
            return;
        }

        const btn = document.getElementById("btnSubmitContenedor");
        setBotonCargando(btn, true, "Registrando...");

        try {
            const { error } = await sb.from("contenedores").insert({
                id_estacion_registro: perfilActual.id_estacion,
                codigo_vagon: codigo,
                largo_base_cm: l0,
                ancho_base_cm: w0,
                largo_sup_cm: l1,
                ancho_sup_cm: w1,
                alto_util_cm: hUtil,
                altura_sensor_cm: hSen,
                factor_calibracion: fac
            });

            if (error) {
                mostrarToast(traducirErrorBD(error, "No se pudo registrar el contenedor."), "danger");
                return;
            }

            document.getElementById("inputCodigoVagon").value = "";
            await cargarContenedores();
            recalcularSistema();
            mostrarToast(`Contenedor "${codigo}" registrado correctamente.`, "success");
        } finally {
            setBotonCargando(btn, false);
        }
    });
}