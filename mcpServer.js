// mcpServer.js
//
// Punto de entrada independiente para desplegar el Servidor MCP de Lazarillo como servicio
// dedicado en Render (ej. mcp.lazarillo.com.ar/mcp) con `npm run start:mcp` o `node mcpServer.js`.
// También está montado en `/mcp` dentro del Backend principal (app.js).
'use strict';

require('dotenv').config();
const express = require('express');
const { montarRutasMcpHttp } = require('./services/mcp/mcpServer');

const app = express();
app.use(express.json({ limit: '2mb' }));

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'lazarillo-mcp',
    endpoint: '/mcp',
    health: '/mcp/health',
    mode: 'read-only',
  });
});

montarRutasMcpHttp(app);

const PORT = Number(process.env.MCP_PORT || process.env.PORT || 4001);
app.listen(PORT, () => {
  console.log(`🤖 Lazarillo MCP (solo lectura) escuchando en http://localhost:${PORT}/mcp`);
});
