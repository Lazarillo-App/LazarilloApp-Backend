-- 194 · «Las noticias de tu negocio» › Recetas para revisar (Diego 10/12/2026: «falta un botón de "no le
-- falta nada" y que recuerde que ese es su margen correcto»). Guarda el costo % que el usuario confirmó como
-- correcto para la receta del artículo: la noticia no vuelve mientras la receta no baje más de un 10 % de ahí.
CREATE TABLE IF NOT EXISTS hoy_recetas_ok (
  business_id  INTEGER      NOT NULL,
  article_id   BIGINT       NOT NULL,
  fc           NUMERIC(8,5) NOT NULL,   -- costo ÷ precio confirmado (0,136 = 13,6 %)
  user_id      INTEGER,
  confirmado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, article_id)
);
