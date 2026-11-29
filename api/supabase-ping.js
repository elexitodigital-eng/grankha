// ============================================================================
// GRANKHA · GET /api/supabase-ping
//
// Keepalive diario de Supabase: una lectura mínima (conteo de pedidos) para
// que el proyecto no se pause por inactividad en el plan gratuito.
// Lo llama el cron de Vercel una vez al día (ver vercel.json).
//
// Variables de entorno:
//   SUPABASE_URL                 https://xxxx.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY    service_role (solo servidor)
// ============================================================================
const { createClient } = require("@supabase/supabase-js");

const supa = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  if (req.method !== "GET") return send(res, 405, { error: "Método no permitido" });
  const { error } = await supa.from("orders").select("id", { count: "exact", head: true });
  if (error) return send(res, 500, { ok: false, error: error.message });
  return send(res, 200, { ok: true, ts: Date.now() });
};
