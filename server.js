const express = require('express');
const cloudinary = require('cloudinary').v2;
const pino = require('pino');
const pinoHttp = require('pino-http');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
// Detectar si es PostgreSQL o MySQL
const isPostgreSQL = (process.env.DATABASE_URL || '').includes('postgresql://');
const db = isPostgreSQL ? require('pg').Pool : require('mysql2/promise');

// MercadoPago (se inicializa si está configurado)
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');
const mpAccessToken = process.env.MP_ACCESS_TOKEN || '';
const mpEnv = String(process.env.MP_ENV || 'sandbox').toLowerCase();
const mpClient = mpAccessToken ? new MercadoPagoConfig({ accessToken: mpAccessToken }) : null;
const mpPreference = mpClient ? new Preference(mpClient) : null;
const mpPayment = mpClient ? new Payment(mpClient) : null;
const mpWebhookSecret = process.env.MP_WEBHOOK_SECRET || '';
const mpWebhookVerify = String(process.env.MP_WEBHOOK_VERIFY || 'true').toLowerCase() !== 'false';
const mpWebhookLog = String(process.env.MP_WEBHOOK_LOG || '').toLowerCase() === 'true';

// Stripe (se inicializa si está configurado)
const stripe = process.env.STRIPE_SECRET_KEY
    ? require('stripe')(process.env.STRIPE_SECRET_KEY)
    : null;
const stripeWebhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();

const sgMail = require('@sendgrid/mail');
const sendgridApiKey = process.env.SENDGRID_API_KEY || '';
const sendgridFrom = process.env.SENDGRID_FROM || '';
const sendgridTemplateConfirmation = process.env.SENDGRID_TEMPLATE_CONFIRMATION || '';
const sendgridTemplatePayment = process.env.SENDGRID_TEMPLATE_PAYMENT || '';
const sendgridTemplateDecisionAccepted = process.env.SENDGRID_TEMPLATE_DECISION_ACCEPTED || '';
const sendgridTemplateDecisionRejected = process.env.SENDGRID_TEMPLATE_DECISION_REJECTED || '';
const sendgridTemplateShipment = process.env.SENDGRID_TEMPLATE_SHIPMENT || '';
const sendgridTemplateCoupon = process.env.SENDGRID_TEMPLATE_COUPON || '';
const sendgridTemplateCompletion = process.env.SENDGRID_TEMPLATE_COMPLETION || '';
if (sendgridApiKey) {
    sgMail.setApiKey(sendgridApiKey);
}

// Importamos tu cliente robusto de Shopify
const shopifyClient = require('./Shopifyclient.js');
const myeshipClient = require('./myeshipClient.js');

const missingMyeShipConfig = myeshipClient.getMissingConfigFields();
if (missingMyeShipConfig.length > 0) {
    console.warn(`⚠️ MyeShip config incompleto al iniciar. Faltan: ${missingMyeShipConfig.join(', ')}`);
}

const app = express();
// Render/Cloudflare sends X-Forwarded-For; trust proxy so rate limit can read it
app.set('trust proxy', 1);
// --- RULETA NAVIDEÑA (checkout de monbleu.mx) ---
// Va ANTES del CORS global: ese CORS rechaza cualquier origen que no sea cambios.monbleu.mx
// y la ruleta se llama desde la tienda. La ruleta trae su propio CORS (sólo monbleu.mx).
// La base de datos se crea más abajo, así que se pasa un "pool" que la busca al usarse.
const { createRuletaRouter } = require('./ruleta-navidad');
app.use('/api/ruleta', createRuletaRouter({
    pool: { query: (...args) => {
        if (!dbPool || !isPostgreSQL) return Promise.reject(new Error('Ruleta: requiere PostgreSQL'));
        return dbPool.query(...args);
    } },
    logger: pino({ level: process.env.LOG_LEVEL || 'info' })
}));

// CORS personalizado para soportar 'null' y orígenes específicos
const allowedOrigins = [
    'http://localhost:5500',
    'http://127.0.0.1',
    'https://cambios.monbleu.mx',
    'null'
];
app.use(cors({
    origin: function(origin, callback) {
        // Permitir requests locales (file://) y 'null' (abrir HTML local)
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, origin);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true
}));

const cloudinaryConfigured = !!(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
);

if (cloudinaryConfigured) {
    cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET
    });
}

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
app.use(pinoHttp({ logger }));

const metrics = {
    requests: 0,
    errors: 0,
    totalMs: 0
};

app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        metrics.requests += 1;
        metrics.totalMs += Date.now() - start;
        if (res.statusCode >= 500) {
            metrics.errors += 1;
        }
    });
    next();
});

// ⚠️ STRIPE WEBHOOK FIRST - antes de cualquier middleware JSON
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const sig = req.headers['stripe-signature'];

    if (!stripe) {
        console.warn('⚠️ Stripe no configurado');
        return res.status(400).send('Stripe no configurado');
    }

    if (!stripeWebhookSecret) {
        console.warn('⚠️ STRIPE_WEBHOOK_SECRET no configurado');
        return res.status(400).send('Webhook secret no configurado');
    }

    let event;
    try {
        // Convertir body a Buffer si es necesario
        let body = req.body;
        if (typeof body === 'string') {
            body = Buffer.from(body);
        } else if (typeof body === 'object' && !Buffer.isBuffer(body)) {
            // Si es un object parseado, serializar a JSON
            body = Buffer.from(JSON.stringify(body));
            console.warn('⚠️ Body llegó como object, reconvirtiendo a JSON string');
        }
        
        console.log('📨 Webhook body type:', typeof body, 'isBuffer:', Buffer.isBuffer(body), 'Length:', body.length || body.toString().length);
        console.log('📨 Signature from header:', sig ? sig.substring(0, 20) + '...' : 'missing');
        console.log('📨 Secret configured:', stripeWebhookSecret ? stripeWebhookSecret.substring(0, 10) + '...' : 'NOT SET');
        
        event = stripe.webhooks.constructEvent(body, sig, stripeWebhookSecret);
        console.log('✅ Webhook verificado correctamente. Tipo:', event.type);
    } catch (err) {
        console.error('❌ Error verificando webhook Stripe:', err.message);
        console.error('   Status Code:', err.status);
        console.error('   Secret empty:', !stripeWebhookSecret);
        console.error('   Secret has whitespace:', /\s/.test(stripeWebhookSecret));
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const metadata = session.metadata || {};
        const requestId = metadata.requestId;
        const orderId = metadata.orderId;

        if (requestId) {
            // No awaitar — responder 200 a Stripe de inmediato y procesar en background
            handleApprovedPaymentWithRetry({
                requestId,
                orderId,
                paymentId: session.id,
                paymentProvider: 'stripe'
            }).catch(err => console.error('❌ handleApprovedPaymentWithRetry (stripe):', err.message));
        }
    }

    res.json({ received: true });
});
// JSON parser para todas las demás rutas (después del webhook)
app.use(express.json());

// --- ADMIN BASIC AUTH ---
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123456';

if (!process.env.ADMIN_USER || !process.env.ADMIN_PASS) {
    console.warn('⚠️ ADMIN_USER y ADMIN_PASS no configurados. Usando credenciales por defecto: admin/admin123456');
}

function requireAdmin(req, res, next) {
    const isApi = req.originalUrl.startsWith('/api/');
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Basic ')) {
        res.set('WWW-Authenticate', 'Basic realm="Admin Panel"');
        if (isApi) {
            return res.status(401).json({ success: false, message: 'Autenticación requerida' });
        } else {
            return res.status(401).send('Autenticación requerida');
        }
    }

    const base64 = auth.replace('Basic ', '');
    const [user, pass] = Buffer.from(base64, 'base64').toString('utf8').split(':');

    if (user !== ADMIN_USER || pass !== ADMIN_PASS) {
        res.set('WWW-Authenticate', 'Basic realm="Admin Panel"');
        if (isApi) {
            return res.status(401).json({ success: false, message: 'Credenciales inválidas' });
        } else {
            return res.status(401).send('Credenciales inválidas');
        }
    }

    next();
}

// --- DB CONFIG ---
const dbDisabled = String(process.env.DISABLE_DB || '').toLowerCase() === 'true';

let dbPool = null;

if (!dbDisabled) {
    if (isPostgreSQL) {
        // PostgreSQL (Neon)
        dbPool = new db({
            connectionString: process.env.DATABASE_URL,
            ssl: { rejectUnauthorized: false }
        });
    } else {
        // MySQL local
        const mysql = require('mysql2/promise');
        const hasDbConfig = !!(process.env.DB_HOST && process.env.DB_USER && process.env.DB_NAME);
        if (hasDbConfig) {
            dbPool = mysql.createPool({
                host: process.env.DB_HOST,
                user: process.env.DB_USER,
                password: process.env.DB_PASSWORD || '',
                database: process.env.DB_NAME,
                port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
                waitForConnections: true,
                connectionLimit: 10,
                queueLimit: 0
            });
        }
    }
}

async function initDb() {
    if (!dbPool) return;
    
    try {
        if (isPostgreSQL) {
            // PostgreSQL - verificar que las tablas existan
            const result = await dbPool.query(
                `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='returns_requests')`
            );
            if (result.rows[0].exists) {
                // Agregar columna admin_status si no existe
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS admin_status VARCHAR(32) DEFAULT 'open'`
                );
                // Agregar columna refund_status si no existe
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS refund_status VARCHAR(32) DEFAULT 'pending_receipt'`
                );
                // Agregar columnas de pago si no existen
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS payment_provider VARCHAR(32) DEFAULT 'mercadopago'`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(255) NULL`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS customer_name VARCHAR(255) NULL`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS order_number VARCHAR(64) NULL`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS coupon_code VARCHAR(64) NULL`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS coupon_amount DECIMAL(10,2) NULL`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS coupon_sent_at TIMESTAMP NULL`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS change_sent_at TIMESTAMP NULL`
                );
                // ── NUEVAS COLUMNAS PARA RETRY ──────────────────────────────────────
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS label_retries INT DEFAULT 0`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS label_last_attempt TIMESTAMP NULL`
                );
                await dbPool.query(
                    `ALTER TABLE returns_requests ADD COLUMN IF NOT EXISTS label_error TEXT NULL`
                );
                // ───────────────────────────────────────────────────────────────────
                await dbPool.query(
                    `ALTER TABLE returns_requests DROP COLUMN IF EXISTS stripe_session_id`
                );
                console.log('✅ DB lista: tabla returns_requests verificada (PostgreSQL)');
            } else {
                console.warn('⚠️ Tabla returns_requests no existe en PostgreSQL - ejecuta migración en Neon');
            }
        } else {
            // MySQL
            const createTableSQL = `
                CREATE TABLE IF NOT EXISTS returns_requests (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    order_id VARCHAR(64) NOT NULL,
                    order_number VARCHAR(64) NULL,
                    contact_email VARCHAR(255) NOT NULL,
                    return_type VARCHAR(32) NOT NULL,
                    items_json JSON NOT NULL,
                    files_json JSON NULL,
                    amount DECIMAL(10,2) NOT NULL,
                    payment_status VARCHAR(32) DEFAULT 'pending',
                    payment_provider VARCHAR(32) DEFAULT 'mercadopago',
                    payment_reference VARCHAR(255) NULL,
                    customer_name VARCHAR(255) NULL,
                    coupon_code VARCHAR(64) NULL,
                    coupon_amount DECIMAL(10,2) NULL,
                    coupon_sent_at TIMESTAMP NULL,
                    change_sent_at TIMESTAMP NULL,
                    carrier VARCHAR(32) NULL,
                    tracking_number VARCHAR(64) NULL,
                    label_base64 TEXT NULL,
                    label_mime VARCHAR(64) NULL,
                    label_created_at TIMESTAMP NULL,
                    label_retries INT DEFAULT 0,
                    label_last_attempt TIMESTAMP NULL,
                    label_error TEXT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
            `;
            await dbPool.execute(createTableSQL);

            // Helper para agregar columna si no existe (MySQL)
            const addColumnIfMissing = async (column, definition) => {
                const [cols] = await dbPool.execute(
                    `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
                    [process.env.DB_NAME, 'returns_requests', column]
                );
                if (cols && cols[0] && cols[0].cnt === 0) {
                    await dbPool.execute(`ALTER TABLE returns_requests ADD COLUMN ${definition}`);
                }
            };

            await addColumnIfMissing('admin_status',       `admin_status VARCHAR(32) DEFAULT 'open'`);
            await addColumnIfMissing('refund_status',      `refund_status VARCHAR(32) DEFAULT 'pending_receipt'`);
            await addColumnIfMissing('payment_provider',   `payment_provider VARCHAR(32) DEFAULT 'mercadopago'`);
            await addColumnIfMissing('payment_reference',  `payment_reference VARCHAR(255) NULL`);
            await addColumnIfMissing('customer_name',      `customer_name VARCHAR(255) NULL`);
            await addColumnIfMissing('order_number',       `order_number VARCHAR(64) NULL`);
            await addColumnIfMissing('coupon_code',        `coupon_code VARCHAR(64) NULL`);
            await addColumnIfMissing('coupon_amount',      `coupon_amount DECIMAL(10,2) NULL`);
            await addColumnIfMissing('coupon_sent_at',     `coupon_sent_at TIMESTAMP NULL`);
            await addColumnIfMissing('change_sent_at',     `change_sent_at TIMESTAMP NULL`);
            // ── NUEVAS COLUMNAS PARA RETRY ──────────────────────────────────────
            await addColumnIfMissing('label_retries',      `label_retries INT DEFAULT 0`);
            await addColumnIfMissing('label_last_attempt', `label_last_attempt TIMESTAMP NULL`);
            await addColumnIfMissing('label_error',        `label_error TEXT NULL`);
            // ───────────────────────────────────────────────────────────────────

            // Eliminar columna obsoleta si existe
            const [stripeCols] = await dbPool.execute(
                `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
                [process.env.DB_NAME, 'returns_requests', 'stripe_session_id']
            );
            if (stripeCols && stripeCols[0] && stripeCols[0].cnt > 0) {
                await dbPool.execute(`ALTER TABLE returns_requests DROP COLUMN stripe_session_id`);
            }

            console.log('✅ DB lista: tabla returns_requests verificada (MySQL)');
        }
    } catch (err) {
        console.error('❌ Error inicializando DB:', err.message);
    }
}

