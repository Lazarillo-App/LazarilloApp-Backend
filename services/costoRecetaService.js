// services/costoRecetaService.js
// Fuente ÚNICA de verdad para el costo materializado de una receta.
// Cualquier controller que toque items/rendimiento/merma debe llamar acá,
// dentro de su misma transacción, pasando el client.

const pool = require('../config/db');
const { factorConversion, canonicalUnit, tamanoUnidad } = require('./unidades');

/**
 * Recalcula y PERSISTE costo_total, costo_unitario y costo_total_con_merma
 * de una receta. Devuelve el row actualizado.
 *
 * Reglas de costo_unitario según rendimiento_unidad:
 *   - porcion | u      → costo_total / porciones
 *   - gr | kg          → costo_total / rendimiento_peso_en_gr   (por gr)
 *   - ml | lt          → costo_total / rendimiento_peso_en_ml   (por ml)
 * El footer/vista deriva por kg/L multiplicando ×1000; acá guardamos base.
 *
 * @param {number} recetaId
 * @param {object} db  client de una transacción, o pool si es standalone
 */
async function recalcularCostoReceta(recetaId, db = pool, nivel = 0) {
  // 1. costo_total = SUM(cantidad × costo_unitario) de los items
  const { rows: recRows } = await db.query(
    `SELECT id, porciones, rendimiento_unidad, rendimiento_peso, unidad_peso, servicio
       FROM recetas WHERE id = $1`,
    [recetaId]
  );
  if (!recRows.length) return null;
  const rec = recRows[0];
  // Receta de tipo Servicio: su costo no sale de los items sino de services/servicioCosto.js.
  if (rec.servicio) return { ...rec, _servicio: true };

  const { rows: sumRows } = await db.query(
    `SELECT COALESCE(SUM(ri.cantidad * ri.costo_unitario), 0) AS total
       FROM receta_items ri
      WHERE ri.receta_id = $1
        AND ri.tipo_costo IS DISTINCT FROM 'nulo'`,
    [recetaId]
  );
  const costoTotal = Number(sumRows[0].total) || 0;

  // 2. Resolver divisor de rendimiento y la unidad en que queda el costo unitario.
  //    - porcion/u (con o sin rendimiento_peso) → divisor = porciones; costo por unidad.
  //      rendimiento_peso/unidad_peso es solo el peso EQUIVALENTE de 1 unidad (dato
  //      informativo para conversiones — ej. poder usar este elaborado como "150gr" en
  //      otra receta en vez de "0.5 u"), NO el peso a dividir acá. Antes, si había un
  //      rendimiento_peso cargado, el divisor pasaba a ser ESE peso (300gr) en vez de
  //      porciones (40 unidades) — costo_unitario/precio_ref terminaba siendo el costo
  //      del LOTE ENTERO dividido por el peso de UNA sola unidad (ej. $52.303,83/300 =
  //      $174,35), un número que no es "por unidad" ni "por gramo" de nada real, y que
  //      se propagaba tal cual a cualquier receta que use este elaborado.
  //    - medible directo (gr/kg/ml/lt) → divisor = porciones (que YA está en esa
  //      unidad); costo por 1 unidad de rendimiento. (Antes caía al fallback ÷1
  //      porque buscaba rendimiento_peso, que es NULL en este caso → bug del
  //      precio_ref = costo del lote entero.)
  const unidad = canonicalUnit(String(rec.rendimiento_unidad || 'porcion').toLowerCase().trim());
  const MEDIBLES = ['gr', 'kg', 'ml', 'lt'];
  let divisor;
  let unidadCostoUnitario;   // en qué unidad queda costoUnitario
  if (unidad === 'porcion' || unidad === 'u') {
    divisor = Number(rec.porciones) || 1;
    unidadCostoUnitario = 'u';
  } else if (MEDIBLES.includes(unidad)) {
    // porciones está expresado EN la unidad de rendimiento elegida (ej: 300 gr,
    // 1000 ml) — pero costo_unitario/precio_ref SIEMPRE debe quedar por KILO o
    // por LITRO, nunca por gramo/mL: un rendimiento cargado en mL (ej. "1000"
    // para un lote de 1 litro) daba un costo_unitario mil veces más chico del
    // real, que después la tabla de Insumos mostraba tal cual junto a una
    // unidad "L" — un costo "por mL" disfrazado de "por L". Convertir acá
    // antes de dividir deja a cualquier consumidor de precio_ref (tabla de
    // Insumos, propagarCostoInsumo de abajo) con una única unidad posible.
    unidadCostoUnitario = (unidad === 'ml' || unidad === 'lt') ? 'lt' : 'kg';
    const porcionesCanonicas = (Number(rec.porciones) || 1) * factorConversion(unidad, unidadCostoUnitario);
    divisor = porcionesCanonicas;
  } else {
    divisor = Number(rec.porciones) || 1;
    unidadCostoUnitario = 'u';
  }
  const costoUnitario = divisor > 0 ? costoTotal / divisor : 0;

  // 3. Merma: preparado para merma-por-negocio. Por ahora = costo_total.
  //    Cuando implementemos #3 (merma por local), acá se suma el ajuste.
  const costoTotalConMerma = costoTotal;

  // 4. Persistir
  const { rows: upd } = await db.query(
    `UPDATE recetas
        SET costo_total           = $2,
            costo_unitario        = $3,
            costo_total_con_merma = $4,
            updated_at            = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      recetaId,
      Number(costoTotal.toFixed(4)),
      Number(costoUnitario.toFixed(6)),
      Number(costoTotalConMerma.toFixed(4)),
    ]
  );
  // Si es la receta de un ARTÍCULO, las promos que lo usan como componente toman su nuevo costo
  // (antes quedaban congeladas con el valor de cuando se armaron). También si es una PROMO: hay promos
  // armadas con otras promos (Diego 04/12/2026: «H. doble kids (bd)» lleva «Menu doblekids por persona»,
  // que es promo, y quedaba en $ 0). El nivel corta una cadena circular.
  if (upd[0] && upd[0].article_id && nivel < 5) {
    try { await actualizarComponentesDePromos({ articleId: Number(upd[0].article_id) }, db, nivel + 1); }
    catch (e) { console.warn('[recalcularCostoReceta] promos del artículo', upd[0].article_id, e.message); }
  }
  return upd[0] ? { ...upd[0], _unidad_costo_unitario: unidadCostoUnitario } : null;
}

/**
 * Costo de los artículos que arman una promo (receta_items con article_ref_id) = costo REAL de
 * la receta del artículo (costo_total ÷ porciones), igual que el modal (calcCosto.js). Si el
 * artículo no tiene receta, 0 — nunca su precio de venta (Diego 11/11/2026: el costo de las
 * promos salía igual al «$ Sin Promo» porque se guardaba el precio de venta).
 * Prefiere la receta del mismo negocio que la promo; si no hay, la más nueva de la misma organización
 * (los códigos de artículo se repiten entre organizaciones).
 * Después recalcula el total de cada promo tocada.
 * @param {{articleId?: number, businessId?: number}} filtro  sin filtro = todas las promos
 */
async function actualizarComponentesDePromos(filtro = {}, db = pool, nivel = 0) {
  const params = [];
  let where = 'r.active = TRUE AND r.es_promo = TRUE AND ri.article_ref_id IS NOT NULL';
  if (filtro.articleId) { params.push(Number(filtro.articleId)); where += ` AND ri.article_ref_id = $${params.length}`; }
  if (filtro.businessId) { params.push(Number(filtro.businessId)); where += ` AND r.business_id = $${params.length}`; }
  const { rows } = await db.query(
    `WITH nuevo AS (
       SELECT ri.id, ri.receta_id,
              COALESCE((
                SELECT c.costo_total / NULLIF(c.porciones, 0)
                  FROM recetas c
                 WHERE c.article_id = ri.article_ref_id AND c.active = TRUE
                   AND c.id <> r.id
                   AND (c.business_id = r.business_id OR c.business_id IN (SELECT b2.id FROM app_businesses b1 JOIN app_businesses b2 ON b2.organization_id = b1.organization_id WHERE b1.id = r.business_id))
                 ORDER BY (c.business_id = r.business_id) DESC, c.updated_at DESC
                 LIMIT 1), 0) AS costo
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
        WHERE ${where})
     UPDATE receta_items ri
        SET costo_unitario = ROUND(n.costo::numeric, 4), updated_at = NOW()
       FROM nuevo n
      WHERE ri.id = n.id AND ri.costo_unitario IS DISTINCT FROM ROUND(n.costo::numeric, 4)
     RETURNING ri.receta_id`,
    params
  );
  const promos = [...new Set(rows.map((x) => Number(x.receta_id)))];
  for (const id of promos) await recalcularCostoReceta(id, db, nivel);
  return { items: rows.length, promos: promos.length };
}

/**
 * Recalcula varias recetas (mismo client/transacción).
 */
async function recalcularCostoRecetas(recetaIds, db = pool) {
  const ids = [...new Set((recetaIds || []).map(Number).filter(n => n))];
  const out = [];
  for (const id of ids) {
    out.push(await recalcularCostoReceta(id, db));
  }
  return out;
}

/**
 * Propaga en cascada el cambio de costo de un insumo hacia todas las recetas
 * que lo usan como ingrediente (directa o indirectamente, para elaborados anidados).
 *
 * Flujo por nivel:
 *  1. Busca receta_items que referencian este insumo.
 *  2. Actualiza su costo_unitario con el precio_ref actual del insumo,
 *     convertido a la unidad del item.
 *  3. Recalcula el costo_total de las recetas afectadas.
 *  4. Para cada receta afectada que sea de un ELABORADO (tiene insumo_id):
 *     - sincroniza el precio_ref de ese elaborado con su nuevo costo_unitario,
 *     - y propaga recursivamente hacia arriba.
 *
 * Los elaborados no forman ciclos, así que la recursión termina. Igual se
 * incluye un guard de profundidad por seguridad.
 *
 * @param {number} insumoId  insumo cuyo costo cambió
 * @param {number} bizId
 * @param {object} db         client de transacción
 * @param {number} depth      profundidad actual (interno)
 */
async function propagarCostoInsumo(insumoId, bizId, db, depth = 0) {
  if (depth > 12) {
    console.warn(`[propagarCostoInsumo] profundidad máxima alcanzada en insumo ${insumoId}`);
    return;
  }

  // Datos del insumo cuyo costo cambió: su precio_ref (costo por unidad de rendimiento)
  // y la unidad base en la que está expresado.
  const { rows: insRows } = await db.query(
    `SELECT i.id, i.precio_ref, i.unidad_med, i.contenido_envase, i.unidad_envase,
            i.desperdicio_pct_override, i.costo_preferido, i.bonif_aceptada,
            r.rendimiento_unidad, r.rendimiento_peso, r.unidad_peso,
            EXISTS (
              SELECT 1 FROM recetas re
               WHERE re.insumo_id = i.id AND re.active = TRUE
                 AND EXISTS (SELECT 1 FROM receta_items rie WHERE rie.receta_id = re.id)
            ) AS es_elaborado
       FROM insumos i
       LEFT JOIN recetas r ON r.insumo_id = i.id AND r.business_id = $2 AND r.active = TRUE
      WHERE i.id = $1`,
    [insumoId, bizId]
  );
  if (!insRows.length) return;
  const ins = insRows[0];
  const precioRef = Number(ins.precio_ref) || 0;
  const contEnvase = Number(ins.contenido_envase) || 0;
  const uniEnvase = String(ins.unidad_envase || '').toLowerCase().trim();

  // Unidad base del costo del insumo:
  //  - si es elaborado con rendimiento medible (gr/kg/ml/lt) → esa unidad
  //  - si rinde en porcion/u → 'u' (no se convierte por peso)
  //  - si no es elaborado → su unidad_med
  // No usar canonicalUnit() acá directo: su default (cadena vacía → 'u') convertiría
  // CUALQUIER insumo no-elaborado (rendimiento_unidad NULL, sin receta) en "rinde u",
  // perdiendo la rama que usa unidad_med más abajo. Solo canonicalizar si hay algo
  // cargado — así "porcion"/"porciones"/"p" siguen reconociéndose como "u".
  const rendURaw = String(ins.rendimiento_unidad || '').toLowerCase().trim();
  const rendU = rendURaw ? canonicalUnit(rendURaw) : '';
  const pesoEquiv = Number(ins.rendimiento_peso) || 0;   // peso de 1 porción (equivalente)
  const unidadPesoEquiv = canonicalUnit(String(ins.unidad_peso || 'gr').toLowerCase().trim());
  let unidadBase;
  let costoPorGrBase = 0;   // costo por unidad base de peso, si aplica equivalente
  if (['gr','kg','ml','lt'].includes(rendU)) {
    // Rinde directamente en peso/volumen: precio_ref ya está SIEMPRE por kg o
    // por lt (ver recalcularCostoReceta), sin importar en qué unidad se haya
    // cargado el rendimiento (ml/gr incluidos) — unidadBase tiene que ser esa
    // misma canónica, no la cruda, o esta conversión quedaría 1000 veces mal.
    unidadBase = (rendU === 'ml' || rendU === 'lt') ? 'lt' : 'kg';
  } else if (rendU === 'u' && pesoEquiv > 0) {
    // Rinde en porción CON equivalente: precio_ref es por porción, pero se puede
    // usar en peso. costo por gr = precio_ref / peso_equivalente (en gr).
    const pesoEnGr = unidadPesoEquiv === 'kg' ? pesoEquiv * 1000
      : unidadPesoEquiv === 'lt' ? pesoEquiv * 1000
      : pesoEquiv;  // gr o ml
    costoPorGrBase = pesoEnGr > 0 ? precioRef / pesoEnGr : 0;
    // unidad base física según el equivalente (gr para peso, ml para volumen)
    unidadBase = (unidadPesoEquiv === 'kg' || unidadPesoEquiv === 'gr') ? 'gr' : 'ml';
  } else {
    // Rinde en porción/u SIN equivalente, o no es elaborado
    unidadBase = rendU === 'u' ? 'u'
      : canonicalUnit(String(ins.unidad_med || 'u').toLowerCase().trim());
  }

  // Negocios de la misma organización: una receta de una sucursal (ej. FC) usa los
  // insumos del negocio principal, así que un cambio de precio tiene que llegar a las
  // recetas de TODOS los locales, no solo a las del negocio que se pasó (antes las
  // recetas de las sucursales quedaban con el costo viejo hasta abrirlas y guardarlas).
  const orgIds = await getOrgBizIds(bizId, db);

  // Desperdicio y mermas — mismo cálculo que el modal de receta (calcFactorMerma en
  // RecetaModal/calcCosto.js), para que el costo guardado sea el mismo que muestra el
  // modal y abrir/cerrar una receta no lo cambie:
  //   factor = (1 + desperdicio%/100) × Π(peso_inicial / peso_final de cada merma del ítem)
  //   desperdicio% = override del insumo, o el desperdicio global del negocio de la receta (5 por defecto).
  //   Un elaborado de verdad no lleva factor: ya trae la merma de sus propios ingredientes.
  const sinFactor = ins.es_elaborado && ins.costo_preferido !== 'compra';
  const { rows: despRows } = await db.query(
    `SELECT id, COALESCE(NULLIF(props->>'desperdicio_global_pct', '')::numeric, 5) AS pct
       FROM app_businesses WHERE id = ANY($1::int[])`,
    [orgIds]
  );
  const desperdicioPorNegocio = new Map(despRows.map((d) => [Number(d.id), Number(d.pct) || 0]));
  const { rows: mermasRows } = await db.query(
    `SELECT id, peso_inicial, peso_final FROM insumo_mermas WHERE insumo_id = $1`,
    [insumoId]
  );
  const mermasPorId = new Map(mermasRows.map((m) => [Number(m.id), m]));

  // Costo POR LOCAL (insumo_costos_local): cada receta usa el precio de las compras de SU local;
  // si ese local no compró el insumo, precio_ref (el del grupo). No aplica a elaborados (su costo
  // sale de su receta) ni a insumos con bonificación aceptada (su precio_ref ya es el costo real).
  const preciosLocales = new Map();
  if (!sinFactor && ins.bonif_aceptada !== true) {
    const { rows: locRows } = await db.query(
      `SELECT business_id, precio FROM insumo_costos_local WHERE insumo_id = $1 AND precio > 0`,
      [insumoId]
    );
    for (const l of locRows) preciosLocales.set(Number(l.business_id), Number(l.precio));
  }
  const factorMermaItem = (it) => {
    if (sinFactor) return 1;
    const pct = ins.desperdicio_pct_override != null
      ? Number(ins.desperdicio_pct_override)
      : (desperdicioPorNegocio.get(Number(it.business_id)) ?? 5);
    let f = 1 + ((Number.isFinite(pct) ? pct : 0) / 100);
    const ids = Array.isArray(it.merma_ids) && it.merma_ids.length
      ? it.merma_ids
      : (it.merma_id != null ? [it.merma_id] : []);
    for (const id of ids) {
      const m = mermasPorId.get(Number(id));
      const pi = Number(m?.peso_inicial), pf = Number(m?.peso_final);
      if (pi > 0 && pf > 0) f *= pi / pf;
    }
    return Number.isFinite(f) && f > 0 ? f : 1;
  };

  // 1. Items que usan este insumo (en cualquier receta ACTIVA de la organización)
  // r.active=TRUE es crítico acá: una receta borrada/reemplazada (active=false) puede
  // seguir teniendo receta_items colgando con costo_total viejo/absurdo. Sin este
  // filtro, la cascada la "revive" cada vez que corre y pisa el precio_ref del insumo
  // dueño de esa receta con ese dato muerto — pasó con "Barril Irish" (precio real por
  // última compra ~$2.700/L, terminaba en ~$3.000.000/L por una receta #1327 inactiva).
  const { rows: items } = await db.query(
    `SELECT ri.id, ri.receta_id, ri.unidad, ri.merma_id, ri.merma_ids, r.business_id
       FROM receta_items ri
       JOIN recetas r ON r.id = ri.receta_id
      WHERE ri.insumo_id = $1 AND r.business_id = ANY($2::int[]) AND r.active = TRUE`,
    [insumoId, orgIds]
  );
  if (!items.length) return;

  // Equivalencias propias del insumo (ej. "cucharon" = 60ml) — un item puede tener
  // guardada una de estas como su `unidad` en vez de una unidad física. Sin este chequeo,
  // factorConversion no reconoce el nombre, devuelve 1 (sin convertir) y el costo
  // propagado queda siendo el precio de TODA una unidad física (ej. $/lt entero) en vez
  // del costo de la porción real que representa la equivalencia (ej. $/cucharon).
  const { rows: equivalencias } = await db.query(
    `SELECT nombre, contenido, unidad FROM insumo_equivalencias WHERE insumo_id = $1`,
    [insumoId]
  );
  const precioRefGrupo = precioRef;

  // 2. Actualizar costo_unitario de cada item (convertido a su unidad)
  for (const it of items) {
    // Precio de ESTE local (o el del grupo si el local no lo compró). Se sombrea precioRef /
    // costoPorUnidadBase a propósito: el resto del cálculo de abajo queda igual.
    const precioLocal = preciosLocales.get(Number(it.business_id));
    const precioRef = precioLocal != null ? precioLocal : precioRefGrupo;
    const costoPorUnidadBase = costoPorGrBase > 0 ? costoPorGrBase : precioRef;
    // ATENCIÓN: la unidad del item se usa primero para buscar equivalencias por
    // NOMBRE (ej. "cucharon"), así que esa búsqueda debe ir con el string crudo.
    // canonicalUnit() recién se aplica si no matcheó ninguna equivalencia.
    const unidadItemRaw = String(it.unidad || unidadBase || 'u').toLowerCase().trim();
    const eqSel = equivalencias.find(e => String(e.nombre || '').trim().toLowerCase() === unidadItemRaw);
    const unidadItem = canonicalUnit(unidadItemRaw);
    let nuevoCosto;
    const tamEq = eqSel ? tamanoUnidad(eqSel.unidad) : null;
    const tamEnv = contEnvase > 0 && uniEnvase ? tamanoUnidad(uniEnvase) : null;
    if (eqSel && unidadBase === 'u' && costoPorGrBase <= 0 && tamEq && tamEnv && tamEq.familia === tamEnv.familia && tamEq.familia !== 'u') {
      // Insumo que se compra por unidad CON envase y se usa por una equivalencia física
      // (Pan de molde: $5.500 el pan de 850 gr, «Rodaja» = 60 gr). La rodaja vale
      // 60/850 del pan, no 60 panes: antes salía contenido × precio ($330.000 la rodaja)
      // e inflaba la receta y el consumo «Según recetas» (Diego 17/12/2026).
      const contenido = Number(eqSel.contenido) || 0;
      nuevoCosto = (contenido * tamEq.valor) / (contEnvase * tamEnv.valor) * precioRef;
    } else if (eqSel) {
      const contenido = Number(eqSel.contenido) || 0;
      const factor = factorConversion(unidadBase, eqSel.unidad);
      nuevoCosto = factor > 0 ? contenido * (costoPorUnidadBase / factor) : contenido * costoPorUnidadBase;
    } else if (costoPorGrBase > 0) {
      // Elaborado en porción con equivalente: costo por gr base, convertido a la unidad del item.
      // Si el item lo usa en porción/u, usar el costo por porción directo.
      if (unidadItem === 'u') {
        nuevoCosto = precioRef;   // por porción
      } else {
        const factor = factorConversion(unidadBase, unidadItem);  // gr→kg = 1000, gr→gr = 1
        nuevoCosto = factor > 0 ? costoPorGrBase / factor : costoPorGrBase;
      }
    } else if (unidadBase === 'u' && contEnvase > 0 && uniEnvase && unidadItem !== 'u') {
      // Insumo "u" CON envase (ej. una botella de 30ml a $3.549,99/u) usado en la
      // receta por una unidad física (ml/gr/etc): el costo real es precioRef ÷
      // contenido_envase, convertido a esa unidad — NO el precio de la unidad/
      // envase entero. Sin esto, 10ml de esa botella se costeaban como $3.549,99
      // (el precio de TODA la botella) en vez de la fracción real que representan
      // esos 10ml — mismo cálculo que ya hace el frontend (calcCosto.js) para
      // mostrar el costo en pantalla, pero que acá, al propagar, no se aplicaba.
      const costoPorUnidadEnvase = precioRef / contEnvase;
      const factorEnv = factorConversion(unidadItem, uniEnvase);
      nuevoCosto = factorEnv > 0 ? factorEnv * costoPorUnidadEnvase : costoPorUnidadEnvase;
    } else if (unidadBase === 'u') {
      if (unidadItem === 'u') {
        nuevoCosto = precioRef;   // por porción/unidad sin equivalente, sin conversión
      } else {
        // Elaborado que rinde en porción/u SIN peso equivalente cargado (rendimiento_peso
        // vacío): no hay forma válida de convertir su precio "por porción" a una unidad
        // física (gr/kg/ml/lt) para este item. Antes se le asignaba precioRef igual — el
        // precio de 1 PORCIÓN COMPLETA, sin importar cuántos gramos pedía el item — un
        // número sin sentido (ej. 80gr cobrados al precio de toda la porción) que inflaba
        // el costo_total de la receta. Mejor no inventar: se deja el costo_unitario que
        // ya tenía este item y se loguea, para poder cargar el peso equivalente en la
        // receta de ese elaborado (o cambiar la unidad del item a "u").
        console.warn(`[propagarCostoInsumo] insumo ${insumoId} rinde "u" sin peso equivalente — no se puede convertir a "${unidadItem}" (receta_item ${it.id}, receta ${it.receta_id}). Cargale un peso equivalente a su receta o cambiá la unidad del ingrediente a "u".`);
        continue;
      }
    } else {
      const factor = factorConversion(unidadBase, unidadItem);
      nuevoCosto = factor > 0 ? precioRef / factor : precioRef;
    }
    nuevoCosto *= factorMermaItem(it);
    await db.query(
      `UPDATE receta_items SET costo_unitario = $1, updated_at = NOW() WHERE id = $2`,
      [Number(nuevoCosto.toFixed(6)), it.id]
    );
  }

  // 3. Recalcular las recetas afectadas
  const recetaIds = [...new Set(items.map(it => it.receta_id))];
  const recetasActualizadas = await recalcularCostoRecetas(recetaIds, db);

  // 4. Para cada receta afectada que sea de un elaborado, sincronizar su
  //    precio_ref y propagar otro nivel.
  for (const rec of recetasActualizadas) {
    if (rec && rec.insumo_id) {
      // El costo del elaborado cambió → actualizar su precio_ref
      await db.query(
        `UPDATE insumos
            SET precio_ref = $1, costo_receta = $2, updated_at = NOW()
          WHERE id = $3 AND business_id = $4`,
        [
          Number((Number(rec.costo_unitario) || 0).toFixed(6)),
          Number((Number(rec.costo_total) || 0).toFixed(3)),
          rec.insumo_id, Number(rec.business_id) || bizId,
        ]
      );
      // Propagar hacia arriba (recetas que usan este elaborado, en toda la organización)
      await propagarCostoInsumo(rec.insumo_id, Number(rec.business_id) || bizId, db, depth + 1);
    }
  }
}

// Negocios de la organización de `bizId` (el propio si no tiene organización).
async function getOrgBizIds(bizId, db = pool) {
  const { rows } = await db.query(
    `SELECT id FROM app_businesses
      WHERE organization_id = (SELECT organization_id FROM app_businesses WHERE id = $1)`,
    [bizId]
  );
  const ids = rows.map((r) => Number(r.id)).filter(Boolean);
  return ids.length ? ids : [Number(bizId)];
}

/**
 * Recalcula todas las recetas de un negocio cuando cambia su desperdicio global (Diego 11/11/2026:
 * «al cambiar el % de desperdicio global en configuración, ¿no debería recalcular todas las recetas
 * del negocio?» — la tabla quedaba con el costo viejo y el modal ya mostraba el nuevo).
 * El desperdicio se aplica al costo de cada ingrediente (propagarCostoInsumo), así que se vuelve a
 * propagar cada insumo que usan las recetas activas del negocio; eso recalcula sus recetas y, en
 * cascada, los elaborados y las recetas que los usan. Un recálculo por negocio a la vez.
 */
const recalculandoNegocio = new Set();
async function recalcularRecetasDeNegocio(businessId, db = pool) {
  const biz = Number(businessId);
  if (!biz || recalculandoNegocio.has(biz)) return { ok: false, motivo: 'en_curso' };
  recalculandoNegocio.add(biz);
  const t0 = Date.now();
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT ri.insumo_id, i.business_id
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id AND r.active = TRUE
         JOIN insumos i ON i.id = ri.insumo_id
        WHERE r.business_id = $1 AND ri.insumo_id IS NOT NULL`,
      [biz]
    );
    let errores = 0;
    for (const r of rows) {
      try { await propagarCostoInsumo(Number(r.insumo_id), Number(r.business_id), db); }
      catch (e) { errores++; console.warn('[recalcularRecetasDeNegocio] insumo', r.insumo_id, e.message); }
    }
    console.log(`[recalcularRecetasDeNegocio] negocio ${biz}: ${rows.length} insumos, ${errores} errores, ${Date.now() - t0} ms`);
    return { ok: true, insumos: rows.length, errores };
  } finally {
    recalculandoNegocio.delete(biz);
  }
}

module.exports = { recalcularCostoReceta, recalcularCostoRecetas, propagarCostoInsumo, getOrgBizIds, recalcularRecetasDeNegocio, actualizarComponentesDePromos };