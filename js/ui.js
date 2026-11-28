// ==========================================================================
// RAILWEIGHT - COMPONENTES DE INTERFAZ (TOASTS, MODALES, SPINNERS Y FECHAS)
// ==========================================================================

import { sanitizarTexto } from "./math.js";

export function formatearFechaHora(isoString) {
    if (!isoString) return "--";
    return new Date(isoString).toLocaleString("es-MX", {
        dateStyle: "short",
        timeStyle: "short"
    });
}

/**
 * Muestra una notificación flotante elegante (reemplaza los alert() nativos).
 * @param {string} mensaje
 * @param {"success"|"danger"|"warning"|"info"} tipo
 */
export function mostrarToast(mensaje, tipo = "success") {
    const container = document.getElementById("rwToastContainer");
    if (!container) return;

    const configuracion = {
        success: { bg: "text-bg-success", icon: "bi-check-circle-fill" },
        danger:  { bg: "text-bg-danger",  icon: "bi-exclamation-octagon-fill" },
        warning: { bg: "text-bg-warning", icon: "bi-exclamation-triangle-fill" },
        info:    { bg: "text-bg-dark",    icon: "bi-info-circle-fill" }
    };
    const { bg, icon } = configuracion[tipo] || configuracion.info;

    const toastEl = document.createElement("div");
    toastEl.className = `toast align-items-center ${bg} border-0 shadow`;
    toastEl.setAttribute("role", "status");
    toastEl.innerHTML = `
        <div class="d-flex">
            <div class="toast-body small">
                <i class="bi ${icon} me-2"></i>${sanitizarTexto(mensaje)}
            </div>
            <button type="button" class="btn-close ${tipo === "warning" ? "" : "btn-close-white"} me-2 m-auto" data-bs-dismiss="toast" aria-label="Cerrar"></button>
        </div>
    `;

    container.appendChild(toastEl);
    const toast = new window.bootstrap.Toast(toastEl, { delay: 4000 });
    toastEl.addEventListener("hidden.bs.toast", () => toastEl.remove());
    toast.show();
}

/**
 * Abre un modal de confirmación y devuelve una Promesa booleana.
 */
export function confirmarAccion(titulo, mensaje, textoBoton = "Confirmar") {
    return new Promise((resolve) => {
        const modalEl = document.getElementById("modalConfirmar");
        const btnOk = document.getElementById("btnModalConfirmarOk");

        document.getElementById("modalConfirmarTitulo").textContent = titulo;
        document.getElementById("modalConfirmarMensaje").textContent = mensaje;
        btnOk.textContent = textoBoton;

        const modal = window.bootstrap.Modal.getOrCreateInstance(modalEl);
        let confirmado = false;

        const onConfirm = () => {
            confirmado = true;
            modal.hide();
        };

        const onHidden = () => {
            btnOk.removeEventListener("click", onConfirm);
            modalEl.removeEventListener("hidden.bs.modal", onHidden);
            resolve(confirmado);
        };

        btnOk.addEventListener("click", onConfirm);
        modalEl.addEventListener("hidden.bs.modal", onHidden);
        modal.show();
    });
}

/**
 * Activa o desactiva el estado de carga con spinner en un botón.
 */
export function setBotonCargando(btn, cargando, textoCarga = "Procesando...") {
    if (!btn) return;
    if (cargando) {
        if (!btn.dataset.originalHtml) {
            btn.dataset.originalHtml = btn.innerHTML;
        }
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>${sanitizarTexto(textoCarga)}`;
    } else {
        btn.disabled = false;
        if (btn.dataset.originalHtml) {
            btn.innerHTML = btn.dataset.originalHtml;
        }
    }
}

/**
 * Habilita todos los botones de mostrar/ocultar contraseña.
 */
export function inicializarBotonesOjoPassword() {
    document.querySelectorAll(".btn-toggle-pass").forEach((btn) => {
        btn.addEventListener("click", () => {
            const input = document.getElementById(btn.dataset.target);
            if (!input) return;
            const mostrar = input.type === "password";
            input.type = mostrar ? "text" : "password";
            const icon = btn.querySelector("i");
            if (icon) {
                icon.className = mostrar ? "bi bi-eye-slash" : "bi bi-eye";
            }
        });
    });
}