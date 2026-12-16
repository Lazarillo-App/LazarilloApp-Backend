'use strict';

// Rangos internos usados para evitar choques de ID entre artículos de distintos POS:
//   · Waitry: 600.000.000 + código  (services/waitryService.js)
//   · Cucina: 700.000.000 + código  (services/cucinaService.js)
//   · Wona:   800.000.000 + código  (services/wonaService.js)
// El ID interno (ej. 700000227) se mantiene intacto en BD, ventas y URLs, pero en la
// pantalla (tabla, buscador, ficha, vinculación) se muestra el código real del POS (227).

const POS_OFFSETS = {
  waitry: 600_000_000,
  cucina: 700_000_000,
  wona: 800_000_000,
};

const OFFSET_MIN = 600_000_001;
const OFFSET_MAX = 899_999_999;

function esIdConOffset(articuloId) {
  const n = Number(articuloId);
  return Number.isInteger(n) && n >= OFFSET_MIN && n <= OFFSET_MAX;
}

function offsetDeOrigen(origen) {
  const k = String(origen || '').trim().toLowerCase();
  return POS_OFFSETS[k] || 0;
}

/**
 * Devuelve el código corto del POS para mostrar al usuario (ej. "227" para 700000227).
 * Para artículos manuales (id < 0) devuelve null.
 */
function codigoPosDe(articuloId, raw = null, origen = null) {
  const n = Number(articuloId);
  if (!Number.isFinite(n) || n === 0) return null;
  if (n < 0) return null;

  const orig = String(origen || '').trim().toLowerCase();
  const rawCod = raw && typeof raw === 'object'
    ? String(raw.codigo ?? raw.codigo_pos ?? '').trim()
    : (typeof raw === 'string' ? raw.trim() : '');

  if (rawCod && (POS_OFFSETS[orig] || esIdConOffset(n))) {
    return rawCod;
  }
  if (esIdConOffset(n)) {
    return String(n % 100_000_000);
  }
  return String(n);
}

/**
 * Dado un código corto ingresado por el usuario (ej. "227"), devuelve los posibles
 * articulo_id internos (el directo y los offsets de Waitry/Cucina/Wona) para buscarlo.
 */
function candidatosIdDesdeCodigoPos(codigo) {
  const s = String(codigo ?? '').trim();
  if (!/^\d{1,10}$/.test(s)) return [];
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return [];
  if (esIdConOffset(n)) return [n];
  if (n >= 100_000_000) return [n];
  return [n, POS_OFFSETS.cucina + n, POS_OFFSETS.waitry + n, POS_OFFSETS.wona + n];
}

module.exports = {
  POS_OFFSETS,
  OFFSET_MIN,
  OFFSET_MAX,
  esIdConOffset,
  offsetDeOrigen,
  codigoPosDe,
  candidatosIdDesdeCodigoPos,
};