if (!dbDisabled) {
    // DB será inicializada en startServer()
} else {
    console.warn('⚠️ Base de datos desactivada temporalmente (DISABLE_DB=true)');
}

// Helper para abstraer diferencias entre MySQL y PostgreSQL
async function executeQuery(sql, params) {
    if (!dbPool) throw new Error('Database not configured');
    
    if (isPostgreSQL) {
        // Convertir ? a $1, $2, etc para PostgreSQL
        let pgSql = sql;
        let paramIndex = 1;
        pgSql = pgSql.replace(/\?/g, () => `$${paramIndex++}`);
        
        const result = await dbPool.query(pgSql, params);
        // Normalizar resultado para que sea compatible con MySQL
        return [result.rows, result.rowCount];
    } else {
        // MySQL - usar como está
        return await dbPool.execute(sql, params);
    }
}

// --- 1. CONFIGURACIÓN DE MULTER (Para subir fotos) ---
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const dir = './uploads';
        // Creamos la carpeta si no existe
        if (!fs.existsSync(dir)) fs.mkdirSync(dir);
        cb(null, dir);
    },
    filename: (req, file, cb) => {
        // Guardamos con fecha para evitar nombres duplicados
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({
    storage: storage,
    limits: {
        fileSize: 5 * 1024 * 1024 // 5MB
    },
    fileFilter: (req, file, cb) => {
        if ((file.mimetype || '').startsWith('image/')) {
            cb(null, true);
        } else {
            cb(null, false);
        }
    }
});

// Hacer pública la carpeta de uploads para poder ver las fotos
app.use('/uploads', express.static('uploads'));

// Ruta raíz para servir el index.html
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========== EMAIL UTILITIES ==========
function buildEmailHtml({ title, preheader, bodyHtml, footerText }) {
    const safePreheader = preheader || '';
    const safeFooter = footerText || 'MON|BLEU | Servicio de Devoluciones';
    return `
        <!doctype html>
        <html lang="es">
        <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1" />
            <title>${title}</title>
        </head>
        <body style="margin:0; padding:0; background-color:#f5f6f8; font-family:Arial, Helvetica, sans-serif; color:#111827;">
            <span style="display:none; visibility:hidden; opacity:0; height:0; width:0;">
                ${safePreheader}
            </span>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f5f6f8; padding:24px 16px;">
                <tr>
                    <td align="center">
                        <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="max-width:600px; background-color:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 6px 20px rgba(15, 23, 42, 0.08);">
                            <tr>
                                <td style="padding:24px 28px; border-bottom:1px solid #e5e7eb;">
                                    <div style="font-size:18px; font-weight:700; letter-spacing:0.2px;">MON|BLEU</div>
                                    <div style="font-size:12px; color:#6b7280; margin-top:4px;">Centro de Devoluciones</div>
                                </td>
                            </tr>
                            <tr>
                                <td style="padding:28px;">
                                    <h1 style="margin:0 0 12px; font-size:20px; font-weight:700; color:#111827;">${title}</h1>
                                    <div style="font-size:14px; line-height:1.6; color:#1f2937;">
                                        ${bodyHtml}
                                    </div>
                                </td>
                            </tr>
                            <tr>
                                <td style="padding:16px 28px 24px; border-top:1px solid #e5e7eb;">
                                    <div style="font-size:12px; color:#6b7280;">${safeFooter}</div>
                                </td>
                            </tr>
                        </table>
                        <div style="font-size:11px; color:#9ca3af; margin-top:12px;">Este correo fue enviado automáticamente. Si tienes dudas, responde a este email.</div>
                    </td>
                </tr>
            </table>
        </body>
        </html>
    `;
}

async function sendGridMessage({ to, subject, html, templateId, dynamicTemplateData, attachments }) {
    const msg = templateId
        ? {
            to,
            from: sendgridFrom,
            templateId,
            dynamicTemplateData
        }
        : {
            to,
            from: sendgridFrom,
            subject,
            html
        };
    
    // Agregar attachments si existen
    if (attachments && Array.isArray(attachments)) {
        msg.attachments = attachments;
    }
    
    await sgMail.send(msg);
}

/**
 * Envía un email de confirmación cuando se crea una solicitud de devolución
 */
async function sendConfirmationEmail(contactEmail, customerName, requestId, orderNumber) {
    if (!sendgridApiKey || !sendgridFrom) {
        console.warn('⚠️ SendGrid no configurado para confirmation email');
        return;
    }
    try {
        const bodyHtml = `
            <p>Hola ${customerName || 'Cliente'},</p>
            <p>Recibimos tu solicitud de devolucion y ya esta en proceso.</p>
            <div style="margin:16px 0; padding:12px 14px; background:#f9fafb; border:1px solid #e5e7eb; border-radius:8px;">
                <div><strong>Numero de solicitud:</strong> #${requestId}</div>
                <div><strong>Orden Shopify:</strong> ${orderNumber || 'N/A'}</div>
            </div>
            <p>Te contactaremos pronto con los siguientes pasos.</p>
            <p>Si tienes preguntas, escribe a <strong>${process.env.RETURN_EMAIL || 'returns@monbleu.com'}</strong>.</p>
        `;
        await sendGridMessage({
            to: contactEmail,
            subject: 'Devolucion recibida | MON|BLEU',
            html: buildEmailHtml({
                title: 'Devolucion recibida',
                preheader: 'Hemos recibido tu solicitud y ya esta en proceso.',
                bodyHtml,
                footerText: 'MON|BLEU | Servicio de Devoluciones'
            }),
            templateId: sendgridTemplateConfirmation,
            dynamicTemplateData: {
                customerName: customerName || 'Cliente',
                requestId,
                orderNumber: orderNumber || 'N/A',
                returnEmail: process.env.RETURN_EMAIL || 'returns@monbleu.com'
            }
        });
        console.log(`✅ Email de confirmación enviado a ${contactEmail}`);
    } catch (error) {
        console.error('❌ Error enviando confirmation email:', error.message || error);
    }
}

/**
 * Envía un email cuando el pago es aprobado y la guía está lista
 */
async function sendPaymentConfirmationEmail(contactEmail, customerName, requestId, trackingNumber, labelBase64 = null, labelMime = null) {
    if (!sendgridApiKey || !sendgridFrom) {
        console.warn('⚠️ SendGrid no configurado para payment email');
        return;
    }
    try {
        let trackingContent = '';
        if (trackingNumber) {
            trackingContent = `
                <div style="margin:16px 0; padding:12px 14px; background:#f9fafb; border:1px solid #e5e7eb; border-radius:8px;">
                    <div><strong>Numero de guia:</strong> ${trackingNumber}</div>
                    <div style="font-size:13px; color:#4b5563; margin-top:6px;">Usa este numero para rastrear tu paquete de devolucion.</div>
                </div>
            `;
        }

        const bodyHtml = `
            <p>Hola ${customerName || 'Cliente'},</p>
            <p>Tu pago fue aprobado y tu guia de devolucion esta lista.</p>
            <p><strong>Solicitud #:</strong> ${requestId}</p>
            ${trackingContent}
            ${labelBase64 ? '<p><strong>Tu guía de devolución está adjunta en este correo.</strong></p>' : ''}
            <p><strong>Pasos siguientes:</strong></p>
            <ol style="margin:8px 0 0 18px; padding:0;">
                <li>Descarga tu guia de devolucion (adjunta en este correo)</li>
                <li>Empaca los articulos que devuelves</li>
                <li>Pega la guia en el paquete</li>
                <li>Entrega en el punto indicado</li>
            </ol>
            <p style="margin-top:16px;">Si necesitas ayuda, escribe a <strong>${process.env.RETURN_EMAIL || 'returns@monbleu.com'}</strong>.</p>
        `;
        
        const messageData = {
            to: contactEmail,
            subject: 'Pago confirmado y guia lista | MON|BLEU',
            html: buildEmailHtml({
                title: 'Pago confirmado y guia lista',
                preheader: 'Tu pago fue aprobado y tu guia ya esta disponible.',
                bodyHtml,
                footerText: 'MON|BLEU | Servicio de Devoluciones'
            }),
            templateId: sendgridTemplatePayment,
            dynamicTemplateData: {
                customerName: customerName || 'Cliente',
                requestId,
                trackingNumber: trackingNumber || 'Por determinar',
                returnEmail: process.env.RETURN_EMAIL || 'returns@monbleu.com',
                hasLabel: !!labelBase64
            }
        };
        
        // Adjuntar PDF de la guía si está disponible
        if (labelBase64 && labelMime) {
            messageData.attachments = [
                {
                    content: labelBase64,
                    filename: `guia-devolucion-${requestId}.pdf`,
                    type: labelMime,
                    disposition: 'attachment'
                }
            ];
        }
        
        await sendGridMessage(messageData);
        console.log(`✅ Email de pago confirmado enviado a ${contactEmail}${labelBase64 ? ' con guía PDF adjunta' : ''}`);
    } catch (error) {
        console.error('❌ Error enviando payment confirmation email:', error.message || error);
    }
}

/**
 * Envía email cuando el admin acepta o rechaza una devolución
 */
async function sendDecisionEmail(contactEmail, customerName, requestId, decision, rejectionReason) {
    if (!sendgridApiKey || !sendgridFrom) {
        console.warn('⚠️ SendGrid no configurado para decision email');
        return;
    }
    try {
        const isAccepted = decision === 'accepted';
        let subject = isAccepted 
            ? '¡Tu devolución fue aceptada! | MON|BLEU'
            : 'Referente a tu solicitud de devolución | MON|BLEU';
        
        const content = isAccepted
            ? `
                <p>Hola ${customerName || 'Cliente'},</p>
                <p>Tu solicitud de devolucion fue <strong>aceptada</strong>.</p>
                <p><strong>Solicitud #:</strong> ${requestId}</p>
                <p>Pronto recibiras los articulos de reemplazo en la direccion registrada.</p>
                <p>Gracias por tu paciencia y confianza en MON|BLEU.</p>
              `
            : `
                <p>Hola ${customerName || 'Cliente'},</p>
                <p>Revisamos tu solicitud de devolucion (Solicitud #${requestId}).</p>
                <p><strong>Estado:</strong> No fue posible procesarla</p>
                ${rejectionReason ? `<p><strong>Motivo:</strong> ${rejectionReason}</p>` : ''}
                <p>Si tienes preguntas, escribe a ${process.env.RETURN_EMAIL || 'returns@monbleu.com'}.</p>
              `;

        const templateId = isAccepted
            ? sendgridTemplateDecisionAccepted
            : sendgridTemplateDecisionRejected;

        await sendGridMessage({
            to: contactEmail,
            subject,
            html: buildEmailHtml({
                title: isAccepted ? 'Devolucion aceptada' : 'Actualizacion de tu solicitud',
                preheader: isAccepted ? 'Tu solicitud fue aceptada.' : 'Te compartimos una actualizacion sobre tu solicitud.',
                bodyHtml: content,
                footerText: 'MON|BLEU | Servicio de Devoluciones'
            }),
            templateId,
            dynamicTemplateData: {
                customerName: customerName || 'Cliente',
                requestId,
                status: decision,
                rejectionReason: rejectionReason || '',
                returnEmail: process.env.RETURN_EMAIL || 'returns@monbleu.com'
            }
        });
        console.log(`✅ Email de decisión (${decision}) enviado a ${contactEmail}`);
    } catch (error) {
        console.error('❌ Error enviando decision email:', error.message || error);
    }
}

/**
 * Envía email cuando se envía un cambio (producto de reemplazo)
 */
async function sendShipmentEmail(contactEmail, customerName, requestId, trackingNumber) {
    if (!sendgridApiKey || !sendgridFrom) {
        console.warn('⚠️ SendGrid no configurado para shipment email');
        return;
    }
    try {
        const bodyHtml = `
            <p>Hola ${customerName || 'Cliente'},</p>
            <p>Tu producto de reemplazo ya fue enviado.</p>
            <p><strong>Solicitud #:</strong> ${requestId}</p>
            <div style="margin:16px 0; padding:12px 14px; background:#f9fafb; border:1px solid #e5e7eb; border-radius:8px;">
                <div><strong>Numero de rastreo:</strong> ${trackingNumber || 'Por determinar'}</div>
            </div>
            <p>Puedes rastrear tu paquete con el numero anterior en el sitio del transportista.</p>
            <p>Si necesitas ayuda, escribe a ${process.env.RETURN_EMAIL || 'returns@monbleu.com'}.</p>
        `;
        
        await sendGridMessage({
            to: contactEmail,
            subject: 'Tu reemplazo esta en camino | MON|BLEU',
            html: buildEmailHtml({
                title: 'Reemplazo en camino',
                preheader: 'Tu producto de reemplazo ya fue enviado.',
                bodyHtml,
                footerText: 'MON|BLEU | Servicio de Devoluciones'
            }),
            templateId: sendgridTemplateShipment,
            dynamicTemplateData: {
                customerName: customerName || 'Cliente',
                requestId,
                trackingNumber: trackingNumber || 'Por determinar',
                returnEmail: process.env.RETURN_EMAIL || 'returns@monbleu.com'
            }
        });
        console.log(`✅ Email de envío enviado a ${contactEmail}`);
    } catch (error) {
        console.error('❌ Error enviando shipment email:', error.message || error);
    }
}

/**
 * Envía email de notificación de devolución completada
 */
async function sendCompletionEmail(contactEmail, customerName, requestId) {
    if (!sendgridApiKey || !sendgridFrom) {
        console.warn('⚠️ SendGrid no configurado para completion email');
        return;
    }
    try {
        const bodyHtml = `
            <p>Hola ${customerName || 'Cliente'},</p>
            <p>Tu solicitud de devolucion ha sido <strong>completada</strong>.</p>
            <p><strong>Solicitud #:</strong> ${requestId}</p>
            <p>Todos los pasos han sido finalizados. Gracias por tu paciencia.</p>
            <p>Si necesitas apoyo adicional, escribe a ${process.env.RETURN_EMAIL || 'returns@monbleu.com'}.</p>
        `;
        await sendGridMessage({
            to: contactEmail,
            subject: 'Tu devolucion esta completa | MON|BLEU',
            html: buildEmailHtml({
                title: 'Devolucion completada',
                preheader: 'Tu solicitud fue completada exitosamente.',
                bodyHtml,
                footerText: 'MON|BLEU | Servicio de Devoluciones'
            }),
            templateId: sendgridTemplateCompletion,
            dynamicTemplateData: {
                customerName: customerName || 'Cliente',
                requestId,
                returnEmail: process.env.RETURN_EMAIL || 'returns@monbleu.com'
            }
        });
        console.log(`✅ Email de finalización enviado a ${contactEmail}`);
    } catch (error) {
        console.error('❌ Error enviando completion email:', error.message || error);
    }
}

// Panel Admin (HTML) - DEBE IR ANTES DEL STATIC MIDDLEWARE
app.get('/admin', requireAdmin, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// Servir assets del admin con autenticación (js, css, fuentes)
app.use('/admin', requireAdmin, express.static(path.join(__dirname, 'public')));

// Servir archivos estáticos públicos (HTML, CSS, JS desde la carpeta 'public')
// IMPORTANTE: Esta línea va DESPUÉS de las rutas protegidas
// Bloquear acceso directo a admin.html desde rutas públicas
app.get(['/admin.html', '/public/admin.html'], (req, res) => {
    return res.status(403).send('Acceso prohibido. Usa /admin');
});

app.use(express.static(path.join(__dirname, 'public'), {
    index: false // No servir index automáticamente para evitar conflictos
}));

// --- 2. ENDPOINT: VALIDAR ORDEN Y TRAER TALLAS ---
const validateOrderSchema = z.object({
    orderNumber: z.string().trim().min(1).max(50),
    email: z.string().trim().email().max(255)
});

const checkoutSchema = z.object({
    requestId: z.union([z.string(), z.number()]),
    amount: z.number().positive(),
    currency: z.string().trim().min(3).max(8).optional(),
    description: z.string().trim().max(255).optional(),
    orderId: z.union([z.string(), z.number()]),
    contactEmail: z.string().trim().email().max(255)
});

const limiterValidate = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
const limiterSubmit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });
const limiterCheckout = rateLimit({ windowMs: 15 * 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false });

