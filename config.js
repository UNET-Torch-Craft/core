// Configuración del proceso. Carga `core/.env` (si existe) antes de que otros módulos lean `process.env`.
// Las variables ya definidas en el entorno ganan sobre el archivo.
const path = require("node:path");

try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

module.exports = {
  port: Number(process.env.PORT || 3000),
  demo: process.env.IW_DEMO !== "0",
  mongoUri: process.env.MONGODB_URI || "mongodb://127.0.0.1:27018",
  mongoDb: process.env.MONGODB_DB || "torch_craft"
};
