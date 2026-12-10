/**
 * Ruleta navideña Mon Bleu — backend
 * ------------------------------------------------------------------
 * Router de Express que:
 *   1. Decide el premio en el SERVIDOR (el navegador sólo anima la ruleta,
 *      así nadie puede forzar el 25% o el regalo desde la consola).
 *   2. Crea en Shopify un código de un solo uso que vence en 1 hora.
 *   3. Guarda un giro por carrito (cart token) en Postgres; si el cliente
 *      vuelve a abrir el modal recibe el MISMO premio, no puede re-girar.
 *   4. Limita giros por IP para que borrar cookies no dé giros infinitos.
 *
 * Endpoints (montado en /api/ruleta):
 *   POST /api/ruleta/spin     { cartToken }  -> premio + código
 *   POST /api/ruleta/decline  { cartToken }  -> rechaza y desactiva el código
 *
 * Variables de entorno:
 *   SHOP_DOMAIN              (ya existe en el portal) monbleu1221.myshopify.com
 *   SHOPIFY_ACCESS_TOKEN     (ya existe en el portal) — sólo se usa si no hay client id/secret
 *   RULETA_CLIENT_ID         ID de cliente de la app del Dev Dashboard (con write_discounts)
 *   RULETA_CLIENT_SECRET     Secreto del cliente de esa app. Con estos dos, la ruleta pide su
 *                            propio token (dura 24 h) y lo renueva sola; el portal no se toca.
 *                            (también acepta SHOPIFY_STORE_DOMAIN / SHOPIFY_ADMIN_TOKEN)
 *   SHOPIFY_API_VERSION      opcional, default 2025-10
 *   REGALO_VARIANT_ID        id numérico de la variante del producto "Regalo sorpresa"
 *   RULETA_WEIGHTS           opcional, pesos 10/15/20/25/regalo. Default "967,1,1,1,30"
 *   RULETA_MAX_PER_IP        opcional, giros por IP cada 24 h. Default 3
 *   RULETA_ALLOWED_ORIGINS   opcional, default "https://monbleu.mx,https://www.monbleu.mx"
 *   RULETA_HASH_SALT         opcional, sal para guardar la IP hasheada (no en claro)
 */
const express = require('express');
const crypto = require('crypto');

// Usa las mismas variables que ya tiene el portal (SHOP_DOMAIN / SHOPIFY_ACCESS_TOKEN)
const SHOP = (() => {
  const d = (process.env.SHOPIFY_STORE_DOMAIN || process.env.SHOP_DOMAIN || '').trim();
  return d && !d.includes('.') ? `${d}.myshopify.com` : d;
})();
const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN || process.env.SHOPIFY_ACCESS_TOKEN;
const CLIENT_ID = (process.env.RULETA_CLIENT_ID || '').trim();
const CLIENT_SECRET = (process.env.RULETA_CLIENT_SECRET || '').trim();
const API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-10';
const REGALO_VARIANT_ID = process.env.REGALO_VARIANT_ID;
const MAX_PER_IP = parseInt(process.env.RULETA_MAX_PER_IP || '3', 10);
const SALT = process.env.RULETA_HASH_SALT || 'mb-ruleta';
const VIGENCIA_MS = 60 * 60 * 1000; // 1 hora
const ALLOWED_ORIGINS = (process.env.RULETA_ALLOWED_ORIGINS || 'https://monbleu.mx,https://www.monbleu.mx')
  .split(',').map((s) => s.trim()).filter(Boolean);