app.post('/api/validate-order', limiterValidate, async (req, res) => {
    const parsed = validateOrderSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({
            valid: false,
            message: 'Datos inválidos',
            errors: parsed.error.flatten()
        });
    }

    const { orderNumber, email } = parsed.data;

    // Validar parámetros requeridos
    if (!orderNumber || !email) {
        return res.status(400).json({ 
            valid: false, 
            message: 'Número de orden y email son requeridos' 
        });
    }

    try {
        // A. Buscar la orden por NOMBRE (lo que el usuario ingresa)
        // Extrae el número de orden real y el ID verdadero
        console.log(`🔍 /api/validate-order: Input del cliente: "${orderNumber}"`);
        const order = await shopifyClient.getOrderByInput(orderNumber);

        if (!order) {
            return res.status(404).json({ valid: false, message: 'Orden no encontrada.' });
        }
        
        console.log(`✅ Orden encontrada por nombre: #${order.order_number} (ID: ${order.id})`);

        // B. Validación de Email/Teléfono (Normalización básica)
        const inputEmail = email.toLowerCase().trim();
        const orderEmail = (order.email || '').toLowerCase();
        const orderPhone = (order.phone || '').replace(/\D/g, ''); 
        const inputCleanPhone = email.replace(/\D/g, '');
        
        console.log(`📧 Email comparison: input="${inputEmail}" vs order="${orderEmail}"`);

        let match = (inputEmail === orderEmail);
        if (!match && inputCleanPhone.length > 6) {
             match = (orderPhone.includes(inputCleanPhone));
             if (match) console.log(`✅ Email coincidió por teléfono`);
        }

        if (!match) {
            console.log(`❌ Email NO coincide`);
            return res.status(401).json({ valid: false, message: 'El correo/teléfono no coincide.' });
        }

        // C. Validación de 30 días
        const orderDate = new Date(order.created_at);
        const diffDays = Math.ceil(Math.abs(new Date() - orderDate) / (1000 * 60 * 60 * 24));

        if (diffDays > 30) {
            return res.status(400).json({ 
                valid: false, 
                message: `La orden tiene ${diffDays} días. El límite es 30.` 
            });
        }

        // D. ENRIQUECER ITEMS (Esto es para el Modal de Tallas)
        // Recorremos los productos comprados y buscamos sus variantes (S, M, L) en Shopify
        const itemsWithVariants = await Promise.all(order.line_items.map(async (item) => {
            let availableVariants = [];
            let productImage = null;
            let optionNames = [];

            if (item.product_id) {
                // Usamos el nuevo método de tu cliente para traer detalles
                const product = await shopifyClient.getProductDetails(item.product_id);
                
                if (product) {
                    // Mapeamos las variantes disponibles
                    availableVariants = product.variants.map(v => ({
                        id: v.id,
                        title: v.title, // Ej: "S", "M / Negro"
                        inventory: v.inventory_quantity,
                        option1: v.option1 || null,
                        option2: v.option2 || null,
                        option3: v.option3 || null
                    }));

                    optionNames = Array.isArray(product.options)
                        ? product.options.map(o => o.name).filter(Boolean)
                        : [];
                    
                    // Intentamos obtener la imagen principal
                    if(product.image && product.image.src) {
                        productImage = product.image.src;
                    }
                }
            }

            return {
                id: item.variant_id,        // ID de lo que compró
                product_id: item.product_id,
                name: item.name,
                quantity: item.quantity,
                price: item.price,
                current_variant_title: item.variant_title,
                image: productImage,        // URL de la imagen para el modal
                available_variants: availableVariants, // LISTA DE TALLAS/COLORES PARA EL MODAL
                option_names: optionNames
            };
        }));

        // E. Respuesta Exitosa
        let orderTotal = Number(order.total_price || order.current_total_price || 0);
        if (!orderTotal && Array.isArray(order.line_items)) {
            orderTotal = order.line_items.reduce((sum, item) => {
                const qty = Number(item.quantity || 0);
                const price = Number(item.price || 0);
                return sum + (qty * price);
            }, 0);
        }

        res.json({
            valid: true,
            orderId: order.id,
            orderNumber: order.name,
            customer: order.customer ? order.customer.first_name : 'Cliente',
            orderTotal,
            orderCurrency: order.currency || order.presentment_currency || 'MXN',
            items: itemsWithVariants // Enviamos los items enriquecidos
        });
        
        console.log(`📦 /api/validate-order: Respondiendo orderId=${order.id}, orderNumber=${order.name}`);

    } catch (error) {
        console.error("Error validando orden:", error);
        res.status(500).json({ message: 'Error interno conectando con Shopify' });
    }
});


