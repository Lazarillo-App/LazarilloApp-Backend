// services/gestion/pagos-proveedor/factura-adjunto.js
// Archivo de la factura (usuaria 04/12/2026: «poder cargar la imagen o PDF de una factura en una ya paga»).
// Foto o PDF guardado en la base (como el comprobante de pago), uno o varios por factura, para MaxiRest y
// Lazarillo por igual. La factura se identifica como en la cuenta corriente: pdvId + comprobante + codPro,
// dentro de la organización. Solo guarda el archivo: no lee ni cambia nada de la factura.
'use strict';

const { sql, db } = require('../db');
const { ErrorDatos } = require('../dashboard/resultados-api');

const rechazo = (mensaje, status = 400) => Object.assign(new ErrorDatos(mensaje), { status });
const MIMES = /^(application\/pdf|image\/(png|jpe?g|webp|gif|heic|heif))$/i;
const MAX_BYTES = 5 * 1024 * 1024;

const texto = (v, max) => String(v ?? '').trim().slice(0, max);

// GET /facturas-adjuntos?codPro=… → { porFactura: { 'pdvId|comprobante': [{ id, nombre, mime, bytes, creadoEn, creadoPor }] } }
async function listar({ organizationId, codPro }) {
  const cp = texto(codPro, 40);
  if (!cp) throw rechazo('Falta el proveedor.');
  const filas = await db.many(sql`
    SELECT id, pdv_id, comprobante, nombre, mime, bytes, "creadoEn", "creadoPor"
      FROM gestion_facturas_adjuntos
     WHERE organization_id = ${organizationId} AND cod_pro = ${cp}
     ORDER BY "creadoEn"`);
  const porFactura = {};
  for (const f of filas) {
    const k = `${Number(f.pdv_id)}|${f.comprobante}`;
    (porFactura[k] ||= []).push({ id: Number(f.id), nombre: f.nombre, mime: f.mime, bytes: f.bytes, creadoEn: f.creadoEn, creadoPor: f.creadoPor });
  }
  return { porFactura };
}

// POST /facturas-adjuntos { pdvId, comprobante, codPro, archivo (base64), mime, nombre }
async function subir({ organizationId, businessId, usuario, body }) {
  const pdvId = Number(body?.pdvId);
  const comprobante = texto(body?.comprobante, 60);
  const codPro = texto(body?.codPro, 40);
  if (!Number.isInteger(pdvId) || pdvId === 0 || !comprobante || !codPro) throw rechazo('Faltan los datos de la factura.');
  const mime = String(body?.mime || '').toLowerCase();
  if (!MIMES.test(mime)) throw rechazo('Subí un PDF o una foto (JPG o PNG).');
  const bytes = Buffer.from(String(body?.archivo || '').replace(/^data:[^,]*,/, ''), 'base64');
  if (!bytes.length) throw rechazo('El archivo está vacío.');
  if (bytes.length > MAX_BYTES) throw rechazo('El archivo pasa los 5 MB.');
  const nombre = texto(body?.nombre, 120) || 'factura';
  const fila = await db.one(sql`
    INSERT INTO gestion_facturas_adjuntos (organization_id, business_id, pdv_id, comprobante, cod_pro, nombre, mime, bytes, datos, "creadoPor")
    VALUES (${organizationId}, ${businessId}, ${pdvId}, ${comprobante}, ${codPro}, ${nombre}, ${mime}, ${bytes.length}, ${bytes}, ${usuario || null})
    RETURNING id, "creadoEn"`);
  return { id: Number(fila.id), nombre, mime, bytes: bytes.length, creadoEn: fila.creadoEn, creadoPor: usuario || null };
}

// GET /facturas-adjuntos/:id → el archivo (solo de la organización).
async function archivo({ organizationId, id }) {
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.one(sql`SELECT nombre, mime, datos FROM gestion_facturas_adjuntos WHERE id = ${id} AND organization_id = ${organizationId}`);
}

// DELETE /facturas-adjuntos/:id
async function borrar({ organizationId, id }) {
  if (!Number.isInteger(id) || id <= 0) throw rechazo('Archivo inválido.');
  const r = await db.one(sql`DELETE FROM gestion_facturas_adjuntos WHERE id = ${id} AND organization_id = ${organizationId} RETURNING id`);
  if (!r) throw rechazo('Ese archivo no existe.', 404);
  return { ok: true };
}

module.exports = { listar, subir, archivo, borrar };