// Orden fijo: 10%, 15%, 20%, 25%, regalo.
// Default "967,1,1,1,30" (sobre 1000): 15/20/25 = 0.1% cada uno, regalo 3%, 10% = 96.7%.
// Acepta enteros o decimales (ej. "0.967,0.001,0.001,0.001,0.03"). Si RULETA_WEIGHTS
// viene mal escrito, se usa el default en vez de tumbar /spin.
const PESOS_DEFAULT = '967,1,1,1,30';
const pesos = (() => {
  const leer = (txt) => String(txt).split(',').map((s) => Number(s.trim()));
  let p = leer(process.env.RULETA_WEIGHTS || PESOS_DEFAULT);
  if (p.length !== 5 || p.some((n) => !Number.isFinite(n) || n < 0) || p.every((n) => n === 0)) {
    p = leer(PESOS_DEFAULT);
  }
  // crypto.randomInt sólo acepta enteros: si hay decimales, se escalan
  if (!p.every(Number.isInteger)) p = p.map((n) => Math.round(n * 1e6));
  return p;
})();
const PREMIOS = [
  { id: 'off10',  label: '10% OFF',         type: 'percent', value: 0.10, weight: pesos[0] },
  { id: 'off15',  label: '15% OFF',         type: 'percent', value: 0.15, weight: pesos[1] },
  { id: 'off20',  label: '20% OFF',         type: 'percent', value: 0.20, weight: pesos[2] },
  { id: 'off25',  label: '25% OFF',         type: 'percent', value: 0.25, weight: pesos[3] },
  { id: 'regalo', label: 'Regalo sorpresa', type: 'gift',    value: 1.00, weight: pesos[4] },
];

function elegirPremio() {
  const total = PREMIOS.reduce((s, p) => s + p.weight, 0);
  let r = crypto.randomInt(total);
  for (const p of PREMIOS) {
    if (r < p.weight) return p;
    r -= p.weight;
  }
  return PREMIOS[0];
}

// Sin 0/O/1/I para que no se confundan al leerlo
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generarCodigo(premio) {
  let s = '';
  for (let i = 0; i < 6; i++) s += ALFABETO[crypto.randomInt(ALFABETO.length)];
  const pref = premio.type === 'gift' ? 'REGALO' : premio.id.replace('off', 'NAV');
  return `${pref}-${s}`; // ej. NAV15-K7Q2MX, REGALO-8HZ3TP
}

// Token de la app del Dev Dashboard (client credentials). Shopify lo da por 24 h;
// se guarda en memoria y se pide uno nuevo 10 min antes de que venza.
let tokenCache = null; // { value, exp }
async function obtenerToken(forzar) {
  if (!CLIENT_ID || !CLIENT_SECRET) return TOKEN;
  if (!forzar && tokenCache && Date.now() < tokenCache.exp) return tokenCache.value;
  const res = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`Token Shopify ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
  }
  const vida = Number(json.expires_in || 86399) * 1000;
  tokenCache = { value: json.access_token, exp: Date.now() + vida - 10 * 60 * 1000 };
  return tokenCache.value;
}

async function adminGraphQL(query, variables, reintento) {
  const token = await obtenerToken();
  const res = await fetch(`https://${SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json().catch(() => ({}));
  // Token vencido o revocado: se pide uno nuevo y se reintenta una vez
  if (res.status === 401 && CLIENT_ID && !reintento) {
    tokenCache = null;
    return adminGraphQL(query, variables, true);
  }
  if (!res.ok || json.errors) {
    throw new Error(`Shopify ${res.status}: ${JSON.stringify(json.errors || json).slice(0, 500)}`);
  }
  return json.data;
}

const CREAR_DESCUENTO = `
  mutation crear($input: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $input) {
      codeDiscountNode { id }
      userErrors { field message code }
    }
  }`;

const DESACTIVAR_DESCUENTO = `
  mutation desactivar($id: ID!) {
    discountCodeDeactivate(id: $id) { userErrors { field message } }
  }`;

/* Compatibilidad: el premio SÓLO se combina con BESTSELLERCOMBO y 3x2TEE.
   Esos dos son descuentos automáticos de producto que ya aceptan combinarse
   con descuentos de pedido y de producto, así que basta con productDiscounts: true.
   Los demás códigos de la tienda (10OFF, 15OFF, 20OFF, 200_OFF, SFever15, MELI15,
   FAVORITO10, 10FS) tienen todo en false y no entran. El código de envío "Envio"
   queda fuera porque shippingDiscounts va en false.
   Ojo: si creas otro descuento automático de producto que acepte descuentos de
   pedido, también se combinaría con la ruleta. */