// --- 3. ENDPOINT: PROCESAR SELECCIÓN ---
// upload.any() permite recibir múltiples archivos con cualquier nombre de campo
app.post('/api/submit-return', limiterSubmit, upload.any(), async (req, res) => {
    try {
        console.log("📦 Recibiendo solicitud...");

        // Validar datos del formulario
        const submitParsed = z.object({
            orderId: z.string().trim().min(1).max(64),
            orderNumber: z.string().trim().min(1).max(64).optional(),
            contactEmail: z.string().trim().email().max(255),
            returnType: z.string().trim().min(1).max(32),
            customerName: z.string().trim().min(1).max(255).optional()
        }).safeParse(req.body);

        if (!submitParsed.success) {
            return res.status(400).json({
                success: false,
                message: 'Datos inválidos',
                errors: submitParsed.error.flatten()
            });
        }

        const { orderId, orderNumber, contactEmail, returnType, customerName } = submitParsed.data;
        const orderIdForLookup = String(orderId || '').trim();
        
        console.log(`🔍 /api/submit-return: Recibido orderId="${orderId}" (tipo: ${typeof orderId}), orderNumber="${orderNumber}"`);
        
        // Validar que el OrderId existe en Shopify antes de guardar
        let shopifyOrder = null;
        try {
            // Buscar por ID numérico y por nombre
            console.log(`🔍 /api/submit-return: Intentando getOrderById(${orderIdForLookup})...`);
            shopifyOrder = await shopifyClient.getOrderById(orderIdForLookup);
            if (!shopifyOrder) {
                const orderName = orderIdForLookup.startsWith('#') ? orderIdForLookup : `#${orderIdForLookup}`;
                console.log(`⚠️ /api/submit-return: getOrderById falló, intentando getOrder(${orderName})...`);
                shopifyOrder = await shopifyClient.getOrder(orderName) || await shopifyClient.getOrder(orderIdForLookup);
                if (shopifyOrder) {
                    console.log(`✅ /api/submit-return: Encontrada por fallback: #${shopifyOrder.order_number}`);
                }
            } else {
                console.log(`✅ /api/submit-return: Encontrada por ID: #${shopifyOrder.order_number}`);
            }
        } catch (e) {
            console.warn('⚠️ Error buscando orden en Shopify:', e?.message || e);
        }
        
        if (!shopifyOrder) {
            console.error(`❌ /api/submit-return: Orden NO ENCONTRADA: "${orderIdForLookup}"`);
            return res.status(400).json({ 
                success: false, 
                message: `El número de orden "${orderIdForLookup}" no existe en Shopify. Verifica el dato. Prueba sin el # si incluiste uno, o verifica que sea el order number.` 
            });
        }
        
        // Usar el ID de Shopify (numérico) como identificador principal, no el que vino del cliente
        const orderIdForStorage = String(shopifyOrder.id || '').trim();
        
        // LOG: Mostrar si el cliente ingresó mal el ID
        if (String(shopifyOrder.id) !== orderIdForLookup && String(shopifyOrder.order_number) !== orderIdForLookup) {
            console.log(`ℹ️ Cliente ingresó "${orderIdForLookup}" pero la orden real es ID: ${shopifyOrder.id}, #${shopifyOrder.order_number}`);
        }
        console.log(`💾 /api/submit-return: Guardando order_id="${orderIdForStorage}"`);
        
        // Los items vienen como string JSON, hay que parsearlos
        let items = [];
        try {
            items = JSON.parse(req.body.items || "[]");
        } catch (e) {
            return res.status(400).json({ success: false, message: "Error en formato de items" });
        }

        const itemsParsed = z.array(z.object({
            reason: z.string().trim().min(1).max(64),
            variantId: z.any().optional(),
            quantity: z.any().optional(),
            price: z.any().optional()
        })).safeParse(items);

        if (!itemsParsed.success) {
            return res.status(400).json({ success: false, message: 'Items inválidos', errors: itemsParsed.error.flatten() });
        }

        const files = req.files || []; // Array con las fotos subidas

        const isDefectRequest = items.length > 0 && items.some(i => String(i.reason || '').toLowerCase() === 'defecto');
        console.log(`> MyeShip: defecto=${isDefectRequest}`);

        // Lógica de Precio: TARIFA PLANA $150 (excepto cuando hay defecto)
        const amountToPay = isDefectRequest ? 0 : 150; 

        // Validación básica
        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, message: "No hay items seleccionados" });
        }

        console.log(`> Orden: ${orderIdForStorage}`);
        console.log(`> Tipo: ${returnType}`);
        console.log(`> Items: ${items.length}`);
        console.log(`> Fotos: ${files.length}`);

        if (!dbPool) {
            return res.status(503).json({
                success: false,
                message: dbDisabled
                    ? "Base de datos desactivada temporalmente. Intenta más tarde."
                    : "Base de datos no configurada. Revisa DB_HOST/DB_USER/DB_NAME en tu .env"
            });
        }

        // REGLA DE NEGOCIO: solo se permite una solicitud por orden de Shopify.
        // La consulta evita procesar/subir archivos cuando la solicitud ya existe.
        // El índice UNIQUE de order_id sigue siendo la protección definitiva ante
        // dos peticiones simultáneas.
        const [existingRequests] = await executeQuery(
            `SELECT order_id, order_number, payment_status, created_at
             FROM returns_requests
             WHERE order_id = ?
             LIMIT 1`,
            [orderIdForStorage]
        );

        if (existingRequests && existingRequests.length > 0) {
            const existingRequest = existingRequests[0];
            console.warn(
                `⚠️ Solicitud duplicada bloqueada: order_id="${orderIdForStorage}"`
            );

            // Limpiar archivos temporales recibidos por Multer.
            await Promise.all((files || []).map(async (file) => {
                if (file.path) {
                    try {
                        await fs.promises.unlink(file.path);
                    } catch (cleanupError) {
                        if (cleanupError.code !== 'ENOENT') {
                            console.warn(
                                '⚠️ No se pudo limpiar archivo temporal:',
                                cleanupError.message
                            );
                        }
                    }
                }
            }));

            return res.status(409).json({
                success: false,
                code: 'ORDER_ALREADY_HAS_REQUEST',
                message: 'Esta orden ya tiene una solicitud de devolución o cambio registrada. No es posible crear otra solicitud para la misma orden.',
                requestId: existingRequest.order_id,
                orderNumber: existingRequest.order_number || String(orderNumber || '').replace(/^#/, '').trim() || null,
                requestStatus: existingRequest.payment_status || 'pending',
                createdAt: existingRequest.created_at || null
            });
        }

        // Guardar en DB
        const filesMeta = await Promise.all((files || []).map(async (f) => {
            let dataUrl = null;
            let cloudinaryUrl = null;
            try {
                if (f.path && f.mimetype) {
                    if (cloudinaryConfigured) {
                        const uploadResult = await cloudinary.uploader.upload(f.path, {
                            folder: 'monbleu-returns',
                            resource_type: 'image'
                        });
                        cloudinaryUrl = uploadResult?.secure_url || uploadResult?.url || null;
                    } else {
                        const fileBuffer = await fs.promises.readFile(f.path);
                        const base64 = fileBuffer.toString('base64');
                        dataUrl = `data:${f.mimetype};base64,${base64}`;
                    }
                }
            } catch (e) {
                console.warn('⚠️ No se pudo leer archivo para base64:', e?.message || e);
            }

            if (cloudinaryConfigured && f.path) {
                try {
                    await fs.promises.unlink(f.path);
                } catch (e) {
                    console.warn('⚠️ No se pudo borrar archivo temporal:', e?.message || e);
                }
            }

            return {
                fieldname: f.fieldname,
                originalname: f.originalname,
                filename: f.filename,
                mimetype: f.mimetype,
                size: f.size,
                path: String(f.path || '').replace(/\\/g, '/'),
                url: `/uploads/${f.filename}`,
                cloudinaryUrl,
                dataUrl
            };
        }));

        // Normalizar order_number: remover # si existe
        const normalizedOrderNumber = String(orderNumber || '').replace(/^#/, '').trim();

        const insertSQL = isPostgreSQL 
                ? `INSERT INTO returns_requests (order_id, order_number, contact_email, customer_name, return_type, items_json, files_json, amount)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING order_id`
                : `INSERT INTO returns_requests (order_id, order_number, contact_email, customer_name, return_type, items_json, files_json, amount)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

        let insertResult;

        try {
            [insertResult] = await executeQuery(insertSQL, [
                String(orderIdForStorage || ''),
                normalizedOrderNumber || null,
                String(contactEmail || ''),
                String(customerName || ''),
                String(returnType || ''),
                JSON.stringify(items),
                JSON.stringify(filesMeta),
                amountToPay
            ]);
        } catch (insertError) {
            // La consulta previa no basta ante dos solicitudes concurrentes.
            // PostgreSQL (23505) y MySQL (ER_DUP_ENTRY) notifican el conflicto
            // gracias al índice UNIQUE existente sobre order_id.
            const isDuplicateOrder =
                insertError.code === '23505' ||
                insertError.code === 'ER_DUP_ENTRY' ||
                insertError.errno === 1062;

            if (!isDuplicateOrder) {
                throw insertError;
            }

            console.warn(
                `⚠️ Conflicto de unicidad al crear solicitud para order_id="${orderIdForStorage}". Se recuperará la solicitud existente.`
            );

            // Limpiar archivos temporales recibidos por Multer.
            await Promise.all((files || []).map(async (file) => {
                if (file.path) {
                    try {
                        await fs.promises.unlink(file.path);
                    } catch (cleanupError) {
                        if (cleanupError.code !== 'ENOENT') {
                            console.warn(
                                '⚠️ No se pudo limpiar archivo temporal:',
                                cleanupError.message
                            );
                        }
                    }
                }
            }));

            const [duplicateRows] = await executeQuery(
                `SELECT order_id, order_number, payment_status, created_at
                 FROM returns_requests
                 WHERE order_id = ?
                 LIMIT 1`,
                [orderIdForStorage]
            );

            const existingRequest = duplicateRows && duplicateRows[0]
                ? duplicateRows[0]
                : null;

            return res.status(409).json({
                success: false,
                code: 'ORDER_ALREADY_HAS_REQUEST',
                message: 'Esta orden ya tiene una solicitud de devolución o cambio registrada. No es posible crear otra solicitud para la misma orden.',
                requestId: existingRequest ? existingRequest.order_id : orderIdForStorage,
                orderNumber: existingRequest
                    ? (existingRequest.order_number || normalizedOrderNumber || null)
                    : (normalizedOrderNumber || null),
                requestStatus: existingRequest
                    ? (existingRequest.payment_status || 'pending')
                    : 'pending',
                createdAt: existingRequest ? (existingRequest.created_at || null) : null
            });
        }

        // order_id es la clave primaria lógica de la solicitud; úsalo como identificador
        const requestOrderId = orderIdForStorage;
        if (!isDefectRequest) {
            console.log(`ℹ️ MyeShip: guia se genera despues de pago aprobado (order_id=${requestOrderId})`);
        }

        if (isDefectRequest && requestOrderId) {
            try {
                await executeQuery(
                    `UPDATE returns_requests SET payment_status = 'pending' WHERE order_id = ?`,
                    [requestOrderId]
                );

                if (myeshipClient.isConfigured()) {
                    // Usar el mismo flujo inteligente que el botón "Reintentar guía"
                    const order = await resolveOrderForLabel(requestOrderId);
                    if (order && order.shipping_address) {
                        const label = await myeshipClient.createReturnLabel({ order, orderId: requestOrderId });
                        if (label && label.trackingNumber) {
                            const now = new Date().toISOString();
                            await executeQuery(
                                `UPDATE returns_requests SET carrier = 'MYESHIP', tracking_number = ?, label_base64 = ?, label_mime = ?, label_created_at = ? WHERE order_id = ?`,
                                [label.trackingNumber, label.labelBase64, label.labelMime, now, requestOrderId]
                            );
                        }
                    }
                }
            } catch (e) {
                console.error('Error generando guía para defecto:', e);
            }
        }

        // Enviar email de confirmación (async, no esperar)
        sendConfirmationEmail(contactEmail, customerName, requestOrderId, orderNumber);

        // Respuesta al Frontend
        res.json({
            success: true,
            message: "Solicitud procesada",
            requestId: requestOrderId,
            nextStep: "PAYMENT",
            paymentDetails: {
                amount: amountToPay,
                currency: "MXN",
                description: `Guía de devolución - Orden ${orderIdForStorage}`
            },
            skipPayment: isDefectRequest
        });

    } catch (error) {
        console.error("Error procesando submit:", error);
        
        // Errores específicos de DB
        if (error.code === 'ER_NO_SUCH_TABLE') {
            return res.status(500).json({ 
                success: false, 
                message: "Error de base de datos: tabla no existe. Verifica la configuración." 
            });
        }
        
        if (error.code === 'ECONNREFUSED') {
            return res.status(500).json({ 
                success: false, 
                message: "No se puede conectar a la base de datos. Verifica que MySQL esté corriendo." 
            });
        }
        
        res.status(500).json({ 
            success: false, 
            message: "Error interno del servidor",
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

async function resolveOrderForLabel(orderId) {
    if (!orderId) return null;
    const rawOrderId = String(orderId || '').trim();
    
    console.log(`🔍 resolveOrderForLabel: Buscando orden con ID: "${rawOrderId}"`);
    
    // Estrategia 1: Si es numérico, buscar por ID directo PRIMERO
    if (/^\d+$/.test(rawOrderId)) {
        console.log(`  → Intentando ID numérico directo en Shopify: ${rawOrderId}`);
        const orderById = await shopifyClient.getOrderById(rawOrderId);
        if (orderById) {
            console.log(`  ✅ Orden encontrada: #${orderById.order_number} (ID: ${orderById.id})`);
            console.log(`     Dirección: ${orderById.shipping_address?.zip || 'N/A'}`);
            return orderById;
        }
        
        // Fallback: Si no existe como ID, intentar como número de orden
        console.log(`  ⚠️ No es un ID válido, intentando como número de orden: #${rawOrderId}`);
        const orderByNumber = await shopifyClient.getOrder(`#${rawOrderId}`);
        if (orderByNumber) {
            console.log(`  ✅ Orden encontrada por número: #${orderByNumber.order_number} (ID: ${orderByNumber.id})`);
            console.log(`     Dirección: ${orderByNumber.shipping_address?.zip || 'N/A'}`);
            
            // ⭐ ACTUALIZAR BD CON EL ID CORRECTO (para futuras búsquedas)
            try {
                await executeQuery(
                    `UPDATE returns_requests SET order_id = ? WHERE order_id = ?`,
                    [String(orderByNumber.id), rawOrderId]
                );
                console.log(`  🔄 BD actualizada: ${rawOrderId} → ${orderByNumber.id}`);
            } catch (e) {
                console.warn(`  ⚠️ No se pudo actualizar BD:`, e?.message);
            }
            
            return orderByNumber;
        }

        // 🆕 Estrategia: Si NO encontró el número exacto, intentar buscar una orden reciente que coincida parcialmente
        console.log(`  🔍 Intentando búsqueda aproximada (órdenes recientes similares)...`);
        try {
            // Buscar órdenes recientes que coincidan parcialmente
            const approximateSearch = await shopifyClient.getOrder(''); // Obtener últimas órdenes
            if (approximateSearch && approximateSearch.errors) {
                // Si falla búsqueda general, usar database para encontrar por similar
                const [dbMatches] = await executeQuery(
                    `SELECT DISTINCT order_id FROM returns_requests 
                     WHERE order_id LIKE ? OR order_id LIKE ? 
                     LIMIT 1`,
                    [`%${rawOrderId.substring(0, 3)}%`, `${rawOrderId.substring(0, 4)}%`]
                );
                if (dbMatches && dbMatches.length > 0) {
                    const suggestedId = dbMatches[0].order_id;
                    console.log(`  💡 Sugerencia encontrada en BD: ${suggestedId}`);
                    // Reintentar con id sugerido
                    const suggestedOrder = await shopifyClient.getOrderById(suggestedId);
                    if (suggestedOrder) {
                        console.log(`  ✅ Usando orden sugerida: #${suggestedOrder.order_number}`);
                        return suggestedOrder;
                    }
                }
            }
        } catch (e) {
            console.warn(`  ⚠️ Búsqueda aproximada falló:`, e?.message);
        }
        
        console.log(`  ❌ No existe ni como ID ni como número de orden: ${rawOrderId}`);
        console.log(`  📝 NOTA: Verifica que el cliente ingresó correctamente el número de orden`);
        return null;
    }
    
    // Si viene con #, removerlo y reintentar recursivamente
    if (rawOrderId.startsWith('#')) {
        const numericId = rawOrderId.substring(1);
        console.log(`  → Removiendo # y reintentando: ${numericId}`);
        return await resolveOrderForLabel(numericId);
    }
    
    console.log(`  ❌ No se pudo resolver: "${rawOrderId}"`);
    return null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// SISTEMA DE RETRY CON BACKOFF EXPONENCIAL PARA GENERACIÓN DE GUÍAS
