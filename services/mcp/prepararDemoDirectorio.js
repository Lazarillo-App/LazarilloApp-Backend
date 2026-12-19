// services/mcp/prepararDemoDirectorio.js
//
// Utilidad idempotente para Etapa 3 (#245 · Publicación en directorio de conectores de Claude/ChatGPT):
// Verifica en la base que exista un Negocio DEMO con usuario de prueba y permiso «Conectar IA»
// habilitado, y comprueba que las herramientas principales de solo lectura respondan con datos
// reales de ejemplo sin errores.
//
// Uso desde Render Shell (solo diagnóstico y habilitación del permiso en el negocio DEMO):
//   node services/mcp/prepararDemoDirectorio.js --email=demo@lazarillo.com.ar
//   node services/mcp/prepararDemoDirectorio.js --business-id=<ID> --email=<EMAIL> --habilitar
'use strict';

require('dotenv').config();
const pool = require('../../config/db');
const { puedeConectarIa, resolverContextoNegocio } = require('./mcpAuthService');
const data = require('./mcpDataService');
const { describirVistasSql } = require('./mcpSqlService');

function parseArgs(argv) {
  const out = { email: '', businessId: null, habilitar: false };
  for (const a of argv) {
    if (a.startsWith('--email=')) out.email = a.slice(8).trim().toLowerCase();
    else if (a.startsWith('--business-id=')) out.businessId = Number(a.slice(14));
    else if (a === '--habilitar') out.habilitar = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    const { rows: demos } = await pool.query(
      `SELECT id, name, owner_id, organization_id
         FROM app_businesses
        WHERE ($1::bigint IS NOT NULL AND id = $1)
           OR ($1::bigint IS NULL AND name ILIKE '%demo%')
        ORDER BY id ASC
        LIMIT 10`,
      [args.businessId || null]
    );
    console.log('Negocios DEMO encontrados:', demos);
    if (!demos.length) {
      console.log('No se encontró ningún negocio DEMO. Pasá --business-id=<ID>.');
      return;
    }
    const biz = demos[0];

    let user = null;
    if (args.email) {
      const { rows } = await pool.query(
        `SELECT id, email, COALESCE(NULLIF(display_name, ''), name) AS nombre FROM app_users WHERE LOWER(email) = $1 LIMIT 1`,
        [args.email]
      );
      user = rows[0] || null;
    } else if (biz.owner_id) {
      const { rows } = await pool.query(
        `SELECT id, email, COALESCE(NULLIF(display_name, ''), name) AS nombre FROM app_users WHERE id = $1 LIMIT 1`,
        [biz.owner_id]
      );
      user = rows[0] || null;
    }
    if (!user) {
      console.log('No se encontró usuario de prueba. Pasá --email=<correo>.');
      return;
    }

    if (args.habilitar) {
      await pool.query(
        `INSERT INTO mcp_permisos_usuario (business_id, user_id, habilitado, updated_by, updated_at)
         VALUES ($1, $2, true, $2, NOW())
         ON CONFLICT (business_id, user_id) DO UPDATE SET habilitado = true, updated_at = NOW()`,
        [biz.id, user.id]
      );
      console.log(`Permiso «Conectar IA» habilitado para ${user.email} en negocio #${biz.id} (${biz.name}).`);
    }

    const perm = await puedeConectarIa(user.id, biz.id);
    console.log('Estado permiso Conectar IA:', { usuario: user.email, negocio: biz.name, ...perm });
    if (!perm.permitido) {
      console.log('Ejecutá con --habilitar para activar el permiso Conectar IA en este negocio DEMO.');
      return;
    }

    const resCtx = await resolverContextoNegocio(user.id, biz.id);
    if (!resCtx.ok) {
      console.log('No se pudo resolver contexto:', resCtx);
      return;
    }
    const ctx = resCtx.ctx;
    const [neg, ventas, top, vistas] = await Promise.all([
      data.listarNegocios(ctx),
      data.ventasPorPeriodo(ctx, {}),
      data.articulosMasVendidos(ctx, { limite: 5 }),
      describirVistasSql(ctx),
    ]);

    console.log('Verificación de herramientas MCP en Negocio DEMO:');
    console.log('  - listar_negocios:', neg.negocios?.length || 0, 'negocios');
    console.log('  - ventas_por_periodo:', { total: ventas.venta_total, proyeccion: ventas.proyeccion_mes_actual?.proyectado_mes ?? null });
    console.log('  - articulos_mas_vendidos:', top.articulos?.length || 0, 'artículos');
    console.log('  - describir_vistas_sql:', vistas.vistas?.map((v) => v.vista));
    console.log('OK: cuenta DEMO lista para revisión del directorio.');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[prepararDemoDirectorio] error:', err?.message || err);
    process.exit(1);
  });
}

module.exports = { parseArgs };