const COMBINA = { orderDiscounts: false, productDiscounts: true, shippingDiscounts: false };

async function crearDescuento(premio, code, expiresAt) {
  const base = {
    title: `Ruleta Navidad · ${premio.label} · ${code}`,
    code,
    startsAt: new Date(Date.now() - 60 * 1000).toISOString(),
    endsAt: expiresAt.toISOString(),
    usageLimit: 1,
    appliesOncePerCustomer: true,
    context: { all: 'ALL' },
  };

  const input = premio.type === 'gift'
    ? {
        ...base,
        // 100% sobre la variante del regalo
        customerGets: {
          value: { percentage: 1.0 },
          items: { products: { productVariantsToAdd: [`gid://shopify/ProductVariant/${REGALO_VARIANT_ID}`] } },
        },
        combinesWith: COMBINA,
      }
    : {
        ...base,
        customerGets: { value: { percentage: premio.value }, items: { all: true } },
        combinesWith: COMBINA,
      };

  const data = await adminGraphQL(CREAR_DESCUENTO, { input });
  const r = data.discountCodeBasicCreate;
  if (r.userErrors && r.userErrors.length) throw new Error(JSON.stringify(r.userErrors));
  return r.codeDiscountNode.id;
}

function respuesta(row) {
  const premio = PREMIOS.find((p) => p.id === row.prize);
  return {
    prize: { id: premio.id, label: premio.label, type: premio.type },
    code: row.code,
    expiresAt: new Date(row.expires_at).toISOString(),
    expired: new Date(row.expires_at).getTime() <= Date.now(),
    declined: !!row.declined_at,
    variantId: premio.type === 'gift' ? Number(REGALO_VARIANT_ID) : null,
  };
}

function tokenValido(t) {
  return typeof t === 'string' && /^[A-Za-z0-9_\-?=:.]{8,300}$/.test(t);
}

function ipHash(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  return crypto.createHash('sha256').update(SALT + ip).digest('hex');
}

/**
 * @param {{ pool: import('pg').Pool, logger?: any }} opts
 */