// ═══════════════════════════════════════════════════════════════════════════════
//
// PROBLEMA RAÍZ: El webhook de MP/Stripe llega ~1-3 seg después del pago.
// En ese momento Shopify puede no haber sincronizado aún la dirección de envío.
// El botón de "Reintentar" del admin funciona porque se usa minutos después,
// cuando Shopify ya tiene todo sincronizado.
//
// SOLUCIÓN: Reintentar la generación de guía hasta LABEL_MAX_RETRIES veces,
// esperando LABEL_RETRY_DELAYS[intento] milisegundos entre cada uno.
// Si todos los reintentos fallan, el admin puede usar el botón manual.
// ═══════════════════════════════════════════════════════════════════════════════

const LABEL_MAX_RETRIES   = Number(process.env.LABEL_MAX_RETRIES   || 5);
// Delays en ms: 5s → 15s → 30s → 60s → 120s  (backoff exponencial)
const LABEL_RETRY_DELAYS  = [5000, 15000, 30000, 60000, 120000];

/**
 * Espera `ms` milisegundos antes de resolver.
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Intenta generar la guía MyeShip una sola vez.
 * Devuelve el objeto `label` con trackingNumber si tuvo éxito, o null si falló.
 *
 * IMPORTANTE: Usa resolveOrderForLabel() en lugar de getOrderByInput() para que
 * los IDs numéricos de Shopify (ej: 7586310029599) se busquen por getOrderById()
 * primero y no fallen al buscarlos como "nombre" de orden.
 */
async function attemptLabelGeneration(requestId, finalOrderId) {
    // resolveOrderForLabel prioriza getOrderById() para IDs numéricos,
    // con fallback a getOrder() por nombre y corrección automática en BD.
    const order = await resolveOrderForLabel(finalOrderId);

    if (!order) {
        throw new Error(`Orden no encontrada en Shopify: "${finalOrderId}"`);
    }

    if (!order.shipping_address) {
        throw new Error(`Orden #${order.order_number} sin dirección de envío todavía`);
    }

    // resolveOrderForLabel ya corrige el order_id en BD si difiere, pero
    // hacemos una doble verificación por seguridad.
    if (finalOrderId !== String(order.id)) {
        try {
            console.log(`🔄 [attemptLabelGeneration] Corrigiendo order_id en BD: "${finalOrderId}" → "${order.id}"`);
            await executeQuery(
                `UPDATE returns_requests SET order_id = ? WHERE order_id = ?`,
                [String(order.id), finalOrderId]
            );
        } catch (e) {
            console.warn(`⚠️ No se pudo corregir order_id en BD:`, e?.message);
        }
    }

    const label = await myeshipClient.createReturnLabel({ order, requestId });

    if (!label || !label.trackingNumber) {
        throw new Error('MyeShip respondió sin trackingNumber');
    }

    return { order, label };
}

/**
 * Núcleo del flujo post-pago.
 * Marca el pago como "paid" en la BD y luego intenta generar la guía
 * con reintentos + backoff exponencial.
 *
 * Al finalizar (con o sin éxito en la guía) envía siempre el email al cliente.
 */
async function handleApprovedPaymentWithRetry({ requestId, orderId, paymentId, paymentProvider = 'mercadopago' }) {
    if (!dbPool || !requestId) return;

    // 1. Obtener datos del registro
    const [rows] = await executeQuery(
        `SELECT order_id, tracking_number, label_base64, label_mime, contact_email, customer_name
         FROM returns_requests WHERE order_id = ? LIMIT 1`,
        [requestId]
    );

    const record        = rows && rows[0] ? rows[0] : null;
    const storedOrderId = record ? record.order_id : null;
    const finalOrderId  = storedOrderId || orderId;
    const contactEmail  = record ? record.contact_email  : null;
    const customerName  = record ? record.customer_name  : null;

    // 2. Marcar pago como aprobado en BD
    await executeQuery(
        `UPDATE returns_requests
         SET payment_status = 'paid', payment_provider = ?, payment_reference = ?
         WHERE order_id = ?`,
        [String(paymentProvider || 'mercadopago'), String(paymentId || ''), requestId]
    );

    // 3. Si ya tiene guía generada, solo enviar email y salir
    if (record && record.tracking_number) {
        console.log(`ℹ️ Guía ya existente para ${requestId} (${record.tracking_number}), enviando email.`);
        sendPaymentConfirmationEmail(
            contactEmail, customerName, requestId,
            record.tracking_number, record.label_base64, record.label_mime
        );
        return;
    }

    // 4. Si MyeShip no está configurado, enviar email sin guía y salir
    if (!myeshipClient.isConfigured()) {
        const missing = myeshipClient.getMissingConfigFields();
        console.warn(`⚠️ MyeShip no configurado. Faltan: ${missing.join(', ') || 'N/A'}`);
        sendPaymentConfirmationEmail(contactEmail, customerName, requestId, null);
        return;
    }

    // 5. Bucle de reintentos con backoff exponencial
    let lastError = null;

    for (let attempt = 0; attempt < LABEL_MAX_RETRIES; attempt++) {
        const delayMs = LABEL_RETRY_DELAYS[attempt] ?? LABEL_RETRY_DELAYS[LABEL_RETRY_DELAYS.length - 1];

        if (attempt > 0) {
            console.log(`⏳ [Retry ${attempt}/${LABEL_MAX_RETRIES}] Esperando ${delayMs / 1000}s antes de reintentar guía para ${requestId}...`);
            await sleep(delayMs);
        } else {
            // Primer intento: pequeña pausa de 3s para dar tiempo a Shopify de sincronizar
            console.log(`⏳ [Intento 1/${LABEL_MAX_RETRIES}] Esperando 3s para que Shopify sincronice la orden...`);
            await sleep(3000);
        }

        try {
            console.log(`🔄 [Intento ${attempt + 1}/${LABEL_MAX_RETRIES}] Generando guía para request=${requestId}, order=${finalOrderId}`);

            // Actualizar contador de reintentos en BD
            await executeQuery(
                `UPDATE returns_requests
                 SET label_retries = ?, label_last_attempt = ?, label_error = NULL
                 WHERE order_id = ?`,
                [attempt + 1, new Date().toISOString(), requestId]
            );

            const { order, label } = await attemptLabelGeneration(requestId, finalOrderId);

            // ✅ ÉXITO: guardar guía en BD
            const now = new Date().toISOString();
            await executeQuery(
                `UPDATE returns_requests
                 SET carrier = 'MYESHIP', tracking_number = ?,
                     label_base64 = ?, label_mime = ?, label_created_at = ?
                 WHERE order_id = ?`,
                [label.trackingNumber, label.labelBase64, label.labelMime, now, requestId]
            );

            console.log(`✅ Guía MyeShip generada en intento ${attempt + 1}: ${label.trackingNumber} (${label.provider || ''} - ${label.serviceName || ''})`);

            // Enviar email con guía adjunta
            sendPaymentConfirmationEmail(
                contactEmail, customerName, requestId,
                label.trackingNumber, label.labelBase64, label.labelMime
            );
            return; // ← Salir del bucle: todo bien

        } catch (err) {
            lastError = err;
            console.warn(`⚠️ [Intento ${attempt + 1}/${LABEL_MAX_RETRIES}] Falló generación de guía para ${requestId}: ${err.message}`);

            // Guardar el error en BD para visibilidad en el admin
            try {
                await executeQuery(
                    `UPDATE returns_requests SET label_error = ? WHERE order_id = ?`,
                    [String(err.message || err).substring(0, 500), requestId]
                );
            } catch (_) { /* ignorar errores de log */ }
        }
    }

    // 6. Todos los reintentos fallaron
    console.error(`❌ Todos los reintentos de guía fallaron para ${requestId}. Último error: ${lastError?.message}`);
    console.error(`   → El admin puede usar "Reintentar guía" desde el panel.`);

    // Enviar email de pago aprobado SIN guía (el cliente al menos sabe que pagó)
    sendPaymentConfirmationEmail(contactEmail, customerName, requestId, null);
}

/**
 * Versión legacy mantenida por compatibilidad (usada en defectos y otros flujos).
 * Para el flujo post-pago normal usar handleApprovedPaymentWithRetry.
 */
async function handleApprovedPayment({ requestId, orderId, paymentId, paymentProvider = 'mercadopago' }) {
    return handleApprovedPaymentWithRetry({ requestId, orderId, paymentId, paymentProvider });
}

async function handleFailedPayment({ requestId, paymentId, paymentProvider = 'mercadopago' }) {
    if (!dbPool || !requestId) return;
    await executeQuery(
        `UPDATE returns_requests SET payment_status = 'failed', payment_provider = ?, payment_reference = ? WHERE order_id = ?`,
        [String(paymentProvider || 'mercadopago'), String(paymentId || ''), requestId]
    );
}

function parseMpSignature(signatureHeader) {
    if (!signatureHeader) return null;
    const parts = String(signatureHeader)
        .split(',')
        .map(part => part.trim())
        .filter(Boolean);
    const signature = {};
    parts.forEach(part => {
        const [key, value] = part.split('=');
        if (key && value) signature[key] = value;
    });
    if (!signature.ts || !signature.v1) return null;
    return signature;
}

function sanitizeSignatureValue(value, size = 8) {
    if (!value) return '';
    const str = String(value);
    return str.length <= size ? str : `${str.slice(0, size)}…`;
}

