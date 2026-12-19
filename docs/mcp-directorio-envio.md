# Publicación del Conector de IA de Lazarillo (MCP) en directorios oficiales (#245)

Este documento reúne el checklist técnico y los textos listos para enviar el **Conector de IA de Lazarillo** al **Directorio de conectores de Claude** (Anthropic), y después a **ChatGPT** (OpenAI) y **Gemini** (Google). El mismo servidor MCP sirve para las tres plataformas.

---

## 1. Datos técnicos del servidor MCP

- **URL del servidor MCP (Streamable HTTP):**
  - Recomendada (servicio dedicado en Render con `npm run start:mcp` y `MCP_PUBLIC_URL=https://mcp.lazarillo.com.ar/mcp`):
    `https://mcp.lazarillo.com.ar/mcp`
  - Alternativa (montado en el Backend principal):
    `https://lazarilloapp-backend.onrender.com/mcp`
- **Healthcheck:** `GET <BASE>/mcp/health`
- **Discovery OAuth 2.0 / 2.1 (automático):**
  - Protected Resource Metadata (RFC 9728): `GET <BASE>/.well-known/oauth-protected-resource`
  - Authorization Server Metadata (RFC 8414): `GET <BASE>/.well-known/oauth-authorization-server`
  - Dynamic Client Registration (RFC 7591): `POST <BASE>/mcp/oauth/register`
  - Authorization (PKCE `S256` obligatorio): `GET <BASE>/mcp/oauth/authorize` → redirige a `https://www.lazarillo.com.ar/mcp/autorizar`
  - Token (`authorization_code` + `refresh_token` con rotación): `POST <BASE>/mcp/oauth/token`
  - Revocación (RFC 7009): `POST <BASE>/mcp/oauth/revoke`
- **Scopes:** `mcp:read offline_access`
- **Modo de seguridad:** 100 % **solo lectura** (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` en las 9 herramientas).

---

## 2. Enlaces públicos obligatorios para el formulario

- **Documentación y ejemplos de uso:** `https://www.lazarillo.com.ar/integraciones/conector-ia`
- **Política de privacidad y seguridad:** `https://www.lazarillo.com.ar/privacidad`
- **Sitio web:** `https://www.lazarillo.com.ar`
- **Canal de soporte:** WhatsApp `https://wa.me/5491163989934` / `www.lazarillo.com.ar/asesoria`
- **Logo / ícono:** `https://www.lazarillo.com.ar/og-lazarillo.png` (y logo cuadrado de Lazarillo en `Frontend/agrupaciones-front/src/assets/brand/logo.png`)

---

## 3. Lista de herramientas (9 tools, todas solo lectura)

1. `listar_negocios` — Negocios, sucursales y áreas habilitadas del usuario.
2. `ventas_por_periodo` — Ventas por período y sucursal + proyección única de cierre del mes.
3. `articulos_mas_vendidos` — Ranking de artículos más vendidos con unidades, facturación, participación y food cost.
4. `food_cost_articulo` — Precio, costo de receta, food cost %, margen bruto e ingredientes de un artículo.
5. `margen_por_rubro` — Ventas, costo teórico, margen bruto y cobertura de recetas por rubro.
6. `compras_por_proveedor` — Compras de insumos agrupadas por proveedor e insumos principales.
7. `gastos_por_concepto` — Gastos del Panel de Gestión por rubro y concepto (filtra RRHH/sueldos si el usuario no tiene permiso de RRHH).
8. `describir_vistas_sql` — Catálogo de vistas seguras `mcp_ro` habilitadas para el usuario.
9. `consultar_datos_sql` — Consulta `SELECT` libre sobre las vistas `mcp_ro` (nunca tablas crudas; `BEGIN READ ONLY`, rol `lazarillo_mcp_ro`, timeout 5 s, tope de filas).

---

## 4. Tres ejemplos de uso para la revisión del directorio

1. **Ventas + proyección + food cost (cruce Ventas ↔ Recetas):**
   - *Prompt:* «¿Cuánto vendimos en lo que va del mes, cuál es la proyección de cierre y qué rubros tienen el food cost más alto?»
   - *Herramientas esperadas:* `ventas_por_periodo`, `margen_por_rubro`.
2. **Compras + impacto en carta (cruce Compras ↔ Recetas):**
   - *Prompt:* «¿A qué 5 proveedores les compramos más en los últimos 30 días y cuál es el food cost actual de nuestros 10 artículos más vendidos?»
   - *Herramientas esperadas:* `compras_por_proveedor`, `articulos_mas_vendidos`.
3. **Resultados integrales del mes (cruce Ventas ↔ Gastos ↔ Consulta libre):**
   - *Prompt:* «Mostrame los gastos por rubro de este mes y comparalos con las ventas del mismo período por sucursal.»
   - *Herramientas esperadas:* `gastos_por_concepto`, `ventas_por_periodo` (y opcionalmente `describir_vistas_sql` + `consultar_datos_sql`).

---

## 5. Cuenta de prueba (Negocio DEMO)

Antes de enviar el formulario al portal de Anthropic (`claude.ai › Organization Admin › Directory`), correr en Render Shell para verificar la cuenta DEMO y asegurar que tenga el permiso **«Conectar IA»** habilitado:

```bash
node services/mcp/prepararDemoDirectorio.js --email=<EMAIL_DEMO> --habilitar
```

Entregar en el campo de *Reviewer Test Account* el email y contraseña dedicados de esa cuenta DEMO (que solo accede al Negocio DEMO con datos ficticios).

---

## 6. Trámite por plataforma

1. **Claude (Anthropic):** `claude.ai` → Configuración de administración de la organización → **Directory** → *Submit connector*. Cargar URL MCP, enlaces de documentación/privacidad/soporte, los 3 ejemplos y la cuenta DEMO.
2. **ChatGPT (OpenAI):** Portal de Apps / Conectores MCP de OpenAI — reutiliza exactamente la misma URL MCP, OAuth 2.0 (PKCE + DCR) y documentación.
3. **Gemini (Google):** Cuando Google habilite conectores MCP propios en Argentina/español — mismo endpoint y mismo OAuth 2.0.