function createRuletaRouter({ pool, logger = console }) {
  // Nunca tumba el portal: si falta config, sólo /api/ruleta responde 503
  const configOk = !!(SHOP && (TOKEN || (CLIENT_ID && CLIENT_SECRET)));
  if (!configOk) logger.warn('Ruleta: faltan SHOP_DOMAIN y token o RULETA_CLIENT_ID/SECRET; /api/ruleta desactivada');
  if (!CLIENT_ID || !CLIENT_SECRET) logger.warn('Ruleta: sin RULETA_CLIENT_ID/SECRET; se usa SHOPIFY_ACCESS_TOKEN (necesita write_discounts)');
  if (!REGALO_VARIANT_ID) logger.warn('Ruleta: falta REGALO_VARIANT_ID; el premio "regalo" fallará');

  const router = express.Router();

  // Crea la tabla si no existe (idempotente). Se hace en la primera petición,
  // no al arrancar, porque en server.js la BD se inicializa después de montar rutas.
  let tablaLista = null;
  const asegurarTabla = () => {
    if (!tablaLista) tablaLista = Promise.resolve().then(() => pool.query(`
    CREATE TABLE IF NOT EXISTS xmas_spins (
      id           BIGSERIAL PRIMARY KEY,
      cart_token   TEXT NOT NULL UNIQUE,
      ip_hash      TEXT NOT NULL,
      prize        TEXT NOT NULL,
      code         TEXT NOT NULL UNIQUE,
      discount_id  TEXT,
      expires_at   TIMESTAMPTZ NOT NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      declined_at  TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_xmas_spins_ip ON xmas_spins (ip_hash, created_at);
  `)).catch((e) => { tablaLista = null; logger.error({ err: String(e) }, 'Ruleta: no se pudo crear la tabla'); throw e; });
    return tablaLista;
  };

  // CORS sólo para la tienda
  router.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(origin && ALLOWED_ORIGINS.includes(origin) ? 204 : 403);
    next();
  });
  router.use((req, res, next) => (configOk ? next() : res.status(503).json({ error: 'config' })));
  router.use(express.json({ limit: '4kb' }));

  router.post('/spin', async (req, res) => {
    try { await asegurarTabla(); } catch (e) { return res.status(503).json({ error: "bd" }); }
    const cartToken = req.body && req.body.cartToken;
    if (!tokenValido(cartToken)) return res.status(400).json({ error: 'cart_invalido' });

    try {
      // ¿Este carrito ya giró? -> mismo premio
      const prev = await pool.query('SELECT * FROM xmas_spins WHERE cart_token = $1', [cartToken]);
      if (prev.rows[0]) return res.json({ ...respuesta(prev.rows[0]), alreadySpun: true });

      const ip = ipHash(req);
      const cuenta = await pool.query(
        "SELECT count(*)::int AS n FROM xmas_spins WHERE ip_hash = $1 AND created_at > now() - interval '24 hours'",
        [ip]
      );
      if (cuenta.rows[0].n >= MAX_PER_IP) return res.status(429).json({ error: 'limite_giros' });

      const premio = elegirPremio();
      const code = generarCodigo(premio);
      const expiresAt = new Date(Date.now() + VIGENCIA_MS);

      // Reserva el giro primero: si llegan dos peticiones del mismo carrito, sólo una gana
      const ins = await pool.query(
        `INSERT INTO xmas_spins (cart_token, ip_hash, prize, code, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (cart_token) DO NOTHING
         RETURNING *`,
        [cartToken, ip, premio.id, code, expiresAt]
      );
      if (!ins.rows[0]) {
        const again = await pool.query('SELECT * FROM xmas_spins WHERE cart_token = $1', [cartToken]);
        return res.json({ ...respuesta(again.rows[0]), alreadySpun: true });
      }

      try {
        const discountId = await crearDescuento(premio, code, expiresAt);
        await pool.query('UPDATE xmas_spins SET discount_id = $1 WHERE id = $2', [discountId, ins.rows[0].id]);
      } catch (err) {
        // Si Shopify falla, liberamos el giro para que pueda intentar de nuevo
        await pool.query('DELETE FROM xmas_spins WHERE id = $1', [ins.rows[0].id]);
        logger.error({ err: String(err) }, 'Ruleta: error creando descuento');
        return res.status(502).json({ error: 'shopify' });
      }

      logger.info({ prize: premio.id, code }, 'Ruleta: giro');
      return res.json({ ...respuesta(ins.rows[0]), alreadySpun: false });
    } catch (err) {
      logger.error({ err: String(err) }, 'Ruleta: error en /spin');
      return res.status(500).json({ error: 'interno' });
    }
  });

  router.post('/decline', async (req, res) => {
    try { await asegurarTabla(); } catch (e) { return res.status(503).json({ error: "bd" }); }
    const cartToken = req.body && req.body.cartToken;
    if (!tokenValido(cartToken)) return res.status(400).json({ error: 'cart_invalido' });
    try {
      const r = await pool.query(
        'UPDATE xmas_spins SET declined_at = now() WHERE cart_token = $1 AND declined_at IS NULL RETURNING discount_id',
        [cartToken]
      );
      const id = r.rows[0] && r.rows[0].discount_id;
      if (id) await adminGraphQL(DESACTIVAR_DESCUENTO, { id }).catch((e) => logger.warn({ err: String(e) }, 'Ruleta: no se desactivó'));
      return res.json({ ok: true });
    } catch (err) {
      logger.error({ err: String(err) }, 'Ruleta: error en /decline');
      return res.status(500).json({ error: 'interno' });
    }
  });

  return router;
}

module.exports = { createRuletaRouter, PREMIOS };