function verifyMpSignature(req) {
    if (!mpWebhookVerify) {
        return { ok: true, reason: 'verify_disabled' };
    }
    if (!mpWebhookSecret) {
        return { ok: false, reason: 'missing_secret' };
    }
    const signatureHeader = req.headers['x-signature'] || req.headers['X-Signature'];
    const requestId = req.headers['x-request-id'] || req.headers['X-Request-Id'];
    const signature = parseMpSignature(signatureHeader);
    const dataId = req.body?.data?.id || req.body?.id || req.query?.data?.id || req.query?.id;

    if (!signature || !requestId || !dataId) {
        return {
            ok: false,
            reason: 'missing_signature_fields',
            debug: {
                requestId,
                dataId,
                signatureHeader: sanitizeSignatureValue(signatureHeader, 24)
            }
        };
    }

    const crypto = require('crypto');
    const signedPayload = `id:${dataId};request-id:${requestId};ts:${signature.ts};`;
    const expected = crypto
        .createHmac('sha256', mpWebhookSecret)
        .update(signedPayload)
        .digest('hex');

    const expectedBuf = Buffer.from(expected, 'hex');
    const providedBuf = Buffer.from(signature.v1, 'hex');
    if (expectedBuf.length !== providedBuf.length) {
        return {
            ok: false,
            reason: 'signature_mismatch',
            debug: {
                requestId,
                dataId,
                ts: signature.ts,
                v1: sanitizeSignatureValue(signature.v1)
            }
        };
    }
    const ok = crypto.timingSafeEqual(expectedBuf, providedBuf);
    return {
        ok,
        reason: ok ? '' : 'signature_mismatch',
        debug: ok ? undefined : {
            requestId,
            dataId,
            ts: signature.ts,
            v1: sanitizeSignatureValue(signature.v1)
        }
    };
}

function getPaymentValue(payment, key, fallback) {
    if (!payment) return fallback;
    if (payment[key] !== undefined) return payment[key];
    if (payment.body && payment.body[key] !== undefined) return payment.body[key];
    return fallback;
}

function fetchMerchantOrder(merchantOrderId) {
    const https = require('https');
    return new Promise((resolve, reject) => {
        if (!merchantOrderId) return resolve(null);
        const options = {
            hostname: 'api.mercadopago.com',
            path: `/merchant_orders/${encodeURIComponent(String(merchantOrderId))}`,
            method: 'GET',
            headers: {
                Authorization: `Bearer ${mpAccessToken}`
            }
        };

        const req = https.request(options, res => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                if (res.statusCode && res.statusCode >= 400) {
                    return reject(new Error(`MP merchant_order error: ${res.statusCode}`));
                }
                try {
                    resolve(JSON.parse(body));
                } catch (err) {
                    reject(err);
                }
            });
        });

        req.on('error', reject);
        req.end();
    });
}

async function resolvePaymentIdFromWebhook(req) {
    const topic = String(req.query?.topic || req.body?.type || '').toLowerCase();
    const directId = req.body?.data?.id || req.query?.data?.id || req.body?.id || req.query?.id;

    if (topic !== 'merchant_order') {
        return directId || null;
    }

    if (!mpAccessToken) return null;

    try {
        const order = await fetchMerchantOrder(directId);
        const payments = Array.isArray(order?.payments) ? order.payments : [];
        if (mpWebhookLog) {
            console.log('MP merchant_order snapshot:', {
                id: order?.id || directId,
                status: order?.status,
                payments: payments.map(p => ({ id: p.id, status: p.status }))
            });
        }
        if (!payments.length) return null;
        const approved = payments.find(p => String(p.status || '').toLowerCase() === 'approved');
        return approved?.id || payments[0]?.id || null;
    } catch (err) {
        console.warn('Error leyendo merchant_order MP:', err.message || err);
        return null;
    }
}

async function getExpectedAmount(requestId) {
    if (!dbPool || !requestId) return null;
    const [rows] = await executeQuery(
        `SELECT amount FROM returns_requests WHERE order_id = ? LIMIT 1`,
        [requestId]
    );
    if (!rows || !rows[0]) return null;
    return Number(rows[0].amount || 0);
}

async function validatePaymentAmount({ requestId, payment }) {
    const expected = await getExpectedAmount(requestId);
    if (expected === null) {
        return { ok: false, reason: 'request_not_found' };
    }

    const paid = Number(getPaymentValue(payment, 'transaction_amount', 0));
    if (!Number.isFinite(paid)) {
        return { ok: false, reason: 'invalid_amount' };
    }

    const currency = String(getPaymentValue(payment, 'currency_id', 'MXN')).toUpperCase();
    if (currency && currency !== 'MXN') {
        return { ok: false, reason: `invalid_currency_${currency}` };
    }

    if (Math.abs(paid - expected) > 0.01) {
        return { ok: false, reason: `amount_mismatch_${paid}_${expected}` };
    }

    return { ok: true };
}

// --- 4. MERCADOPAGO PREFERENCE ---
app.post('/api/create-mp-preference', limiterCheckout, async (req, res) => {
    try {
        const parsed = checkoutSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                success: false,
                message: 'Datos inválidos',
                errors: parsed.error.flatten()
            });
        }

        const { requestId, amount, currency, description, orderId, contactEmail } = parsed.data;

        if (!mpPreference) {
            return res.status(500).json({
                success: false,
                message: 'MercadoPago no configurado. Agrega MP_ACCESS_TOKEN en .env'
            });
        }

        if (amount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'El monto debe ser mayor a 0'
            });
        }

        const rawBaseUrl = process.env.PUBLIC_BASE_URL || req.headers.origin || 'http://localhost:3000';
        let baseUrl = rawBaseUrl;
        try {
            baseUrl = new URL(rawBaseUrl).origin;
        } catch (error) {
            try {
                baseUrl = new URL(`http://${rawBaseUrl}`).origin;
            } catch (innerError) {
                baseUrl = 'http://localhost:3000';
            }
        }

        const preferenceBody = {
            items: [
                {
                    title: 'Guía de Devolución MON|BLEU',
                    description: description || `Guía para orden ${orderId}`,
                    quantity: 1,
                    unit_price: Number(amount),
                    currency_id: (currency || 'MXN').toUpperCase()
                }
            ],
            payer: {
                email: contactEmail
            },
            back_urls: {
                success: `${baseUrl}/success.html`,
                failure: `${baseUrl}/cancel.html`,
                pending: `${baseUrl}/success.html`
            },
            auto_return: 'approved',
            external_reference: String(requestId),
            metadata: {
                requestId: String(requestId),
                orderId: String(orderId),
                contactEmail: String(contactEmail)
            },
            notification_url: `${baseUrl}/api/mp-webhook`
        };

        const preference = await mpPreference.create({ body: preferenceBody });
        const prefId = preference?.id || preference?.body?.id;
        const initPoint = preference?.init_point || preference?.body?.init_point;
        const sandboxInit = preference?.sandbox_init_point || preference?.body?.sandbox_init_point;

        if (dbPool && requestId) {
            await executeQuery(
                `UPDATE returns_requests SET payment_provider = 'mercadopago', payment_reference = ? WHERE order_id = ?`,
                [String(prefId || ''), requestId]
            );
        }

        res.json({
            success: true,
            preferenceId: prefId,
            checkoutUrl: mpEnv === 'sandbox' ? sandboxInit : initPoint,
            checkoutUrlSandbox: sandboxInit,
            checkoutUrlLive: initPoint
        });
    } catch (error) {
        console.error('Error creando preferencia MP:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Error al crear preferencia de pago'
        });
    }
});

// --- 4B. PAYPAL ORDER (reutiliza lógica de Stripe internamente) ---
app.post('/api/create-paypal-order', limiterCheckout, async (req, res) => {
    try {
        console.log('📦 Creando orden PayPal...');
        console.log('Request body:', JSON.stringify(req.body, null, 2));
        
        const parsed = checkoutSchema.safeParse(req.body);
        if (!parsed.success) {
            console.error('❌ Validación fallida:', parsed.error.flatten());
            return res.status(400).json({
                success: false,
                message: 'Datos inválidos',
                errors: parsed.error.flatten()
            });
        }

        const { requestId, amount, currency, description, orderId, contactEmail } = parsed.data;
        console.log(`✅ Datos validados - Request ID: ${requestId}, Amount: ${amount}, Order ID: ${orderId}`);

        if (!stripe) {
            console.error('❌ Stripe/PayPal client no configurado.');
            return res.status(500).json({
                success: false,
                message: 'Pasarela de pago no configurada.'
            });
        }

        if (amount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'El monto debe ser mayor a 0'
            });
        }

        const rawBaseUrl = process.env.PUBLIC_BASE_URL || req.headers.origin || 'http://localhost:3000';
        let baseUrl = rawBaseUrl;
        try {
            baseUrl = new URL(rawBaseUrl).origin;
        } catch (error) {
            try {
                baseUrl = new URL(`http://${rawBaseUrl}`).origin;
            } catch (innerError) {
                baseUrl = 'http://localhost:3000';
            }
        }

        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [{
                price_data: {
                    currency: (currency || 'mxn').toLowerCase(),
                    product_data: {
                        name: 'Guía de Devolución MON|BLEU',
                        description: description || `Guía para orden ${orderId}`
                    },
                    unit_amount: Math.round(amount * 100)
                },
                quantity: 1
            }],
            mode: 'payment',
            success_url: `${baseUrl}/success.html?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${baseUrl}/cancel.html`,
            metadata: {
                requestId: String(requestId),
                orderId: String(orderId),
                contactEmail: String(contactEmail)
            },
            customer_email: contactEmail
        });

        if (dbPool && requestId) {
            await executeQuery(
                `UPDATE returns_requests SET payment_provider = 'stripe', payment_reference = ? WHERE order_id = ?`,
                [String(session.id || ''), requestId]
            );
        }

        res.json({
            success: true,
            sessionId: session.id,
            url: session.url
        });
    } catch (error) {
        console.error('Error creando sesión de Stripe:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Error al crear sesión de pago'
        });
    }
});

// --- 4E. CREAR SESIÓN STRIPE ---
app.post('/api/create-checkout-session', limiterCheckout, async (req, res) => {
    try {
        const parsed = checkoutSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                success: false,
                message: 'Datos inválidos',
                errors: parsed.error.flatten()
            });
        }

        const { requestId, amount, currency, description, orderId, contactEmail } = parsed.data;

        if (!stripe) {
            return res.status(500).json({
                success: false,
                message: 'Stripe no configurado. Agrega STRIPE_SECRET_KEY en .env'
            });
        }

        if (amount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'El monto debe ser mayor a 0'
            });
        }

        const rawBaseUrl = process.env.PUBLIC_BASE_URL || req.headers.origin || 'http://localhost:3000';
        let baseUrl = rawBaseUrl;
        try {
            baseUrl = new URL(rawBaseUrl).origin;
        } catch (error) {
            try {
                baseUrl = new URL(`http://${rawBaseUrl}`).origin;
            } catch (innerError) {
                baseUrl = 'http://localhost:3000';
            }
        }

        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: [{
                price_data: {
                    currency: (currency || 'mxn').toLowerCase(),
                    product_data: {
                        name: 'Guía de Devolución MON|BLEU',
                        description: description || `Guía para orden ${orderId}`
                    },
                    unit_amount: Math.round(amount * 100)
                },
                quantity: 1
            }],
            mode: 'payment',
            success_url: `${baseUrl}/success.html?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${baseUrl}/cancel.html`,
            metadata: {
                requestId: String(requestId),
                orderId: String(orderId),
                contactEmail: String(contactEmail)
            },
            customer_email: contactEmail
        });

        if (dbPool && requestId) {
            await executeQuery(
                `UPDATE returns_requests SET payment_provider = 'stripe', payment_reference = ? WHERE order_id = ?`,
                [String(session.id || ''), requestId]
            );
        }

        res.json({
            success: true,
            sessionId: session.id,
            url: session.url
        });
    } catch (error) {
        console.error('Error creando sesión de Stripe:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Error al crear sesión de pago'
        });
    }
});

// --- 4F. VERIFICAR SESIÓN STRIPE ---
app.get('/api/verify-payment/:sessionId', async (req, res) => {
    try {
        const { sessionId } = req.params;

        if (!stripe) {
            return res.status(500).json({ success: false, message: 'Stripe no configurado' });
        }

        const session = await stripe.checkout.sessions.retrieve(sessionId);

        res.json({
            success: true,
            paymentStatus: session.payment_status,
            metadata: session.metadata || {}
        });
    } catch (error) {
        console.error('Error verificando pago:', error);
        res.status(500).json({ success: false, message: 'Error al verificar pago' });
    }
});

