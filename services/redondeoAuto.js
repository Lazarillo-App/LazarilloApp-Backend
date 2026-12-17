// services/redondeoAuto.js
// Redondeo por defecto según los precios del negocio (Diego 15/12/2026): «prefiero eso a que no
// quede nada». Cada dueño tiene su hábito (Container redondea a $ 100, Renato a $ 500), y se ve
// en los precios que ya cargó en su POS.
//
// Regla: el múltiplo más grande que cumple ≥ 90% de los precios activos, con al menos 20
// artículos con precio. Si ninguno llega, «Sin redondeo». Vale solo mientras nadie eligió un
// redondeo; cuando alguien lo elige, el PATCH del negocio marca redondeo_origen = 'usuario'.
// Lee maxi_articles, que tiene los artículos de cualquier POS y los cargados a mano.

const MULTIPLOS = [1000, 500, 100, 50, 20, 10, 5, 2];
const MIN_ARTICULOS = 20;
const UMBRAL = 0.9;

/** Elige el redondeo a partir de una lista de precios (función pura, se prueba sola). */
function elegirRedondeo(precios) {
  const lista = (precios || []).map(Number).filter((v) => Number.isFinite(v) && v > 0);
  if (lista.length < MIN_ARTICULOS) return null; // sin historia suficiente: no se deduce nada
  for (const m of MULTIPLOS) {
    const ok = lista.filter((v) => Math.abs(v % m) < 1e-6).length;
    const pct = ok / lista.length;
    if (pct >= UMBRAL) return { valor: m, pct: Math.round(pct * 100), n: lista.length };
  }
  return { valor: null, pct: 0, n: lista.length };
}

/** ¿Alguien eligió el redondeo a mano? (desde 15/12 el PATCH marca redondeo_origen = 'usuario';
 *  antes de eso, un redondeo guardado también cuenta como elegido). */
function eligioUsuario(props = {}) {
  return props.redondeo_origen === 'usuario' || props.redondeo_precios != null;
}

/** El redondeo que vale: el elegido; si no hay, el calculado según los precios. */
function redondeoEfectivo(props = {}) {
  if (eligioUsuario(props)) return props.redondeo_precios ?? null;
  return props.redondeo_auto ? (props.redondeo_auto.valor ?? null) : null;
}

/**
 * Si nadie eligió un redondeo y todavía no se calculó, lo calcula y lo guarda en
 * props.redondeo_auto (NO en redondeo_precios: la base es compartida con producción y el
 * servidor de producción, sin este cambio, no lo usa hasta que pase a main).
 * Devuelve las props nuevas. Nunca tira: ante un error deja todo como estaba.
 */
async function completarRedondeo(pool, businessId, props = {}) {
  try {
    if (eligioUsuario(props) || props.redondeo_auto) return props;
    const { rows } = await pool.query(
      `SELECT precio FROM maxi_articles
        WHERE business_id = $1 AND precio > 0 AND COALESCE(is_active, true)`,
      [businessId]
    );
    const r = elegirRedondeo(rows.map((x) => x.precio));
    if (!r) return props;                                     // menos de 20 artículos: se reintenta después
    const auto = { valor: r.valor, pct: r.pct, n: r.n, fecha: new Date().toISOString().slice(0, 10) };
    const upd = await pool.query(
      `UPDATE app_businesses
          SET props = COALESCE(props, '{}'::jsonb) || jsonb_build_object('redondeo_auto', $2::jsonb)
        WHERE id = $1 AND NOT (COALESCE(props, '{}'::jsonb) ? 'redondeo_auto')
        RETURNING props`,
      [businessId, JSON.stringify(auto)]
    );
    return upd.rows[0]?.props || { ...props, redondeo_auto: auto };
  } catch (e) {
    console.warn('[redondeoAuto] no se pudo calcular:', e.message);
    return props;
  }
}

/**
 * Primer aumento masivo con el redondeo automático (Diego 15/12/2026: «cuando hace su primer
 * ajuste le podría decir que puede configurar el redondeo y darle acceso»): deja UN aviso en la
 * campanita que lleva a Configuración › Artículos y ventas. Se marca para no repetirlo.
 */
async function avisarPrimerAumento(pool, businessId) {
  try {
    const { rows } = await pool.query(
      `UPDATE app_businesses
          SET props = COALESCE(props, '{}'::jsonb) || '{"redondeo_aviso_enviado": true}'::jsonb
        WHERE id = $1 AND (props ? 'redondeo_auto')
          AND COALESCE(props->>'redondeo_origen', '') <> 'usuario'
          AND (props->'redondeo_precios' IS NULL OR props->'redondeo_precios' = 'null'::jsonb)
          AND NOT (COALESCE(props, '{}'::jsonb) ? 'redondeo_aviso_enviado')
        RETURNING props`,
      [businessId]
    );
    const props = rows[0]?.props;
    if (!props) return false;                                 // no es automático o ya se avisó
    const auto = props.redondeo_auto || {};
    const valor = auto.valor;
    const pesos = (v) => `$ ${Number(v).toLocaleString('es-AR')}`;
    const title = valor ? `Precios redondeados a ${pesos(valor)}` : 'Precios sin redondeo';
    const message = valor
      ? `Lo eligió Lazarillo según tus precios: el ${auto.pct}% son múltiplos de ${pesos(valor)}. Tocá para cambiarlo.`
      : 'Tus precios no siguen un redondeo fijo, así que no se redondean. Tocá para elegir uno.';
    const { avisarAlEquipo } = require('./notificationService');
    await avisarAlEquipo({
      // Sin autor: así le llega SIN LEER también a quien hizo el aumento (es para él)
      businessId, actorUserId: null, type: 'redondeo_auto', title, message,
      metadata: { kind: 'redondeo_auto', ruta: '/configuracion?tab=0' },
    });
    return true;
  } catch (e) {
    console.warn('[redondeoAuto] aviso del primer aumento:', e.message);
    return false;
  }
}

module.exports = { elegirRedondeo, completarRedondeo, avisarPrimerAumento, redondeoEfectivo, eligioUsuario, MULTIPLOS, MIN_ARTICULOS, UMBRAL };
