// ============================================================================
// GRANKHA · api/_lib/aw.js
//
// Pedido AUTOMÁTICO a AW Dropshipping (aiku).
// Cuando Stripe confirma un pago, el webhook llama a fulfillOrder(order):
//   1. busca o crea el cliente en AW por su email
//   2. crea el pedido en AW con los artículos y la dirección de entrega
//      (los packs se descomponen en sus productos, que es como factura AW)
//   3. lo envía al almacén (submit) para que se pueda enviar
//   4. devuelve el id del pedido en AW, que el webhook guarda en
//      orders.supplier_order_id
//
// Si algo falla, devuelve { ok: false, error } y NO lanza ninguna excepción:
// el pedido queda como "pagado sin enviar al proveedor" en el panel y se
// puede pasar a mano como antes (botón "copiar para AW"). Un fallo de AW
// nunca debe tumbar el webhook ni impedir los correos.
//
// Variables de entorno:
//   AIKU_TOKEN   token del canal en AW (Channels → API → Generate API token)
//   AIKU_API     opcional, por defecto https://api.aiku.io
// ============================================================================

const PACKS = require("./pack-components.json");

const API = process.env.AIKU_API || "https://api.aiku.io";
const TOKEN = process.env.AIKU_TOKEN || "";

const TIMEOUT_MS = 15000;

async function aiku(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`AW ${path} → ${res.status}: ${String(text).slice(0, 300)}`);
  return body;
}

function countryCode(c) {
  const raw = String(c || "ES").trim().toUpperCase();
  // AW acepta ISO 2 o 3 letras; el Reino Unido es GB/GBR, no UK.
  if (raw === "UK") return "GB";
  return raw.length > 3 ? raw.slice(0, 2) : raw;
}

// Artículos para AW: los packs se piden por sus componentes.
function buildItems(order) {
  const lines = (order.order_items && order.order_items.length
    ? order.order_items
    : (order.raw_payload && order.raw_payload.items) || []);
  const items = [];
  for (const l of lines) {
    const sku = String(l.sku || "");
    const qty = Math.max(1, parseInt(l.qty, 10) || 1);
    const parts = PACKS[sku];
    if (parts && parts.length) {
      for (const c of parts) {
        const prev = items.find((i) => i.code === c.sku);
        if (prev) prev.quantity += c.qty * qty;
        else items.push({ code: c.sku, quantity: c.qty * qty });
      }
    } else if (sku) {
      const prev = items.find((i) => i.code === sku);
      if (prev) prev.quantity += qty;
      else items.push({ code: sku, quantity: qty });
    }
  }
  return items;
}

async function getOrCreateClient(order) {
  const email = order.customer.email;
  // 1) buscar por email; si la búsqueda no está disponible, listar y filtrar.
  let found = null;
  try {
    const list = await aiku(`/dropshipping/clients?search=${encodeURIComponent(email)}`);
    const arr = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : []);
    found = arr.find((c) => String(c.email || "").toLowerCase() === email.toLowerCase());
  } catch (e) {
    console.error("[AW] búsqueda de cliente falló, listo todos:", e.message);
    const list = await aiku(`/dropshipping/clients`);
    const arr = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : []);
    found = arr.find((c) => String(c.email || "").toLowerCase() === email.toLowerCase());
  }
  if (found) return found.id;

  const c = order.customer;
  const created = await aiku(`/dropshipping/clients`, {
    method: "POST",
    body: JSON.stringify({
      name: c.name,
      email,
      phone: c.phone || "",
      company_name: "",
      nif: c.nif || "",
      address: {
        address: c.address,
        address_2: c.address2 || "",
        zip: c.zip,
        city: c.city,
        province: c.province || "",
        country_code: countryCode(c.country),
      },
    }),
  });
  const id = created && (created.data ? created.data.id : created.id);
  if (!id) throw new Error("AW no devolvió id de cliente al crearlo");
  return id;
}

async function fulfillOrder(order) {
  if (!TOKEN) return { ok: false, skipped: true, error: "AIKU_TOKEN no configurado" };
  try {
    const c = order.customer || {};
    if (!c.email || !c.address || !c.zip || !c.city) {
      return { ok: false, error: "Dirección del cliente incompleta" };
    }
    const items = buildItems(order);
    if (!items.length) return { ok: false, error: "Pedido sin artículos" };

    const clientId = await getOrCreateClient(order);

    const created = await aiku(`/dropshipping/order/client/${clientId}/store`, {
      method: "POST",
      body: JSON.stringify({
        reference: order.reference,
        currency_code: "EUR",
        notes: `GRANKHA · ${order.notes || ""}`.trim(),
        customer_client_id: clientId,
        shipping: {
          name: c.name,
          address: c.address,
          address_2: c.address2 || "",
          zip: c.zip,
          city: c.city,
          province: c.province || "",
          country: countryCode(c.country),
          phone: c.phone || "",
          email: c.email,
        },
        items,
      }),
    });
    const orderId = created && (created.data ? created.data.id : created.id);
    if (!orderId) throw new Error("AW no devolvió id de pedido al crearlo");

    // Enviar al almacén para que se pueda enviar. Si esto falla, el pedido
    // ya existe en AW: se guarda su id y se avisa en el log para enviarlo
    // desde el panel de AW.
    let submitted = true;
    try {
      await aiku(`/dropshipping/order/${orderId}/submit`, { method: "PATCH" });
    } catch (e) {
      submitted = false;
      console.error(`[AW] pedido ${order.reference} creado (AW ${orderId}) pero el submit falló:`, e.message);
    }
    return { ok: true, supplier_order_id: orderId, submitted };
  } catch (e) {
    console.error(`[AW] fulfill ${order.reference}:`, e.message);
    return { ok: false, error: String(e.message || e).slice(0, 300) };
  }
}

module.exports = { fulfillOrder };