// --- 5. MERCADOPAGO WEBHOOK ---
app.post('/api/mp-webhook', async (req, res) => {
    try {
        if (mpWebhookLog) {
            console.log('MP webhook inbound:', {
                query: req.query || {},
                type: req.body?.type,
                action: req.body?.action,
                dataId: req.body?.data?.id || req.body?.id,
                topic: req.query?.topic
            });
        }
        const signatureCheck = verifyMpSignature(req);
        if (!signatureCheck.ok) {
            const status = signatureCheck.reason === 'missing_secret' ? 500 : 401;
            console.warn(`⚠️ Webhook MP rechazado: ${signatureCheck.reason}`);
            if (signatureCheck.debug) {
                console.warn('MP webhook debug:', signatureCheck.debug);
            }
            return res.status(status).json({ received: true });
        }
        if (signatureCheck.reason === 'verify_disabled') {
            console.warn('⚠️ MP webhook verification disabled via MP_WEBHOOK_VERIFY');
        }

        const paymentId = await resolvePaymentIdFromWebhook(req);
        if (!paymentId) {
            console.warn('⚠️ Webhook MP sin paymentId resolvible');
            return res.json({ received: true });
        }

        if (!mpPayment) {
            console.warn('⚠️ MercadoPago no configurado');
            return res.json({ received: true });
        }

        const payment = await mpPayment.get({ id: paymentId });
        const status = getPaymentValue(payment, 'status', '');
        const externalRef = getPaymentValue(payment, 'external_reference', '');
        const metadata = getPaymentValue(payment, 'metadata', {}) || {};
        const requestId = externalRef || metadata.requestId;
        const orderId = metadata.orderId;

        if (!requestId) {
            console.warn('⚠️ Webhook MP sin requestId asociado');
            return res.json({ received: true });
        }

        if (status === 'approved') {
            const validation = await validatePaymentAmount({ requestId, payment });
            if (!validation.ok) {
                console.warn(`⚠️ Pago MP inválido (${validation.reason}) para request ${requestId}`);
                return res.json({ received: true });
            }
            // ✅ Lanzar con retry en background — responder 200 a MP de inmediato
            handleApprovedPaymentWithRetry({ requestId, orderId, paymentId, paymentProvider: 'mercadopago' })
                .catch(err => console.error('❌ handleApprovedPaymentWithRetry (mp):', err.message));
        } else if (['rejected', 'cancelled'].includes(status)) {
            const expected = await getExpectedAmount(requestId);
            if (expected === null) {
                console.warn(`⚠️ Pago MP rechazado sin request válido: ${requestId}`);
                return res.json({ received: true });
            }
            await handleFailedPayment({ requestId, paymentId, paymentProvider: 'mercadopago' });
        }

        return res.json({ received: true });
    } catch (err) {
        console.error('Error en webhook MP:', err.message || err);
        return res.json({ received: true });
    }
});

// --- 6. VERIFICAR PAGO MERCADOPAGO ---
app.get('/api/verify-mp-payment/:paymentId', async (req, res) => {
    try {
        const { paymentId } = req.params;
        if (!mpPayment) {
            return res.status(500).json({ success: false, message: 'MercadoPago no configurado' });
        }

        const payment = await mpPayment.get({ id: paymentId });
        const status = getPaymentValue(payment, 'status', '');
        const externalRef = getPaymentValue(payment, 'external_reference', '');
        const metadata = getPaymentValue(payment, 'metadata', {}) || {};
        const requestId = externalRef || metadata.requestId;
        const orderId = metadata.orderId;

        let amountValid = null;
        if (requestId) {
            const validation = await validatePaymentAmount({ requestId, payment });
            amountValid = validation.ok;
        }

        res.json({
            success: true,
            paymentStatus: status,
            requestId,
            orderId,
            amountValid
        });
    } catch (error) {
        console.error('Error verificando pago MP:', error);
        res.status(500).json({ success: false, message: 'Error al verificar pago' });
    }
});

// --- ADMIN API ---
app.get('/api/admin/requests', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const [rows] = await executeQuery(
            `SELECT order_id, order_number, contact_email, customer_name, return_type, items_json, amount, payment_status, payment_reference,
                    carrier, tracking_number, label_created_at, created_at, admin_status, refund_status,
                    coupon_code, coupon_amount, coupon_sent_at, change_sent_at,
                    label_retries, label_last_attempt, label_error
             FROM returns_requests
             ORDER BY created_at DESC`,
            []
        );

        const data = (rows || []).map(r => ({
            ...r,
            items: (() => {
                const raw = r.items_json;
                if (!raw) return [];
                if (Array.isArray(raw)) return raw;
                if (typeof raw === 'object') return raw;
                try { return JSON.parse(raw); } catch { return []; }
            })()
        }));

        res.json({ success: true, data });
    } catch (err) {
        console.error('Error admin list:', err);
        res.status(500).json({ success: false, message: 'Error obteniendo solicitudes' });
    }
});

app.get('/api/admin/requests/:requestId', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        console.log(`🔍 Buscando request con order_id: "${req.params.requestId}"`);
        const [rows] = await executeQuery(
            `SELECT * FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [req.params.requestId]
        );

        console.log(`📊 Resultado de búsqueda:`, rows ? rows.length : 'sin rows');
        if (!rows || !rows[0]) {
            console.log(`❌ No encontrada: ${req.params.requestId}`);
            return res.status(404).json({ success: false, message: 'Solicitud no encontrada' });
        }

        const row = rows[0];
        console.log(`✅ Encontrada solicitud:`, { order_id: row.order_id, return_type: row.return_type });
        const parsedItems = (() => {
            try { return JSON.parse(row.items_json || '[]'); } catch { return []; }
        })();
        const parsedFiles = (() => {
            const raw = row.files_json;
            if (!raw) return [];
            if (Array.isArray(raw)) return raw;
            if (typeof raw === 'object') return raw;
            try { return JSON.parse(raw); } catch { return []; }
        })();

        let itemsSelected = parsedItems;
        try {
            let order = await shopifyClient.getOrderById(row.order_id);
            if (!order) {
                const rawOrderId = String(row.order_id || '').trim();
                const orderName = rawOrderId.startsWith('#') ? rawOrderId : `#${rawOrderId}`;
                order = await shopifyClient.getOrder(orderName) || await shopifyClient.getOrder(rawOrderId);
            }

            const variantCache = new Map();
            const getVariant = async (variantId) => {
                if (!variantId) return null;
                const key = String(variantId);
                if (variantCache.has(key)) return variantCache.get(key);
                const v = await shopifyClient.getVariantById(variantId);
                variantCache.set(key, v);
                return v;
            };

            if (order && Array.isArray(order.line_items)) {
                itemsSelected = await Promise.all(parsedItems.map(async (item) => {
                    const line = order.line_items.find(li => String(li.variant_id) === String(item.variantId || item.id));
                    
                    let replacementTitle = item.replacementTitle || '';
                    if (!replacementTitle && item.replacementVariantId) {
                        const replacementVariant = await getVariant(item.replacementVariantId);
                        replacementTitle = replacementVariant?.title || '';
                    }

                    let currentVariantTitle = line?.variant_title || item.current_variant_title || '';
                    if (!currentVariantTitle && (item.variantId || item.id)) {
                        const originalVariant = await getVariant(item.variantId || item.id);
                        currentVariantTitle = originalVariant?.title || '';
                    }

                    const productName = item.name || line?.title || line?.name || 'Producto';

                    return {
                        ...item,
                        name: productName,
                        current_variant_title: currentVariantTitle || 'Variante',
                        quantity: line?.quantity || item.quantity || 1,
                        price: line?.price || item.price,
                        product_id: line?.product_id || item.product_id,
                        sku: line?.sku || item.sku,
                        replacementTitle
                    };
                }));
            } else {
                itemsSelected = await Promise.all(parsedItems.map(async (item) => {
                    let replacementTitle = item.replacementTitle || '';
                    if (!replacementTitle && item.replacementVariantId) {
                        const replacementVariant = await getVariant(item.replacementVariantId);
                        replacementTitle = replacementVariant?.title || '';
                    }

                    let currentVariantTitle = item.current_variant_title || '';
                    if (!currentVariantTitle && (item.variantId || item.id)) {
                        const originalVariant = await getVariant(item.variantId || item.id);
                        currentVariantTitle = originalVariant?.title || '';
                    }

                    const productName = item.name || 'Producto';

                    return {
                        ...item,
                        name: productName,
                        current_variant_title: currentVariantTitle || 'Variante',
                        replacementTitle
                    };
                }));
            }
        } catch (e) {
            console.warn('No se pudo enriquecer items desde Shopify:', e?.message || e);
            itemsSelected = parsedItems;
        }

        res.json({
            success: true,
            data: {
                ...row,
                items: parsedItems,
                items_selected: itemsSelected,
                files: parsedFiles
            }
        });
    } catch (err) {
        console.error('Error admin detail:', err);
        res.status(500).json({ success: false, message: 'Error obteniendo detalle' });
    }
});

app.post('/api/admin/requests/:requestId/complete', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const requestId = req.params.requestId;

        const [rows] = await executeQuery(
            `SELECT contact_email, customer_name FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [requestId]
        );
        const contactEmail = rows?.[0]?.contact_email;
        const customerName = rows?.[0]?.customer_name;

        await executeQuery(
            `UPDATE returns_requests SET admin_status = 'completed' WHERE order_id = ?`,
            [requestId]
        );

        sendCompletionEmail(contactEmail, customerName, requestId);

        res.json({ success: true, message: 'Solicitud marcada como completada' });
    } catch (err) {
        console.error('Error complete request:', err);
        res.status(500).json({ success: false, message: 'Error marcando como completada' });
    }
});

app.post('/api/admin/requests/:requestId/refund-status', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const requestId = req.params.requestId;
        const { status } = req.body;

        const [rows] = await executeQuery(
            `SELECT return_type FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [requestId]
        );

        if (!rows || !rows[0]) {
            return res.status(404).json({ success: false, message: 'Solicitud no encontrada' });
        }

        const returnType = rows[0].return_type || 'reembolso';
        
        if (returnType === 'reembolso' && status !== 'pending_receipt') {
            return res.status(400).json({
                success: false,
                message: 'Los reembolsos solo pueden estar en estado "Por Recibir"'
            });
        }

        if (returnType === 'cambio' && !['pending_receipt', 'pending_shipment'].includes(status)) {
            return res.status(400).json({
                success: false,
                message: 'Estado inválido para cambios'
            });
        }

        await executeQuery(
            `UPDATE returns_requests SET refund_status = ? WHERE order_id = ?`,
            [status, requestId]
        );

        res.json({
            success: true,
            message: 'Estado actualizado correctamente',
            refund_status: status
        });
    } catch (err) {
        console.error('Error updating refund status:', err);
        res.status(500).json({ success: false, message: 'Error actualizando estado' });
    }
});

app.post('/api/admin/requests/:requestId/decision', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const requestId = req.params.requestId;
        const status = String(req.body?.status || '').toLowerCase();
        const rejectionReason = String(req.body?.rejectionReason || '').trim() || null;
        
        if (!['accepted', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: 'Estado inválido' });
        }

        const [rows] = await executeQuery(
            `SELECT contact_email, customer_name FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [requestId]
        );
        const contactEmail = rows?.[0]?.contact_email;
        const customerName = rows?.[0]?.customer_name;

        await executeQuery(
            `UPDATE returns_requests SET admin_status = ? WHERE order_id = ?`,
            [status, requestId]
        );

        sendDecisionEmail(contactEmail, customerName, requestId, status, rejectionReason);

        res.json({ success: true, message: 'Estado actualizado', admin_status: status });
    } catch (err) {
        console.error('Error decision:', err);
        res.status(500).json({ success: false, message: 'Error actualizando estado' });
    }
});

app.post('/api/admin/requests/:requestId/ship-change', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const requestId = req.params.requestId;
        const trackingNumber = String(req.body?.trackingNumber || '').trim();
        if (!trackingNumber) {
            return res.status(400).json({ success: false, message: 'Tracking requerido' });
        }

        const [rows] = await executeQuery(
            `SELECT contact_email, customer_name FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [requestId]
        );
        const contactEmail = rows?.[0]?.contact_email;
        const customerName = rows?.[0]?.customer_name;

        await executeQuery(
            `UPDATE returns_requests SET tracking_number = ?, change_sent_at = ?, admin_status = 'sent' WHERE order_id = ?`,
            [trackingNumber, new Date().toISOString(), requestId]
        );

        sendShipmentEmail(contactEmail, customerName, requestId, trackingNumber);

        res.json({ success: true, message: 'Cambio enviado', trackingNumber });
    } catch (err) {
        console.error('Error ship change:', err);
        res.status(500).json({ success: false, message: 'Error enviando cambio' });
    }
});

