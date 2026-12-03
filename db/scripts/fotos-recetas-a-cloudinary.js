// db/scripts/fotos-recetas-a-cloudinary.js
//
// Tablero #171 (03/12/2026): muchas recetas tienen la foto guardada ADENTRO de la base, como base64
// (data:image…), en recetas.foto y/o recetas.fotos. Pesan en la base, hacen lenta cualquier pantalla que
// traiga la receta y no se pueden mandar en las noticias del Inicio. Este script las sube a Cloudinary
// (la misma carpeta que usa el modal de receta: lazarillo/recetas/<artículo>) y deja el link en su lugar.
//
// Por defecto NO cambia nada: cuenta cuántas hay y cuánto pesan. Para hacerlo de verdad, --aplicar.
// Cada receta se actualiza sola y solo si su foto no cambió mientras tanto; si una foto no se puede subir,
// queda como estaba (se puede volver a correr: las que ya son link no se tocan).
//
// Uso (Render Shell):
//   node db/scripts/fotos-recetas-a-cloudinary.js                    → solo cuenta
//   node db/scripts/fotos-recetas-a-cloudinary.js --aplicar          → sube y reemplaza
//   node db/scripts/fotos-recetas-a-cloudinary.js --aplicar --limite=20 [negocioId]
'use strict';
require('dotenv').config();
const pool = require('../../config/db');

const esBase64 = (s) => typeof s === 'string' && /^data:image\//i.test(s);
const mb = (n) => (n / 1024 / 1024).toLocaleString('es-AR', { maximumFractionDigits: 1 });

async function main() {
  const aplicar = process.argv.includes('--aplicar');
  const limite = Number((process.argv.find((a) => a.startsWith('--limite=')) || '').split('=')[1]) || null;
  const negocio = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a))) || null;

  const { rows } = await pool.query(
    `SELECT id, business_id, article_id, foto, fotos FROM recetas
      WHERE (foto LIKE 'data:image%' OR fotos::text LIKE '%data:image%')
        AND ($1::bigint IS NULL OR business_id = $1)
      ORDER BY business_id, id`, [negocio]);
  let fotos = 0, bytes = 0;
  const porNegocio = new Map();
  for (const r of rows) {
    const lista = [r.foto, ...(Array.isArray(r.fotos) ? r.fotos : [])].filter(esBase64);
    const unicas = new Set(lista);
    fotos += unicas.size;
    for (const f of unicas) bytes += f.length;
    porNegocio.set(r.business_id, (porNegocio.get(r.business_id) || 0) + unicas.size);
  }
  console.log(`${rows.length} recetas con fotos en base64 · ${fotos} fotos · ${mb(bytes)} MB en la base`);
  for (const [b, n] of porNegocio) console.log(`  negocio ${b}: ${n}`);
  if (!aplicar) {
    console.log('\nNo se cambió nada. Para subirlas a Cloudinary: agregá --aplicar (y --limite=N para probar con pocas).');
    await pool.end();
    return;
  }

  const cloudinary = require('../../config/cloudinary');
  const cfg = cloudinary.config ? cloudinary.config() : {};
  if (!cfg.cloud_name || !cfg.api_key) { console.log('Cloudinary no está configurado en este servidor: no se sube nada.'); await pool.end(); return; }

  let hechas = 0, subidas = 0, fallidas = 0;
  for (const r of rows) {
    if (limite && hechas >= limite) break;
    hechas += 1;
    const links = new Map(); // base64 → link (la misma foto en foto y en fotos se sube una vez)
    const lista = [r.foto, ...(Array.isArray(r.fotos) ? r.fotos : [])].filter(esBase64);
    for (const f of new Set(lista)) {
      try {
        const up = await cloudinary.uploader.upload(f, {
          folder: `lazarillo/recetas/${r.article_id || 'general'}`, resource_type: 'image',
          public_id: `receta_${r.id}_${Date.now()}_${links.size}`,
          transformation: [{ width: 1600, height: 1600, crop: 'limit', quality: 'auto' }],
        });
        if (!up?.secure_url) throw new Error('sin_url');
        links.set(f, up.secure_url);
        subidas += 1;
      } catch (e) {
        fallidas += 1;
        console.log(`  receta ${r.id} (negocio ${r.business_id}): no se pudo subir una foto — ${String(e?.message || e).slice(0, 120)}`);
      }
    }
    if (!links.size) continue;
    const foto = esBase64(r.foto) && links.has(r.foto) ? links.get(r.foto) : r.foto;
    const fotosNuevas = Array.isArray(r.fotos) ? r.fotos.map((f) => (links.has(f) ? links.get(f) : f)) : r.fotos;
    // Solo si la receta sigue con las mismas fotos que se leyeron (nadie la editó mientras tanto).
    const u = await pool.query(
      `UPDATE recetas SET foto = $2, fotos = $3::jsonb
        WHERE id = $1 AND foto IS NOT DISTINCT FROM $4 AND fotos::text IS NOT DISTINCT FROM $5::jsonb::text`,
      [r.id, foto, fotosNuevas == null ? null : JSON.stringify(fotosNuevas), r.foto, r.fotos == null ? null : JSON.stringify(r.fotos)]);
    console.log(`  receta ${r.id} (negocio ${r.business_id}): ${links.size} foto(s) → Cloudinary${u.rowCount ? '' : ' · NO se guardó: la receta cambió mientras tanto (volvé a correr)'}`);
  }
  console.log(`\nListo: ${hechas} recetas revisadas · ${subidas} fotos subidas · ${fallidas} no se pudieron subir.`);
  await pool.end();
}

main().catch(async (e) => { console.error('ERROR', e.message); await pool.end().catch(() => {}); process.exit(1); });
