-- 209: Historial de precios de venta (pedido de Diego, 17/12/2026: «¿Querés armar el historial de precios
-- directamente? ... O podés hacerlo retroactivo»).
-- Solo agrega cosas: una tabla nueva y dos triggers que escriben en ella. No cambia ni borra filas existentes.
--   * articulo_precio_historial: un renglón por cada cambio del precio de venta de un artículo.
--       fuente 'maxi' = maxi_articles.precio (articulo_id = código del POS)
--       fuente 'app'  = app_articles.price   (articulo_id = app_articles.id)
--       origen 'cambio'       = lo anotó el trigger al cambiar el precio
--       origen 'reconstruido' = lo armó la carga hacia atrás con las ventas pasadas (services/historialPrecios)
--   * Los triggers nunca hacen fallar el guardado del artículo: si algo sale mal, solo avisan en el log.
-- Las migraciones corren en cada arranque: todo es idempotente.
CREATE TABLE IF NOT EXISTS articulo_precio_historial (
  id              bigserial PRIMARY KEY,
  business_id     integer     NOT NULL,
  fuente          text        NOT NULL DEFAULT 'maxi',
  articulo_id     integer     NOT NULL,
  fecha           date        NOT NULL,
  precio_anterior numeric,
  precio_nuevo    numeric     NOT NULL,
  origen          text        NOT NULL,
  detalle         jsonb,
  creado_en       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS articulo_precio_historial_art_idx
  ON articulo_precio_historial (business_id, fuente, articulo_id, fecha DESC, id DESC);
CREATE INDEX IF NOT EXISTS articulo_precio_historial_fecha_idx
  ON articulo_precio_historial (business_id, fecha);
CREATE UNIQUE INDEX IF NOT EXISTS articulo_precio_historial_reconstruido_uq
  ON articulo_precio_historial (business_id, fuente, articulo_id, fecha)
  WHERE origen = 'reconstruido';

-- Una fila por negocio cuando termina la carga hacia atrás (para no repetirla).
CREATE TABLE IF NOT EXISTS articulo_precio_reconstruccion (
  business_id integer PRIMARY KEY,
  hasta       date,
  filas       integer,
  hecho_en    timestamptz NOT NULL DEFAULT now(),
  detalle     jsonb
);

CREATE OR REPLACE FUNCTION lz_historial_precio_anotar(p_business integer, p_fuente text, p_articulo integer,
                                                      p_anterior numeric, p_nuevo numeric, p_detalle jsonb)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  v_anterior numeric := p_anterior;
BEGIN
  IF p_business IS NULL OR p_articulo IS NULL OR p_nuevo IS NULL THEN
    RETURN;
  END IF;
  IF v_anterior IS NULL THEN
    -- Alta (o re-alta): solo se anota si ya había historia y el precio es otro.
    SELECT h.precio_nuevo INTO v_anterior
      FROM articulo_precio_historial h
     WHERE h.business_id = p_business AND h.fuente = p_fuente AND h.articulo_id = p_articulo
     ORDER BY h.fecha DESC, h.id DESC
     LIMIT 1;
    IF v_anterior IS NULL OR v_anterior = p_nuevo THEN
      RETURN;
    END IF;
  ELSIF v_anterior = p_nuevo THEN
    RETURN;
  END IF;
  INSERT INTO articulo_precio_historial
    (business_id, fuente, articulo_id, fecha, precio_anterior, precio_nuevo, origen, detalle)
  VALUES
    (p_business, p_fuente, p_articulo, (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date,
     v_anterior, p_nuevo, 'cambio', p_detalle);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'historial de precios: no se pudo anotar (%, %, %): %', p_business, p_fuente, p_articulo, SQLERRM;
END
$fn$;

CREATE OR REPLACE FUNCTION lz_historial_precio_maxi() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.precio IS NOT DISTINCT FROM OLD.precio THEN
    RETURN NULL;
  END IF;
  PERFORM lz_historial_precio_anotar(NEW.business_id, 'maxi', NEW.articulo_id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.precio END, NEW.precio,
          jsonb_build_object('tabla', 'maxi_articles', 'precio_maxi', NEW.precio_maxi));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'historial de precios (maxi): %', SQLERRM;
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION lz_historial_precio_app() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.price IS NOT DISTINCT FROM OLD.price THEN
    RETURN NULL;
  END IF;
  PERFORM lz_historial_precio_anotar(NEW.business_id, 'app', NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.price END, NEW.price,
          jsonb_build_object('tabla', 'app_articles'));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'historial de precios (app): %', SQLERRM;
  RETURN NULL;
END
$fn$;

-- Los triggers se crean una sola vez (así no se toma un lock de la tabla en cada arranque).
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_maxi_articles_historial_precio'
                   AND tgrelid = 'maxi_articles'::regclass) THEN
    CREATE TRIGGER trg_maxi_articles_historial_precio
      AFTER INSERT OR UPDATE OF precio ON maxi_articles
      FOR EACH ROW EXECUTE FUNCTION lz_historial_precio_maxi();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_app_articles_historial_precio'
                   AND tgrelid = 'app_articles'::regclass) THEN
    CREATE TRIGGER trg_app_articles_historial_precio
      AFTER INSERT OR UPDATE OF price ON app_articles
      FOR EACH ROW EXECUTE FUNCTION lz_historial_precio_app();
  END IF;
END
$do$;