app.post('/api/admin/requests/:requestId/send-coupon', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const requestId = req.params.requestId;
        const couponCode = String(req.body?.couponCode || '').trim();
        const couponAmount = Number(req.body?.couponAmount || 0);

        if (!couponCode || couponAmount <= 0) {
            return res.status(400).json({ success: false, message: 'Código y monto válidos son requeridos' });
        }

        const [rows] = await executeQuery(
            `SELECT contact_email, customer_name FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [requestId]
        );
        const contactEmail = rows?.[0]?.contact_email;
        const customerName = rows?.[0]?.customer_name || 'Cliente';

        if (!contactEmail) {
            return res.status(400).json({ success: false, message: 'Email no disponible' });
        }

        if (!sendgridApiKey || !sendgridFrom) {
            return res.status(500).json({ success: false, message: 'SendGrid no configurado' });
        }

        const formattedAmount = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(couponAmount);
        const bodyHtml = `
            <p>Hola ${customerName},</p>
            <p>Tu cupon ha sido confirmado.</p>
            <div style="margin:16px 0; padding:12px 14px; background:#f9fafb; border:1px solid #e5e7eb; border-radius:8px;">
                <div><strong>Codigo:</strong> ${couponCode}</div>
                <div><strong>Monto:</strong> ${formattedAmount}</div>
            </div>
            <p>Usa este codigo en el checkout de MON|BLEU.</p>
            <p>Si tienes dudas, responde a este correo o escribe a ${process.env.RETURN_EMAIL || 'returns@monbleu.com'}.</p>
        `;
        await sendGridMessage({
            to: contactEmail,
            subject: 'Tu cupon MON|BLEU esta listo',
            html: buildEmailHtml({
                title: 'Cupon listo para usar',
                preheader: 'Tu cupon ha sido confirmado y ya puedes usarlo.',
                bodyHtml,
                footerText: 'MON|BLEU | Servicio de Devoluciones'
            }),
            templateId: sendgridTemplateCoupon,
            dynamicTemplateData: {
                customerName,
                couponCode,
                couponAmount,
                formattedAmount,
                returnEmail: process.env.RETURN_EMAIL || 'returns@monbleu.com'
            }
        });

        await executeQuery(
            `UPDATE returns_requests SET coupon_code = ?, coupon_amount = ?, coupon_sent_at = ? WHERE order_id = ?`,
            [couponCode, couponAmount, new Date().toISOString(), requestId]
        );

        res.json({ success: true, message: 'Cupón enviado' });
    } catch (err) {
        console.error('Error send coupon:', err);
        res.status(500).json({ success: false, message: 'Error enviando cupón' });
    }
});

app.post('/api/admin/requests/:requestId/retry-label', requireAdmin, async (req, res) => {
    try {
        if (!dbPool || !myeshipClient.isConfigured()) {
            return res.status(503).json({
                success: false,
                message: 'MyeShip no configurado o DB no disponible'
            });
        }

        const requestId = req.params.requestId;
        const [rows] = await executeQuery(
            `SELECT * FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [requestId]
        );

        if (!rows || !rows[0]) {
            return res.status(404).json({ success: false, message: 'Solicitud no encontrada' });
        }

        const request = rows[0];
        const order = await resolveOrderForLabel(request.order_id);

        if (!order || !order.shipping_address) {
            return res.status(400).json({ success: false, message: 'No se pudo obtener dirección' });
        }

        const label = await myeshipClient.createReturnLabel({ order, requestId });

        if (!label || !label.trackingNumber) {
            return res.status(400).json({ success: false, message: 'MyeShip no generó tracking' });
        }

        const now = new Date().toISOString();
        await executeQuery(
            `UPDATE returns_requests
             SET carrier = 'MYESHIP', tracking_number = ?,
                 label_base64 = ?, label_mime = ?, label_created_at = ?,
                 label_error = NULL
             WHERE order_id = ?`,
            [label.trackingNumber, label.labelBase64, label.labelMime, now, requestId]
        );

        // Enviar email al cliente con la nueva guía
        sendPaymentConfirmationEmail(request.contact_email, request.customer_name, requestId, label.trackingNumber, label.labelBase64, label.labelMime);

        res.json({
            success: true,
            message: 'Guía regenerada y enviada al cliente',
            trackingNumber: label.trackingNumber
        });
    } catch (err) {
        console.error('Error retry label:', err);
        res.status(500).json({ success: false, message: err.message || 'Error regenerando guía' });
    }
});

app.post('/api/admin/requests/:requestId/delete', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const requestId = req.params.requestId;
        if (!requestId) {
            return res.status(400).json({ success: false, message: 'ID de solicitud requerido' });
        }

        const result = await executeQuery('DELETE FROM returns_requests WHERE order_id = ?', [requestId]);
        
        if (result && result.affectedRows > 0) {
            res.json({ success: true, message: 'Solicitud eliminada correctamente' });
        } else {
            res.status(404).json({ success: false, message: 'Solicitud no encontrada' });
        }
    } catch (err) {
        console.error('Error eliminando solicitud:', err);
        res.status(500).json({ success: false, message: 'Error eliminando solicitud' });
    }
});

app.post('/api/admin/requests/delete-all', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const confirmPass = req.body?.confirmPass;
        if (!confirmPass || confirmPass !== ADMIN_PASS) {
            return res.status(401).json({ success: false, message: 'Confirmacion de admin invalida' });
        }

        await executeQuery('DELETE FROM returns_requests', []);
        res.json({ success: true, message: 'Todos los pedidos eliminados' });
    } catch (err) {
        console.error('Error eliminando pedidos:', err);
        res.status(500).json({ success: false, message: 'Error eliminando pedidos' });
    }
});

// --- ADMIN MIGRATION: Enriquecer todos los items existentes desde Shopify ---
app.post('/api/admin/migrate-enrich-items', requireAdmin, async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        console.log('🔄 Iniciando migración de enriquecimiento de items...');

        const [allRequests] = await executeQuery(
            `SELECT id, order_id, items_json FROM returns_requests`,
            []
        );

        if (!allRequests || allRequests.length === 0) {
            return res.json({ success: true, message: 'No hay solicitudes para migrar', updated: 0 });
        }

        let updated = 0;
        const variantCache = new Map();

        const getVariant = async (variantId) => {
            if (!variantId) return null;
            const key = String(variantId);
            if (variantCache.has(key)) return variantCache.get(key);
            const v = await shopifyClient.getVariantById(variantId);
            variantCache.set(key, v);
            return v;
        };

        for (const request of allRequests) {
            try {
                let items = [];
                if (typeof request.items_json === 'string') {
                    items = JSON.parse(request.items_json || '[]');
                } else {
                    items = Array.isArray(request.items_json) ? request.items_json : [];
                }

                if (!Array.isArray(items) || items.length === 0) continue;

                let order = await shopifyClient.getOrderById(request.order_id);
                if (!order) {
                    const rawOrderId = String(request.order_id || '').trim();
                    const orderName = rawOrderId.startsWith('#') ? rawOrderId : `#${rawOrderId}`;
                    order = await shopifyClient.getOrder(orderName) || await shopifyClient.getOrder(rawOrderId);
                }

                const enrichedItems = await Promise.all(
                    items.map(async (item) => {
                        if (item.name && item.name !== 'Producto') {
                            return item;
                        }

                        let enriched = { ...item };

                        if (order && Array.isArray(order.line_items)) {
                            const line = order.line_items.find(li => 
                                String(li.variant_id) === String(item.variantId || item.id)
                            );
                            if (line) {
                                enriched.name = line.title || line.name || item.name || 'Producto';
                                enriched.current_variant_title = line.variant_title || item.current_variant_title || '';
                                enriched.quantity = line.quantity || item.quantity || 1;
                                enriched.price = line.price || item.price;
                            }
                        }

                        if (item.replacementVariantId && !item.replacementTitle) {
                            const replacementVariant = await getVariant(item.replacementVariantId);
                            if (replacementVariant) {
                                enriched.replacementTitle = replacementVariant.title || '';
                            }
                        }

                        if (!enriched.current_variant_title && (item.variantId || item.id)) {
                            const originalVariant = await getVariant(item.variantId || item.id);
                            if (originalVariant) {
                                enriched.current_variant_title = originalVariant.title || '';
                            }
                        }

                        return enriched;
                    })
                );

                await executeQuery(
                    `UPDATE returns_requests SET items_json = ? WHERE order_id = ?`,
                    [JSON.stringify(enrichedItems), request.order_id]
                );

                updated++;
                console.log(`✓ Request ${request.order_id} actualizado`);

            } catch (itemErr) {
                console.error(`Error procesando request ${request.id}:`, itemErr?.message || itemErr);
            }
        }

        res.json({
            success: true,
            message: `Migración completada. ${updated} de ${allRequests.length} solicitudes actualizadas.`,
            updated,
            total: allRequests.length
        });

    } catch (err) {
        console.error('Error en migración:', err);
        res.status(500).json({ success: false, message: 'Error en migración', error: err?.message });
    }
});

// --- 7. OBTENER GUÍA GENERADA ---
app.get('/api/label/:requestId', async (req, res) => {
    try {
        if (!dbPool) {
            return res.status(503).json({ success: false, message: 'Base de datos no disponible' });
        }

        const { requestId } = req.params;
        const [rows] = await executeQuery(
            `SELECT carrier, tracking_number, label_base64, label_mime,
                    label_retries, label_last_attempt, label_error
             FROM returns_requests WHERE order_id = ? LIMIT 1`,
            [requestId]
        );

        if (!rows || rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Solicitud no encontrada' });
        }

        const row = rows[0];
        if (!row.tracking_number) {
            return res.status(404).json({
                success: false,
                message: 'Guía aún no disponible',
                labelRetries: row.label_retries || 0,
                labelError: row.label_error || null
            });
        }

        if (!row.label_base64) {
            return res.json({
                success: true,
                carrier: row.carrier,
                trackingNumber: row.tracking_number,
                labelBase64: null,
                labelMime: row.label_mime || 'application/pdf',
                message: 'Guía aún no disponible'
            });
        }

        res.json({
            success: true,
            carrier: row.carrier,
            trackingNumber: row.tracking_number,
            labelBase64: row.label_base64,
            labelMime: row.label_mime || 'application/pdf'
        });
    } catch (err) {
        console.error('Error obteniendo guía:', err);
        res.status(500).json({ success: false, message: 'Error obteniendo guía' });
    }
});

app.get('/api/health', async (req, res) => {
    let dbOk = false;
    let dbError = null;

    if (dbPool) {
        try {
            await executeQuery('SELECT 1', []);
            dbOk = true;
        } catch (e) {
            dbError = e?.message || 'DB error';
        }
    }

    res.json({
        status: 'ok',
        uptime: process.uptime(),
        db: dbPool ? (dbOk ? 'ok' : 'error') : 'disabled',
        dbError,
        requests: metrics.requests,
        avgMs: metrics.requests ? Math.round(metrics.totalMs / metrics.requests) : 0,
        errors: metrics.errors
    });
});

app.get('/api/metrics', requireAdmin, async (req, res) => {
    res.json({
        requests: metrics.requests,
        avgMs: metrics.requests ? Math.round(metrics.totalMs / metrics.requests) : 0,
        errors: metrics.errors
    });
});

app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ success: false, message: 'La foto no debe superar 5MB' });
        }
        return res.status(400).json({ success: false, message: err.message });
    }
    return next(err);
});

// --- INICIAR SERVIDOR ---
async function startServer() {
    try {
        if (!dbDisabled) {
            await initDb();
            console.log('✅ Inicialización de BD completada');
        }
        
        const PORT = process.env.PORT || 3000;
        app.listen(PORT, () => {
            console.log(`--------------------------------------------------`);
            console.log(`🚀 Servidor MON|BLEU listo en http://localhost:${PORT}`);
            console.log(`   Retry de guías: hasta ${LABEL_MAX_RETRIES} intentos`);
            console.log(`   Delays: ${LABEL_RETRY_DELAYS.map(d => d/1000 + 's').join(' → ')}`);
            console.log(`--------------------------------------------------`);
        });
    } catch (err) {
        console.error('❌ Error al iniciar servidor:', err);
        process.exit(1);
    }
}

startServer();
